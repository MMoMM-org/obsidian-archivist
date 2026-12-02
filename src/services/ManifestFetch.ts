// ManifestFetch — the Dropbox reads behind ManifestCache (spec 003): a fresh
// snapshot_index.json load and a per-id manifest download. Kept apart so the cache holds only the tier
// order, validation and the generation rules for adopting results (ADR-10).

import type { MeasuredJson } from '../infra/DropboxClient';
import type { Logger } from '../infra/Logger';
import { PathError } from '../model/Errors';
import type { SnapshotManifest } from '../model/Manifest';
import { parseSnapshotManifest } from '../model/Manifest';
import type { SnapshotIndex } from '../model/SnapshotIndex';
import { parseSnapshotIndex } from '../model/SnapshotIndex';
import { snapshotPath, snapshotIndexPath } from '../util/paths';

export interface DropboxReader {
  downloadJson<T>(path: string, opts?: { isManifestEndpoint?: boolean }): Promise<T>;
  /** Optional so plain reader fakes stay valid; without it the index line has no `bytes`. */
  downloadJsonMeasured?<T>(path: string, opts?: { isManifestEndpoint?: boolean }): Promise<MeasuredJson<T>>;
}

/**
 * Download and parse snapshot_index.json. Logs size, counts and timings only.
 * With a measuring reader `download_ms` is transfer-only and `parse_ms` is JSON.parse + validation;
 * otherwise JSON.parse falls into `download_ms` and the line has no `bytes`.
 */
export async function fetchSnapshotIndex(dropbox: DropboxReader, vaultPrefix: string, logger: Logger): Promise<SnapshotIndex> {
  const path = snapshotIndexPath(vaultPrefix);
  const counts = (index: SnapshotIndex) => ({
    snapshot_count: index.snapshots.length,
    blob_hash_count: index.snapshots.reduce((n, s) => n + s.blob_hashes.length, 0),
  });

  if (dropbox.downloadJsonMeasured) {
    const { value, bytes, downloadMs, parseMs } = await dropbox.downloadJsonMeasured<unknown>(path);
    const { value: index, ms: validateMs } = timeSync(() => Date.now(), () => parseSnapshotIndex(value));
    logger.debug('snapshot_index_loaded', { ...counts(index), bytes, download_ms: downloadMs, parse_ms: parseMs + validateMs });
    return index;
  }

  const t0 = Date.now();
  const raw = await dropbox.downloadJson(path);
  const t1 = Date.now();
  const index = parseSnapshotIndex(raw);
  logger.debug('snapshot_index_loaded', { ...counts(index), download_ms: t1 - t0, parse_ms: Date.now() - t1 });
  return index;
}

/** The result of `fn` and the synchronous time it took on `now`'s clock (main-thread budget, spec 003). */
export function timeSync<T>(now: () => number, fn: () => T): { value: T; ms: number } {
  const t0 = now();
  const value = fn();
  return { value, ms: now() - t0 };
}

/**
 * Download and parse the manifest of `id`; a schema failure becomes MANIFEST_PARSE_FAILED.
 * `parseMs` times the schema validation only: the JSON text is parsed inside `downloadJson`.
 */
export async function fetchManifest(
  dropbox: DropboxReader,
  vaultPrefix: string,
  id: string,
  now: () => number,
): Promise<{ manifest: SnapshotManifest; parseMs: number }> {
  const raw = await dropbox.downloadJson(snapshotPath({ vault_prefix: vaultPrefix, id }), { isManifestEndpoint: true });
  try {
    const { value, ms } = timeSync(now, () => parseSnapshotManifest(raw));
    return { manifest: value, parseMs: ms };
  } catch (err) {
    throw new PathError(
      'MANIFEST_PARSE_FAILED',
      `Failed to parse manifest ${id}: ${err instanceof Error ? err.message : String(err)}`,
      false,
      err,
    );
  }
}
