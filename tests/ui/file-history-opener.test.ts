// fileHistoryOpener — the "Show history" flow (spec 003 T3.3, PRD F4, ADR-7).
// A deferred fake loader and an injected clock let every test choose exactly
// when collection completes relative to the 500 ms notice and the 60 s deadline.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createFileHistoryOpener,
  NOTICE_DELAY_MS,
  TOTAL_DEADLINE_MS,
  type FileHistoryOpenerDeps,
} from '../../src/ui/fileHistoryOpener';
import type { HistoryLoadHandlers, HistoryLoadResult } from '../../src/services/HistoryLoader';
import type { VersionEntry } from '../../src/services/RestoreService';
import type { SnapshotIndexEntry, SnapshotTier } from '../../src/model/SnapshotIndex';
import type { LogPayload } from '../../src/infra/Logger';
import type { ProgressClock } from '../../src/ui/historyProgress';
import { S } from '../../src/ui/strings';

const PATH = 'private/diary.md';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeClock extends ProgressClock {
  t: number;
  advance(ms: number): void;
  /** Scheduled timers that have neither fired nor been cleared. */
  pending(): number;
}

function fakeClock(): FakeClock {
  let nextHandle = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const clock: FakeClock = {
    t: 0,
    now: () => clock.t,
    schedule: (fn, ms) => {
      const handle = nextHandle++;
      timers.set(handle, { fn, at: clock.t + ms });
      return handle;
    },
    clear: (handle) => { timers.delete(handle); },
    pending: () => timers.size,
    advance: (ms) => {
      clock.t += ms;
      for (const [handle, timer] of [...timers]) {
        if (timer.at > clock.t) continue;
        timers.delete(handle);
        timer.fn();
      }
    },
  };
  return clock;
}

interface PendingLoad {
  path: string;
  handlers: HistoryLoadHandlers;
  signal: AbortSignal | undefined;
  resolve(result: HistoryLoadResult): void;
  reject(err: unknown): void;
}

function entry(id: string): SnapshotIndexEntry {
  return { id, type: 'full', parent_id: null, created_at: '2026-11-01T00:00:00.000Z', device_id: 'd', blob_hashes: [] };
}

function version(id: string): VersionEntry {
  return {
    snapshot_id: id, path: PATH, hash: 'h', size: 1, created_at: '2026-11-01T00:00:00.000Z',
    currentPath: PATH, priorPath: null, renamedAt: null,
  };
}

function okResult(): HistoryLoadResult {
  return {
    versions: [version('s1'), version('s2')],
    total: 2,
    failed: 0,
    aborted: false,
    snapshots: [entry('s1'), entry('s2')],
  };
}

/** Lets pending promise callbacks (the opener's await) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function setup() {
  const clock = fakeClock();
  const events: string[] = [];
  const loads: PendingLoad[] = [];
  const logs: Array<{ level: string; message: string; payload?: LogPayload }> = [];
  const unload: Array<() => void> = [];
  const opened: Array<{ path: string; entries: VersionEntry[]; getTier: (id: string) => SnapshotTier | null }> = [];
  const tierInputs: SnapshotIndexEntry[][] = [];
  const log = (level: string) => (message: string, payload?: LogPayload): void => {
    logs.push({ level, message, payload });
  };
  const deps: FileHistoryOpenerDeps = {
    historyLoader: {
      load: (path, handlers, signal) => new Promise<HistoryLoadResult>((resolve, reject) => {
        loads.push({ path, handlers, signal, resolve, reject });
      }),
    },
    tiersFor: (snapshots) => {
      tierInputs.push(snapshots);
      return new Map<string, SnapshotTier>([['s1', 'daily']]);
    },
    openModal: (path, entries, getTier) => {
      events.push('modal');
      opened.push({ path, entries, getTier });
    },
    notify: (message) => {
      events.push(`notice:${message}`);
      return { hide: () => { events.push(`hide:${message}`); } };
    },
    logger: { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') },
    register: (fn) => { unload.push(fn); },
    clock,
  };
  const open = createFileHistoryOpener(deps);
  return { clock, events, loads, logs, unload, opened, tierInputs, open };
}

const collecting = `notice:${S.HISTORY_COLLECTING}`;
const hideCollecting = `hide:${S.HISTORY_COLLECTING}`;

// ---------------------------------------------------------------------------
// Notice timing
// ---------------------------------------------------------------------------

describe('fileHistoryOpener notice timing', () => {
  it('shows no notice when collection completes at 499 ms, not even 5 s later', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(NOTICE_DELAY_MS - 1);
    h.loads[0].resolve(okResult());
    await done;
    h.clock.advance(5_000);

    expect(h.events).toEqual(['modal']);
  });

  it('shows the notice when collection completes at exactly 500 ms and hides it before the modal opens', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(NOTICE_DELAY_MS);
    h.loads[0].resolve(okResult());
    await done;

    expect(h.events).toEqual([collecting, hideCollecting, 'modal']);
  });

  it('shows no notice when collection fails before 500 ms', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(100);
    h.loads[0].reject(new Error('index'));
    await done;
    h.clock.advance(5_000);

    expect(h.events).toEqual([`notice:${S.TOAST_ERROR_GENERIC}`]);
    expect(h.opened).toEqual([]);
  });

  it('replaces the notice with the generic error when collection fails after it appeared', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(2_000);
    h.loads[0].reject(new Error('index'));
    await done;

    expect(h.events).toEqual([collecting, hideCollecting, `notice:${S.TOAST_ERROR_GENERIC}`]);
    expect(h.opened).toEqual([]);
  });

  it('keeps the notice persistent while collection runs', async () => {
    const h = setup();
    void h.open(PATH);
    h.clock.advance(30_000);
    await settle();

    expect(h.events).toEqual([collecting]);
  });
});

// ---------------------------------------------------------------------------
// Success
// ---------------------------------------------------------------------------

describe('fileHistoryOpener success', () => {
  it('opens the modal with result.versions and tiers computed from result.snapshots', async () => {
    const h = setup();
    const done = h.open(PATH);
    const result = okResult();
    h.loads[0].resolve(result);
    await done;

    expect(h.loads[0].path).toBe(PATH);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0].path).toBe(PATH);
    expect(h.opened[0].entries).toBe(result.versions);
    expect(h.tierInputs).toEqual([result.snapshots]);
    expect(h.opened[0].getTier('s1')).toBe('daily');
    expect(h.opened[0].getTier('s2')).toBeNull();
  });

  it('passes no handlers: the modal stays non-progressive (ADR-7)', async () => {
    const h = setup();
    void h.open(PATH);
    expect(h.loads[0].handlers).toEqual({});
  });

  it('replaces the notice with the generic error when opening the modal throws', async () => {
    const h = setup();
    const failing = createFileHistoryOpener({
      historyLoader: { load: () => Promise.resolve(okResult()) },
      tiersFor: () => new Map(),
      openModal: () => Promise.reject(new Error('stat')),
      notify: (message) => { h.events.push(`notice:${message}`); return { hide: () => {} }; },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      register: () => {},
      clock: h.clock,
    });

    await failing(PATH);

    expect(h.events).toEqual([`notice:${S.TOAST_ERROR_GENERIC}`]);
  });
});

// ---------------------------------------------------------------------------
// Abort
// ---------------------------------------------------------------------------

describe('fileHistoryOpener abort', () => {
  it('aborts on plugin unload: hides the notice, opens no modal, shows no error', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(1_000);
    expect(h.unload).toHaveLength(1);

    h.unload[0]();
    expect(h.loads[0].signal?.aborted).toBe(true);
    expect(h.events).toEqual([collecting, hideCollecting]);

    h.loads[0].resolve({ ...okResult(), aborted: true });
    await done;
    expect(h.events).toEqual([collecting, hideCollecting]);
    expect(h.opened).toEqual([]);
  });

  it('aborts after the 60 s total deadline: hides the notice and opens no modal', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(TOTAL_DEADLINE_MS);

    expect(h.loads[0].signal?.aborted).toBe(true);
    expect(h.events).toEqual([collecting, hideCollecting]);

    h.loads[0].resolve({ ...okResult(), aborted: true });
    await done;
    expect(h.opened).toEqual([]);
  });

  it('gives up past 60 s even while the load is still pending, and ignores a late result', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(TOTAL_DEADLINE_MS + 1_000);
    await settle();

    expect(h.events).toEqual([collecting, hideCollecting]);

    h.loads[0].resolve(okResult()); // a loader that ignored the signal
    await done;
    h.clock.advance(5_000);
    expect(h.events).toEqual([collecting, hideCollecting]);
    expect(h.opened).toEqual([]);
  });

  it('ignores a late rejection after the deadline', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(TOTAL_DEADLINE_MS);
    h.loads[0].reject(new Error('late'));
    await done;

    expect(h.events).toEqual([collecting, hideCollecting]);
  });

  it('does not start a load after the plugin unloaded', async () => {
    const h = setup();
    h.unload[0]();
    await h.open(PATH);

    expect(h.loads).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it('registers one unload callback for any number of opens', async () => {
    const h = setup();
    const first = h.open(PATH);
    const second = h.open('other.md');
    h.unload[0]();

    expect(h.unload).toHaveLength(1);
    expect(h.loads.map((l) => l.signal?.aborted)).toEqual([true, true]);
    for (const l of h.loads) l.resolve({ ...okResult(), aborted: true });
    await Promise.all([first, second]);
    expect(h.opened).toEqual([]);
  });

  it('stops the notice timer once a run finished, so a later unload is a no-op', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.loads[0].resolve(okResult());
    await done;
    h.unload[0]();
    h.clock.advance(TOTAL_DEADLINE_MS);

    expect(h.events).toEqual(['modal']);
  });
});

// ---------------------------------------------------------------------------
// Cleanup: no timer, listener or controller outlives a run
// ---------------------------------------------------------------------------

describe('fileHistoryOpener cleanup', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('leaves no timer scheduled after a success', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.loads[0].resolve(okResult());
    await done;

    expect(h.opened).toHaveLength(1);
    expect(h.clock.pending()).toBe(0);
  });

  it('leaves no timer scheduled after a failure', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.loads[0].reject(new Error('index'));
    await done;

    expect(h.clock.pending()).toBe(0);
  });

  it('leaves no timer scheduled after an unload abort', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(100);
    h.unload[0]();
    h.loads[0].resolve({ ...okResult(), aborted: true });
    await done;

    expect(h.clock.pending()).toBe(0);
  });

  it('leaves no timer scheduled after a deadline abort', async () => {
    const h = setup();
    const done = h.open(PATH);
    h.clock.advance(TOTAL_DEADLINE_MS + 1);
    h.loads[0].resolve({ ...okResult(), aborted: true });
    await done;

    expect(h.loads[0].signal?.aborted).toBe(true);
    expect(h.clock.pending()).toBe(0);
  });

  it('forgets finished runs, so a later unload aborts none of their signals', async () => {
    const h = setup();
    const runs = [h.open(PATH), h.open('a.md'), h.open('b.md')];
    h.loads[0].resolve(okResult());
    h.loads[1].reject(new Error('index'));
    h.loads[2].resolve(okResult());
    await Promise.all(runs);

    h.unload[0]();

    expect(h.loads.map((l) => l.signal?.aborted)).toEqual([false, false, false]);
  });

  it('removes every abort listener it added once a run ends', async () => {
    const add = vi.spyOn(EventTarget.prototype, 'addEventListener');
    const remove = vi.spyOn(EventTarget.prototype, 'removeEventListener');
    const h = setup();
    const runs = [h.open(PATH), h.open('a.md')];
    h.loads[0].resolve(okResult());
    h.loads[1].reject(new Error('index'));
    await Promise.all(runs);

    for (const { signal } of h.loads) {
      const added = abortListeners(add, signal);
      expect(added).toHaveLength(1);
      expect(abortListeners(remove, signal)).toEqual(added);
    }
  });
});

/** The `abort` listeners `spy` saw being passed on `target`, in call order. */
function abortListeners(
  spy: { mock: { calls: unknown[][]; contexts: unknown[] } },
  target: AbortSignal | undefined,
): unknown[] {
  return spy.mock.calls
    .filter((call, i) => spy.mock.contexts[i] === target && call[0] === 'abort')
    .map((call) => call[1]);
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

describe('fileHistoryOpener logging', () => {
  it('logs the command without a path and a failure by error code only', async () => {
    const h = setup();
    const done = h.open(PATH);
    const err = Object.assign(new Error(`cannot parse ${PATH}`), { name: 'PathError' });
    h.loads[0].reject(err);
    await done;

    expect(h.logs.map((l) => [l.message, l.payload])).toEqual([
      ['show_history_command', {}],
      ['show_history_command_failed', { code: 'PathError', ms: 0 }],
    ]);
    const dump = JSON.stringify(h.logs);
    expect(dump).not.toContain(PATH);
    expect(dump).not.toContain('"path"');
  });
});
