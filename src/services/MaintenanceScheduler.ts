// MaintenanceScheduler — async retention runner, decoupled from backup hot path.
//
// ROB-002: scheduleRetentionIfDue() posts the job and returns immediately.
// The caller resumes READY state; retention runs in the background.
// Errors from runRetention are caught, logged, and NOT propagated.
// onunload() cancels any in-flight job via AbortController.
//
// Spec 005, ADR-3: with `runExclusive` injected (main.ts routes it through the
// JobQueue), retention and the `last_retention_at` save form one exclusive
// job. The save starts from a LocalIndex loaded after retention finished: the
// job may have waited behind a backup that changed the index in the meantime.
// A retention run that was aborted writes no `last_retention_at`, so it is
// due again at the next start.

import type { LocalIndex } from '../model/Index';
import type { Logger } from '../infra/Logger';
import { JobQueueClosedError } from './JobQueue';

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type MaintenanceEventType = 'MAINTENANCE_STARTED' | 'MAINTENANCE_DONE' | 'MAINTENANCE_FAILED';

export interface MaintenanceEvent {
  type: MaintenanceEventType;
}

export interface MaintenanceSchedulerDeps {
  /** Injectable retention implementation. Real RetentionService arrives in Phase 6. */
  runRetention: (signal: AbortSignal) => Promise<void>;
  loadIndex: () => Promise<LocalIndex>;
  saveIndex: (index: LocalIndex) => Promise<void>;
  logger: Logger;
  /** Injectable for tests — defaults to Date.now(). */
  now?: () => number;
  /**
   * Runs `job` when nothing else that touches backup data is running, and
   * resolves or rejects with its result. `signal` aborts when the job should
   * stop. Without it the job runs at once.
   */
  runExclusive?: <T>(job: (signal: AbortSignal) => Promise<T>) => Promise<T>;
}

type RunExclusive = NonNullable<MaintenanceSchedulerDeps['runExclusive']>;

const runAtOnce: RunExclusive = (job) => job(new AbortController().signal);

export class MaintenanceScheduler {
  private readonly runRetention: (signal: AbortSignal) => Promise<void>;
  private readonly loadIndex: () => Promise<LocalIndex>;
  private readonly saveIndex: (index: LocalIndex) => Promise<void>;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly runExclusive: RunExclusive;

  private abortController: AbortController = new AbortController();
  private subscribers: Array<(event: MaintenanceEvent) => void> = [];

  constructor(deps: MaintenanceSchedulerDeps) {
    this.runRetention = deps.runRetention;
    this.loadIndex = deps.loadIndex;
    this.saveIndex = deps.saveIndex;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => Date.now());
    this.runExclusive = deps.runExclusive ?? runAtOnce;
  }

  /** Subscribe to MAINTENANCE state events. Returns an unsubscribe function. */
  subscribe(cb: (event: MaintenanceEvent) => void): () => void {
    this.subscribers.push(cb);
    return () => {
      this.subscribers = this.subscribers.filter((s) => s !== cb);
    };
  }

  /**
   * Posts a retention job if last_retention_at > 24h ago.
   * Returns as soon as the due-check completes — retention runs asynchronously in the background.
   */
  async scheduleRetentionIfDue(): Promise<void> {
    const index = await this.loadIndex();
    if (!this.isDue(index.last_retention_at)) return;

    // Post the job without awaiting — caller returns to READY state immediately.
    void this.runJob();
  }

  /** Cancel any in-flight maintenance job. */
  onunload(): void {
    this.abortController.abort();
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private isDue(lastRetentionAt: string | null): boolean {
    if (lastRetentionAt === null) return true;
    const lastMs = new Date(lastRetentionAt).getTime();
    return this.now() - lastMs > RETENTION_INTERVAL_MS;
  }

  private async runJob(): Promise<void> {
    try {
      await this.runExclusive((exclusiveSignal) => this.retainAndStamp(exclusiveSignal));
    } catch (err) {
      // retainAndStamp handles its own errors, so only runExclusive rejects here.
      if (err instanceof JobQueueClosedError) {
        // Plugin unload dropped the job before it started; due again next start.
        this.logger.debug('maintenance_retention_dropped', { code: err.code });
        return;
      }
      this.logger.error('maintenance_retention_failed', {
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }

  /** The exclusive job: retention, then the `last_retention_at` stamp. Never rejects. */
  private async retainAndStamp(exclusiveSignal: AbortSignal): Promise<void> {
    // One signal for retention: aborted by onunload() or by the exclusive runner.
    const abortController = new AbortController();
    this.abortController = abortController;
    if (exclusiveSignal.aborted) abortController.abort();
    else exclusiveSignal.addEventListener('abort', () => abortController.abort(), { once: true });
    const signal = abortController.signal;

    this.emit({ type: 'MAINTENANCE_STARTED' });
    try {
      await this.runRetention(signal);
      if (signal.aborted) {
        this.logger.debug('maintenance_retention_aborted');
        this.emit({ type: 'MAINTENANCE_FAILED' });
        return;
      }
      // Loaded now, not before the job: it may have waited behind a backup.
      const fresh = await this.loadIndex();
      await this.saveIndex({
        ...fresh,
        last_retention_at: new Date(this.now()).toISOString(),
      });
      this.emit({ type: 'MAINTENANCE_DONE' });
    } catch (err) {
      this.logger.error('maintenance_retention_failed', {
        error: err instanceof Error ? err : new Error(String(err)),
      });
      this.emit({ type: 'MAINTENANCE_FAILED' });
    }
  }

  private emit(event: MaintenanceEvent): void {
    for (const cb of this.subscribers) {
      cb(event);
    }
  }
}
