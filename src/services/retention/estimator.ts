// estimator — pure storage projection for the Retention settings UI (T7.8; spec 007 ADR-2).
//
// Purpose: help the user reason about retention tiers BEFORE they commit to
// them. Takes the measured history profile (see `historyProfile`) and the
// desired retention settings, returns a projected snapshot count and storage.
//
// Storage model: Dropbox storage is content-addressed — a blob is stored once
// no matter how many snapshots reference it. So the current vault content is
// charged ONCE, plus the older versions that retained snapshots keep alive
// (churn per day × the days whose changes stay pinned), plus the manifests
// (FULL manifests list every file, INC manifests only the changes), plus the
// fixed root files (snapshot index, HEAD, vault meta).
//
// Count model: sum of the per-tier windows plus a full count driven by the
// cadence, floored at `always_keep_n`. The full-count term overcounts kept
// FULLs (known debt, spec 007 SDD).
//
// Calibration: MONTHLY_PIN_DAYS, the 2-events/hour cap and the full-count
// term are heuristics, calibrated against the Privat-Test vault after
// release. This is a rough model, not a planner: production behaviour is
// governed by `evaluator.ts`.

import type { PluginSettings } from '../../model/Settings';
import type { RetentionProfile, RetentionEstimate } from '../../ui/settings/context';

const GB_DIVISOR = 1024 * 1024 * 1024;

/** Days of churn a kept monthly snapshot pins (calibration constant). */
const MONTHLY_PIN_DAYS = 1;

/** Upper bound on snapshots per hour the recent/never-prune tiers can keep. */
const MAX_EVENTS_PER_HOUR = 2;

const CADENCE_PER_YEAR: Record<PluginSettings['schedule']['full_cadence'], number> = {
  weekly: 52,
  biweekly: 26,
  monthly: 12,
};

export function estimateRetention(
  profile: RetentionProfile,
  settings: PluginSettings,
): RetentionEstimate {
  const { retention, schedule } = settings;

  const recentHours = Math.max(0, retention.recent_hours);
  const neverPruneDays = Math.max(0, retention.never_prune_window_days);
  const dailyDays = Math.max(0, retention.daily_days);
  const monthlyYears = Math.max(0, retention.monthly_years);
  const alwaysKeepN = Math.max(0, retention.always_keep_n);

  // Measured snapshot rate, capped so a very busy vault doesn't over-project.
  const eventsPerHour = Math.min(MAX_EVENTS_PER_HOUR, Math.max(0, profile.snapshots_per_day / 24));

  const recentSnaps = Math.round(recentHours * eventsPerHour);
  const neverPruneSnaps = Math.round(neverPruneDays * 24 * eventsPerHour);
  const dailySnaps = dailyDays;
  const monthlySnaps = monthlyYears * 12;

  const windowYears = monthlyYears + dailyDays / 365 + neverPruneDays / 365;
  const fullCount = Math.ceil(windowYears * CADENCE_PER_YEAR[schedule.full_cadence]);

  const snapshots = Math.max(
    alwaysKeepN,
    recentSnaps + neverPruneSnaps + dailySnaps + monthlySnaps + fullCount,
  );

  const retainedChangeDays = neverPruneDays + dailyDays + 12 * monthlyYears * MONTHLY_PIN_DAYS;
  const totalBytes =
    profile.vault_bytes // current content, stored once (content-addressed)
    + profile.churn_bytes_per_day * retainedChangeDays // older versions kept alive by retained snapshots
    // FULL manifests list every file; charged at least an INC's size so a growing
    // window that turns INCs into FULLs under the keep-N floor never lowers bytes (PRD F3.3).
    + fullCount * Math.max(profile.full_manifest_bytes, profile.inc_manifest_bytes)
    + (snapshots - fullCount) * profile.inc_manifest_bytes
    + profile.fixed_bytes; // snapshot index, HEAD, vault meta (measured)

  return {
    snapshots,
    gb: round2(totalBytes / GB_DIVISOR),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
