// Frozen copy of RestoreService.listVersionsForPath as it stood before the
// VersionWalker extraction (spec 003, T1.3). It is the equivalence oracle for
// tests/services/version-walker.test.ts — do NOT edit or "fix" it; any change
// would silently redefine what "unchanged rename attribution" means.
// The logic is copied verbatim; only the explanatory comments were dropped
// (see git history of src/services/RestoreService.ts for them).

import type { SnapshotManifest } from '../../src/model/Manifest';
import type { VersionEntry } from '../../src/services/RestoreService';

export function legacyListVersionsForPath(
  currentPath: string,
  manifests: SnapshotManifest[],
): VersionEntry[] {
  if (manifests.length === 0) return [];

  const aliases = new Map<string, { liveSinceIndex: number; renamedAtIso: string | null }>();
  aliases.set(currentPath, { liveSinceIndex: manifests.length - 1, renamedAtIso: null });

  const versions: VersionEntry[] = [];

  for (let i = 0; i < manifests.length; i++) {
    const m = manifests[i];

    for (let r = m.renames.length - 1; r >= 0; r--) {
      const { from, to } = m.renames[r];
      const toInfo = aliases.get(to);
      const fromInfo = aliases.get(from);
      if (toInfo !== undefined && fromInfo === undefined) {
        aliases.set(from, { liveSinceIndex: manifests.length - 1, renamedAtIso: m.created_at });
        aliases.set(to, { ...toInfo, liveSinceIndex: i });
      } else if (fromInfo !== undefined && toInfo === undefined) {
        aliases.set(from, { ...fromInfo, liveSinceIndex: i });
      }
    }

    for (const [alias, info] of aliases) {
      if (i > info.liveSinceIndex) continue;
      const entry = m.files[alias];
      if (!entry) continue;
      versions.push({
        snapshot_id: m.id,
        path: alias,
        hash: entry.hash,
        size: entry.size,
        created_at: m.created_at,
        currentPath,
        priorPath: alias === currentPath ? null : alias,
        renamedAt: alias === currentPath ? null : info.renamedAtIso,
      });
    }
  }

  versions.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  return versions;
}
