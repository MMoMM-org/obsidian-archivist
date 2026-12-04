import { ConfigError, configInvalid } from './Errors';

// Settings schema versions. Add future versions to the union as fields change.
// ROB-006: schema_version is a string literal union — one entry per schema
// shape, not a freewheeling string. Each version introduced here MUST have a
// matching migration in SETTINGS_MIGRATIONS below.
export type SettingsSchemaVersion = '1.0' | '1.1' | '1.2' | '1.3';
export const CURRENT_SETTINGS_SCHEMA: SettingsSchemaVersion = '1.3';

// Chain limit (spec 004 ADR-5): chain length in INCs at which the next INC is
// promoted to a FULL. Bounds keep restores cheap (upper) without forcing
// frequent expensive FULLs (lower). The default dropped from 200 to 150 in
// schema 1.3 (spec 005 ADR-6).
export const CHAIN_LIMIT_MIN = 50;
export const CHAIN_LIMIT_MAX = 500;
export const CHAIN_LIMIT_DEFAULT = 150;
/** Default of schema 1.2; the 1.2 → 1.3 migration moves it to CHAIN_LIMIT_DEFAULT. */
const CHAIN_LIMIT_DEFAULT_V1_2 = 200;

export interface RetentionSettings {
  /**
   * Floor that protects the N most-recent snapshots regardless of tier
   * evaluation. Prevents accidentally pruning all backups when tier
   * settings are very aggressive (e.g. daily_days=1 plus a quiet day
   * during which no new snapshot was created). 0 disables the floor.
   */
  always_keep_n: number;
  never_prune_window_days: number;
  recent_hours: number;
  daily_days: number;
  monthly_years: number;
  storage_hard_limit_gb: number;
  storage_warn_at_percent: number;
}

export type FullCadence = 'weekly' | 'biweekly' | 'monthly';
export type DayOfWeek = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type IncIntervalMinutes = 5 | 15 | 30 | 60;

export interface ScheduleSettings {
  full_cadence: FullCadence;
  full_day_of_week: DayOfWeek;
  full_time_of_day: string;
  inc_interval_minutes: IncIntervalMinutes;
  active_window_enabled: boolean;
  active_window_start: string;
  active_window_end: string;
  startup_grace_minutes: number;
  quiet_after_event_minutes: number;
  /** Integer in [CHAIN_LIMIT_MIN, CHAIN_LIMIT_MAX]; added in schema 1.2. */
  chain_limit_incs: number;
}

export interface NotificationSettings {
  preflight_notice_enabled: boolean;
  toast_after_inc: boolean;
  toast_after_full: boolean;
  toast_on_error: boolean;
}

export interface AdvancedSettings {
  reconcile_scan_enabled: boolean;
  exclusion_globs: string[];
  dry_run_mode: boolean;
  vault_prefix: string;
  diagnostic_logging: boolean;
  upload_parallelism: number;
  chunk_size_mb: number;
}

export interface UiSettings {
  preview_plugin_advisory_dismissed: boolean;
}

export interface PluginSettings {
  schema_version: SettingsSchemaVersion;
  retention: RetentionSettings;
  schedule: ScheduleSettings;
  notifications: NotificationSettings;
  advanced: AdvancedSettings;
  ui: UiSettings;
}

export interface SettingsMigration {
  from: SettingsSchemaVersion;
  to: SettingsSchemaVersion;
  migrate: (old: Record<string, unknown>) => Record<string, unknown>;
}

// Forward-migrations run before the type guard. On failure we preserve the raw
// blob as `settings.json.bak` and fall back to DEFAULT_SETTINGS — never
// silently discard user config.
export const SETTINGS_MIGRATIONS: SettingsMigration[] = [
  // 1.0 → 1.1: add retention.always_keep_n as a safety floor. Existing
  // installs default to 3 — strictly conservative (older deployments keep
  // MORE snapshots after the migration, never fewer).
  {
    from: '1.0',
    to: '1.1',
    migrate: (old: Record<string, unknown>): Record<string, unknown> => {
      const retentionRaw = old.retention;
      const retention =
        typeof retentionRaw === 'object' && retentionRaw !== null && !Array.isArray(retentionRaw)
          ? (retentionRaw as Record<string, unknown>)
          : {};
      return {
        ...old,
        schema_version: '1.1',
        retention: { always_keep_n: 3, ...retention },
      };
    },
  },
  // 1.1 → 1.2: add schedule.chain_limit_incs (spec 004). A stored value is
  // kept; normalizeChainLimit later replaces it when invalid.
  {
    from: '1.1',
    to: '1.2',
    migrate: (old: Record<string, unknown>): Record<string, unknown> => {
      const schedule = isObject(old.schedule) ? old.schedule : {};
      return {
        ...old,
        schema_version: '1.2',
        schedule: { chain_limit_incs: CHAIN_LIMIT_DEFAULT, ...schedule },
      };
    },
  },
  // 1.2 → 1.3: the chain-limit default drops from 200 to 150 (spec 005
  // ADR-6). A stored 200 is indistinguishable from the old default and moves
  // to 150; every other value is kept (normalizeChainLimit still repairs
  // invalid ones).
  {
    from: '1.2',
    to: '1.3',
    migrate: (old: Record<string, unknown>): Record<string, unknown> => {
      const next: Record<string, unknown> = { ...old, schema_version: '1.3' };
      if (isObject(old.schedule) && old.schedule.chain_limit_incs === CHAIN_LIMIT_DEFAULT_V1_2) {
        next.schedule = { ...old.schedule, chain_limit_incs: CHAIN_LIMIT_DEFAULT };
      }
      return next;
    },
  },
];

export const DEFAULT_SETTINGS: PluginSettings = {
  schema_version: CURRENT_SETTINGS_SCHEMA,
  retention: {
    always_keep_n: 3,
    never_prune_window_days: 14,
    recent_hours: 24,
    daily_days: 30,
    monthly_years: 3,
    storage_hard_limit_gb: 200,
    storage_warn_at_percent: 80,
  },
  schedule: {
    full_cadence: 'weekly',
    full_day_of_week: 0,
    full_time_of_day: '03:00',
    inc_interval_minutes: 15,
    active_window_enabled: false,
    active_window_start: '08:00',
    active_window_end: '22:00',
    startup_grace_minutes: 10,
    quiet_after_event_minutes: 2,
    chain_limit_incs: CHAIN_LIMIT_DEFAULT,
  },
  notifications: {
    preflight_notice_enabled: true,
    toast_after_inc: false,
    toast_after_full: true,
    toast_on_error: true,
  },
  advanced: {
    reconcile_scan_enabled: true,
    exclusion_globs: [],
    dry_run_mode: false,
    vault_prefix: '',
    diagnostic_logging: false,
    upload_parallelism: 2,
    chunk_size_mb: 8,
  },
  ui: {
    preview_plugin_advisory_dismissed: false,
  },
};

// ---------------------------------------------------------------------------
// Guards

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFullCadence(v: unknown): v is FullCadence {
  return v === 'weekly' || v === 'biweekly' || v === 'monthly';
}

function isDayOfWeek(v: unknown): v is DayOfWeek {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 6;
}

function isIncInterval(v: unknown): v is IncIntervalMinutes {
  return v === 5 || v === 15 || v === 30 || v === 60;
}

function isHHMM(v: unknown): v is string {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function isChainLimit(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= CHAIN_LIMIT_MIN && (v as number) <= CHAIN_LIMIT_MAX;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

export function isRetentionSettings(v: unknown): v is RetentionSettings {
  if (!isObject(v)) return false;
  return (
    typeof v.always_keep_n === 'number' &&
    typeof v.never_prune_window_days === 'number' &&
    typeof v.recent_hours === 'number' &&
    typeof v.daily_days === 'number' &&
    typeof v.monthly_years === 'number' &&
    typeof v.storage_hard_limit_gb === 'number' &&
    typeof v.storage_warn_at_percent === 'number'
  );
}

export function isScheduleSettings(v: unknown): v is ScheduleSettings {
  if (!isObject(v)) return false;
  return (
    isFullCadence(v.full_cadence) &&
    isDayOfWeek(v.full_day_of_week) &&
    isHHMM(v.full_time_of_day) &&
    isIncInterval(v.inc_interval_minutes) &&
    typeof v.active_window_enabled === 'boolean' &&
    isHHMM(v.active_window_start) &&
    isHHMM(v.active_window_end) &&
    typeof v.startup_grace_minutes === 'number' &&
    typeof v.quiet_after_event_minutes === 'number' &&
    isChainLimit(v.chain_limit_incs)
  );
}

export function isNotificationSettings(v: unknown): v is NotificationSettings {
  if (!isObject(v)) return false;
  return (
    typeof v.preflight_notice_enabled === 'boolean' &&
    typeof v.toast_after_inc === 'boolean' &&
    typeof v.toast_after_full === 'boolean' &&
    typeof v.toast_on_error === 'boolean'
  );
}

export function isAdvancedSettings(v: unknown): v is AdvancedSettings {
  if (!isObject(v)) return false;
  return (
    typeof v.reconcile_scan_enabled === 'boolean' &&
    isStringArray(v.exclusion_globs) &&
    typeof v.dry_run_mode === 'boolean' &&
    typeof v.vault_prefix === 'string' &&
    typeof v.diagnostic_logging === 'boolean' &&
    typeof v.upload_parallelism === 'number' &&
    typeof v.chunk_size_mb === 'number'
  );
}

export function isUiSettings(v: unknown): v is UiSettings {
  if (!isObject(v)) return false;
  return typeof v.preview_plugin_advisory_dismissed === 'boolean';
}

export function isPluginSettings(v: unknown): v is PluginSettings {
  if (!isObject(v)) return false;
  return (
    v.schema_version === CURRENT_SETTINGS_SCHEMA &&
    isRetentionSettings(v.retention) &&
    isScheduleSettings(v.schedule) &&
    isNotificationSettings(v.notifications) &&
    isAdvancedSettings(v.advanced) &&
    isUiSettings(v.ui)
  );
}

// ---------------------------------------------------------------------------
// Parse + migrate

const KNOWN_VERSIONS: readonly string[] = ['1.0', '1.1', '1.2', '1.3'];

/**
 * Replaces a missing, non-integer or out-of-range `schedule.chain_limit_incs`
 * with CHAIN_LIMIT_DEFAULT. One bad field must not reset every user setting
 * through the PluginStore DEFAULT_SETTINGS fallback (spec 004, PRD edge case
 * "invalid limit → default"). Pure; a no-op when `schedule` is absent or not
 * an object, so bare blobs checked by custom guards pass through untouched.
 */
export function normalizeChainLimit(blob: Record<string, unknown>): Record<string, unknown> {
  const schedule = blob.schedule;
  if (!isObject(schedule) || isChainLimit(schedule.chain_limit_incs)) return blob;
  return { ...blob, schedule: { ...schedule, chain_limit_incs: CHAIN_LIMIT_DEFAULT } };
}

export interface ParseSettingsResult {
  settings: PluginSettings;
  migrated: boolean;
  steps: number;
}

/**
 * Internal options — exposed so tests can simulate future schema versions
 * without mutating the compile-time constants. Production code calls the
 * 1-arg variant; tests pass a custom target + known-versions list to
 * exercise the migration engine faithfully.
 */
export interface ParseSettingsOptions {
  target?: string;
  known?: readonly string[];
  guard?: (v: unknown) => boolean;
}

/**
 * parseSettings applies SETTINGS_MIGRATIONS in order when the stored
 * schema_version is older than the current one, normalises
 * `schedule.chain_limit_incs` (normalizeChainLimit), then validates the shape.
 *
 * On failure modes:
 *  - blob is not an object → ConfigError('SCHEMA_INVALID')
 *  - stored version is newer than the plugin knows about →
 *    ConfigError('SCHEMA_INCOMPATIBLE') with an upgrade hint
 *  - a migration throws or the post-migration shape still fails the guard →
 *    ConfigError('SETTINGS_MIGRATION_FAILED'); callers are expected to
 *    preserve the raw blob as `settings.json.bak` and fall back to
 *    DEFAULT_SETTINGS (PluginStore handles that side-effect — the parser
 *    stays pure and throws instead of returning defaults itself, so no
 *    caller silently overwrites user config).
 */
export function parseSettings(
  raw: unknown,
  migrations: SettingsMigration[] = SETTINGS_MIGRATIONS,
  options: ParseSettingsOptions = {},
): ParseSettingsResult {
  if (!isObject(raw)) throw configInvalid('settings', 'expected object');

  const target = options.target ?? CURRENT_SETTINGS_SCHEMA;
  const known = options.known ?? KNOWN_VERSIONS;
  const guard = options.guard ?? isPluginSettings;

  const storedVersion = raw.schema_version;
  if (typeof storedVersion !== 'string')
    throw configInvalid('settings.schema_version', 'expected string');

  if (!known.includes(storedVersion)) {
    if (storedVersion > target) {
      throw new ConfigError(
        'SCHEMA_INCOMPATIBLE',
        `settings schema ${storedVersion} is newer than this plugin understands (${target}). Please upgrade the plugin.`,
        false,
      );
    }
    throw configInvalid('settings.schema_version', `unknown version ${JSON.stringify(storedVersion)}`);
  }

  let current: Record<string, unknown> = { ...raw };
  let steps = 0;
  const maxSteps = known.length + migrations.length + 1;

  while (current.schema_version !== target) {
    const nextHop = migrations.find((m) => m.from === current.schema_version);
    if (!nextHop) {
      throw new ConfigError(
        'SETTINGS_MIGRATION_FAILED',
        `no migration registered from ${String(current.schema_version)}`,
        false,
      );
    }
    try {
      current = nextHop.migrate(current);
    } catch (err) {
      throw new ConfigError(
        'SETTINGS_MIGRATION_FAILED',
        `migration ${nextHop.from} → ${nextHop.to} threw: ${err instanceof Error ? err.message : String(err)}`,
        false,
        err,
      );
    }
    if (current.schema_version !== nextHop.to) {
      throw new ConfigError(
        'SETTINGS_MIGRATION_FAILED',
        `migration ${nextHop.from} → ${nextHop.to} did not set schema_version to ${nextHop.to}`,
        false,
      );
    }
    steps += 1;
    if (steps > maxSteps) {
      throw new ConfigError('SETTINGS_MIGRATION_FAILED', 'migration chain did not terminate', false);
    }
  }

  current = normalizeChainLimit(current);

  if (!guard(current)) {
    throw new ConfigError(
      'SETTINGS_MIGRATION_FAILED',
      'post-migration settings shape failed validation',
      false,
    );
  }

  return { settings: current as unknown as PluginSettings, migrated: steps > 0, steps };
}
