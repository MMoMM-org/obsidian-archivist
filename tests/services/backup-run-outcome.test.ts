import { describe, it, expect, vi } from 'vitest';
import {
  bookRunFailure,
  bookRunSuccess,
  createRunKindTracker,
  logRunFailure,
  startBackupRun,
} from '../../src/services/backupRunOutcome';
import { createLogger } from '../../src/infra/Logger';
import type { BackupRunResult } from '../../src/services/BackupService';

const VAULT_PATH = 'Private/Health/2026-11-30 diagnosis.md';

function captureSink() {
  const lines: Array<{ level: 'log' | 'warn' | 'error'; text: string }> = [];
  const push = (level: 'log' | 'warn' | 'error') => (...args: unknown[]): void => {
    lines.push({ level, text: args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') });
  };
  return { lines, sink: { log: push('log'), warn: push('warn'), error: push('error') } };
}

function pathBearingError(): Error {
  const err = new Error(`ENOENT: no such file or directory, open '${VAULT_PATH}'`);
  err.stack = `Error: ENOENT ${VAULT_PATH}\n    at readBytes (VaultAdapter.ts:42)`;
  return err;
}

describe('createRunKindTracker', () => {
  it('seeds the effective run from the FSM pending backup', () => {
    const tracker = createRunKindTracker();

    tracker.begin({ type: 'inc' });
    expect(tracker.current()).toEqual({ kind: 'inc', reason: null });

    tracker.begin({ type: 'full', reason: 'catchup' });
    expect(tracker.current()).toEqual({ kind: 'full', reason: 'catchup' });
  });

  it('lets onRunKindResolved override the seed', () => {
    const tracker = createRunKindTracker();
    tracker.begin({ type: 'inc' });

    tracker.resolve('full', 'chain_repair');

    expect(tracker.current()).toEqual({ kind: 'full', reason: 'chain_repair' });
  });

  it('does not leak a resolved kind into the next run', () => {
    const tracker = createRunKindTracker();
    tracker.begin({ type: 'inc' });
    tracker.resolve('full', 'chain_limit');

    tracker.begin({ type: 'inc' });

    expect(tracker.current()).toEqual({ kind: 'inc', reason: null });
  });
});

describe('startBackupRun', () => {
  function fakeService() {
    const result: BackupRunResult = { filesWritten: 0, kind: 'inc', fullReason: null };
    return {
      runFull: vi.fn(async () => result),
      runIncremental: vi.fn(async () => result),
    };
  }

  it.each(['scheduled', 'catchup', 'manual'] as const)(
    'an FSM %s FULL calls runFull with its reason',
    async (reason) => {
      const service = fakeService();

      await startBackupRun(service, { type: 'full', reason });

      expect(service.runFull).toHaveBeenCalledWith({ reason });
      expect(service.runIncremental).not.toHaveBeenCalled();
    },
  );

  it('an FSM INC calls runIncremental', async () => {
    const service = fakeService();

    await startBackupRun(service, { type: 'inc' });

    expect(service.runIncremental).toHaveBeenCalledWith();
    expect(service.runFull).not.toHaveBeenCalled();
  });
});

describe('bookRunSuccess', () => {
  it('books a FULL that ran in place of a pending INC as FULL (F1 AC3, F4 AC1)', () => {
    const outcome = bookRunSuccess({
      tracked: { kind: 'inc', reason: null },
      result: { filesWritten: 12, kind: 'full', fullReason: 'chain_limit' },
      lastCommit: { inc: 1_000, full: 500 },
      startedAt: 10_000,
      now: 10_250,
    });

    expect(outcome.lastCommit).toEqual({ full: 10_250, inc: null });
    expect(outcome.toast).toEqual({ type: 'full' });
    expect(outcome.doneLog).toEqual({ kind: 'full', reason: 'chain_limit', files_written: 12, ms: 250 });
  });

  it('books an INC as INC and keeps the last FULL', () => {
    const outcome = bookRunSuccess({
      tracked: { kind: 'inc', reason: null },
      result: { filesWritten: 3, kind: 'inc', fullReason: null },
      lastCommit: { inc: 1_000, full: 500 },
      startedAt: 10_000,
      now: 10_040,
    });

    expect(outcome.lastCommit).toEqual({ full: 500, inc: 10_040 });
    expect(outcome.toast).toEqual({ type: 'inc', fileCount: 3 });
    expect(outcome.doneLog).toEqual({ kind: 'inc', reason: null, files_written: 3, ms: 40 });
  });

  it('prefers the result over the tracked kind', () => {
    const outcome = bookRunSuccess({
      tracked: { kind: 'full', reason: 'scheduled' },
      result: { filesWritten: 0, kind: 'full', fullReason: 'manual' },
      lastCommit: { inc: null, full: null },
      startedAt: 0,
      now: 1,
    });

    expect(outcome.doneLog).toMatchObject({ kind: 'full', reason: 'manual' });
  });
});

describe('bookRunFailure', () => {
  it('attributes a failure after onRunKindResolved to the resolved FULL (F4 AC2)', () => {
    const tracker = createRunKindTracker();
    tracker.begin({ type: 'inc' });
    tracker.resolve('full', 'chain_repair');

    const failure = bookRunFailure({
      err: new Error('upload failed'),
      code: 'NETWORK',
      permanent: false,
      run: tracker.current(),
      startedAt: 1_000,
      now: 1_300,
    });

    expect(failure.record.kind).toBe('full');
    expect(failure.failedLog).toEqual({
      code: 'NETWORK',
      kind: 'full',
      reason: 'chain_repair',
      ms: 300,
      permanent: false,
    });
  });

  it('attributes a failure before onRunKindResolved (chain-check listing error) to the FSM pending kind', () => {
    const tracker = createRunKindTracker();
    tracker.begin({ type: 'inc' });

    const failure = bookRunFailure({
      err: new Error('list_folder failed'),
      code: 'NETWORK',
      permanent: false,
      run: tracker.current(),
      startedAt: 0,
      now: 5,
    });

    expect(failure.record.kind).toBe('inc');
    expect(failure.failedLog).toMatchObject({ kind: 'inc', reason: null });
  });

  it.each([
    { permanent: true, code: 'VAULT_ID_MISMATCH' },
    { permanent: false, code: 'NETWORK' },
  ])('backup_failed carries exactly code, kind, reason, ms, permanent (permanent=$permanent)', ({ permanent, code }) => {
    const failure = bookRunFailure({
      err: pathBearingError(),
      code,
      permanent,
      run: { kind: 'inc', reason: null },
      startedAt: 0,
      now: 7,
    });

    expect(Object.keys(failure.failedLog).sort()).toEqual(['code', 'kind', 'ms', 'permanent', 'reason']);
    expect(failure.failedLog.permanent).toBe(permanent);
  });

  it('keeps message and stack in the error record for the user-opened ErrorDetailsModal', () => {
    const err = pathBearingError();

    const failure = bookRunFailure({
      err,
      code: 'NETWORK',
      permanent: false,
      run: { kind: 'inc', reason: null },
      startedAt: 0,
      now: 42,
    });

    expect(failure.record).toEqual({ code: 'NETWORK', message: err.message, stack: err.stack, at: 42, kind: 'inc' });
    expect(failure.detailLog).toEqual({ code: 'NETWORK', message: err.message, stack: err.stack });
  });

  it('handles a non-Error throw', () => {
    const failure = bookRunFailure({
      err: 'boom',
      code: 'NETWORK',
      permanent: false,
      run: { kind: 'inc', reason: null },
      startedAt: 0,
      now: 1,
    });

    expect(failure.record).toMatchObject({ message: 'boom', stack: null });
  });
});

describe('logRunFailure', () => {
  it.each([true, false])(
    'with diagnostic logging off, no error/warn/info line carries the path, message or stack (permanent=%s, F5 AC1/AC3)',
    (permanent) => {
      const { lines, sink } = captureSink();
      const logger = createLogger(() => false, { sink });

      logRunFailure(logger, bookRunFailure({
        err: pathBearingError(),
        code: permanent ? 'VAULT_ID_MISMATCH' : 'NETWORK',
        permanent,
        run: { kind: 'full', reason: 'chain_repair' },
        startedAt: 0,
        now: 9,
      }));

      expect(lines).toHaveLength(1);
      expect(lines[0].level).toBe('error');
      expect(lines[0].text).toContain('backup_failed');
      expect(lines[0].text).not.toContain(VAULT_PATH);
      expect(lines[0].text).not.toContain('ENOENT');
      expect(lines[0].text).not.toContain('VaultAdapter.ts');
    },
  );

  it('with diagnostic logging on, also emits backup_failed_detail {code, message, stack} (F5 AC2)', () => {
    const debug = vi.fn();
    const error = vi.fn();
    const err = pathBearingError();

    logRunFailure({ info: vi.fn(), warn: vi.fn(), error, debug }, bookRunFailure({
      err,
      code: 'NETWORK',
      permanent: false,
      run: { kind: 'inc', reason: null },
      startedAt: 0,
      now: 3,
    }));

    expect(error).toHaveBeenCalledWith('backup_failed', {
      code: 'NETWORK', kind: 'inc', reason: null, ms: 3, permanent: false,
    });
    expect(debug).toHaveBeenCalledWith('backup_failed_detail', {
      code: 'NETWORK', message: err.message, stack: err.stack,
    });
  });

  it('with a real logger and the flag on, the detail line is written; with it off, it is not', () => {
    const run = (flag: boolean) => {
      const { lines, sink } = captureSink();
      logRunFailure(createLogger(() => flag, { sink }), bookRunFailure({
        err: pathBearingError(),
        code: 'NETWORK',
        permanent: false,
        run: { kind: 'inc', reason: null },
        startedAt: 0,
        now: 1,
      }));
      return lines.filter((l) => l.text.includes('backup_failed_detail'));
    };

    expect(run(true)).toHaveLength(1);
    expect(run(false)).toHaveLength(0);
  });
});
