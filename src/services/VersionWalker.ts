// VersionWalker — the single implementation of the rename-aware version walk
// (Algorithm 3, revised for ROB-004). It exists so history can be built
// incrementally: HistoryLoader feeds manifests one at a time as they arrive
// (spec 003 ADR-5), while RestoreService.listVersionsForPath feeds a whole
// chain and sorts the result. Both therefore share identical rename
// attribution.
//
// Alias lifetimes are tracked by feed position. An alias's liveSinceIndex is
// the oldest position where it is still valid; `Infinity` means "valid for
// every manifest still to come", which is equivalent to the former
// `manifests.length - 1` because no position ever exceeds the chain length.

import type { SnapshotManifest } from '../model/Manifest';
import type { VersionEntry } from './RestoreService';

interface AliasInfo {
  liveSinceIndex: number;
  renamedAtIso: string | null;
}

export class VersionWalker {
  /** Insertion order is load-bearing: it is the order versions are emitted within one manifest. */
  private readonly aliases = new Map<string, AliasInfo>();
  /** Number of manifests fed so far = position of the next manifest. */
  private position = 0;

  constructor(private readonly currentPath: string) {
    this.aliases.set(currentPath, { liveSinceIndex: Infinity, renamedAtIso: null });
  }

  /**
   * Feed the next manifest (strictly newest → oldest). Returns the versions it
   * contributes, in alias-map insertion order.
   */
  add(manifest: SnapshotManifest): VersionEntry[] {
    const i = this.position++;
    this.reverseApplyRenames(manifest, i);
    return this.collect(manifest, i);
  }

  /**
   * Iterate renames in reverse to respect multi-rename-in-one-manifest
   * ordering. Aliases are never deleted, so expired aliases keep blocking both
   * branch conditions. Both names tracked → corruption or complex rename; skip.
   */
  private reverseApplyRenames(manifest: SnapshotManifest, i: number): void {
    for (let r = manifest.renames.length - 1; r >= 0; r--) {
      const { from, to } = manifest.renames[r];
      const toInfo = this.aliases.get(to);
      const fromInfo = this.aliases.get(from);
      if (toInfo !== undefined && fromInfo === undefined) {
        // `to` came from `from`: older manifests hold it under the old name.
        this.aliases.set(from, { liveSinceIndex: Infinity, renamedAtIso: manifest.created_at });
        this.aliases.set(to, { ...toInfo, liveSinceIndex: i });
      } else if (fromInfo !== undefined && toInfo === undefined) {
        // Path reuse (ROB-004): the tracked `from` was renamed away before
        // this manifest, so older same-named entries are another lineage.
        this.aliases.set(from, { ...fromInfo, liveSinceIndex: i });
      }
    }
  }

  private collect(manifest: SnapshotManifest, i: number): VersionEntry[] {
    const versions: VersionEntry[] = [];
    for (const [alias, info] of this.aliases) {
      if (i > info.liveSinceIndex) continue; // alias expired for older manifests
      const entry = manifest.files[alias];
      if (!entry) continue;
      const isCurrent = alias === this.currentPath;
      versions.push({
        snapshot_id: manifest.id,
        path: alias,
        hash: entry.hash,
        size: entry.size,
        created_at: manifest.created_at,
        currentPath: this.currentPath,
        priorPath: isCurrent ? null : alias,
        renamedAt: isCurrent ? null : info.renamedAtIso,
      });
    }
    return versions;
  }
}
