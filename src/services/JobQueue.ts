// JobQueue — the one place that defines which vault-wide jobs exclude each other.
//
// Why this file exists (spec 005, ADR-3): a full backup now reuses content
// that is already on Dropbox, so it must never run while retention or GC is
// deleting that content — and the manual commands ("Run retention now",
// "GC orphan content", "Repair backup index") must not overlap with either.
// Instead of nested locks inside the services, every such job is funnelled
// through this device-local FIFO queue: one job runs at a time, in the order
// it was enqueued. The services stay unaware of the queue; main.ts wires it.
//
// Rule — never await a job from a job: a job that awaits `jobQueue.run(...)`
// waits for a job that can only start once the awaiting job has settled, i.e.
// it deadlocks. Enqueueing from inside a job fire-and-forget (not awaited) is
// fine. No service holds a JobQueue reference, which keeps the rule checkable
// in one file.
//
// No timeout: a waiting job waits until the running one settles. Aborting a
// deletion run midway to let a waiter through is worse than waiting; long
// waits are made visible instead (`job_waited` at info level from 10 minutes).
//
// Logging is metadata only (CON-3): job kinds and a duration — never paths
// and never error messages. A job's error goes to its caller, not to the log.

import type { Logger } from '../infra/Logger';
import { ArchivistError } from '../model/Errors';

export type JobKind =
  | 'backup'
  | 'retention'
  | 'retention_manual'
  | 'gc'
  | 'gc_manual'
  | 'repair';

/** A wait at least this long is logged at info level instead of debug. */
export const WAIT_INFO_THRESHOLD_MS = 600_000;

/**
 * Settles a job that was dropped because the queue was closed (plugin unload).
 * Callers ignore it silently — it is not a failure of the job.
 */
export class JobQueueClosedError extends ArchivistError {
  constructor() {
    super('JOB_QUEUE_CLOSED', 'Job queue closed before the job could start', false);
  }
}

export interface JobQueueDeps {
  logger: Logger;
  /** Injectable for tests — defaults to Date.now(). */
  now?: () => number;
}

interface QueuedJob {
  kind: JobKind;
  /** Kind of the job directly ahead at enqueue time; null when the queue was idle. */
  behind: JobKind | null;
  enqueuedAt: number;
  /**
   * Runs the job and returns the function that hands its outcome to the caller.
   * Never rejects. Settling is deferred so the queue can mark itself idle first:
   * a caller that enqueues right after its job settled has not waited.
   */
  execute: (signal: AbortSignal) => Promise<() => void>;
  /** Settles the caller's promise with JobQueueClosedError without running the job. */
  drop: () => void;
}

interface RunningJob {
  kind: JobKind;
  abortController: AbortController;
}

function noop(): void {}

export class JobQueue {
  private readonly logger: Logger;
  private readonly now: () => number;

  private readonly waiting: QueuedJob[] = [];
  private running: RunningJob | null = null;
  private closed = false;

  constructor(deps: JobQueueDeps) {
    this.logger = deps.logger;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Starts `job` once every earlier job has settled (FIFO) and resolves or
   * rejects with the job's own result. A failed earlier job never blocks or
   * fails a later one. Rejects with JobQueueClosedError when the queue is
   * closed before the job starts.
   *
   * Must not be awaited from inside another job — see the file comment.
   */
  run<T>(kind: JobKind, job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new JobQueueClosedError());

    return new Promise<T>((resolve, reject) => {
      this.waiting.push({
        kind,
        behind: this.waiting[this.waiting.length - 1]?.kind ?? this.running?.kind ?? null,
        enqueuedAt: this.now(),
        execute: async (signal) => {
          // The async wrapper turns a synchronous throw into a rejection.
          const outcome = (async () => job(signal))();
          await outcome.then(noop, noop);
          // Adopting the job's own promise passes its value or error through untouched.
          return () => resolve(outcome);
        },
        drop: () => reject(new JobQueueClosedError()),
      });
      this.startNext();
    });
  }

  /**
   * Called on plugin unload. Aborts the running job's signal (the job settles
   * on its own terms) and drops every job that has not started yet.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.running?.abortController.abort();
    for (const queued of this.waiting.splice(0)) queued.drop();
  }

  private startNext(): void {
    if (this.running !== null) return;
    const next = this.waiting.shift();
    if (next === undefined) return;

    if (next.behind !== null) this.logWait(next.kind, next.behind, this.now() - next.enqueuedAt);

    const abortController = new AbortController();
    this.running = { kind: next.kind, abortController };
    void next.execute(abortController.signal).then((settle) => {
      this.running = null;
      settle();
      this.startNext();
    });
  }

  private logWait(job: JobKind, behind: JobKind, ms: number): void {
    const payload = { job, behind, ms };
    if (ms >= WAIT_INFO_THRESHOLD_MS) this.logger.info('job_waited', payload);
    else this.logger.debug('job_waited', payload);
  }
}
