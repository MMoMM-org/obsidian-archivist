// T7.8 — Retention section: fields + warning banner + live estimate.

import { describe, expect, it } from 'vitest';
import { renderRetention } from '../../src/ui/settings/sections/Retention';
import { RecordingSectionHost } from '../fixtures/recording-section-host';
import type { LiveValues, SettingsContext, RetentionEstimate, RetentionProfile } from '../../src/ui/settings/context';
import {
  DEFAULT_SETTINGS,
  type PluginSettings,
  type RetentionSettings,
} from '../../src/model/Settings';
import { S } from '../../src/ui/strings';
import { measuredLive, staticLive, UNMEASURED } from '../fixtures/settings-live';

interface StubOpts {
  settings?: PluginSettings;
  /** Measured usage; omitted → `unmeasured`. */
  usedBytes?: number;
  /** Retention profile; omitted → a 1 MiB / 10 per day profile, `null` → none. */
  profile?: RetentionProfile | null;
  estimateResult?: RetentionEstimate;
}

const PROFILE: RetentionProfile = { vault_bytes: 1024 * 1024, snapshots_per_day: 10, churn_bytes_per_day: 0, full_manifest_bytes: 0, inc_manifest_bytes: 0, fixed_bytes: 0, history_days: 7 };

function liveOf(opts: StubOpts): LiveValues {
  const profile = opts.profile === undefined ? PROFILE : opts.profile;
  if (opts.usedBytes === undefined) return { ...UNMEASURED, profile };
  return measuredLive(opts.usedBytes, profile);
}

function makeCtx(opts: StubOpts = {}): {
  ctx: SettingsContext;
  updates: Array<Partial<PluginSettings>>;
  estimateCalls: number;
} {
  const settings = opts.settings ?? DEFAULT_SETTINGS;
  const updates: Array<Partial<PluginSettings>> = [];
  let estimateCalls = 0;

  const ctx: SettingsContext = {
    getSettings: () => settings,
    updateSettings: async (patch) => {
      updates.push(patch);
    },
    deviceDesignated: true,
    dropboxAccountEmail: null,
    device: {
      isDesignated: async () => true,
      takeOwnership: async () => {},
      releaseOwnership: async () => {},
    },
    dropbox: {
      getAccountEmail: async () => null,
      disconnect: async () => {},
    },
    oauth: {
      isConnected: async () => false,
      beginAuth: async () => {},
    },
    ...staticLive(liveOf(opts)),
    estimateRetention: () => {
      estimateCalls += 1;
      return opts.estimateResult ?? { snapshots: 123, gb: 4.56 };
    },
    confirm: async () => true,
    manifestCache: { clear: async () => {} },
  };

  return {
    ctx,
    updates,
    get estimateCalls() {
      return estimateCalls;
    },
  } as { ctx: SettingsContext; updates: Array<Partial<PluginSettings>>; estimateCalls: number };
}

// ---------------------------------------------------------------------------
// Field presence + defaults
// ---------------------------------------------------------------------------

describe('renderRetention — fields present', () => {
  it('registers heading then safety floor + 4 tier inputs + hard-limit + warn% + estimate row', () => {
    const host = new RecordingSectionHost();
    renderRetention(host, makeCtx().ctx);

    expect(host.headings()).toEqual([S.SETTINGS_SECTION_RETENTION]);

    const numberLabels = host
      .fields()
      .filter((f) => f.kind === 'number')
      .map((f) => (f as { label: string }).label);
    expect(numberLabels).toEqual([
      S.SETTINGS_RETENTION_ALWAYS_KEEP_N,
      S.SETTINGS_RETENTION_RECENT_HOURS,
      S.SETTINGS_RETENTION_NEVER_PRUNE,
      S.SETTINGS_RETENTION_DAILY_DAYS,
      S.SETTINGS_RETENTION_MONTHLY_YEARS,
      S.SETTINGS_STORAGE_HARD_LIMIT,
      S.SETTINGS_STORAGE_WARN_AT,
    ]);
  });

  it('tier bounds match the plan: recent_hours 0–168, never-prune 0–14, daily 0–90, monthly 0–10', () => {
    const host = new RecordingSectionHost();
    renderRetention(host, makeCtx().ctx);
    const bounds = (label: string): { min: number; max: number } => {
      const f = host.findField('number', label);
      return { min: f!.min!, max: f!.max! };
    };
    expect(bounds(S.SETTINGS_RETENTION_RECENT_HOURS)).toEqual({ min: 0, max: 168 });
    expect(bounds(S.SETTINGS_RETENTION_NEVER_PRUNE)).toEqual({ min: 0, max: 14 });
    expect(bounds(S.SETTINGS_RETENTION_DAILY_DAYS)).toEqual({ min: 0, max: 90 });
    expect(bounds(S.SETTINGS_RETENTION_MONTHLY_YEARS)).toEqual({ min: 0, max: 10 });
  });

  it('renders a live-estimate row after the inputs', () => {
    const host = new RecordingSectionHost();
    const harness = makeCtx({ estimateResult: { snapshots: 42, gb: 1.25 } });
    renderRetention(host, harness.ctx);

    const staticFields = host
      .fields()
      .filter((f) => f.kind === 'static')
      .map((f) => (f as { text: string }).text);
    expect(staticFields).toHaveLength(1);
    expect(staticFields[0]).toContain('42');
    expect(staticFields[0]).toContain('1.25');
    expect(harness.estimateCalls).toBe(1);
  });

  it('keeps the estimate row without a profile and does not run the estimator', () => {
    const host = new RecordingSectionHost();
    const harness = makeCtx({ profile: null });
    renderRetention(host, harness.ctx);

    const staticFields = host.fields().filter((f) => f.kind === 'static');
    expect(staticFields).toHaveLength(1);
    expect((staticFields[0] as { text: string }).text).toBe('Estimate: not enough backup history yet.');
    expect(harness.estimateCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// onChange wiring
// ---------------------------------------------------------------------------

describe('renderRetention — onChange wiring', () => {
  it('changing a tier persists only the retention sub-field', () => {
    const host = new RecordingSectionHost();
    const harness = makeCtx();
    renderRetention(host, harness.ctx);

    host.findField('number', S.SETTINGS_RETENTION_DAILY_DAYS)!.onChange(45);
    expect(harness.updates).toHaveLength(1);
    const patch = harness.updates[0].retention as Partial<RetentionSettings>;
    expect(patch.daily_days).toBe(45);
    // Other retention fields round-tripped from current settings, unchanged.
    expect(patch.monthly_years).toBe(DEFAULT_SETTINGS.retention.monthly_years);
  });
});

// ---------------------------------------------------------------------------
// Storage warning banner
// ---------------------------------------------------------------------------

describe('renderRetention — storage warning banner', () => {
  it('prepends a STORAGE banner when used bytes ≥ warn_pct × hard_limit', () => {
    const host = new RecordingSectionHost();
    // 200 GB hard limit, 80% warn → 160 GB. Set used = 180 GB.
    const settings = {
      ...DEFAULT_SETTINGS,
      retention: { ...DEFAULT_SETTINGS.retention, storage_hard_limit_gb: 200, storage_warn_at_percent: 80 },
    };
    const usedBytes = 180 * 1024 * 1024 * 1024;
    renderRetention(host, makeCtx({ settings, usedBytes }).ctx);

    const banners = host.fields().filter((f) => f.kind === 'banner');
    expect(banners).toHaveLength(1);
    expect((banners[0] as { code: string }).code).toBe('STORAGE');
  });

  it('no banner when usage is below the warn threshold', () => {
    const host = new RecordingSectionHost();
    const usedBytes = 50 * 1024 * 1024 * 1024; // 50 GB of 200 limit × 80% = 160 GB threshold
    renderRetention(host, makeCtx({ usedBytes }).ctx);
    const banners = host.fields().filter((f) => f.kind === 'banner');
    expect(banners).toHaveLength(0);
  });

  it('no banner while usage is not measured, whatever the threshold', () => {
    const host = new RecordingSectionHost();
    const settings = {
      ...DEFAULT_SETTINGS,
      retention: { ...DEFAULT_SETTINGS.retention, storage_hard_limit_gb: 1, storage_warn_at_percent: 50 },
    };
    renderRetention(host, makeCtx({ settings }).ctx);
    expect(host.fields().filter((f) => f.kind === 'banner')).toHaveLength(0);
  });

  it('no banner when hard_limit_gb is 0 (avoids always-true threshold)', () => {
    const host = new RecordingSectionHost();
    const settings = {
      ...DEFAULT_SETTINGS,
      retention: { ...DEFAULT_SETTINGS.retention, storage_hard_limit_gb: 0 },
    };
    renderRetention(host, makeCtx({ settings, usedBytes: 10 }).ctx);
    const banners = host.fields().filter((f) => f.kind === 'banner');
    expect(banners).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Control keys (spec 002 T2.1) — dotted PluginSettings paths
// ---------------------------------------------------------------------------

describe('renderRetention — control keys', () => {
  it('every number input carries its dotted settings key, in order', () => {
    const host = new RecordingSectionHost();
    renderRetention(host, makeCtx().ctx);
    const keys = host
      .fieldEntries()
      .filter((e) => e.spec.kind === 'number')
      .map((e) => e.key);
    expect(keys).toEqual([
      'retention.always_keep_n',
      'retention.recent_hours',
      'retention.never_prune_window_days',
      'retention.daily_days',
      'retention.monthly_years',
      'retention.storage_hard_limit_gb',
      'retention.storage_warn_at_percent',
    ]);
  });

  it('keys are unique within the section', () => {
    const host = new RecordingSectionHost();
    renderRetention(host, makeCtx().ctx);
    const keys = host.fieldEntries().filter((e) => e.spec.kind === 'number').map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
