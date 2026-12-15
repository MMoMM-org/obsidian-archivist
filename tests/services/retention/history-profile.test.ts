// Spec 007 T1.3 — historyProfile derives a RetentionProfile from one storage
// listing and the local index; vaultStatsOf sums the index over unique hashes.

import { describe, expect, it } from 'vitest';
import {
  MANIFEST_BYTES_PER_FILE,
  historyProfile,
  vaultStatsOf,
  type VaultStats,
} from '../../../src/services/retention/historyProfile';
import type { SnapshotFact, StorageListingSummary } from '../../../src/services/StorageProbe';
import { emptyLocalIndex, type LocalIndex } from '../../../src/model/Index';

const DAY = 86_400_000;
const MIB = 1024 * 1024;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

function snap(type: 'full' | 'inc', atMs: number, manifestBytes: number, i: number): SnapshotFact {
  return { id: `${type}-${i}`, type, created_ms: atMs, committed_ms: atMs, manifest_bytes: manifestBytes };
}

function summary(overrides: Partial<StorageListingSummary> = {}): StorageListingSummary {
  return {
    total_bytes: 0,
    file_count: 0,
    requests: 1,
    duration_ms: 10,
    measured_at: NOW,
    skipped_entries: 0,
    root_bytes: 0,
    snapshots: [],
    blob_uploads: [],
    ...overrides,
  };
}

const STATS: VaultStats = { vault_bytes: 2048 * MIB, file_count: 1000 };

/** SDD traced walkthrough: first commit 90 days ago, 140 snapshots in the last 7 days. */
function walkthroughSummary(): StorageListingSummary {
  const snapshots: SnapshotFact[] = [snap('full', NOW - 90 * DAY, 2 * MIB, 0)];
  // 140 snapshots spread inside (now − 7 d, now]: 1 FULL + 139 INC.
  for (let i = 0; i < 140; i++) {
    const at = NOW - 7 * DAY + ((i + 1) * 7 * DAY) / 140;
    snapshots.push(i === 0 ? snap('full', at, 2 * MIB, i + 1) : snap('inc', at, 4 * 1024, i + 1));
  }
  const blob_uploads = [
    { bytes: 500 * MIB, uploaded_ms: NOW - 90 * DAY }, // initial upload, outside the window
    ...Array.from({ length: 7 }, (_, d) => ({ bytes: 10 * MIB, uploaded_ms: NOW - d * DAY - 1000 })),
  ];
  return summary({ snapshots, blob_uploads, root_bytes: 3 * MIB });
}

describe('historyProfile', () => {
  it('reproduces the SDD walkthrough numbers', () => {
    const p = historyProfile(walkthroughSummary(), STATS, NOW);
    expect(p).toEqual({
      vault_bytes: 2048 * MIB,
      snapshots_per_day: 20,
      churn_bytes_per_day: 10 * MIB,
      full_manifest_bytes: 2 * MIB,
      inc_manifest_bytes: 4 * 1024,
      fixed_bytes: 3 * MIB,
      history_days: 7,
    });
  });

  it('starts the window at the first commit when younger than 7 days, excluding the initial upload', () => {
    const first = NOW - 3 * DAY;
    const s = summary({
      snapshots: [
        snap('full', first, 1 * MIB, 0),
        snap('inc', NOW - 2 * DAY, 4096, 1),
        snap('inc', NOW - 1 * DAY, 4096, 2),
        snap('inc', NOW - 1000, 4096, 3),
      ],
      blob_uploads: [
        { bytes: 900 * MIB, uploaded_ms: first - 60_000 }, // initial upload, before the first commit
        { bytes: 900 * MIB, uploaded_ms: first }, // exactly at window start: excluded
        { bytes: 6 * MIB, uploaded_ms: NOW - DAY },
      ],
    });
    const p = historyProfile(s, STATS, NOW);
    expect(p?.history_days).toBe(3);
    expect(p?.snapshots_per_day).toBe(1); // first FULL sits on the window edge: 3 INC / 3 days
    expect(p?.churn_bytes_per_day).toBe(2 * MIB);
  });

  it('returns null with less than one day after the first commit', () => {
    const s = summary({ snapshots: [snap('full', NOW - 20 * 3_600_000, MIB, 0)] });
    expect(historyProfile(s, STATS, NOW)).toBeNull();
  });

  it('returns null with no snapshots (first FULL still uploading: blobs, no manifest)', () => {
    const s = summary({ blob_uploads: [{ bytes: 100 * MIB, uploaded_ms: NOW - 2 * DAY }] });
    expect(historyProfile(s, STATS, NOW)).toBeNull();
  });

  it('returns null without VaultStats', () => {
    expect(historyProfile(walkthroughSummary(), null, NOW)).toBeNull();
  });

  it('falls back to 4 KiB per INC manifest when no INC is listed', () => {
    const s = summary({ snapshots: [snap('full', NOW - 2 * DAY, 3 * MIB, 0)] });
    const p = historyProfile(s, STATS, NOW);
    expect(p?.inc_manifest_bytes).toBe(4 * 1024);
    expect(p?.full_manifest_bytes).toBe(3 * MIB);
  });

  it('falls back to file_count × MANIFEST_BYTES_PER_FILE when no FULL is listed', () => {
    expect(MANIFEST_BYTES_PER_FILE).toBe(160);
    const s = summary({ snapshots: [snap('inc', NOW - 2 * DAY, 8000, 0)] });
    const p = historyProfile(s, STATS, NOW);
    expect(p?.full_manifest_bytes).toBe(1000 * 160);
    expect(p?.inc_manifest_bytes).toBe(8000);
  });

  it('returns null for a non-finite window instead of NaN fields', () => {
    const s = summary({ snapshots: [snap('full', NOW - 2 * DAY, MIB, 0)] });
    expect(historyProfile(s, STATS, Number.NaN)).toBeNull();
    const nanCommit = summary({ snapshots: [{ ...snap('full', NOW - 2 * DAY, MIB, 0), committed_ms: Number.NaN }] });
    expect(historyProfile(nanCommit, STATS, NOW)).toBeNull();
  });

  it('is pure: same input → same output, no clock reads', () => {
    const s = walkthroughSummary();
    const a = historyProfile(s, STATS, NOW);
    const b = historyProfile(s, STATS, NOW);
    expect(b).toEqual(a);
    // A different `now` (not the wall clock) drives the window.
    const later = historyProfile(s, STATS, NOW + 365 * DAY);
    expect(later?.snapshots_per_day).toBe(0);
  });
});

describe('vaultStatsOf', () => {
  function indexWith(files: LocalIndex['files']): LocalIndex {
    return { ...emptyLocalIndex(), files };
  }

  it('sums size over unique hashes and counts files', () => {
    const stats = vaultStatsOf(
      indexWith({
        'a.md': { hash: 'h1', size: 100, mtime: 1 },
        'copy-of-a.md': { hash: 'h1', size: 100, mtime: 2 },
        'b.md': { hash: 'h2', size: 50, mtime: 3 },
      }),
    );
    expect(stats).toEqual({ vault_bytes: 150, file_count: 3 });
  });

  it('returns zeros for an empty index', () => {
    expect(vaultStatsOf(emptyLocalIndex())).toEqual({ vault_bytes: 0, file_count: 0 });
  });

  it('returns null for a null index', () => {
    expect(vaultStatsOf(null)).toBeNull();
  });
});
