// RestoreService — manifest-chain reconstruction + rename-aware history +
// single-file restore. See phase-8.md T8.1–T8.4 and SDD §Runtime View
// /Primary Flow: File-Level Restore + §Implementation Examples/Example:
// Manifest Merge for Restore-at-Time-T.
//
// Design:
//   - materializeVaultStateAt(id): pure chain merge per the SDD example.
//     Walks target → nearest Full ancestor, replays oldest→newest, applies
//     renames → files → deletes in that order (SDD walkthrough).
//   - listVersionsForPath: implements Algorithm 3 (revised ROB-004) by
//     walking the chain with VersionWalker (alias lifetimes so path-reuse
//     after rename does not contaminate history), then sorting by created_at.
//   - Manifest loading is delegated to an injected ManifestLoader. Live
//     production will wire it to DropboxClient.downloadJson; tests use an
//     in-memory fixture chain.

import { ChainError, CorruptionError, PathError } from '../model/Errors';
import type { FileEntry, SnapshotManifest } from '../model/Manifest';
import type { Logger } from '../infra/Logger';
import { sha256hex } from '../infra/Hasher';
import { contentPath } from '../util/paths';
import { VersionWalker } from './VersionWalker';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ManifestLoader {
  loadManifest(id: string): Promise<SnapshotManifest>;
}

export interface DropboxByteReader {
  downloadBytes(path: string): Promise<Uint8Array>;
}

export interface RestoreServiceDeps {
  loader: ManifestLoader;
  /** Optional — only required for fetchContent. */
  dropbox?: DropboxByteReader;
  logger: Logger;
  /** Injectable hasher for tests; defaults to WebCrypto sha256hex. */
  hasher?: (bytes: Uint8Array) => Promise<string>;
}

export interface VersionEntry {
  snapshot_id: string;
  path: string;
  hash: string;
  size: number;
  created_at: string;
  /** The current path this version is for (constant across all entries in a query). */
  currentPath: string;
  /** Non-null when this version's path differs from the current path (alias). */
  priorPath: string | null;
  /** ISO-8601 timestamp of the manifest that performed the rename out of `priorPath` (null for the current alias). */
  renamedAt: string | null;
}

// ---------------------------------------------------------------------------
// RestoreService
// ---------------------------------------------------------------------------

export class RestoreService {
  private readonly hasher: (bytes: Uint8Array) => Promise<string>;

  constructor(private readonly deps: RestoreServiceDeps) {
    this.hasher = deps.hasher ?? sha256hex;
  }

  /**
   * Fetch the bytes of `path` as it existed at `snapshotId`, verifying the
   * SHA-256 of the downloaded blob against the manifest's recorded hash.
   *
   * Failure modes:
   *   - `PATH_NOT_IN_SNAPSHOT` — the materialized state has no entry for path
   *   - `CONTENT_HASH_MISMATCH` — downloaded bytes don't hash to manifest hash
   *   - `ChainError` propagated from materializeVaultStateAt
   *
   * No side-effects on failure — all state lives in returned values.
   */
  async fetchContent(snapshotId: string, path: string): Promise<Uint8Array> {
    if (!this.deps.dropbox) {
      throw new Error('fetchContent requires a DropboxByteReader dependency');
    }

    const state = await this.materializeVaultStateAt(snapshotId);
    const entry = state[path];
    if (!entry) {
      throw new PathError(
        'PATH_NOT_IN_SNAPSHOT',
        `Path "${path}" is not present at snapshot ${snapshotId}`,
        false,
      );
    }

    // Need the manifest at the target snapshot to resolve vault_prefix for
    // the content path. The loader already cached it during materialize.
    const manifest = await this.deps.loader.loadManifest(snapshotId);
    const t0 = Date.now();
    const bytes = await this.deps.dropbox.downloadBytes(
      contentPath(manifest.vault_prefix, entry.hash),
    );
    this.deps.logger.debug('restore_blob_fetched', {
      snapshot_id: snapshotId,
      bytes: bytes.byteLength,
      ms: Date.now() - t0,
    });
    const actualHash = await this.hasher(bytes);
    if (actualHash !== entry.hash) {
      throw new CorruptionError(
        'CONTENT_HASH_MISMATCH',
        `Content hash mismatch for ${path}@${snapshotId}: expected ${entry.hash}, got ${actualHash}`,
        false,
      );
    }
    return bytes;
  }

  /**
   * Reconstruct the vault state as it was at the target snapshot. Walks from
   * target up through `parent_id` links to the nearest Full, then replays
   * oldest→newest applying renames, file additions/modifications, and
   * deletions (in that order).
   *
   * Throws `ChainError('CHAIN_BROKEN')` if the chain cannot reach a Full.
   */
  async materializeVaultStateAt(targetSnapshotId: string): Promise<Record<string, FileEntry>> {
    const t0 = Date.now();
    const chain = await this.loadChainToFull(targetSnapshotId);
    const chainLoadedMs = Date.now() - t0;

    // chain is newest→oldest ending in Full. Replay oldest→newest.
    chain.reverse();

    const state: Record<string, FileEntry> = { ...chain[0].files };

    for (let i = 1; i < chain.length; i++) {
      const m = chain[i];

      // 1. Renames first — an adjacent file entry in m.files for the same
      //    path is an overwrite, but the logical rename changes the path
      //    identity before the write applies.
      for (const { from, to } of m.renames) {
        if (!state[from]) continue; // idempotent — nothing to rename
        if (state[to]) {
          // Rename-to-collision — corruption-resilient: skip + warn, do not
          // abort the replay. Matches SDD edge case.
          this.deps.logger.warn('rename_to_collision', { snapshot_id: m.id, from, to });
          continue;
        }
        state[to] = state[from];
        delete state[from];
      }

      // 2. Adds / modifies overwrite the state.
      for (const [p, entry] of Object.entries(m.files)) {
        state[p] = entry;
      }

      // 3. Explicit deletes tombstone.
      for (const p of m.deleted) {
        delete state[p];
      }
    }

    this.deps.logger.debug('materialize_done', {
      snapshot_id: targetSnapshotId,
      chain_length: chain.length,
      file_count: Object.keys(state).length,
      chain_load_ms: chainLoadedMs,
      total_ms: Date.now() - t0,
    });
    return state;
  }

  /**
   * Rename-aware version history for a single path, implementing Algorithm 3
   * (revised for ROB-004) via VersionWalker. Path reuse after a rename-out
   * does NOT contaminate history.
   *
   * The caller provides the manifest chain in newest→oldest order (typically
   * the output of a snapshot-index walk). This function is pure over that
   * chain — cache concerns live in the caller.
   */
  listVersionsForPath(currentPath: string, manifests: SnapshotManifest[]): VersionEntry[] {
    const walker = new VersionWalker(currentPath);
    const versions = manifests.flatMap((m) => walker.add(m));

    // Sort newest-first by created_at. Stable + deterministic.
    versions.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    return versions;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async loadChainToFull(targetSnapshotId: string): Promise<SnapshotManifest[]> {
    const chain: SnapshotManifest[] = [];
    const seen = new Set<string>();
    let cursor: string | null = targetSnapshotId;

    while (cursor) {
      if (seen.has(cursor)) {
        throw new ChainError(
          'CHAIN_BROKEN',
          `Cycle detected in snapshot chain at ${cursor}`,
          false,
        );
      }
      seen.add(cursor);
      let m: SnapshotManifest;
      try {
        m = await this.deps.loader.loadManifest(cursor);
      } catch (err) {
        // A missing parent manifest mid-walk means the chain is broken — the
        // user's Dropbox folder lost data. Convert the raw "Path not found:
        // path" PathError into a ChainError so the BackupBrowserView shows
        // its friendly recovery hint instead of a SDK-leaked path lookup tag.
        if (err instanceof PathError && err.code === 'PATH_NOT_FOUND') {
          throw new ChainError(
            'CHAIN_BROKEN',
            `Manifest ${cursor} missing on Dropbox — backup chain is broken; run a Full backup to recover`,
            false,
            err,
          );
        }
        throw err;
      }
      chain.push(m);
      if (m.type === 'full') break;
      cursor = m.parent_id;
    }

    if (chain.length === 0 || chain[chain.length - 1].type !== 'full') {
      throw new ChainError(
        'CHAIN_BROKEN',
        `No Full ancestor found for snapshot ${targetSnapshotId}`,
        false,
      );
    }
    return chain;
  }
}
