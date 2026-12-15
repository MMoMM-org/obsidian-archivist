// SettingsLiveValues — session state behind the settings storage rows (spec 007, #187).
//
// Fake probe (deferred results, call counter), fake clock and a recording
// logger drive every freshness and discard rule of PRD Feature 1 (Business
// Rules 2–5) and the measurement log events of PRD F5.
//
// References: SDD 007 Implementation Examples (Usage state transitions),
// Error Handling, System-Wide Patterns (Logging); plan phase-2 T2.1.

import { describe, expect, it, vi } from 'vitest';
import { FAILURE_BACKOFF_MS, SettingsLiveValues } from '../../src/services/SettingsLiveValues';
import type { StorageListingSummary } from '../../src/services/StorageProbe';
import type { VaultStats } from '../../src/services/retention/historyProfile';
import type { Logger, LogPayload } from '../../src/infra/Logger';
import { AuthError, RateLimitError } from '../../src/model/Errors';
import { DEFAULT_SETTINGS } from '../../src/model/Settings';
import type { RetentionSettings } from '../../src/model/Settings';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const GIB = 1024 * 1024 * 1024;
const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.parse('2026-12-15T12:00:00Z');

class FakeClock {
  t = START;
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

interface Pending {
  resolve(s: StorageListingSummary): void;
  reject(e: unknown): void;
}

/** Probe whose measure() calls stay pending until resolved, unless auto mode is on. */
class FakeProbe {
  calls = 0;
  pending: Pending[] = [];
  auto: (() => StorageListingSummary) | null = null;
  private failures: unknown[] = [];

  measure = (): Promise<StorageListingSummary> => {
    this.calls++;
    const failure = this.failures.shift();
    if (failure !== undefined) return Promise.reject(failure);
    if (this.auto) return Promise.resolve(this.auto());
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
  };

  failNext(err: unknown): void {
    this.failures.push(err);
  }

  resolveAll(summary: StorageListingSummary): void {
    for (const p of this.pending.splice(0)) p.resolve(summary);
  }

  resolveNext(summary: StorageListingSummary): void {
    this.pending.shift()?.resolve(summary);
  }

  rejectNext(err: unknown): void {
    this.pending.shift()?.reject(err);
  }
}

class RecordingLogger implements Logger {
  entries: { level: string; message: string; payload?: LogPayload }[] = [];
  info = (message: string, payload?: LogPayload): void => void this.entries.push({ level: 'info', message, payload });
  warn = (message: string, payload?: LogPayload): void => void this.entries.push({ level: 'warn', message, payload });
  error = (message: string, payload?: LogPayload): void => void this.entries.push({ level: 'error', message, payload });
  debug = (message: string, payload?: LogPayload): void => void this.entries.push({ level: 'debug', message, payload });

  named(message: string): { level: string; message: string; payload?: LogPayload }[] {
    return this.entries.filter((e) => e.message === message);
  }

  lastDebug(message: string): LogPayload | undefined {
    return this.entries.filter((e) => e.level === 'debug' && e.message === message).at(-1)?.payload;
  }
}

/** A summary with three days of history: enough for a profile. */
function summaryOf(bytes: number, measuredAt: number): StorageListingSummary {
  return {
    total_bytes: bytes,
    file_count: 120,
    requests: 2,
    duration_ms: 1234,
    measured_at: measuredAt,
    skipped_entries: 1,
    root_bytes: 2048,
    snapshots: [
      { id: 'a', type: 'full', created_ms: measuredAt - 3 * DAY, manifest_bytes: 20_000, committed_ms: measuredAt - 3 * DAY },
      { id: 'b', type: 'inc', created_ms: measuredAt - 2 * DAY, manifest_bytes: 3_000, committed_ms: measuredAt - 2 * DAY },
      { id: 'c', type: 'inc', created_ms: measuredAt - DAY, manifest_bytes: 5_000, committed_ms: measuredAt - DAY },
    ],
    blob_uploads: [{ bytes: 6_000, uploaded_ms: measuredAt - DAY }],
  };
}

const STATS: VaultStats = { vault_bytes: 500_000_000, file_count: 120 };

function makeLive(
  opts: {
    connected?: boolean;
    loadVaultStats?: () => Promise<VaultStats | null>;
    retention?: RetentionSettings;
    getRetention?: () => RetentionSettings;
  } = {},
) {
  const clock = new FakeClock();
  const probe = new FakeProbe();
  const logger = new RecordingLogger();
  const loadVaultStats = vi.fn(opts.loadVaultStats ?? (async () => STATS));
  const live = new SettingsLiveValues({
    probe,
    loadVaultStats,
    getRetention: opts.getRetention ?? (() => opts.retention ?? DEFAULT_SETTINGS.retention),
    connected: opts.connected ?? true,
    logger,
    now: clock.now,
  });
  /** Auto-resolve probe calls with `bytes`, measured at the current clock time. */
  const autoMeasure = (bytes: number): void => {
    probe.auto = () => summaryOf(bytes, clock.now());
  };
  return { live, clock, probe, logger, loadVaultStats, autoMeasure };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SettingsLiveValues — initial state', () => {
  it('starts unmeasured when connected and disconnected otherwise, without I/O', () => {
    const connected = makeLive({ connected: true });
    expect(connected.live.current()).toEqual({ usage: { state: 'unmeasured' }, profile: null });
    const disconnected = makeLive({ connected: false });
    expect(disconnected.live.current()).toEqual({ usage: { state: 'disconnected' }, profile: null });
    for (const env of [connected, disconnected]) {
      expect(env.probe.calls).toBe(0);
      expect(env.loadVaultStats).not.toHaveBeenCalled();
      expect(env.logger.entries).toEqual([]);
    }
  });

  it('makes no probe call when refreshed while disconnected', async () => {
    const { live, probe, logger } = makeLive({ connected: false });
    const v = await live.refresh();
    expect(v.usage).toEqual({ state: 'disconnected' });
    expect(probe.calls).toBe(0);
    expect(logger.entries).toEqual([]);
  });
});

describe('SettingsLiveValues — measuring and reuse', () => {
  it('measures on the first refresh and records bytes, measured_at and the profile', async () => {
    const { live, clock, logger, autoMeasure } = makeLive();
    autoMeasure(4.2 * GIB);
    const v = await live.refresh();
    expect(v.usage).toEqual({ state: 'measured', bytes: 4.2 * GIB, measured_at: clock.now() });
    expect(v.profile).not.toBeNull();
    expect(v.profile?.vault_bytes).toBe(STATS.vault_bytes);
    expect(live.current()).toEqual(v);
    expect(logger.lastDebug('storage_measured')).toMatchObject({ trigger: 'settings_opened' });
  });

  it('reuses a value for 15 minutes and measures again afterwards', async () => {
    const { live, clock, probe, logger, autoMeasure } = makeLive();
    autoMeasure(1 * GIB);
    await live.refresh();
    clock.advance(15 * MINUTE - 1);
    await live.refresh();
    expect(probe.calls).toBe(1);
    expect(logger.named('storage_measured')).toHaveLength(1);
    clock.advance(1);
    await live.refresh();
    expect(probe.calls).toBe(2);
    expect(logger.lastDebug('storage_measured')).toMatchObject({ trigger: 'settings_opened' });
  });

  it('shares one probe call between concurrent refreshes', async () => {
    const { live, clock, probe } = makeLive();
    const a = live.refresh();
    const b = live.refresh();
    const c = live.refresh();
    expect(probe.calls).toBe(1);
    probe.resolveAll(summaryOf(2 * GIB, clock.now()));
    const results = await Promise.all([a, b, c]);
    for (const r of results) expect(r.usage).toMatchObject({ state: 'measured', bytes: 2 * GIB });
    expect(probe.calls).toBe(1);
  });

  it('keeps the value after a backup and re-measures on the next refresh with trigger after_backup', async () => {
    const { live, probe, logger, autoMeasure } = makeLive();
    autoMeasure(4.2 * GIB);
    await live.refresh();
    await live.refresh();
    expect(probe.calls).toBe(1);
    live.invalidate('backup_succeeded');
    expect(live.current().usage).toMatchObject({ state: 'measured', bytes: 4.2 * GIB });
    expect(live.current().profile).not.toBeNull();
    autoMeasure(4.3 * GIB);
    const v = await live.refresh();
    expect(probe.calls).toBe(2);
    expect(v.usage).toMatchObject({ bytes: 4.3 * GIB });
    expect(logger.lastDebug('storage_measured')).toMatchObject({ trigger: 'after_backup' });
    // The forced staleness is cleared by that measurement.
    await live.refresh();
    expect(probe.calls).toBe(2);
  });

  it('starts a new measurement when a backup commits during one and keeps the second result', async () => {
    const { live, clock, probe, logger } = makeLive();
    const first = live.refresh();
    live.invalidate('backup_succeeded');
    const second = live.refresh();
    expect(probe.calls).toBe(2);
    probe.resolveNext(summaryOf(4.1 * GIB, clock.now()));
    await first;
    expect(live.current().usage).toEqual({ state: 'unmeasured' });
    probe.resolveNext(summaryOf(4.2 * GIB, clock.now()));
    const v = await second;
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 4.2 * GIB });
    expect((await first).usage).toMatchObject({ state: 'unmeasured' });
    expect(logger.named('storage_measured')).toHaveLength(1);
    expect(logger.lastDebug('storage_measured')).toMatchObject({ trigger: 'after_backup', bytes: 4.2 * GIB });
  });
});

describe('SettingsLiveValues — failures', () => {
  it('keeps the last good value and its age when a later measurement fails', async () => {
    const { live, clock, probe, autoMeasure } = makeLive();
    autoMeasure(4.2 * GIB);
    const good = await live.refresh();
    clock.advance(16 * MINUTE);
    probe.failNext(new RateLimitError('RATE_LIMITED', 'slow down', 30));
    const v = await live.refresh();
    expect(probe.calls).toBe(2);
    expect(v).toEqual(good);
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 4.2 * GIB, measured_at: START });
  });

  it('stays unmeasured when the first measurement fails, and never rejects', async () => {
    const { live, clock, probe, logger } = makeLive();
    probe.failNext(new Error('boom'));
    await expect(live.refresh()).resolves.toEqual({ usage: { state: 'unmeasured' }, profile: null });
    expect(logger.lastDebug('storage_measure_failed')).toMatchObject({ trigger: 'settings_opened', code: 'UNKNOWN' });
    // Retried at the next trigger once the failure backoff has passed.
    clock.advance(FAILURE_BACKOFF_MS);
    probe.failNext(new AuthError('TOKEN_REVOKED', 'revoked', false));
    await live.refresh();
    expect(probe.calls).toBe(2);
    expect(logger.lastDebug('storage_measure_failed')).toMatchObject({ code: 'TOKEN_REVOKED' });
  });
});

describe('SettingsLiveValues — failure backoff', () => {
  it('does not probe again right after a failed measurement', async () => {
    const { live, clock, probe } = makeLive();
    probe.failNext(new Error('boom'));
    await live.refresh();
    clock.advance(FAILURE_BACKOFF_MS - 1);
    await expect(live.refresh()).resolves.toEqual({ usage: { state: 'unmeasured' }, profile: null });
    expect(probe.calls).toBe(1);
  });

  it('probes again once the backoff has passed', async () => {
    const { live, clock, probe, autoMeasure } = makeLive();
    probe.failNext(new Error('boom'));
    await live.refresh();
    clock.advance(FAILURE_BACKOFF_MS);
    autoMeasure(1 * GIB);
    const v = await live.refresh();
    expect(probe.calls).toBe(2);
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 1 * GIB });
  });

  it('keeps returning the old measured value without probing during the backoff', async () => {
    const { live, clock, probe, autoMeasure } = makeLive();
    autoMeasure(4.2 * GIB);
    const good = await live.refresh();
    clock.advance(16 * MINUTE);
    probe.failNext(new Error('boom'));
    await live.refresh();
    expect(probe.calls).toBe(2);
    clock.advance(FAILURE_BACKOFF_MS - 1);
    const v = await live.refresh();
    expect(probe.calls).toBe(2);
    expect(v).toEqual(good);
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 4.2 * GIB, measured_at: START });
  });

  it.each(['backup_succeeded', 'connected'] as const)('invalidate(%s) clears the backoff', async (reason) => {
    const { live, probe, autoMeasure } = makeLive();
    probe.failNext(new Error('boom'));
    await live.refresh();
    live.invalidate(reason);
    autoMeasure(1 * GIB);
    await live.refresh();
    expect(probe.calls).toBe(2);
  });
});

describe('SettingsLiveValues — never rejects after the probe', () => {
  it('resolves with the measured usage when getRetention throws', async () => {
    const { live, logger, autoMeasure } = makeLive({
      getRetention: () => {
        throw new Error('/My-Vault/settings broken');
      },
    });
    autoMeasure(1 * GIB);
    const v = await live.refresh();
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 1 * GIB });
    expect(v.profile).toBeNull();
    expect(live.current()).toEqual(v);
    expect(logger.lastDebug('settings_live_values_failed')).toEqual({ code: 'UNKNOWN' });
  });

  it('resolves with the measured usage when the logger itself throws', async () => {
    const { live, logger, autoMeasure } = makeLive();
    logger.debug = () => {
      throw new Error('logger broken');
    };
    autoMeasure(1 * GIB);
    const v = await live.refresh();
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 1 * GIB });
    expect(v.profile).toBeNull();
    expect(live.current()).toEqual(v);
  });

  it.each(['invalidate', 'dispose'] as const)(
    'leaves the new generation untouched when getRetention throws after %s',
    async (action) => {
      const env = makeLive({
        getRetention: () => {
          // The generation moves on while the measurement is still in flight.
          if (action === 'invalidate') env.live.invalidate('connected');
          else env.live.dispose();
          throw new Error('settings broken');
        },
      });
      const { live, probe, logger, autoMeasure } = env;
      autoMeasure(1 * GIB);
      const v = await live.refresh();
      // dispose() freezes the state as it was (usage already recorded); invalidate resets it.
      const usage = action === 'invalidate' ? { state: 'unmeasured' } : { state: 'measured', bytes: 1 * GIB };
      expect(v.usage).toMatchObject(usage);
      expect(v.profile).toBeNull();
      expect(live.current()).toEqual(v);
      expect(logger.entries).toEqual([]);
      if (action === 'invalidate') {
        // No backoff was recorded for the stale flight: the next refresh probes at once.
        await live.refresh();
        expect(probe.calls).toBe(2);
      }
    },
  );
});

describe('SettingsLiveValues — connection changes', () => {
  it.each(['disconnected', 'connected'] as const)(
    'invalidate(%s) resets usage and profile and discards a measurement finishing afterwards',
    async (reason) => {
      const { live, clock, probe, logger, loadVaultStats, autoMeasure } = makeLive();
      autoMeasure(1 * GIB);
      await live.refresh();
      expect(live.current().profile).not.toBeNull();

      clock.advance(16 * MINUTE);
      probe.auto = null;
      const pending = live.refresh();
      live.invalidate(reason);
      const expected = reason === 'disconnected' ? { state: 'disconnected' } : { state: 'unmeasured' };
      expect(live.current()).toEqual({ usage: expected, profile: null });

      probe.resolveNext(summaryOf(9 * GIB, clock.now()));
      expect((await pending).usage).toEqual(expected);
      expect(live.current()).toEqual({ usage: expected, profile: null });
      expect(logger.named('storage_measured')).toHaveLength(1);
      expect(loadVaultStats).toHaveBeenCalledTimes(1);
    },
  );

  it('discards a measurement whose index load finishes after a disconnect', async () => {
    let releaseStats: (s: VaultStats | null) => void = () => undefined;
    const { live, clock, probe, logger } = makeLive({
      loadVaultStats: () => new Promise((resolve) => (releaseStats = resolve)),
    });
    const pending = live.refresh();
    probe.resolveNext(summaryOf(1 * GIB, clock.now()));
    await vi.waitFor(() => expect(live.current().usage.state).toBe('measured'));
    live.invalidate('disconnected');
    releaseStats(STATS);
    expect((await pending)).toEqual({ usage: { state: 'disconnected' }, profile: null });
    expect(logger.named('retention_profile_computed')).toHaveLength(0);
  });

  it('measures again after reconnecting even when the old value was fresh', async () => {
    const { live, probe, autoMeasure } = makeLive();
    autoMeasure(1 * GIB);
    await live.refresh();
    live.invalidate('connected');
    const v = await live.refresh();
    expect(probe.calls).toBe(2);
    expect(v.usage.state).toBe('measured');
  });
});

describe('SettingsLiveValues — retention profile', () => {
  it.each([
    ['resolves null', async () => null],
    ['rejects', async () => Promise.reject(new Error('unreadable'))],
  ])('records the usage with profile null when loadVaultStats %s', async (_label, loadVaultStats) => {
    const { live, logger, autoMeasure } = makeLive({ loadVaultStats });
    autoMeasure(1 * GIB);
    const v = await live.refresh();
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 1 * GIB });
    expect(v.profile).toBeNull();
    expect(logger.lastDebug('retention_profile_failed')).toEqual({ code: 'INDEX_MISSING' });
    expect(logger.named('retention_profile_computed')).toHaveLength(0);
  });

  it('logs NO_HISTORY when the index exists but the history is too short', async () => {
    const { live, clock, probe, logger } = makeLive();
    probe.auto = () => ({ ...summaryOf(1 * GIB, clock.now()), snapshots: [], blob_uploads: [] });
    const v = await live.refresh();
    expect(v.profile).toBeNull();
    expect(logger.lastDebug('retention_profile_failed')).toEqual({ code: 'NO_HISTORY' });
  });
});

describe('SettingsLiveValues — dispose', () => {
  it('ignores a probe result that finishes after dispose: no index load, no log, state unchanged', async () => {
    const { live, clock, probe, logger, loadVaultStats } = makeLive();
    const pending = live.refresh();
    live.dispose();
    probe.resolveNext(summaryOf(1 * GIB, clock.now()));
    expect((await pending).usage).toEqual({ state: 'unmeasured' });
    expect(loadVaultStats).not.toHaveBeenCalled();
    expect(logger.entries).toEqual([]);
    expect(live.current()).toEqual({ usage: { state: 'unmeasured' }, profile: null });
  });

  it('logs nothing for a failure that finishes after dispose and makes no call afterwards', async () => {
    const { live, probe, logger } = makeLive();
    const pending = live.refresh();
    live.dispose();
    probe.rejectNext(new Error('late'));
    await pending;
    await live.refresh();
    expect(probe.calls).toBe(1);
    expect(logger.entries).toEqual([]);
  });
});

describe('SettingsLiveValues — logs', () => {
  it('logs storage_measured and retention_profile_computed with the SDD fields at debug level', async () => {
    const retention: RetentionSettings = { ...DEFAULT_SETTINGS.retention, storage_hard_limit_gb: 10, storage_warn_at_percent: 80 };
    const { live, clock, probe, logger } = makeLive({ retention });
    const pending = live.refresh();
    clock.advance(250);
    probe.resolveNext(summaryOf(5 * GIB, clock.now()));
    await pending;

    const measured = logger.named('storage_measured');
    expect(measured).toHaveLength(1);
    expect(measured[0].level).toBe('debug');
    expect(measured[0].payload).toEqual({
      trigger: 'settings_opened',
      ms: 250,
      requests: 2,
      bytes: 5 * GIB,
      files: 120,
      skipped_entries: 1,
      percent_of_cap: 50,
    });

    const profile = logger.named('retention_profile_computed');
    expect(profile).toHaveLength(1);
    expect(profile[0].level).toBe('debug');
    expect(Object.keys(profile[0].payload ?? {}).sort()).toEqual(
      ['churn_bytes_per_day', 'history_days', 'snapshots_per_day', 'vault_bytes'].sort(),
    );
    expect(profile[0].payload).toMatchObject({ vault_bytes: STATS.vault_bytes, history_days: 3 });
  });

  it('logs percent_of_cap null when the cap is 0', async () => {
    const retention: RetentionSettings = { ...DEFAULT_SETTINGS.retention, storage_hard_limit_gb: 0 };
    const { live, logger, autoMeasure } = makeLive({ retention });
    autoMeasure(1 * GIB);
    await live.refresh();
    expect(logger.lastDebug('storage_measured')).toMatchObject({ percent_of_cap: null });
  });

  it('logs storage_measure_failed {trigger, code, ms} at debug level', async () => {
    const { live, clock, probe, logger } = makeLive();
    const pending = live.refresh();
    clock.advance(400);
    probe.rejectNext(new RateLimitError('RATE_LIMITED', 'slow down', 30));
    await pending;
    const failed = logger.named('storage_measure_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].level).toBe('debug');
    expect(failed[0].payload).toEqual({ trigger: 'settings_opened', code: 'RATE_LIMITED', ms: 400 });
  });

  it('logs no measurement event for a reused value', async () => {
    const { live, logger, autoMeasure } = makeLive();
    autoMeasure(1 * GIB);
    await live.refresh();
    const before = logger.entries.length;
    await live.refresh();
    live.current();
    expect(logger.entries.length).toBe(before);
  });

  it('puts no path or string other than trigger and code into any log field', async () => {
    const { live, clock, probe, logger, autoMeasure } = makeLive();
    autoMeasure(1 * GIB);
    await live.refresh();
    clock.advance(16 * MINUTE);
    probe.failNext(new Error('/My-Vault/secret/note.md not found'));
    await live.refresh();
    for (const e of logger.entries) {
      for (const [key, value] of Object.entries(e.payload ?? {})) {
        if (typeof value === 'string') {
          expect(['trigger', 'code']).toContain(key);
          expect(value).not.toContain('/');
        } else {
          expect(value === null || typeof value === 'number').toBe(true);
        }
      }
    }
  });
});
