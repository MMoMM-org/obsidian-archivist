// Retention estimator: pure projection used by the settings UI (T7.8; storage model per spec 007 ADR-2).

import { describe, expect, it } from 'vitest';
import { estimateRetention } from '../../../src/services/retention/estimator';
import { DEFAULT_SETTINGS, type PluginSettings } from '../../../src/model/Settings';
import type { RetentionProfile } from '../../../src/ui/settings/context';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

// The traced walkthrough profile from the spec 007 SDD.
function profile(overrides: Partial<RetentionProfile> = {}): RetentionProfile {
  return {
    vault_bytes: 2048 * MIB,
    snapshots_per_day: 20,
    churn_bytes_per_day: 10 * MIB,
    full_manifest_bytes: 2 * MIB,
    inc_manifest_bytes: 4 * 1024,
    fixed_bytes: 3 * MIB,
    history_days: 7,
    ...overrides,
  };
}

function withRetention(patch: Partial<PluginSettings['retention']>): PluginSettings {
  return { ...DEFAULT_SETTINGS, retention: { ...DEFAULT_SETTINGS.retention, ...patch } };
}

function withCadence(full_cadence: PluginSettings['schedule']['full_cadence']): PluginSettings {
  return { ...DEFAULT_SETTINGS, schedule: { ...DEFAULT_SETTINGS.schedule, full_cadence } };
}

const WALKTHROUGH_SETTINGS = withRetention({
  always_keep_n: 3,
  recent_hours: 24,
  never_prune_window_days: 14,
  daily_days: 30,
  monthly_years: 3,
});

describe('estimateRetention — traced walkthrough (SDD)', () => {
  it('projects 529 snapshots and about 3 178 MiB (≈ 3.1 GB) for the walkthrough profile', () => {
    const est = estimateRetention(profile(), { ...WALKTHROUGH_SETTINGS, schedule: { ...WALKTHROUGH_SETTINGS.schedule, full_cadence: 'weekly' } });
    expect(est.snapshots).toBe(529);
    // 2048 + 10·80 + 163·2 + 366·(4/1024) + 3 ≈ 3178.43 MiB
    const expectedBytes = 2048 * MIB + 800 * MIB + 163 * 2 * MIB + 366 * 4 * 1024 + 3 * MIB;
    expect(est.gb).toBe(Math.round((expectedBytes / GIB) * 100) / 100);
    expect(est.gb).toBe(3.1);
  });

  it('includes fixed_bytes in the projection', () => {
    const without = estimateRetention(profile({ fixed_bytes: 0 }), WALKTHROUGH_SETTINGS);
    const withFixed = estimateRetention(profile({ fixed_bytes: 1 * GIB }), WALKTHROUGH_SETTINGS);
    expect(withFixed.gb - without.gb).toBeCloseTo(1, 2);
  });
});

describe('estimateRetention — monotonic in every window setting', () => {
  const cases: Array<[keyof PluginSettings['retention'], number, number]> = [
    ['recent_hours', 24, 72],
    ['never_prune_window_days', 14, 28],
    ['daily_days', 30, 60],
    ['monthly_years', 1, 10],
  ];

  for (const [key, small, large] of cases) {
    it(`larger ${key} never lowers count or bytes`, () => {
      const a = estimateRetention(profile(), withRetention({ [key]: small }));
      const b = estimateRetention(profile(), withRetention({ [key]: large }));
      expect(b.snapshots).toBeGreaterThanOrEqual(a.snapshots);
      expect(b.gb).toBeGreaterThanOrEqual(a.gb);
    });

    it(`larger ${key} never lowers count or bytes while the always_keep_n floor binds`, () => {
      const a = estimateRetention(profile(), withRetention({ always_keep_n: 5000, [key]: small }));
      const b = estimateRetention(profile(), withRetention({ always_keep_n: 5000, [key]: large }));
      expect(b.snapshots).toBeGreaterThanOrEqual(a.snapshots);
      expect(b.gb).toBeGreaterThanOrEqual(a.gb);
    });
  }

  it('bytes never drop while the floor binds even when an INC manifest outweighs a FULL one', () => {
    // Small vault: FULL fallback (files × 160 B) can fall below the 4 KiB INC fallback.
    const p = profile({
      vault_bytes: 10 * 1024,
      fixed_bytes: 0,
      churn_bytes_per_day: 0,
      full_manifest_bytes: 1024,
      inc_manifest_bytes: 8 * 1024,
    });
    const a = estimateRetention(p, withRetention({ always_keep_n: 5000, monthly_years: 1, daily_days: 30 }));
    const b = estimateRetention(p, withRetention({ always_keep_n: 5000, monthly_years: 10, daily_days: 365 }));
    expect(b.snapshots).toBeGreaterThanOrEqual(a.snapshots);
    expect(b.gb).toBeGreaterThanOrEqual(a.gb);
  });

  it('daily_days 30 → 60 raises both count and bytes', () => {
    const a = estimateRetention(profile(), withRetention({ daily_days: 30 }));
    const b = estimateRetention(profile(), withRetention({ daily_days: 60 }));
    expect(b.snapshots).toBeGreaterThan(a.snapshots);
    expect(b.gb).toBeGreaterThan(a.gb);
  });
});

describe('estimateRetention — always_keep_n floor', () => {
  it('always_keep_n 600 lifts the walkthrough count to 600', () => {
    const est = estimateRetention(profile(), { ...WALKTHROUGH_SETTINGS, retention: { ...WALKTHROUGH_SETTINGS.retention, always_keep_n: 600 } });
    expect(est.snapshots).toBe(600);
  });

  it('the floored count charges the extra snapshots as INC manifests', () => {
    const base = estimateRetention(profile({ inc_manifest_bytes: 1 * MIB }), WALKTHROUGH_SETTINGS);
    const floored = estimateRetention(profile({ inc_manifest_bytes: 1 * MIB }), {
      ...WALKTHROUGH_SETTINGS,
      retention: { ...WALKTHROUGH_SETTINGS.retention, always_keep_n: 600 },
    });
    // 600 − 529 = 71 extra INC manifests of 1 MiB each.
    expect(floored.gb - base.gb).toBeCloseTo(71 / 1024, 1);
    expect(floored.gb).toBeGreaterThan(base.gb);
  });

  it('a floor below the projected count changes nothing', () => {
    const a = estimateRetention(profile(), withRetention({ always_keep_n: 0 }));
    const b = estimateRetention(profile(), withRetention({ always_keep_n: 3 }));
    expect(b).toEqual(a);
  });
});

describe('estimateRetention — vault content stored once', () => {
  it('full_cadence does not multiply the vault bytes; only the manifest mix changes', () => {
    const p = profile();
    const weekly = estimateRetention(p, withCadence('weekly'));
    const monthly = estimateRetention(p, withCadence('monthly'));
    // Same retention windows → same churn term; the vault is counted once in both.
    // The difference stems only from FULL vs INC manifests and the count delta.
    const vaultInGb = p.vault_bytes / GIB;
    expect(weekly.gb - monthly.gb).toBeLessThan(vaultInGb);
    expect(weekly.snapshots).toBeGreaterThan(monthly.snapshots);
    expect(weekly.gb).toBeGreaterThan(monthly.gb);
  });

  it('with zero manifest bytes, full_cadence does not change bytes at all', () => {
    const p = profile({ full_manifest_bytes: 0, inc_manifest_bytes: 0 });
    const weekly = estimateRetention(p, withCadence('weekly'));
    const monthly = estimateRetention(p, withCadence('monthly'));
    expect(weekly.gb).toBe(monthly.gb);
  });

  it('bigger vault → more GB, by exactly the vault delta', () => {
    const small = estimateRetention(profile({ vault_bytes: 1 * GIB }), DEFAULT_SETTINGS);
    const large = estimateRetention(profile({ vault_bytes: 3 * GIB }), DEFAULT_SETTINGS);
    expect(large.gb - small.gb).toBeCloseTo(2, 2);
  });
});

describe('estimateRetention — edge cases and purity', () => {
  it('handles zero snapshot rate without NaN', () => {
    const est = estimateRetention(profile({ snapshots_per_day: 0 }), DEFAULT_SETTINGS);
    expect(Number.isFinite(est.snapshots)).toBe(true);
    expect(Number.isFinite(est.gb)).toBe(true);
    expect(est.snapshots).toBeGreaterThanOrEqual(DEFAULT_SETTINGS.retention.always_keep_n);
  });

  it('handles an empty vault (0 bytes) without NaN', () => {
    const est = estimateRetention(profile({ vault_bytes: 0 }), DEFAULT_SETTINGS);
    expect(Number.isFinite(est.gb)).toBe(true);
    expect(est.gb).toBeGreaterThanOrEqual(0);
  });

  it('pure — repeated calls with the same args return the same result and do not mutate inputs', () => {
    const p = profile();
    const s = structuredClone(DEFAULT_SETTINGS);
    const pCopy = { ...p };
    const sCopy = structuredClone(s);
    const a = estimateRetention(p, s);
    const b = estimateRetention(p, s);
    expect(a).toEqual(b);
    expect(p).toEqual(pCopy);
    expect(s).toEqual(sCopy);
  });
});
