// SettingsLiveValues — the session's storage usage and retention profile for
// the settings tab.
//
// Why it exists: the settings rows render synchronously, but their values
// come from a Dropbox listing that can take seconds. This service is the one
// owner of when to measure and what to keep (spec 007 ADR-3): a value is
// reused for 15 minutes, a successful backup makes it stale, at most one
// measurement runs per generation, a failure never replaces a good value,
// and results that finish after a backup, a (re)connect or unload are
// discarded. `refresh()` never rejects; `current()` does no I/O.
//
// Logs are debug-level metadata only (no paths, no hashes); a reused value
// logs nothing.
//
// References: SDD 007 Internal API Changes; Implementation Examples (Usage
// state transitions); Error Handling; System-Wide Patterns (Logging).

import type { Logger } from '../infra/Logger';
import { ArchivistError } from '../model/Errors';
import type { RetentionSettings } from '../model/Settings';
import type { LiveValues, RetentionProfile, UsageReading } from '../ui/settings/context';
import { historyProfile, type VaultStats } from './retention/historyProfile';
import { percentOfCap, type StorageListingSummary, type StorageProbe } from './StorageProbe';

export type LiveValuesInvalidation = 'backup_succeeded' | 'connected' | 'disconnected';
type MeasureTrigger = 'settings_opened' | 'after_backup';

const DEFAULT_TTL_MS = 15 * 60_000;

export interface SettingsLiveValuesDeps {
  probe: Pick<StorageProbe, 'measure'>;
  /** Null when the local index is missing or corrupt. */
  loadVaultStats: () => Promise<VaultStats | null>;
  /** Read at log time, for `percent_of_cap`. */
  getRetention: () => RetentionSettings;
  /** Initial state: connected → `unmeasured`, else `disconnected`. */
  connected: boolean;
  logger: Logger;
  now?: () => number;
  ttlMs?: number;
}

export class SettingsLiveValues {
  private readonly deps: SettingsLiveValuesDeps;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private usage: UsageReading;
  private profile: RetentionProfile | null = null;
  /** Set by a successful backup; cleared only by a current-generation measurement. */
  private forceStale = false;
  /** Bumped by every invalidation and by dispose; older results are discarded. */
  private generation = 0;
  private flight: { gen: number; promise: Promise<LiveValues> } | null = null;
  private disposed = false;

  constructor(deps: SettingsLiveValuesDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
    this.usage = deps.connected ? { state: 'unmeasured' } : { state: 'disconnected' };
  }

  /** Synchronous snapshot; no I/O. */
  current(): LiveValues {
    return { usage: this.usage, profile: this.profile };
  }

  /** Measures when the value is missing or stale; otherwise resolves at once. Never rejects. */
  refresh(): Promise<LiveValues> {
    if (this.disposed || this.usage.state === 'disconnected') return Promise.resolve(this.current());
    if (this.usage.state === 'measured' && !this.isStale(this.usage.measured_at)) {
      return Promise.resolve(this.current());
    }
    // Single flight per generation: a flight from an older generation is never joined.
    if (this.flight && this.flight.gen === this.generation) return this.flight.promise;
    const gen = this.generation;
    const promise = this.measure(gen).finally(() => {
      if (this.flight?.gen === gen) this.flight = null;
    });
    this.flight = { gen, promise };
    return promise;
  }

  invalidate(reason: LiveValuesInvalidation): void {
    this.generation++;
    if (reason === 'backup_succeeded') {
      this.forceStale = true; // keep the value; measure on the next refresh
      return;
    }
    this.usage = reason === 'disconnected' ? { state: 'disconnected' } : { state: 'unmeasured' };
    this.profile = null;
    this.forceStale = false;
  }

  /** On plugin unload: in-flight results are ignored, nothing more is read or logged. */
  dispose(): void {
    this.disposed = true;
    this.generation++;
  }

  private isStale(measuredAt: number): boolean {
    return this.forceStale || this.now() - measuredAt >= this.ttlMs;
  }

  private isCurrent(gen: number): boolean {
    return gen === this.generation && !this.disposed;
  }

  private async measure(gen: number): Promise<LiveValues> {
    const trigger: MeasureTrigger = this.forceStale ? 'after_backup' : 'settings_opened';
    const startedMs = this.now();
    let summary: StorageListingSummary;
    try {
      summary = await this.deps.probe.measure();
    } catch (err) {
      if (this.isCurrent(gen)) {
        // The last good value stays (PRD F1 Rule 3); retried at the next trigger.
        this.deps.logger.debug('storage_measure_failed', {
          trigger,
          code: err instanceof ArchivistError ? err.code : 'UNKNOWN',
          ms: this.now() - startedMs,
        });
      }
      return this.current();
    }
    if (!this.isCurrent(gen)) return this.current();

    this.usage = { state: 'measured', bytes: summary.total_bytes, measured_at: summary.measured_at };
    this.forceStale = false;
    this.deps.logger.debug('storage_measured', {
      trigger,
      ms: this.now() - startedMs,
      requests: summary.requests,
      bytes: summary.total_bytes,
      files: summary.file_count,
      skipped_entries: summary.skipped_entries,
      percent_of_cap: percentOfCap(summary.total_bytes, this.deps.getRetention()),
    });

    // Separate step: a missing or unreadable index never drops the usage just measured.
    const stats = await this.deps.loadVaultStats().catch(() => null);
    if (!this.isCurrent(gen)) return this.current();
    this.profile = historyProfile(summary, stats, this.now());
    this.logProfile(stats, this.profile);
    return this.current();
  }

  private logProfile(stats: VaultStats | null, profile: RetentionProfile | null): void {
    if (profile) {
      this.deps.logger.debug('retention_profile_computed', {
        vault_bytes: profile.vault_bytes,
        snapshots_per_day: profile.snapshots_per_day,
        churn_bytes_per_day: profile.churn_bytes_per_day,
        history_days: profile.history_days,
      });
    } else {
      this.deps.logger.debug('retention_profile_failed', { code: stats === null ? 'INDEX_MISSING' : 'NO_HISTORY' });
    }
  }
}
