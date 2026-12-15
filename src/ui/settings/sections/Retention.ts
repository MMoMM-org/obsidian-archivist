// Retention section (T7.8 — PRD F2 / S3 / SDD storage_warn).
//
// Four tier inputs + recent_hours sub-control, storage hard-limit, warn-%,
// and a live-recomputing estimate row.
//
// Storage warning: if the measured usage (ctx.liveValues) >= warn_percent *
// hard_limit_gb * GB, a warning banner is prepended (shown above the section);
// unknown usage never warns.
// Clicking "storage" from a top-tab banner also drops the user here.

import type { SectionHost } from '../SectionHost';
import type { SettingsContext } from '../context';
import { S } from '../../strings';
import type { PluginSettings, RetentionSettings } from '../../../model/Settings';

const GB = 1024 * 1024 * 1024;

export function renderRetention(host: SectionHost, ctx: SettingsContext): void {
  host.heading(S.SETTINGS_SECTION_RETENTION);

  // Render-time snapshot: initial `value`s and the banner only. onChange
  // handlers read ctx.getSettings() fresh — updateSettings replaces the whole
  // group, so merging into this snapshot would revert earlier edits (#110).
  const settings = ctx.getSettings();
  const r = settings.retention;

  // ---- Storage warning banner (section-level) -----------------------------
  const usage = ctx.liveValues.usage;
  const usedBytes = usage.state === 'measured' ? usage.bytes : null;
  const warnThresholdBytes = (r.storage_warn_at_percent / 100) * r.storage_hard_limit_gb * GB;
  if (usedBytes !== null && usedBytes >= warnThresholdBytes && warnThresholdBytes > 0) {
    const pct = Math.round((usedBytes / (r.storage_hard_limit_gb * GB)) * 100);
    host.field({
      kind: 'banner',
      code: 'STORAGE',
      message: S.STORAGE_LIMIT_WARN(pct),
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

  // ---- Live estimate row --------------------------------------------------
  // Always present, so the static row keys stay stable across states.
  host.field({ kind: 'static', text: estimateText(ctx, settings) });
}

function estimateText(ctx: SettingsContext, settings: PluginSettings): string {
  const { profile } = ctx.liveValues;
  if (!profile) return 'Estimate: not enough backup history yet.';
  const est = ctx.estimateRetention(profile, settings);
  return `Estimate: ~${est.snapshots} snapshots kept, ~${est.gb} GB. Based on last 7-day edit rate.`;
}

function mergeRetention(
  current: RetentionSettings,
  patch: Partial<RetentionSettings>,
): RetentionSettings {
  return { ...current, ...patch };
}
