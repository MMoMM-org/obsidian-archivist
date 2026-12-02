// Spec 004 T1.2 — ChainCheck: length-agnostic chain validation.
//
// Core cases follow the SDD traced walkthrough ("Implementation Examples —
// Chain check core (pure)"); wrapper cases run against a fake Dropbox that
// records listFolder / downloadJson calls.

import { describe, expect, it, vi } from 'vitest';
import {
  CHAIN_CHECK_MAX_DEPTH,
  checkChain,
  checkChainCore,
  type ChainCheckDeps,
  type ChainEntry,
} from '../../src/services/ChainCheck';
import { NetworkError, PathError } from '../../src/model/Errors';
import type { ListFolderEntry } from '../../src/infra/DropboxClient';
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { snapshotPath, snapshotsDir } from '../../src/util/paths';

const VAULT_PREFIX = 'test-vault';
const SNAPSHOTS_DIR = snapshotsDir(VAULT_PREFIX);

// ---------------------------------------------------------------------------
// Id + chain builders
// ---------------------------------------------------------------------------

const BASE_MS = Date.UTC(2026, 0, 1, 0, 0);

/** Valid snapshot id (SNAPSHOT_ID_RE), one minute apart — stays valid far past 99 INCs. */
function snapId(minute: number, type: 'full' | 'inc'): string {
  const iso = new Date(BASE_MS + minute * 60_000).toISOString(); // 2026-01-01T00:00:00.000Z
  return `${iso.slice(0, 10)}T${iso.slice(11, 13)}-${iso.slice(14, 16)}-${type}`;
}

interface Chain {
  /** Newest first: chain.ids[0] is the head INC, the last id is the FULL. */
  ids: string[];
  fullId: string;
  headId: string;
  entries: Map<string, ChainEntry>;
}

/** A FULL followed by `incs` INCs, each INC pointing at its predecessor. */
function buildChain(incs: number): Chain {
  const fullId = snapId(0, 'full');
  const entries = new Map<string, ChainEntry>([[fullId, { type: 'full', parent_id: null }]]);
  const oldestFirst = [fullId];
  for (let i = 1; i <= incs; i += 1) {
    const id = snapId(i, 'inc');
    entries.set(id, { type: 'inc', parent_id: oldestFirst[oldestFirst.length - 1] });
    oldestFirst.push(id);
  }
  const ids = [...oldestFirst].reverse();
  return { ids, fullId, headId: ids[0], entries };
}

function core(startId: string, entries: Map<string, ChainEntry>, existing: Iterable<string>, maxDepth = CHAIN_CHECK_MAX_DEPTH) {
  return checkChainCore({ startId, entries, existingIds: new Set(existing), maxDepth });
}

// ---------------------------------------------------------------------------
// Core (pure) — SDD traced walkthrough
// ---------------------------------------------------------------------------

describe('checkChainCore — traced walkthrough', () => {
  it('normal: 3 INCs to a FULL → intact, length 3', () => {
    const c = buildChain(3);
    expect(core(c.headId, c.entries, c.ids)).toEqual({ status: 'intact', length: 3 });
  });

  it('long intact chain: 670 INCs → intact, length 670 (length is not damage)', () => {
    const c = buildChain(670);
    expect(core(c.headId, c.entries, c.ids)).toEqual({ status: 'intact', length: 670 });
  });

  it('missing manifest: i2 absent from listing → damaged missing_manifest, missingId i2, referrer i3', () => {
    const c = buildChain(3);
    const [i3, i2] = c.ids;
    const existing = c.ids.filter((id) => id !== i2);
    expect(core(i3, c.entries, existing)).toEqual({
      status: 'damaged',
      reason: 'missing_manifest',
      missingId: i2,
      referrerId: i3,
      walkedDepth: 1,
    });
  });

  it('cycle: i2 → i1 → i2 → damaged cycle', () => {
    const i1 = snapId(1, 'inc');
    const i2 = snapId(2, 'inc');
    const entries = new Map<string, ChainEntry>([
      [i2, { type: 'inc', parent_id: i1 }],
      [i1, { type: 'inc', parent_id: i2 }],
    ]);
    const result = core(i2, entries, [i1, i2]);
    expect(result).toMatchObject({ status: 'damaged', reason: 'cycle', missingId: i2, referrerId: i1, walkedDepth: 2 });
  });

  it('stale index: start id exists but is absent from entries → needs_manifest', () => {
    const c = buildChain(3);
    const i4 = snapId(4, 'inc');
    expect(core(i4, c.entries, [i4, ...c.ids])).toEqual({ status: 'needs_manifest', id: i4, incsSoFar: 0 });
  });

  it('stale index mid-chain: reports incsSoFar at the unknown link', () => {
    const c = buildChain(3);
    const [, i2] = c.ids;
    c.entries.delete(i2);
    expect(core(c.headId, c.entries, c.ids)).toEqual({ status: 'needs_manifest', id: i2, incsSoFar: 1 });
  });

  it('INC with parent_id null → damaged invalid_schema (missingId null, referrer = that INC)', () => {
    const c = buildChain(3);
    const [, i2] = c.ids;
    c.entries.set(i2, { type: 'inc', parent_id: null });
    expect(core(c.headId, c.entries, c.ids)).toEqual({
      status: 'damaged',
      reason: 'invalid_schema',
      missingId: null,
      referrerId: i2,
      walkedDepth: 1,
    });
  });

  it('loop guard reached → too_long with lengthAtLeast = maxDepth (not damage)', () => {
    const c = buildChain(10);
    expect(core(c.headId, c.entries, c.ids, 5)).toEqual({ status: 'too_long', lengthAtLeast: 5 });
  });

  it('start at a FULL → intact, length 0', () => {
    const c = buildChain(3);
    expect(core(c.fullId, c.entries, c.ids)).toEqual({ status: 'intact', length: 0 });
  });
});

describe('checkChainCore — boundaries', () => {
  it('exactly 10 000 INCs → too_long, lengthAtLeast 10 000 (guard checked before the FULL test)', () => {
    const c = buildChain(10_000);
    expect(CHAIN_CHECK_MAX_DEPTH).toBe(10_000);
    expect(core(c.headId, c.entries, c.ids)).toEqual({ status: 'too_long', lengthAtLeast: 10_000 });
  });

  it('9 999 INCs → still intact', () => {
    const c = buildChain(9_999);
    expect(core(c.headId, c.entries, c.ids)).toEqual({ status: 'intact', length: 9_999 });
  });

  it('damage at depth 400 of a 670-INC chain → damaged missing_manifest (damage wins over length)', () => {
    const c = buildChain(670);
    const missing = c.ids[400];
    const existing = c.ids.filter((id) => id !== missing);
    expect(core(c.headId, c.entries, existing)).toEqual({
      status: 'damaged',
      reason: 'missing_manifest',
      missingId: missing,
      referrerId: c.ids[399],
      walkedDepth: 400,
    });
  });
});

// ---------------------------------------------------------------------------
// Wrapper — fake Dropbox
// ---------------------------------------------------------------------------

interface FakeDropbox {
  listFolder: ReturnType<typeof vi.fn>;
  downloadJson: ReturnType<typeof vi.fn>;
}

/**
 * Fake Dropbox holding one manifest per chain entry under snapshots/.
 * `stored` controls which manifests exist; `listing` overrides the raw listing.
 */
function makeDropbox(chain: Chain, opts: { stored?: string[]; listing?: ListFolderEntry[] } = {}): FakeDropbox {
  const stored = new Set(opts.stored ?? chain.ids);
  const byPath = new Map<string, { id: string; type: string; parent_id: string | null }>();
  for (const id of stored) {
    const e = chain.entries.get(id);
    if (e) byPath.set(snapshotPath({ vault_prefix: VAULT_PREFIX, id }), { id, ...e });
  }
  const listing: ListFolderEntry[] =
    opts.listing ?? [...stored].map((id) => ({ tag: 'file', path: `/${SNAPSHOTS_DIR}/${id}.json` }));
  return {
    listFolder: vi.fn(() => Promise.resolve(listing)),
    downloadJson: vi.fn((path: string) => {
      const m = byPath.get(path);
      if (!m) return Promise.reject(new PathError('PATH_NOT_FOUND', `not found: ${path}`, false));
      return Promise.resolve(m);
    }),
  };
}

function indexEntries(chain: Chain, ids: string[] = chain.ids): SnapshotIndexEntry[] {
  return ids.map((id) => {
    const e = chain.entries.get(id);
    if (!e) throw new Error(`no entry ${id}`);
    return { id, type: e.type, parent_id: e.parent_id, created_at: '2026-01-01T00:00:00.000Z', device_id: 'dev', blob_hashes: [] };
  });
}

function deps(dropbox: FakeDropbox, listSnapshotEntries?: () => Promise<SnapshotIndexEntry[]>): ChainCheckDeps {
  return {
    dropbox: dropbox as unknown as ChainCheckDeps['dropbox'],
    vaultPrefix: VAULT_PREFIX,
    listSnapshotEntries,
  };
}

describe('checkChain — with listSnapshotEntries (listing mode)', () => {
  it('complete 500-INC index → exactly one listFolder call, zero downloads, intact 500', async () => {
    const c = buildChain(500);
    const dbx = makeDropbox(c);
    const { result, stats } = await checkChain(deps(dbx, () => Promise.resolve(indexEntries(c))), c.headId);
    expect(result).toEqual({ status: 'intact', length: 500 });
    expect(dbx.listFolder).toHaveBeenCalledTimes(1);
    expect(dbx.listFolder).toHaveBeenCalledWith(SNAPSHOTS_DIR);
    expect(dbx.downloadJson).not.toHaveBeenCalled();
    expect(stats).toEqual({ list_calls: 1, manifest_downloads: 0 });
  });

  it('needs_manifest → downloads exactly that manifest and resumes the walk', async () => {
    const c = buildChain(5);
    const dbx = makeDropbox(c);
    const staleIndex = indexEntries(c, c.ids.slice(1)); // newest INC missing from the index
    const { result, stats } = await checkChain(deps(dbx, () => Promise.resolve(staleIndex)), c.headId);
    expect(result).toEqual({ status: 'intact', length: 5 });
    expect(dbx.downloadJson).toHaveBeenCalledTimes(1);
    expect(dbx.downloadJson).toHaveBeenCalledWith(snapshotPath({ vault_prefix: VAULT_PREFIX, id: c.headId }));
    expect(stats).toEqual({ list_calls: 1, manifest_downloads: 1 });
  });

  it('resumes with correct depth when a stale link sits mid-chain', async () => {
    const c = buildChain(6);
    const dbx = makeDropbox(c);
    const staleIndex = indexEntries(c, c.ids.filter((_, i) => i !== 3));
    const { result, stats } = await checkChain(deps(dbx, () => Promise.resolve(staleIndex)), c.headId);
    expect(result).toEqual({ status: 'intact', length: 6 });
    expect(stats.manifest_downloads).toBe(1);
  });

  it('reports damage depth and referrer across a resumed walk', async () => {
    const c = buildChain(6);
    // The listing (stale) still shows every id, but the link at depth 2 is neither in the
    // index nor downloadable → resumed walk must report it with the original depth/referrer.
    const dbx = makeDropbox(c, {
      stored: c.ids.filter((_, i) => i !== 2),
      listing: c.ids.map((id) => ({ tag: 'file', path: `/${SNAPSHOTS_DIR}/${id}.json` })),
    });
    const staleIndex = indexEntries(c, c.ids.filter((_, i) => i !== 2));
    const { result } = await checkChain(deps(dbx, () => Promise.resolve(staleIndex)), c.headId);
    expect(result).toEqual({
      status: 'damaged',
      reason: 'missing_manifest',
      missingId: c.ids[2],
      referrerId: c.ids[1],
      walkedDepth: 2,
    });
  });

  it('loop guard counts INCs walked before a resume: stale link at depth 2, chain past the guard → too_long', async () => {
    const c = buildChain(CHAIN_CHECK_MAX_DEPTH + 1);
    const dbx = makeDropbox(c);
    const staleIndex = indexEntries(c, c.ids.filter((_, i) => i !== 2));
    const { result, stats } = await checkChain(deps(dbx, () => Promise.resolve(staleIndex)), c.headId);
    expect(result).toEqual({ status: 'too_long', lengthAtLeast: CHAIN_CHECK_MAX_DEPTH });
    expect(stats).toEqual({ list_calls: 1, manifest_downloads: 1 });
  });

  it('downloaded manifest is PATH_NOT_FOUND → damaged missing_manifest', async () => {
    const c = buildChain(3);
    const dbx = makeDropbox(c, {
      stored: c.ids.slice(1),
      listing: c.ids.map((id) => ({ tag: 'file', path: `/${SNAPSHOTS_DIR}/${id}.json` })),
    });
    const { result, stats } = await checkChain(deps(dbx, () => Promise.resolve(indexEntries(c, c.ids.slice(1)))), c.headId);
    expect(result).toEqual({
      status: 'damaged',
      reason: 'missing_manifest',
      missingId: c.headId,
      referrerId: c.headId,
      walkedDepth: 0,
    });
    expect(stats).toEqual({ list_calls: 1, manifest_downloads: 1 });
  });

  it('listing filters non-.json entries and folders', async () => {
    const c = buildChain(2);
    const [i2] = c.ids;
    // i2 only appears as a folder and as a non-.json file → it does not exist.
    const listing: ListFolderEntry[] = [
      { tag: 'folder', path: `/${SNAPSHOTS_DIR}/${i2}.json` },
      { tag: 'file', path: `/${SNAPSHOTS_DIR}/${i2}.json.tmp` },
      ...c.ids.slice(1).map((id): ListFolderEntry => ({ tag: 'file', path: `/${SNAPSHOTS_DIR}/${id}.json` })),
    ];
    const dbx = makeDropbox(c, { listing });
    const { result } = await checkChain(deps(dbx, () => Promise.resolve(indexEntries(c))), i2);
    expect(result).toMatchObject({ status: 'damaged', reason: 'missing_manifest', missingId: i2 });
    expect(dbx.downloadJson).not.toHaveBeenCalled();
  });

  it('matches ids case-insensitively against path_display casing', async () => {
    const c = buildChain(3);
    const listing: ListFolderEntry[] = c.ids.map((id) => ({
      tag: 'file',
      path: `/${SNAPSHOTS_DIR.toUpperCase()}/${id.toUpperCase()}.JSON`,
    }));
    const dbx = makeDropbox(c, { listing });
    const { result } = await checkChain(deps(dbx, () => Promise.resolve(indexEntries(c))), c.headId);
    expect(result).toEqual({ status: 'intact', length: 3 });
  });

  it('listing PATH_NOT_FOUND → empty id set → start id missing → damaged missing_manifest', async () => {
    const c = buildChain(3);
    const dbx = makeDropbox(c);
    dbx.listFolder.mockRejectedValueOnce(new PathError('PATH_NOT_FOUND', 'no snapshots/', false));
    const { result, stats } = await checkChain(deps(dbx, () => Promise.resolve(indexEntries(c))), c.headId);
    expect(result).toEqual({
      status: 'damaged',
      reason: 'missing_manifest',
      missingId: c.headId,
      referrerId: c.headId,
      walkedDepth: 0,
    });
    expect(stats).toEqual({ list_calls: 1, manifest_downloads: 0 });
  });

  it('other listing errors propagate', async () => {
    const c = buildChain(3);
    const dbx = makeDropbox(c);
    const boom = new NetworkError('NETWORK', 'offline', true);
    dbx.listFolder.mockRejectedValueOnce(boom);
    await expect(checkChain(deps(dbx, () => Promise.resolve(indexEntries(c))), c.headId)).rejects.toBe(boom);
  });

  it('other download errors during needs_manifest propagate', async () => {
    const c = buildChain(3);
    const dbx = makeDropbox(c);
    const boom = new NetworkError('NETWORK', 'offline', true);
    dbx.downloadJson.mockRejectedValueOnce(boom);
    await expect(
      checkChain(deps(dbx, () => Promise.resolve(indexEntries(c, c.ids.slice(1)))), c.headId),
    ).rejects.toBe(boom);
  });
});

describe('checkChain — without listSnapshotEntries (per-link download mode)', () => {
  it('does not call listFolder and walks by per-link downloads', async () => {
    const c = buildChain(3);
    const dbx = makeDropbox(c);
    const { result, stats } = await checkChain(deps(dbx), c.headId);
    expect(result).toEqual({ status: 'intact', length: 3 });
    expect(dbx.listFolder).not.toHaveBeenCalled();
    expect(dbx.downloadJson).toHaveBeenCalledTimes(4);
    expect(stats).toEqual({ list_calls: 0, manifest_downloads: 4 });
  });

  it('has no 100-link cap: a 150-INC chain is intact', async () => {
    const c = buildChain(150);
    const dbx = makeDropbox(c);
    const { result, stats } = await checkChain(deps(dbx), c.headId);
    expect(result).toEqual({ status: 'intact', length: 150 });
    expect(stats.manifest_downloads).toBe(151);
  });

  it('loop guard holds across per-link resumes: CHAIN_CHECK_MAX_DEPTH + 1 INCs → too_long', async () => {
    const c = buildChain(CHAIN_CHECK_MAX_DEPTH + 1);
    const dbx = makeDropbox(c);
    const { result, stats } = await checkChain(deps(dbx), c.headId);
    expect(result).toEqual({ status: 'too_long', lengthAtLeast: CHAIN_CHECK_MAX_DEPTH });
    // Links at depth 0..MAX_DEPTH-1 are downloaded; the guard fires before the link at MAX_DEPTH is fetched.
    expect(stats).toEqual({ list_calls: 0, manifest_downloads: CHAIN_CHECK_MAX_DEPTH });
  });

  it('a download PATH_NOT_FOUND is a missing manifest', async () => {
    const c = buildChain(3);
    const [i3, i2] = c.ids;
    const dbx = makeDropbox(c, { stored: c.ids.filter((id) => id !== i2) });
    const { result } = await checkChain(deps(dbx), c.headId);
    expect(result).toEqual({
      status: 'damaged',
      reason: 'missing_manifest',
      missingId: i2,
      referrerId: i3,
      walkedDepth: 1,
    });
    expect(dbx.listFolder).not.toHaveBeenCalled();
  });

  it('a downloaded INC without a string parent_id → damaged invalid_schema', async () => {
    const c = buildChain(2);
    const [i2, i1] = c.ids;
    c.entries.set(i1, { type: 'inc', parent_id: null });
    const dbx = makeDropbox(c);
    const { result } = await checkChain(deps(dbx), i2);
    expect(result).toEqual({
      status: 'damaged',
      reason: 'invalid_schema',
      missingId: null,
      referrerId: i1,
      walkedDepth: 1,
    });
  });

  it('detects a cycle', async () => {
    const i1 = snapId(1, 'inc');
    const i2 = snapId(2, 'inc');
    const chain: Chain = {
      ids: [i2, i1],
      fullId: i1,
      headId: i2,
      entries: new Map<string, ChainEntry>([
        [i2, { type: 'inc', parent_id: i1 }],
        [i1, { type: 'inc', parent_id: i2 }],
      ]),
    };
    const dbx = makeDropbox(chain);
    const { result, stats } = await checkChain(deps(dbx), i2);
    expect(result).toMatchObject({ status: 'damaged', reason: 'cycle' });
    expect(stats.manifest_downloads).toBe(2);
  });
});
