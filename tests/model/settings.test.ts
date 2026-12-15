import { describe, it, expect } from 'vitest';
import {
  CHAIN_LIMIT_DEFAULT,
  CHAIN_LIMIT_MAX,
  CHAIN_LIMIT_MIN,
  CURRENT_SETTINGS_SCHEMA,
  DEFAULT_SETTINGS,
  isPluginSettings,
  isScheduleSettings,
  isUiSettings,
  normalizeChainLimit,
  parseSettings,
  type SettingsMigration,
} from '../../src/model/Settings';
import { ConfigError } from '../../src/model/Errors';
import { S } from '../../src/ui/strings';

describe('Settings — guards', () => {
  it('DEFAULT_SETTINGS passes isPluginSettings', () => {
    expect(isPluginSettings(DEFAULT_SETTINGS)).toBe(true);
  });

  it('round-trips DEFAULT_SETTINGS through JSON', () => {
    const round = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    const { settings, migrated } = parseSettings(round);
    expect(settings).toEqual(DEFAULT_SETTINGS);
    expect(migrated).toBe(false);
  });

  it('isUiSettings accepts valid ui block', () => {
    expect(isUiSettings({ preview_plugin_advisory_dismissed: false })).toBe(true);
    expect(isUiSettings({ preview_plugin_advisory_dismissed: true })).toBe(true);
  });

  it('isUiSettings rejects invalid ui block', () => {
    expect(isUiSettings(null)).toBe(false);
    expect(isUiSettings({})).toBe(false);
    expect(isUiSettings({ preview_plugin_advisory_dismissed: 'yes' })).toBe(false);
  });

  it.each([
    ['invalid full_cadence', (s: Record<string, unknown>) => ((s.schedule as Record<string, unknown>).full_cadence = 'hourly')],
    ['full_day_of_week out of range', (s: Record<string, unknown>) => ((s.schedule as Record<string, unknown>).full_day_of_week = 9)],
    ['non-HH:MM time', (s: Record<string, unknown>) => ((s.schedule as Record<string, unknown>).full_time_of_day = '25:99')],
    ['exclusion_globs not strings', (s: Record<string, unknown>) => ((s.advanced as Record<string, unknown>).exclusion_globs = [1, 2])],
    ['missing advanced block', (s: Record<string, unknown>) => delete s.advanced],
    ['missing ui block', (s: Record<string, unknown>) => delete s.ui],
    ['ui.preview_plugin_advisory_dismissed not boolean', (s: Record<string, unknown>) => ((s.ui as Record<string, unknown>).preview_plugin_advisory_dismissed = 1)],
  ])('isPluginSettings rejects: %s', (_l, mutate) => {
    const bad = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Record<string, unknown>;
    mutate(bad);
    expect(isPluginSettings(bad)).toBe(false);
  });
});

describe('Settings — 1.0 → 1.1 migration (always_keep_n)', () => {
  it('adds retention.always_keep_n=3 to a 1.0 blob without one', () => {
    const v10: Record<string, unknown> = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    v10.schema_version = '1.0';
    // Simulate a 1.0 install: no always_keep_n in retention.
    const retention10 = v10.retention as Record<string, unknown>;
    delete retention10.always_keep_n;

    const { settings, migrated } = parseSettings(v10);

    expect(migrated).toBe(true);
    // 1.0 continues through every later migration in the same parse.
    expect(settings.schema_version).toBe(CURRENT_SETTINGS_SCHEMA);
    // Conservative default — existing installs keep MORE, never fewer.
    expect(settings.retention.always_keep_n).toBe(3);
  });

  it('preserves a user-set always_keep_n through the 1.0 → 1.1 migration', () => {
    const v10: Record<string, unknown> = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
    v10.schema_version = '1.0';
    const retention10 = v10.retention as Record<string, unknown>;
    // A user who somehow had the field at 1.0 (shouldn't happen in practice,
    // but the migration must not clobber an existing value).
    retention10.always_keep_n = 7;

    const { settings } = parseSettings(v10);

    expect(settings.retention.always_keep_n).toBe(7);
  });
});

describe('Settings — migration engine (simulated schema bumps)', () => {
  // Simulate a world where CURRENT_SETTINGS_SCHEMA has advanced to '1.2' and
  // two migrations exist. Tests use the options hook so we can exercise the
  // migration engine without altering the real compile-time constants.
  const known = ['1.0', '1.1', '1.2'];

  const migrationsHappy: SettingsMigration[] = [
    // v1.0 → v1.1: adds a synthetic `extra` field.
    {
      from: '1.0' as never,
      to: '1.1' as never,
      migrate: (old) => ({ ...old, extra: true, schema_version: '1.1' }),
    },
    // v1.1 → v1.2: renames `extra` → `expanded`.
    {
      from: '1.1' as never,
      to: '1.2' as never,
      migrate: (old) => {
        const next: Record<string, unknown> = { ...old, schema_version: '1.2' };
        if ('extra' in next) {
          next.expanded = next.extra;
          delete next.extra;
        }
        return next;
      },
    },
  ];

  const v12Guard = (v: unknown): boolean =>
    typeof v === 'object' &&
    v !== null &&
    (v as Record<string, unknown>).schema_version === '1.2' &&
    typeof (v as Record<string, unknown>).expanded === 'boolean';

  it('scenario 1: v1.0 blob + v1.0 target → no migration', () => {
    const result = parseSettings(DEFAULT_SETTINGS);
    expect(result.migrated).toBe(false);
    expect(result.steps).toBe(0);
  });

  it('scenario 2: v1.0 blob + v1.1 target → single migration', () => {
    const blob = { schema_version: '1.0' };
    const v11Guard = (v: unknown): boolean =>
      typeof v === 'object' &&
      v !== null &&
      (v as Record<string, unknown>).schema_version === '1.1' &&
      (v as Record<string, unknown>).extra === true;

    const result = parseSettings(blob, [migrationsHappy[0]], {
      target: '1.1',
      known: ['1.0', '1.1'],
      guard: v11Guard,
    });
    expect(result.migrated).toBe(true);
    expect(result.steps).toBe(1);
  });

  it('scenario 3: v1.0 blob + v1.2 target → two migrations in order', () => {
    const blob = { schema_version: '1.0' };
    const result = parseSettings(blob, migrationsHappy, {
      target: '1.2',
      known,
      guard: v12Guard,
    });
    expect(result.migrated).toBe(true);
    expect(result.steps).toBe(2);
    expect((result.settings as unknown as Record<string, unknown>).expanded).toBe(true);
  });

  it('scenario 4: malformed blob that no migration fixes → SETTINGS_MIGRATION_FAILED', () => {
    // A 1.0 blob with a broken migration 1.0 → 1.1 that forgets to set the
    // new required field. Guard rejects; engine reports SETTINGS_MIGRATION_FAILED.
    const blob = { schema_version: '1.0' };
    const broken: SettingsMigration[] = [
      {
        from: '1.0' as never,
        to: '1.1' as never,
        migrate: (old) => ({ ...old, schema_version: '1.1' }),
      },
    ];
    const strictGuard = (v: unknown) => v12Guard(v);
    try {
      parseSettings(blob, broken, { target: '1.1', known: ['1.0', '1.1'], guard: strictGuard });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe('SETTINGS_MIGRATION_FAILED');
    }
  });

  it('scenario 5: future-version blob → SCHEMA_INCOMPATIBLE', () => {
    const future = { ...DEFAULT_SETTINGS, schema_version: '9.9' } as unknown as Record<string, unknown>;
    try {
      parseSettings(future);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe('SCHEMA_INCOMPATIBLE');
      expect((err as ConfigError).message).toContain('upgrade');
    }
  });

  it('malformed (not object) → SCHEMA_INVALID', () => {
    try {
      parseSettings('not an object');
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe('SCHEMA_INVALID');
    }
  });

  it('migration that throws surfaces SETTINGS_MIGRATION_FAILED with cause', () => {
    const blob = { schema_version: '1.0' };
    const boom: SettingsMigration[] = [
      {
        from: '1.0' as never,
        to: '1.1' as never,
        migrate: () => {
          throw new Error('kaboom');
        },
      },
    ];
    try {
      parseSettings(blob, boom, { target: '1.1', known: ['1.0', '1.1'], guard: () => true });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe('SETTINGS_MIGRATION_FAILED');
      expect((err as ConfigError).message).toContain('kaboom');
    }
  });

  it('missing migration hop → SETTINGS_MIGRATION_FAILED', () => {
    const blob = { schema_version: '1.0' };
    try {
      parseSettings(blob, [], { target: '1.2', known, guard: v12Guard });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).code).toBe('SETTINGS_MIGRATION_FAILED');
      expect((err as ConfigError).message).toContain('no migration registered from 1.0');
    }
  });
});

describe('Settings — chain limit (schema 1.2, default 150 since 1.3)', () => {
  function currentBlob(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as Record<string, unknown>;
  }

  /** A current-schema blob where several fields across blocks differ from the defaults. */
  function customised(): Record<string, unknown> {
    const blob = currentBlob();
    const schedule = blob.schedule as Record<string, unknown>;
    schedule.full_cadence = 'monthly';
    schedule.inc_interval_minutes = 60;
    schedule.chain_limit_incs = 321;
    (blob.retention as Record<string, unknown>).daily_days = 99;
    (blob.advanced as Record<string, unknown>).vault_prefix = 'custom';
    (blob.ui as Record<string, unknown>).preview_plugin_advisory_dismissed = true;
    return blob;
  }

  it('exports the limit bounds and default', () => {
    expect(CHAIN_LIMIT_MIN).toBe(50);
    expect(CHAIN_LIMIT_MAX).toBe(500);
    expect(CHAIN_LIMIT_DEFAULT).toBe(150);
  });

  it('defaults include schedule.chain_limit_incs = 150 at schema 1.3', () => {
    expect(DEFAULT_SETTINGS.schedule.chain_limit_incs).toBe(150);
    expect(CURRENT_SETTINGS_SCHEMA).toBe('1.3');
    expect(DEFAULT_SETTINGS.schema_version).toBe('1.3');
  });

  it('migrates a 1.2 blob with the old default 200 to 1.3 with 150, every other field unchanged', () => {
    const v12 = customised();
    v12.schema_version = '1.2';
    (v12.schedule as Record<string, unknown>).chain_limit_incs = 200;

    const { settings, migrated, steps } = parseSettings(v12);

    const expected = customised();
    (expected.schedule as Record<string, unknown>).chain_limit_incs = 150;
    expect(migrated).toBe(true);
    expect(steps).toBe(1);
    expect(settings.schema_version).toBe('1.3');
    expect(settings).toEqual(expected);
  });

  it.each([50, 120, 500])('migrates a 1.2 blob with chain_limit_incs %i to 1.3 keeping the value', (limit) => {
    const v12 = customised();
    v12.schema_version = '1.2';
    (v12.schedule as Record<string, unknown>).chain_limit_incs = limit;

    const { settings, steps } = parseSettings(v12);

    const expected = customised();
    (expected.schedule as Record<string, unknown>).chain_limit_incs = limit;
    expect(steps).toBe(1);
    expect(settings).toEqual(expected);
  });

  it('a 1.2 blob with an invalid chain_limit_incs migrates to 1.3 with the default 150', () => {
    const v12 = customised();
    v12.schema_version = '1.2';
    (v12.schedule as Record<string, unknown>).chain_limit_incs = 9999;

    const { settings } = parseSettings(v12);

    const expected = customised();
    (expected.schedule as Record<string, unknown>).chain_limit_incs = 150;
    expect(settings).toEqual(expected);
  });

  it('the chain limit description is pinned and does not mention uploading the whole vault', () => {
    const description = S.SETTINGS_CHAIN_LIMIT_DESC(50, 500);
    expect(description).toBe(
      'Start a new chain with a full backup after this many incremental backups. Lower values keep restores fast, higher values mean fewer full backups. 50–500.',
    );
    expect(description).not.toMatch(/upload|whole vault|entire vault/i);
  });

  it('migrates a 1.1 blob through 1.2 to 1.3 with chain_limit_incs 150, keeping all other schedule fields', () => {
    const v11 = customised();
    v11.schema_version = '1.1';
    delete (v11.schedule as Record<string, unknown>).chain_limit_incs;
    const scheduleBefore = { ...(v11.schedule as Record<string, unknown>) };

    const { settings, migrated, steps } = parseSettings(v11);

    expect(migrated).toBe(true);
    expect(steps).toBe(2);
    expect(settings.schema_version).toBe('1.3');
    expect(settings.schedule).toEqual({ ...scheduleBefore, chain_limit_incs: 150 });
    expect(settings.retention.daily_days).toBe(99);
    expect(settings.advanced.vault_prefix).toBe('custom');
  });

  it('migrates a 1.0 blob through 1.1 and 1.2 to 1.3 with chain_limit_incs 150', () => {
    const v10 = currentBlob();
    v10.schema_version = '1.0';
    delete (v10.retention as Record<string, unknown>).always_keep_n;
    delete (v10.schedule as Record<string, unknown>).chain_limit_incs;

    const { settings, steps } = parseSettings(v10);

    expect(steps).toBe(3);
    expect(settings.schema_version).toBe('1.3');
    expect(settings.retention.always_keep_n).toBe(3);
    expect(settings.schedule.chain_limit_incs).toBe(150);
  });

  it.each([50, 500, 150, 200])('guard accepts chain_limit_incs %s', (n) => {
    const blob = currentBlob();
    (blob.schedule as Record<string, unknown>).chain_limit_incs = n;
    expect(isScheduleSettings(blob.schedule)).toBe(true);
    expect(isPluginSettings(blob)).toBe(true);
  });

  it.each([49, 501, 120.5, '200', undefined])('guard rejects chain_limit_incs %s', (n) => {
    const blob = currentBlob();
    (blob.schedule as Record<string, unknown>).chain_limit_incs = n;
    expect(isScheduleSettings(blob.schedule)).toBe(false);
    expect(isPluginSettings(blob)).toBe(false);
  });

  it.each([
    ['missing', undefined],
    ['zero', 0],
    ['above max', 9999],
    ['non-integer', 120.5],
    ['string', 'abc'],
  ])('a current-schema blob with %s chain_limit_incs parses to 150 and keeps every other value', (_l, value) => {
    const blob = customised();
    const schedule = blob.schedule as Record<string, unknown>;
    if (value === undefined) delete schedule.chain_limit_incs;
    else schedule.chain_limit_incs = value;

    const { settings, migrated } = parseSettings(blob);

    const expected = customised();
    (expected.schedule as Record<string, unknown>).chain_limit_incs = 150;
    expect(settings).toEqual(expected);
    expect(migrated).toBe(false);
  });

  it('keeps a valid stored chain_limit_incs', () => {
    const { settings } = parseSettings(customised());
    expect(settings.schedule.chain_limit_incs).toBe(321);
  });

  it('normalizeChainLimit replaces an invalid value and leaves a valid one', () => {
    expect(normalizeChainLimit({ schedule: { chain_limit_incs: 7, x: 1 } })).toEqual({
      schedule: { chain_limit_incs: 150, x: 1 },
    });
    const valid = { schedule: { chain_limit_incs: 77 } };
    expect(normalizeChainLimit(valid)).toEqual(valid);
  });

  it.each([
    ['no schedule key', { schema_version: '1.2' }],
    ['schedule not an object', { schema_version: '1.2', schedule: 'nope' }],
    ['schedule null', { schema_version: '1.2', schedule: null }],
  ])('normalizeChainLimit is a no-op for a blob with %s', (_l, blob) => {
    expect(normalizeChainLimit(blob)).toEqual(blob);
  });

  it('parseSettings on a bare blob with a custom guard is untouched by normalisation', () => {
    const blob = { schema_version: '1.2', expanded: true };
    let seen: unknown;
    const result = parseSettings(blob, [], {
      target: '1.2',
      known: ['1.2'],
      guard: (v) => {
        seen = v;
        return true;
      },
    });
    expect(seen).toEqual(blob);
    expect(result.settings as unknown).toEqual(blob);
  });
});

describe('Settings — dry-run mode removed (#188)', () => {
  it('has no dry_run_mode in the defaults', () => {
    expect('dry_run_mode' in DEFAULT_SETTINGS.advanced).toBe(false);
  });

  it('still loads stored 1.3 settings that carry the old dry_run_mode key', () => {
    const stored = JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as {
      advanced: Record<string, unknown>;
    };
    stored.advanced.dry_run_mode = true;
    const { settings, migrated } = parseSettings(stored);
    expect(migrated).toBe(false);
    expect(settings.advanced.diagnostic_logging).toBe(DEFAULT_SETTINGS.advanced.diagnostic_logging);
  });
});
