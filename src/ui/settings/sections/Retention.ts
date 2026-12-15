// Retention section (T7.8 — PRD F2 / S3 / SDD storage_warn; spec 007).
//
// Safety floor, four tier inputs, storage cap and warn %, then two read-only
// rows fed by the session's live values (ctx.liveValues, spec 007):
//   - storage in use, directly after the warn % input: disconnected / not
//     measured yet / measured size with cap, percent and age;
//   - the retention estimate, last: estimateRetention(profile, settings), or
//     "not enough backup history yet" without a profile.
// Both rows render in every state: static row keys are positional
// (`static:<group>:<n>`), so their number and order must not depend on state.
//
// Storage warning: a section banner when the *measured* usage reaches warn %
// of the cap (percentOfCap; none for cap 0 or warn % 0). Unknown usage never
// warns. Everything here is synchronous and reads the stored snapshot, so a
// cap, warn %, tier or cadence edit re-evaluates on the next render without a
// request.
// Clicking "storage" from a top-tab banner also drops the user here.

import type { SectionHost } from '../SectionHost';
import type { SettingsContext, UsageReading } from '../context';
import { S } from '../../strings';
import type { PluginSettings, RetentionSettings } from '../../../model/Settings';
import { percentOfCap } from '../../../services/StorageProbe';
import { formatAge, formatBytes } from '../../../util/format';

const GB = 1024 * 1024 * 1024;

export function renderRetention(host: SectionHost, ctx: SettingsContext): void {
  host.heading(S.SETTINGS_SECTION_RETENTION);

  // Render-time snapshot: initial `value`s, the banner and the live rows. onChange
  // handlers read ctx.getSettings() fresh — updateSettings replaces the whole
  // group, so merging into this snapshot would revert earlier edits (#110).
  const settings = ctx.getSettings();
  const r = settings.retention;

  // ---- Storage warning banner (section-level) -----------------------------
  const warnPct = storageWarnPercent(ctx.liveValues.usage, r);
  if (warnPct !== null) {
    host.field({
      kind: 'banner',
      code: 'STORAGE',
      message: S.STORAGE_LIMIT_WARN(warnPct),
      severity: 'warn',
    });
  }

  // ---- Safety floor: always keep N most-recent ---------------------------
  // Comes BEFORE the tier inputs so users see the floor in context with the
  // tiers it overrides. Aggressive tier settings (e.g. daily_days=1 with no
  // new snapshot on a quiet day) can otherwise prune every backup; this
  // floor prevents that.
  host.field({
    kind: 'number',
    key: 'retention.always_keep_n',
    label: S.SETTINGS_RETENTION_ALWAYS_KEEP_N,
    description: S.SETTINGS_RETENTION_ALWAYS_KEEP_N_DESC,
    value: r.always_keep_n,
    min: 0,
    max: 100,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { always_keep_n: v }) });
    },
  });

  // ---- Tier inputs --------------------------------------------------------
  host.field({
    kind: 'number',
    key: 'retention.recent_hours',
    label: S.SETTINGS_RETENTION_RECENT_HOURS,
    description: 'Keep every snapshot captured in the last N hours (0–168).',
    value: r.recent_hours,
    min: 0,
    max: 168,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { recent_hours: v }) });
    },
  });

  host.field({
    kind: 'number',
    key: 'retention.never_prune_window_days',
    label: S.SETTINGS_RETENTION_NEVER_PRUNE,
    description: 'Keep every snapshot in this window (0–14 days).',
    value: r.never_prune_window_days,
    min: 0,
    max: 14,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { never_prune_window_days: v }) });
    },
  });

  host.field({
    kind: 'number',
    key: 'retention.daily_days',
    label: S.SETTINGS_RETENTION_DAILY_DAYS,
    description: 'After the never-prune window, keep one snapshot per day (0–90).',
    aliases: S.ALIASES_RETENTION_DAILY_DAYS,
    value: r.daily_days,
    min: 0,
    max: 90,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { daily_days: v }) });
    },
  });

  host.field({
    kind: 'number',
    key: 'retention.monthly_years',
    label: S.SETTINGS_RETENTION_MONTHLY_YEARS,
    description: 'After daily window, keep one per month (0–10 years).',
    value: r.monthly_years,
    min: 0,
    max: 10,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { monthly_years: v }) });
    },
  });

  // ---- Storage cap + warn percent ----------------------------------------
  host.field({
    kind: 'number',
    key: 'retention.storage_hard_limit_gb',
    label: S.SETTINGS_STORAGE_HARD_LIMIT,
    aliases: S.ALIASES_STORAGE_HARD_LIMIT,
    value: r.storage_hard_limit_gb,
    min: 1,
    max: 10_000,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { storage_hard_limit_gb: v }) });
    },
  });

  host.field({
    kind: 'number',
    key: 'retention.storage_warn_at_percent',
    label: S.SETTINGS_STORAGE_WARN_AT,
    value: r.storage_warn_at_percent,
    min: 50,
    max: 99,
    onChange: (v) => {
      return ctx.updateSettings({ retention: mergeRetention(ctx.getSettings().retention, { storage_warn_at_percent: v }) });
    },
  });

  // ---- Live rows ----------------------------------------------------------
  // Always present, so the static row keys stay stable across states.
  host.field({ kind: 'static', text: usageText(ctx, r) });
  host.field({ kind: 'static', text: estimateText(ctx, settings) });
}

/** Rounded percent of the cap when measured usage reaches the warn threshold; otherwise null. */
function storageWarnPercent(usage: UsageReading, r: RetentionSettings): number | null {
  if (usage.state !== 'measured') return null;
  const pct = percentOfCap(usage.bytes, r);
  if (pct === null || pct < r.storage_warn_at_percent) return null;
  return Math.round(pct);
}

function usageText(ctx: SettingsContext, r: RetentionSettings): string {
  const { usage } = ctx.liveValues;
  if (usage.state === 'disconnected') return S.SETTINGS_STORAGE_USAGE_DISCONNECTED;
  if (usage.state === 'unmeasured') return S.SETTINGS_STORAGE_USAGE_UNMEASURED;
  const now = ctx.now ? ctx.now() : Date.now();
  const used = formatBytes(usage.bytes);
  const age = formatAge(now - usage.measured_at);
  const cap = r.storage_hard_limit_gb;
  if (cap === 0) return S.SETTINGS_STORAGE_USAGE_NO_CAP(used, age);
  const pct = Math.round((usage.bytes / (cap * GB)) * 100);
  return S.SETTINGS_STORAGE_USAGE_OF_CAP(used, cap, pct, age);
}

function estimateText(ctx: SettingsContext, settings: PluginSettings): string {
  const { profile } = ctx.liveValues;
  if (!profile) return S.SETTINGS_RETENTION_ESTIMATE_NO_HISTORY;
  const est = ctx.estimateRetention(profile, settings);
  const historyDays = Math.max(1, Math.round(profile.history_days));
  return S.SETTINGS_RETENTION_ESTIMATE(est.snapshots, est.gb, historyDays);
}

function mergeRetention(
  current: RetentionSettings,
  patch: Partial<RetentionSettings>,
): RetentionSettings {
  return { ...current, ...patch };
}
