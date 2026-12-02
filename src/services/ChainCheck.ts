// ChainCheck — decides whether the backup chain behind the newest snapshot is
// damaged or merely long (spec 004, ADR-2). The old per-link walk in
// BackupService downloaded one manifest per INC and treated a long chain as
// broken; here length and damage are separate outcomes. The pure core works on
// the snapshot index plus one listing of snapshots/, so a healthy chain of any
// length costs a single list_folder call and no manifest downloads.

import type { DropboxClient, ListFolderEntry } from '../infra/DropboxClient';
import { PathError } from '../model/Errors';
import type { SnapshotIndexEntry } from '../model/SnapshotIndex';
import { snapshotPath, snapshotsDir } from '../util/paths';

/** Loop guard. Damage beyond it is reported as `too_long`; the highest chain limit is 500. */
export const CHAIN_CHECK_MAX_DEPTH = 10_000;

export type ChainDamageReason = 'missing_manifest' | 'cycle' | 'invalid_schema';

export interface ChainEntry {
  type: 'full' | 'inc';
  parent_id: string | null;
}

export type ChainCheckResult =
  /** `length` = INCs from the start id to its FULL. */
  | { status: 'intact'; length: number }
  /** Loop guard hit — NOT damage. */
  | { status: 'too_long'; lengthAtLeast: number }
  | { status: 'damaged'; reason: ChainDamageReason; missingId: string | null; referrerId: string; walkedDepth: number };

export type ChainCheckStep = ChainCheckResult | { status: 'needs_manifest'; id: string; incsSoFar: number };

export interface ChainCheckInput {
  startId: string;
  entries: ReadonlyMap<string, ChainEntry>;
  existingIds: ReadonlySet<string>;
  maxDepth: number;
}

/** `list_calls` counts DropboxClient.listFolder calls (it paginates internally). */
export interface ChainCheckStats {
  list_calls: number;
  manifest_downloads: number;
}

export interface ChainCheckDeps {
  dropbox: Pick<DropboxClient, 'listFolder' | 'downloadJson'>;
  vaultPrefix: string;
  /** Session-cached snapshot index. Absent → no listing; walk by per-link downloads. */
  listSnapshotEntries?: () => Promise<SnapshotIndexEntry[]>;
}

function damaged(
  reason: ChainDamageReason,
  missingId: string | null,
  referrerId: string,
  walkedDepth: number,
): ChainCheckResult {
  return { status: 'damaged', reason, missingId, referrerId, walkedDepth };
}

/**
 * Pure core: walk parent links from `startId` using only the index entries
 * and the set of manifests that exist. Returns `needs_manifest` when a link
 * exists but the index does not know it yet (stale index).
 */
export function checkChainCore(input: ChainCheckInput): ChainCheckStep {
  const { startId, entries, existingIds, maxDepth } = input;
  const seen = new Set<string>();
  let cursor: string | null = startId;
  let referrer = startId;
  let incs = 0;
  while (cursor !== null) {
    if (incs >= maxDepth) return { status: 'too_long', lengthAtLeast: incs };
    if (seen.has(cursor)) return damaged('cycle', cursor, referrer, incs);
    seen.add(cursor);
    if (!existingIds.has(cursor)) return damaged('missing_manifest', cursor, referrer, incs);
    const entry = entries.get(cursor);
    if (!entry) return { status: 'needs_manifest', id: cursor, incsSoFar: incs };
    if (entry.type === 'full') return { status: 'intact', length: incs };
    if (entry.parent_id === null) return damaged('invalid_schema', null, cursor, incs);
    incs += 1;
    referrer = cursor;
    cursor = entry.parent_id;
  }
  // Unreachable: cursor never becomes null (a null parent_id returns above). Type-narrowing fallback only.
  return damaged('invalid_schema', null, referrer, incs);
}

/** `listFolder` returns `path_display`, so ids from the listing are compared case-insensitively. */
class CaseInsensitiveIdSet extends Set<string> {
  override add(id: string): this {
    return super.add(id.toLowerCase());
  }
  override has(id: string): boolean {
    return super.has(id.toLowerCase());
  }
}

/** Per-link mode: existence is proven by the download itself, so every id "exists" up front. */
class AlwaysExistsSet extends Set<string> {
  override has(): boolean {
    return true;
  }
}

function idFromListingPath(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base.slice(0, base.length - '.json'.length);
}

async function listSnapshotIds(deps: ChainCheckDeps): Promise<ReadonlySet<string>> {
  let listing: ListFolderEntry[];
  try {
    listing = await deps.dropbox.listFolder(snapshotsDir(deps.vaultPrefix));
  } catch (err) {
    // A missing snapshots/ folder with a local index is real damage: the start id will be missing.
    if (err instanceof PathError && err.code === 'PATH_NOT_FOUND') return new CaseInsensitiveIdSet();
    throw err;
  }
  const ids = listing
    .filter((e) => e.tag === 'file' && e.path.toLowerCase().endsWith('.json'))
    .map((e) => idFromListingPath(e.path));
  return new CaseInsensitiveIdSet(ids);
}

/** Download one manifest; `null` when it does not exist. Other errors propagate. */
async function downloadEntry(deps: ChainCheckDeps, id: string): Promise<ChainEntry | null> {
  let manifest: { type?: unknown; parent_id?: unknown };
  try {
    manifest = await deps.dropbox.downloadJson<{ type?: unknown; parent_id?: unknown }>(
      snapshotPath({ vault_prefix: deps.vaultPrefix, id }),
    );
  } catch (err) {
    if (err instanceof PathError && err.code === 'PATH_NOT_FOUND') return null;
    throw err;
  }
  if (manifest.type === 'full') return { type: 'full', parent_id: null };
  // Same as the old walk: anything not FULL needs a string parent, else invalid_schema.
  return { type: 'inc', parent_id: typeof manifest.parent_id === 'string' ? manifest.parent_id : null };
}

/** The id that pointed at `target` on the walk from `segmentStart` (or `segmentReferrer` if target is the start). */
function referrerOf(
  segmentStart: string,
  segmentReferrer: string,
  target: string,
  entries: ReadonlyMap<string, ChainEntry>,
): string {
  let cursor = segmentStart;
  if (cursor === target) return segmentReferrer;
  for (;;) {
    const parent = entries.get(cursor)?.parent_id ?? null;
    if (parent === null || parent === target) return cursor;
    cursor = parent;
  }
}

/** Shift a segment result back into whole-chain coordinates. */
function offsetResult(result: ChainCheckResult, offset: number): ChainCheckResult {
  switch (result.status) {
    case 'intact':
      return { status: 'intact', length: result.length + offset };
    case 'too_long':
      return { status: 'too_long', lengthAtLeast: result.lengthAtLeast + offset };
    case 'damaged':
      return { ...result, walkedDepth: result.walkedDepth + offset };
  }
}

/**
 * I/O wrapper. With `listSnapshotEntries`: one listing of snapshots/ plus the
 * index; each `needs_manifest` downloads that single manifest and the walk
 * resumes from it. Without it: no listing, every link is downloaded (existence
 * = download succeeds). Listing/download errors other than PATH_NOT_FOUND propagate.
 */
export async function checkChain(
  deps: ChainCheckDeps,
  startId: string,
): Promise<{ result: ChainCheckResult; stats: ChainCheckStats }> {
  const stats: ChainCheckStats = { list_calls: 0, manifest_downloads: 0 };
  const entries = new Map<string, ChainEntry>();
  let existingIds: ReadonlySet<string>;

  if (deps.listSnapshotEntries) {
    stats.list_calls += 1;
    existingIds = await listSnapshotIds(deps);
    for (const e of await deps.listSnapshotEntries()) {
      entries.set(e.id, { type: e.type, parent_id: e.parent_id });
    }
  } else {
    existingIds = new AlwaysExistsSet();
  }

  // The walk runs in segments: each `needs_manifest` ends one and the next
  // resumes from the downloaded link, so the core never re-walks known links.
  let segmentStart = startId;
  let segmentReferrer = startId;
  let offset = 0;
  for (;;) {
    const step = checkChainCore({
      startId: segmentStart,
      entries,
      existingIds,
      maxDepth: CHAIN_CHECK_MAX_DEPTH - offset,
    });
    if (step.status !== 'needs_manifest') return { result: offsetResult(step, offset), stats };

    const referrer = referrerOf(segmentStart, segmentReferrer, step.id, entries);
    stats.manifest_downloads += 1;
    const entry = await downloadEntry(deps, step.id);
    const depth = offset + step.incsSoFar;
    if (entry === null) {
      return { result: damaged('missing_manifest', step.id, referrer, depth), stats };
    }
    entries.set(step.id, entry);
    segmentStart = step.id;
    segmentReferrer = referrer;
    offset = depth;
  }
}
