// backupRunOutcome — how one backup run is booked and logged (spec 004,
// ADR-4, ADR-8).
//
// Why it exists: main.ts's onload run handler is not unit-testable, yet it
// decides what the user and the logs see after a run. BackupService may run
// a FULL in place of a pending INC (chain_limit / chain_repair / catchup),
// so the booking must follow the *effective* kind, not the FSM's pending
// one; and a failed run must never put the raw error (which can quote vault
// paths) into an error-level line. These pure helpers hold those decisions;
// main.ts only applies them to its refs, NoticeCenter and the FSM.

import type { Logger } from '../infra/Logger';
import type { FullReason } from '../model/FullReason';
import type { ErrorDetailsRecord } from '../ui/ErrorDetailsModal';
import type { SuccessEvent } from '../ui/NoticeCenter';
import type { BackupRunResult, BackupService } from './BackupService';
import type { PendingBackup } from './SchedulerFSM';

export type RunKind = 'full' | 'inc';

/** What a run is (or turned out to be): the kind and, for a FULL, its reason. */
export interface EffectiveRun {
  kind: RunKind;
  reason: FullReason | null;
}

export interface LastCommitTimes {
  inc: number | null;
  full: number | null;
}

/**
 * Per-run effective kind. `begin` seeds it from the FSM's pending backup and
 * discards whatever the previous run resolved; `resolve` (wired to
 * BackupService's onRunKindResolved) overrides it once the service decides.
 * A failure before resolution is therefore attributed to the pending kind.
 */
export interface RunKindTracker {
  begin(pending: PendingBackup): void;
  resolve(kind: RunKind, reason: FullReason | null): void;
  current(): EffectiveRun;
}

export function createRunKindTracker(): RunKindTracker {
  let current: EffectiveRun = { kind: 'inc', reason: null };
  return {
    begin: (pending) => {
      current = pending.type === 'full'
        ? { kind: 'full', reason: pending.reason }
        : { kind: 'inc', reason: null };
    },
    resolve: (kind, reason) => {
      current = { kind, reason };
    },
    current: () => current,
  };
}

/** FSM FULLs carry their reason into runFull; INCs let BackupService decide. */
export function startBackupRun(
  service: Pick<BackupService, 'runFull' | 'runIncremental'>,
  pending: PendingBackup,
): Promise<BackupRunResult> {
  return pending.type === 'full'
    ? service.runFull({ reason: pending.reason })
    : service.runIncremental();
}

export interface RunSuccess {
  lastCommit: LastCommitTimes;
  toast: SuccessEvent;
  doneLog: { kind: RunKind; reason: FullReason | null; files_written: number; ms: number };
}

/** Books a successful run from the result's kind, which is authoritative over the tracked one. */
export function bookRunSuccess(input: {
  tracked: EffectiveRun;
  result: Pick<BackupRunResult, 'filesWritten' | 'kind' | 'fullReason'>;
  lastCommit: LastCommitTimes;
  startedAt: number;
  now: number;
}): RunSuccess {
  const { result, lastCommit, now } = input;
  const kind = result.kind;
  const reason = kind === 'full' ? result.fullReason ?? input.tracked.reason : null;
  return {
    lastCommit: kind === 'full' ? { full: now, inc: null } : { full: lastCommit.full, inc: now },
    toast: kind === 'full' ? { type: 'full' } : { type: 'inc', fileCount: result.filesWritten },
    doneLog: { kind, reason, files_written: result.filesWritten, ms: now - input.startedAt },
  };
}

export interface RunFailure {
  /** For the user-opened ErrorDetailsModal: keeps the raw message and stack. */
  record: ErrorDetailsRecord;
  /** `error backup_failed` — codes and timings only (CON-1). */
  failedLog: { code: string; kind: RunKind; reason: FullReason | null; ms: number; permanent: boolean };
  /** `debug backup_failed_detail` — only written with Diagnostic logging on. */
  detailLog: { code: string; message: string; stack: string | null };
}

export function bookRunFailure(input: {
  err: unknown;
  code: string;
  permanent: boolean;
  run: EffectiveRun;
  startedAt: number;
  now: number;
}): RunFailure {
  const { err, code, run, now } = input;
  const message = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? (err.stack ?? null) : null;
  return {
    record: { code, message, stack, at: now, kind: run.kind },
    failedLog: { code, kind: run.kind, reason: run.reason, ms: now - input.startedAt, permanent: input.permanent },
    detailLog: { code, message, stack },
  };
}

export function logRunFailure(logger: Logger, failure: RunFailure): void {
  logger.error('backup_failed', { ...failure.failedLog });
  logger.debug('backup_failed_detail', { ...failure.detailLog });
}
