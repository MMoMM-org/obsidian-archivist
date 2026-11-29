// ManifestMatch — the ADR-3 check that a manifest is the one its index entry
// describes (spec 003). ManifestCache applies it to every memory hit, disk copy
// and download before serving or persisting it.
//
// Why a module of its own: the file-hash set of a full manifest has thousands
// of entries, and a memory hit re-validates the same object every time. The
// set is memoized per manifest object (WeakMap), so repeated hits cost one
// lookup instead of a rebuild. Manifests are treated as immutable once parsed,
// which is what makes the memo safe.

import type { SnapshotManifest } from '../model/Manifest';
import type { SnapshotIndexEntry } from '../model/SnapshotIndex';

const hashSets = new WeakMap<SnapshotManifest, ReadonlySet<string>>();

function hashSetOf(m: SnapshotManifest): ReadonlySet<string> {
  let hashes = hashSets.get(m);
  if (!hashes) {
    hashes = new Set(Object.values(m.files).map((f) => f.hash));
    hashSets.set(m, hashes);
  }
  return hashes;
}

/**
 * True when `m` is the manifest `e` describes. The index stores
 * `blob_hashes = uniqueHashes(manifest)` (BackupService), so the file-hash
 * set must equal it exactly: a swapped hash would restore a different blob.
 */
export function matchesEntry(m: SnapshotManifest, e: SnapshotIndexEntry, prefix: string): boolean {
  if (m.id !== e.id || m.type !== e.type || m.parent_id !== e.parent_id) return false;
  if (m.created_at !== e.created_at || m.device_id !== e.device_id || m.vault_prefix !== prefix) return false;
  const hashes = hashSetOf(m);
  return hashes.size === e.blob_hashes.length && e.blob_hashes.every((h) => hashes.has(h));
}
