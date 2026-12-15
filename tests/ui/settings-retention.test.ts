// T7.8 — Retention section: fields + warning banner + live estimate.
// Spec 007 T3.2 — storage-in-use row, banner on measured usage only, real
// retention estimate; every state renders the same static rows (ADR-6).

import { describe, expect, it, vi } from 'vitest';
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

const GB = 1024 * 1024 * 1024;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const FIVE_MINUTES_AGO = NOW - 5 * 60_000;
const DISCONNECTED: LiveValues = { usage: { state: 'disconnected' }, profile: null };

interface StubOpts {
  settings?: PluginSettings;
  /** Measured usage; omitted → `unmeasured` (unless `live` is given). */
  usedBytes?: number;
  /** Full live snapshot; overrides `usedBytes` / `profile`. */
  live?: LiveValues;
  /** Retention profile; omitted → a 1 MiB / 10 per day profile, `null` → none. */
  profile?: RetentionProfile | null;
  estimateResult?: RetentionEstimate;
}

const PROFILE: RetentionProfile = { vault_bytes: 1024 * 1024, snapshots_per_day: 10, churn_bytes_per_day: 0, full_manifest_bytes: 0, inc_manifest_bytes: 0, fixed_bytes: 0, history_days: 7 };

function liveOf(opts: StubOpts): LiveValues {
  if (opts.live) return opts.live;
  const profile = opts.profile === undefined ? PROFILE : opts.profile;
  if (opts.usedBytes === undefined) return { ...UNMEASURED, profile };
  return measuredLive(opts.usedBytes, profile, FIVE_MINUTES_AGO);
}

interface Harness {
  ctx: SettingsContext;
  updates: Array<Partial<PluginSettings>>;
  /** Settings each estimateRetention call received, in order. */
  estimatedWith: PluginSettings[];
  fetch: ReturnType<typeof vi.fn>;
  /** Replaces what getSettings() returns, as a persisted edit would. */
  setSettings: (s: PluginSettings) => void;
}

function makeCtx(opts: StubOpts = {}): Harness {
  let settings = opts.settings ?? DEFAULT_SETTINGS;
  const updates: Array<Partial<PluginSettings>> = [];
  const estimatedWith: PluginSettings[] = [];
  const live = staticLive(liveOf(opts));
  const fetch = vi.fn(live.live.fetch);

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
    liveValues: live.liveValues,
    live: { fetch, current: live.live.current },
    estimateRetention: (_profile, s) => {
      estimatedWith.push(s);
      return opts.estimateResult ?? { snapshots: 123, gb: 4.56 };
    },
    now: () => NOW,
    confirm: async () => true,
    manifestCache: { clear: async () => {} },
  };

  return { ctx, updates, estimatedWith, fetch, setSettings: (s) => (settings = s) };
}

function withRetention(patch: Partial<RetentionSettings>): PluginSettings {
  return { ...DEFAULT_SETTINGS, retention: { ...DEFAULT_SETTINGS.retention, ...patch } };
}

function render(harness: Harness): RecordingSectionHost {
  const host = new RecordingSectionHost();
  renderRetention(host, harness.ctx);
  return host;
}

function staticTexts(host: RecordingSectionHost): string[] {
  return host
    .fields()
    .filter((f) => f.kind === 'static')
    .map((f) => (f as { text: string }).text);
}

function banners(host: RecordingSectionHost): Array<{ code: string; message: string }> {
  return host.fields().filter((f) => f.kind === 'banner') as unknown as Array<{ code: string; message: string }>;
}

/** Row descriptor per field: the key for inputs, `static`/`banner` otherwise. */
function rowShape(host: RecordingSectionHost): string[] {
  return host.fieldEntries().map((e) => e.key ?? e.spec.kind);
}

// ---------------------------------------------------------------------------
// Field presence + defaults
// ---------------------------------------------------------------------------

describe('renderRetention — fields present', () => {
  it('registers heading then safety floor + 4 tier inputs + hard-limit + warn% + usage and estimate rows', () => {
    const host = render(makeCtx());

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
    const host = render(makeCtx());
    const bounds = (label: string): { min: number; max: number } => {
      const f = host.findField('number', label);
      return { min: f!.min!, max: f!.max! };
    };
    expect(bounds(S.SETTINGS_RETENTION_RECENT_HOURS)).toEqual({ min: 0, max: 168 });
    expect(bounds(S.SETTINGS_RETENTION_NEVER_PRUNE)).toEqual({ min: 0, max: 14 });
    expect(bounds(S.SETTINGS_RETENTION_DAILY_DAYS)).toEqual({ min: 0, max: 90 });
    expect(bounds(S.SETTINGS_RETENTION_MONTHLY_YEARS)).toEqual({ min: 0, max: 10 });
  });
});

// ---------------------------------------------------------------------------
// Storage-in-use row (PRD F1)
// ---------------------------------------------------------------------------

describe('renderRetention — storage in use row', () => {
  it('measured: shows size, cap, percent and age directly after the warn % input', () => {
    const settings = withRetention({ storage_hard_limit_gb: 200, storage_warn_at_percent: 80 });
    const host = render(makeCtx({ settings, usedBytes: 4.2 * GB }));

    const shape = rowShape(host);
    const warnAt = shape.indexOf('retention.storage_warn_at_percent');
    const usageRow = host.fieldEntries()[warnAt + 1].spec as { kind: string; text: string };
    expect(usageRow.kind).toBe('static');
    expect(usageRow.text).toBe('Storage in use: 4.2 GB of 200 GB (2 %), measured 5 minutes ago.');
  });

  it('measured with cap 0: omits the cap and percent', () => {
    const settings = withRetention({ storage_hard_limit_gb: 0 });
    const host = render(makeCtx({ settings, usedBytes: 4.2 * GB }));
    expect(staticTexts(host)[0]).toBe('Storage in use: 4.2 GB, measured 5 minutes ago.');
  });

  it('measured with warn % 0: still shows the cap and percent', () => {
    const settings = withRetention({ storage_hard_limit_gb: 200, storage_warn_at_percent: 0 });
    const host = render(makeCtx({ settings, usedBytes: 4.2 * GB }));
    expect(staticTexts(host)[0]).toBe('Storage in use: 4.2 GB of 200 GB (2 %), measured 5 minutes ago.');
  });

  it('measured just now: reads "measured just now"', () => {
    const live = measuredLive(512, null, NOW);
    const host = render(makeCtx({ settings: withRetention({ storage_hard_limit_gb: 0 }), live }));
    expect(staticTexts(host)[0]).toBe('Storage in use: 512 B, measured just now.');
  });

  it('disconnected: points at connecting Dropbox and shows no number', () => {
    const host = render(makeCtx({ live: DISCONNECTED }));
    const text = staticTexts(host)[0];
    expect(text).toBe('Storage in use: available after you connect Dropbox.');
    expect(text).not.toMatch(/\d/);
  });

  it('unmeasured: says not measured yet and shows no number', () => {
    const host = render(makeCtx());
    const text = staticTexts(host)[0];
    expect(text).toBe('Storage in use: not measured yet.');
    expect(text).not.toMatch(/\d/);
  });
});

// ---------------------------------------------------------------------------
// Storage warning banner (PRD F2)
// ---------------------------------------------------------------------------

describe('renderRetention — storage warning banner', () => {
  // 200 GB hard limit, 80 % warn → 160 GB threshold.
  const CAP_200_WARN_80 = withRetention({ storage_hard_limit_gb: 200, storage_warn_at_percent: 80 });

  it('shows a STORAGE banner with the rounded percentage when usage ≥ the threshold', () => {
    const host = render(makeCtx({ settings: CAP_200_WARN_80, usedBytes: 180 * GB }));
    const b = banners(host);
    expect(b).toHaveLength(1);
    expect(b[0].code).toBe('STORAGE');
    expect(b[0].message).toBe(S.STORAGE_LIMIT_WARN(90));
  });

  it('shows the banner at exactly the threshold', () => {
    const host = render(makeCtx({ settings: CAP_200_WARN_80, usedBytes: 160 * GB }));
    expect(banners(host)).toHaveLength(1);
  });

  it('no banner just below the threshold', () => {
    const host = render(makeCtx({ settings: CAP_200_WARN_80, usedBytes: 160 * GB - 1 }));
    expect(banners(host)).toHaveLength(0);
  });

  it.each([
    ['unmeasured', UNMEASURED],
    ['disconnected', DISCONNECTED],
  ])('no banner while usage is %s, whatever the threshold', (_state, live) => {
    const settings = withRetention({ storage_hard_limit_gb: 1, storage_warn_at_percent: 50 });
    const host = render(makeCtx({ settings, live }));
    expect(banners(host)).toHaveLength(0);
  });

  it('no banner when the cap is 0', () => {
    const host = render(makeCtx({ settings: withRetention({ storage_hard_limit_gb: 0 }), usedBytes: 10 }));
    expect(banners(host)).toHaveLength(0);
  });

  it('no banner when warn % is 0', () => {
    const settings = withRetention({ storage_hard_limit_gb: 1, storage_warn_at_percent: 0 });
    const host = render(makeCtx({ settings, usedBytes: 2 * GB }));
    expect(banners(host)).toHaveLength(0);
  });

  it('changing the cap or warn % flips the banner on the next render without a live.fetch call', () => {
    // 170 GB of 200: 85 %. Warn at 90 → none; warn at 80 → banner; cap 400 → none.
    const harness = makeCtx({ settings: withRetention({ storage_hard_limit_gb: 200, storage_warn_at_percent: 90 }), usedBytes: 170 * GB });
    expect(banners(render(harness))).toHaveLength(0);

    harness.setSettings(CAP_200_WARN_80);
    expect(banners(render(harness))).toHaveLength(1);

    harness.setSettings(withRetention({ storage_hard_limit_gb: 400, storage_warn_at_percent: 80 }));
    expect(banners(render(harness))).toHaveLength(0);

    expect(harness.fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Retention estimate row (PRD F3)
// ---------------------------------------------------------------------------

describe('renderRetention — estimate row', () => {
  it('renders the estimator result with the basis sentence, as the last row', () => {
    const harness = makeCtx({ estimateResult: { snapshots: 529, gb: 3.1 } });
    const host = render(harness);

    const last = host.fields().at(-1) as { kind: string; text: string };
    expect(last.kind).toBe('static');
    expect(last.text).toBe(
      "Estimate: about 529 snapshots kept, about 3.1 GB. Based on this vault's size and its backups over the last 7 days.",
    );
    expect(harness.estimatedWith).toEqual([DEFAULT_SETTINGS]);
  });

  it.each([
    [3, 'over the last 3 days.'],
    [2.6, 'over the last 3 days.'],
    [1, 'over the last day.'],
    [1.2, 'over the last day.'],
  ])('states a %s-day history window as "%s"', (historyDays, tail) => {
    const host = render(makeCtx({ profile: { ...PROFILE, history_days: historyDays } }));
    expect(staticTexts(host).at(-1)).toMatch(new RegExp(`${tail.replace('.', '\\.')}$`));
  });

  it('without a profile says there is not enough history and does not run the estimator', () => {
    const harness = makeCtx({ profile: null });
    const host = render(harness);
    expect(staticTexts(host).at(-1)).toBe('Estimate: not enough backup history yet.');
    expect(harness.estimatedWith).toHaveLength(0);
  });

  it('re-estimates from the edited retention and cadence settings without a live.fetch call', () => {
    const harness = makeCtx();
    render(harness);

    const dailyEdited = withRetention({ daily_days: 60 });
    harness.setSettings(dailyEdited);
    render(harness);

    const cadenceEdited: PluginSettings = {
      ...dailyEdited,
      schedule: { ...dailyEdited.schedule, full_cadence: 'monthly' },
    };
    harness.setSettings(cadenceEdited);
    render(harness);

    expect(harness.estimatedWith).toEqual([DEFAULT_SETTINGS, dailyEdited, cadenceEdited]);
    expect(harness.fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Static-row stability (spec 007 ADR-6) — static keys are positional
// ---------------------------------------------------------------------------

describe('renderRetention — static rows are the same in every state', () => {
  const overThreshold = withRetention({ storage_hard_limit_gb: 1, storage_warn_at_percent: 50 });
  const states: Array<[string, StubOpts]> = [
    ['disconnected', { live: DISCONNECTED }],
    ['unmeasured, no profile', { profile: null }],
    ['unmeasured, profile', {}],
    ['measured below threshold', { usedBytes: 1 }],
    ['measured over threshold', { settings: overThreshold, usedBytes: 2 * GB }],
    ['measured, cap 0', { settings: withRetention({ storage_hard_limit_gb: 0 }), usedBytes: GB }],
  ];

  it.each(states)('%s: usage row after warn %, estimate row last', (_name, opts) => {
    const shape = rowShape(render(makeCtx(opts))).filter((k) => k !== 'banner');
    expect(shape.slice(-3)).toEqual(['retention.storage_warn_at_percent', 'static', 'static']);
    expect(shape.filter((k) => k === 'static')).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// onChange wiring
// ---------------------------------------------------------------------------

describe('renderRetention — onChange wiring', () => {
  it('changing a tier persists only the retention sub-field', () => {
    const harness = makeCtx();
    const host = render(harness);

    host.findField('number', S.SETTINGS_RETENTION_DAILY_DAYS)!.onChange(45);
    expect(harness.updates).toHaveLength(1);
    const patch = harness.updates[0].retention as Partial<RetentionSettings>;
    expect(patch.daily_days).toBe(45);
    // Other retention fields round-tripped from current settings, unchanged.
    expect(patch.monthly_years).toBe(DEFAULT_SETTINGS.retention.monthly_years);
  });
});

// ---------------------------------------------------------------------------
// Control keys (spec 002 T2.1) — dotted PluginSettings paths
// ---------------------------------------------------------------------------

describe('renderRetention — control keys', () => {
  it('every number input carries its dotted settings key, in order', () => {
    const host = render(makeCtx());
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
    const host = render(makeCtx());
    const keys = host.fieldEntries().filter((e) => e.spec.kind === 'number').map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
