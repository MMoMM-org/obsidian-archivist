// historyProfile — turns one storage listing plus the local index into the
// measured RetentionProfile the retention estimate runs on.
//
// Why it exists: the estimate must rest on this vault's real backup history
// (snapshot rate, new content per day, manifest sizes, fixed files) rather
// than guessed constants (spec 007 F3). Kept pure — `now` is a parameter —
// so the derivation is testable without a clock, Dropbox or Obsidian.
//
// A profile exists only with ≥ 1 day of history after the first commit and a
// readable local index; otherwise callers show "not enough history".
//
// References: SDD 007 Application Data Models; Implementation Examples
// (History profile and the estimate).

import type { LocalIndex } from '../../model/Index';
import type { RetentionProfile } from '../../ui/settings/context';
import type { StorageListingSummary } from '../StorageProbe';

/** Approximate bytes a FULL manifest spends per listed file (fallback when no FULL is listed). */
export const MANIFEST_BYTES_PER_FILE = 160;

const INC_MANIFEST_FALLBACK_BYTES = 4 * 1024;
const DAY_MS = 86_400_000;
const MAX_WINDOW_DAYS = 7;

export interface VaultStats {
  /** Σ size over unique content hashes (content-addressed: stored once). */
  vault_bytes: number;
  /** Number of tracked paths in the local index. */
  file_count: number;
}

export function vaultStatsOf(index: LocalIndex | null): VaultStats | null {
  if (index === null) return null;
  const sizeByHash = new Map<string, number>();
  const entries = Object.values(index.files);
  for (const entry of entries) sizeByHash.set(entry.hash, entry.size);
  return { vault_bytes: sum([...sizeByHash.values()]), file_count: entries.length };
}

export function historyProfile(
  summary: StorageListingSummary,
  stats: VaultStats | null,
  now: number,
): RetentionProfile | null {
  if (stats === null || summary.snapshots.length === 0) return null;

  const firstCommit = summary.snapshots.reduce((min, s) => Math.min(min, s.committed_ms), Infinity);
  // The window never reaches before the first commit, so the initial upload is excluded.
  const windowStart = Math.max(now - MAX_WINDOW_DAYS * DAY_MS, firstCommit);
  const historyDays = (now - windowStart) / DAY_MS;
  if (!Number.isFinite(historyDays) || historyDays < 1) return null;

  const inWindow = (t: number): boolean => t > windowStart && t <= now;
  const manifestBytesOf = (type: 'full' | 'inc'): number[] =>
    summary.snapshots.filter((s) => s.type === type).map((s) => s.manifest_bytes);

  return {
    vault_bytes: stats.vault_bytes,
    snapshots_per_day: summary.snapshots.filter((s) => inWindow(s.created_ms)).length / historyDays,
    churn_bytes_per_day:
      sum(summary.blob_uploads.filter((b) => inWindow(b.uploaded_ms)).map((b) => b.bytes)) / historyDays,
    full_manifest_bytes: mean(manifestBytesOf('full')) ?? stats.file_count * MANIFEST_BYTES_PER_FILE,
    inc_manifest_bytes: mean(manifestBytesOf('inc')) ?? INC_MANIFEST_FALLBACK_BYTES,
    fixed_bytes: summary.root_bytes,
    history_days: Math.min(MAX_WINDOW_DAYS, historyDays),
  };
}

function sum(values: number[]): number {
  return values.reduce((acc, v) => acc + v, 0);
}

function mean(values: number[]): number | undefined {
  return values.length === 0 ? undefined : sum(values) / values.length;
}
