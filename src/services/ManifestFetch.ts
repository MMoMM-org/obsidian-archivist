// ManifestFetch — the Dropbox reads behind ManifestCache (spec 003): a fresh
// snapshot_index.json load, run alongside the disk identity check (ADR-4), and
// a per-id manifest download. Kept apart so the cache holds only the tier
// order, validation and the generation rules for adopting results (ADR-10).

import type { Logger } from '../infra/Logger';
import { PathError } from '../model/Errors';
import type { SnapshotManifest } from '../model/Manifest';
import { parseSnapshotManifest } from '../model/Manifest';
import type { SnapshotIndex } from '../model/SnapshotIndex';
import { parseSnapshotIndex } from '../model/SnapshotIndex';
import { snapshotPath, snapshotIndexPath } from '../util/paths';
import type { IdentityOutcome } from './ManifestDiskTier';

export interface DropboxReader {
  downloadJson<T>(path: string, opts?: { isManifestEndpoint?: boolean }): Promise<T>;
}

export interface FetchedIndex {
  index: SnapshotIndex;
  /** Outcome of the identity check that ran alongside the download. */
  identity: IdentityOutcome;
}

/** Identity check and index download in parallel. Logs counts and timings only. */
export async function fetchSnapshotIndex(
  dropbox: DropboxReader,
  vaultPrefix: string,
  check: () => Promise<IdentityOutcome>,
  logger: Logger,
): Promise<FetchedIndex> {
  const t0 = Date.now();
  const [identity, raw] = await Promise.all([check(), dropbox.downloadJson(snapshotIndexPath(vaultPrefix))]);
  const t1 = Date.now();
  const index = parseSnapshotIndex(raw);
  logger.debug('snapshot_index_loaded', {
    snapshot_count: index.snapshots.length,
    blob_hash_count: index.snapshots.reduce((n, s) => n + s.blob_hashes.length, 0),
    download_ms: t1 - t0,
    parse_ms: Date.now() - t1,
  });
  return { index, identity };
}

/** Download and parse the manifest of `id`; a schema failure becomes MANIFEST_PARSE_FAILED. */
export async function fetchManifest(dropbox: DropboxReader, vaultPrefix: string, id: string): Promise<SnapshotManifest> {
  const raw = await dropbox.downloadJson(snapshotPath({ vault_prefix: vaultPrefix, id }), { isManifestEndpoint: true });
  try {
    return parseSnapshotManifest(raw);
  } catch (err) {
    throw new PathError(
      'MANIFEST_PARSE_FAILED',
      `Failed to parse manifest ${id}: ${err instanceof Error ? err.message : String(err)}`,
      false,
      err,
    );
  }
}
