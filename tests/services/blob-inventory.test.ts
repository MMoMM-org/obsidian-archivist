// blob-inventory.test.ts — spec 005 (#178).
//
// Covers the pure building blocks of the reuse inventory:
//   - referencedHashes: the one definition of "referenced", shared with GC
//   - listStoredBlobs:  which blobs are stored under content/, and what the listing cost
//   - planUploads:      split of candidate hashes into upload / reuse
// and the BlobInventory class built from them:
//   - plan:            FULL always refreshes, INC uses the cache; failures fall back to upload-all
//   - recordCommitted / invalidate: cache lifecycle
//   - recheck:         foreign gc_lock refusal, missing blobs
//   - diagnostics:     counts only, never hashes or paths

import { describe, expect, it, vi } from 'vitest';
import {
  BlobInventory,
  GcInProgressError,
  listStoredBlobs,
  planUploads,
  referencedHashes,
} from '../../src/services/BlobInventory';
import type { ListFolderEntry } from '../../src/infra/DropboxClient';
import { ArchivistError, CorruptionError, NetworkError, PathError } from '../../src/model/Errors';
import type { SnapshotIndex, SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { contentFolderPath, contentPath, gcLockPath } from '../../src/util/paths';

const VAULT_PREFIX = 'test-vault';
const CONTENT_FOLDER = contentFolderPath(VAULT_PREFIX);

/** 64-char lowercase hex hash built from a single hex digit. */
function hash(digit: string): string {
  return digit.repeat(64);
}

function indexEntry(id: string, type: 'full' | 'inc', blob_hashes: string[]): SnapshotIndexEntry {
  return {
    id,
    type,
    parent_id: type === 'full' ? null : 'parent',
    created_at: '2026-04-24T10:00:00.000Z',
    device_id: 'aaaa-bbbb-cccc-dddd',
    blob_hashes,
  };
}

function makeIndex(snapshots: SnapshotIndexEntry[]): SnapshotIndex {
  return { schema_version: '1.0', last_updated_at: '2026-04-24T10:00:00.000Z', snapshots };
}

function fakeDropbox(result: { entries: ListFolderEntry[]; requests: number } | Error) {
  return {
    listFolderMeasured: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {
      if (result instanceof Error) throw result;
      return result;
    }),
  };
}

describe('referencedHashes', () => {
  it('is the union of every entry\'s blob_hashes — FULL full set and INC deltas', () => {
    const index = makeIndex([
      indexEntry('FULL-1', 'full', [hash('a'), hash('b')]),
      indexEntry('INC-1', 'inc', [hash('c')]),
      indexEntry('INC-2', 'inc', [hash('b'), hash('d')]),
      indexEntry('FULL-2', 'full', [hash('a'), hash('e')]),
    ]);

    expect(referencedHashes(index)).toEqual(
      new Set([hash('a'), hash('b'), hash('c'), hash('d'), hash('e')]),
    );
  });

  it('is empty for an index without snapshots or without blobs', () => {
    expect(referencedHashes(makeIndex([])).size).toBe(0);
    expect(referencedHashes(makeIndex([indexEntry('FULL-1', 'full', [])])).size).toBe(0);
  });
});

describe('listStoredBlobs', () => {
  it('lists content/ recursively and reports the request count', async () => {
    const dropbox = fakeDropbox({
      entries: [
        { tag: 'file', path: contentPath(VAULT_PREFIX, hash('a')), server_modified: '2026-04-24T09:00:00Z' },
        { tag: 'file', path: contentPath(VAULT_PREFIX, hash('b')) },
      ],
      requests: 3,
    });

    const result = await listStoredBlobs(dropbox, CONTENT_FOLDER);

    expect(dropbox.listFolderMeasured).toHaveBeenCalledTimes(1);
    expect(dropbox.listFolderMeasured).toHaveBeenCalledWith(CONTENT_FOLDER, { recursive: true });
    expect(result.requests).toBe(3);
    expect(result.blobs).toEqual([
      { hash: hash('a'), path: contentPath(VAULT_PREFIX, hash('a')), server_modified: '2026-04-24T09:00:00Z' },
      { hash: hash('b'), path: contentPath(VAULT_PREFIX, hash('b')) },
    ]);
  });

  it('keeps only file entries with a 64-hex name — ignores bucket folders and stray files', async () => {
    const kept = contentPath(VAULT_PREFIX, hash('a'));
    const dropbox = fakeDropbox({
      entries: [
        { tag: 'folder', path: `${CONTENT_FOLDER}/aa` },
        { tag: 'file', path: kept },
        // A folder whose name happens to look like a hash is still not a blob.
        { tag: 'folder', path: `${CONTENT_FOLDER}/bb/${hash('b')}` },
        { tag: 'deleted', path: contentPath(VAULT_PREFIX, hash('c')) },
        { tag: 'file', path: `${CONTENT_FOLDER}/aa/.DS_Store` },
        { tag: 'file', path: `${CONTENT_FOLDER}/aa/${hash('a')}.tmp` },
        { tag: 'file', path: `${CONTENT_FOLDER}/aa/${'a'.repeat(63)}` },
        { tag: 'file', path: `${CONTENT_FOLDER}/aa/${'g'.repeat(64)}` },
        { tag: 'file', path: `${CONTENT_FOLDER}/AA/${'A'.repeat(64)}` },
      ],
      requests: 1,
    });

    const { blobs } = await listStoredBlobs(dropbox, CONTENT_FOLDER);

    expect(blobs).toEqual([{ hash: hash('a'), path: kept }]);
  });

  it('maps a missing content folder to an empty inventory costing one request', async () => {
    const dropbox = fakeDropbox(new PathError('PATH_NOT_FOUND', 'Path not found', false));

    await expect(listStoredBlobs(dropbox, CONTENT_FOLDER)).resolves.toEqual({ blobs: [], requests: 1 });
  });

  it('rethrows other path errors', async () => {
    const conflict = new PathError('PATH_CONFLICT', 'Path conflict', false);

    await expect(listStoredBlobs(fakeDropbox(conflict), CONTENT_FOLDER)).rejects.toBe(conflict);
  });

  it('rethrows non-path errors', async () => {
    const network = new NetworkError('SERVER_ERROR', 'Dropbox 503', true);

    await expect(listStoredBlobs(fakeDropbox(network), CONTENT_FOLDER)).rejects.toBe(network);
  });
});

describe('planUploads', () => {
  it('splits candidates into toUpload and reused', () => {
    const candidates = new Set([hash('a'), hash('b'), hash('c')]);
    const reusable = new Set([hash('b'), hash('d')]);

    const plan = planUploads(candidates, reusable);

    expect(plan.toUpload).toEqual(new Set([hash('a'), hash('c')]));
    expect(plan.reused).toEqual(new Set([hash('b')]));
  });

  it('uploads everything when nothing is reusable', () => {
    const candidates = new Set([hash('a'), hash('b')]);

    const plan = planUploads(candidates, new Set());

    expect(plan.toUpload).toEqual(candidates);
    expect(plan.reused.size).toBe(0);
  });

  it('reuses everything when every candidate is reusable', () => {
    const candidates = new Set([hash('a'), hash('b')]);

    const plan = planUploads(candidates, new Set([hash('a'), hash('b'), hash('c')]));

    expect(plan.toUpload.size).toBe(0);
    expect(plan.reused).toEqual(candidates);
  });

  it('returns two empty sets for no candidates', () => {
    const plan = planUploads(new Set(), new Set([hash('a')]));

    expect(plan.toUpload.size).toBe(0);
    expect(plan.reused.size).toBe(0);
  });

  it('does not mutate its inputs', () => {
    const candidates = new Set([hash('a'), hash('b')]);
    const reusable = new Set([hash('b')]);

    planUploads(candidates, reusable);

    expect(candidates).toEqual(new Set([hash('a'), hash('b')]));
    expect(reusable).toEqual(new Set([hash('b')]));
  });
});

// ---------------------------------------------------------------------------
// BlobInventory class — cache lifecycle, fallback, re-check, diagnostics
// ---------------------------------------------------------------------------

const NOW_MS = Date.parse('2026-04-24T12:00:00.000Z');
const GC_LOCK_PATH = gcLockPath(VAULT_PREFIX);

function contentEntries(digits: string): ListFolderEntry[] {
  return [...digits].map((d) => ({ tag: 'file' as const, path: contentPath(VAULT_PREFIX, hash(d)) }));
}

function hashes(digits: string): Set<string> {
  return new Set([...digits].map(hash));
}

function lockAged(ageMs: number) {
  return {
    schema_version: '1.0',
    started_at: new Date(NOW_MS - ageMs).toISOString(),
    device_id: 'other-device',
  };
}

interface HarnessState {
  index: SnapshotIndex | null | Error;
  listing: { entries: ListFolderEntry[]; requests: number } | Error;
  gcLock?: unknown;
}

function makeHarness(initial: Partial<HarnessState> = {}) {
  const state: HarnessState = {
    index: makeIndex([]),
    listing: { entries: [], requests: 1 },
    ...initial,
  };
  const dropbox = {
    listFolderMeasured: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {
      if (state.listing instanceof Error) throw state.listing;
      return state.listing;
    }),
    // Vault-root listing: how readGcLockState finds out whether a lock exists.
    listFolder: vi.fn(async (_path: string): Promise<ListFolderEntry[]> =>
      state.gcLock === undefined ? [] : [{ tag: 'file', path: `/${GC_LOCK_PATH}` }],
    ),
    downloadJson: vi.fn(async (_path: string) => state.gcLock),
  };
  const snapshotIndexStore = {
    read: vi.fn(async (): Promise<SnapshotIndex | null> => {
      if (state.index instanceof Error) throw state.index;
      return state.index;
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let clock = NOW_MS;
  const inventory = new BlobInventory({
    dropbox: dropbox as never,
    snapshotIndexStore,
    vaultPrefix: VAULT_PREFIX,
    logger,
    now: () => clock,
  });
  const dropboxCalls = () =>
    dropbox.listFolderMeasured.mock.calls.length +
    dropbox.listFolder.mock.calls.length +
    dropbox.downloadJson.mock.calls.length +
    snapshotIndexStore.read.mock.calls.length;
  return {
    state,
    dropbox,
    snapshotIndexStore,
    logger,
    inventory,
    dropboxCalls,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

/** The SDD's traced walkthrough: h was deleted by hand, x is referenced only, y is an orphan. */
function walkthrough() {
  return makeHarness({
    index: makeIndex([
      indexEntry('FULL-1', 'full', [...hashes('abcdef0')]),
      indexEntry('INC-1', 'inc', [hash('1'), hash('2')]),
    ]),
    listing: { entries: contentEntries('abcdef03'), requests: 2 },
  });
}

// Walkthrough letters mapped to hex digits: g→0, h→1 (referenced, not stored),
// x→2 (referenced, not in the vault), y→3 (stored orphan), i→4, j→5 (new).
const VAULT = hashes('abcdef0145');

describe('BlobInventory.plan', () => {
  it('full: reuses referenced ∩ stored, uploads referenced-but-missing and unreferenced hashes', async () => {
    const h = walkthrough();

    const plan = await h.inventory.plan('full', VAULT);

    expect(plan.reused).toEqual(hashes('abcdef0'));
    expect(plan.toUpload).toEqual(hashes('145'));
    expect(plan.fallback).toBe(false);
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledWith(CONTENT_FOLDER, { recursive: true });
  });

  it('full: does not reuse a stored blob the index does not reference', async () => {
    const h = walkthrough();

    const plan = await h.inventory.plan('full', hashes('a3'));

    expect(plan.reused).toEqual(hashes('a'));
    expect(plan.toUpload).toEqual(hashes('3'));
  });

  it('full: reads the index and lists content/ on every call', async () => {
    const h = walkthrough();

    await h.inventory.plan('full', VAULT);
    await h.inventory.plan('full', VAULT);

    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(2);
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledTimes(2);
  });

  it('full: picks up remote changes since the previous build', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    h.state.listing = { entries: contentEntries('ab'), requests: 1 };

    const plan = await h.inventory.plan('full', hashes('abc'));

    expect(plan.reused).toEqual(hashes('ab'));
    expect(plan.toUpload).toEqual(hashes('c'));
  });

  it('inc: builds the cache on first use, then makes no Dropbox call', async () => {
    const h = walkthrough();

    const first = await h.inventory.plan('inc', hashes('a4'));
    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(1);
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledTimes(1);
    const callsAfterBuild = h.dropboxCalls();

    const second = await h.inventory.plan('inc', hashes('b5'));

    expect(h.dropboxCalls()).toBe(callsAfterBuild);
    expect(first).toEqual({ toUpload: hashes('4'), reused: hashes('a'), fallback: false });
    expect(second).toEqual({ toUpload: hashes('5'), reused: hashes('b'), fallback: false });
  });

  it('inc: uses the cache a full built', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    const callsAfterBuild = h.dropboxCalls();

    const plan = await h.inventory.plan('inc', hashes('a4'));

    expect(h.dropboxCalls()).toBe(callsAfterBuild);
    expect(plan.reused).toEqual(hashes('a'));
  });

  it('inc: builds again after invalidate()', async () => {
    const h = walkthrough();
    await h.inventory.plan('inc', VAULT);
    h.state.listing = { entries: contentEntries('a'), requests: 1 };

    h.inventory.invalidate();
    const plan = await h.inventory.plan('inc', hashes('ab'));

    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(2);
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledTimes(2);
    expect(plan.reused).toEqual(hashes('a'));
    expect(plan.toUpload).toEqual(hashes('b'));
  });

  it('treats a missing content/ folder as an empty stored set, not as a failure', async () => {
    const h = walkthrough();
    h.state.listing = new PathError('PATH_NOT_FOUND', 'Path not found', false);

    const plan = await h.inventory.plan('full', hashes('ab'));

    expect(plan).toEqual({ toUpload: hashes('ab'), reused: new Set(), fallback: false });
    expect(h.logger.info).not.toHaveBeenCalled();
  });

  it('does not mutate the candidates', async () => {
    const h = walkthrough();
    const candidates = hashes('a4');

    await h.inventory.plan('full', candidates);

    expect(candidates).toEqual(hashes('a4'));
  });
});

describe('BlobInventory.recordCommitted', () => {
  it('makes a committed hash reusable for the next inc without a Dropbox call', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    const callsAfterBuild = h.dropboxCalls();

    h.inventory.recordCommitted([hash('4'), hash('1')]);
    const plan = await h.inventory.plan('inc', hashes('145'));

    expect(h.dropboxCalls()).toBe(callsAfterBuild);
    expect(plan.reused).toEqual(hashes('14'));
    expect(plan.toUpload).toEqual(hashes('5'));
  });

  it('builds no cache on its own: the next inc still reads the index and the listing', async () => {
    const h = walkthrough();

    h.inventory.recordCommitted([hash('4')]);
    const plan = await h.inventory.plan('inc', hashes('4'));

    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(1);
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledTimes(1);
    expect(plan.toUpload).toEqual(hashes('4'));
  });
});

describe('BlobInventory.plan fallback', () => {
  const failures: Array<{ name: string; state: Partial<HarnessState>; code: string }> = [
    { name: 'the index is missing', state: { index: null }, code: 'INDEX_MISSING' },
    {
      name: 'the index is corrupt',
      state: { index: new CorruptionError('SCHEMA_INVALID', 'snapshots[3].id: /secret/note.md', false) },
      code: 'SCHEMA_INVALID',
    },
    {
      name: 'the index download fails',
      state: { index: new NetworkError('NETWORK_ERROR', 'offline', true) },
      code: 'NETWORK_ERROR',
    },
    {
      name: 'the content/ listing fails',
      state: { listing: new NetworkError('SERVER_ERROR', 'Dropbox 503', true) },
      code: 'SERVER_ERROR',
    },
    {
      name: 'a non-Archivist error is thrown',
      state: { listing: new TypeError('boom at /secret/note.md') },
      code: 'TypeError',
    },
  ];

  for (const kind of ['full', 'inc'] as const) {
    for (const failure of failures) {
      it(`${kind}: uploads every candidate when ${failure.name}`, async () => {
        const h = walkthrough();
        Object.assign(h.state, failure.state);

        const plan = await h.inventory.plan(kind, VAULT);

        expect(plan).toEqual({ toUpload: VAULT, reused: new Set(), fallback: true });
        expect(plan.toUpload).not.toBe(VAULT);
        expect(h.logger.info.mock.calls).toEqual([['blob_inventory_unavailable', { code: failure.code }]]);
        expect(h.logger.debug).not.toHaveBeenCalled();
        expect(h.logger.warn).not.toHaveBeenCalled();
        expect(h.logger.error).not.toHaveBeenCalled();
      });
    }
  }

  it('leaves the cache unset: the next inc builds again', async () => {
    const h = walkthrough();
    const goodListing = h.state.listing;
    h.state.listing = new NetworkError('SERVER_ERROR', 'Dropbox 503', true);
    await h.inventory.plan('inc', VAULT);
    h.state.listing = goodListing;

    const plan = await h.inventory.plan('inc', VAULT);

    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(2);
    expect(plan.fallback).toBe(false);
    expect(plan.reused).toEqual(hashes('abcdef0'));
  });

  it('drops an older cache when a full cannot refresh it', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    const goodIndex = h.state.index;
    h.state.index = null;
    expect((await h.inventory.plan('full', VAULT)).fallback).toBe(true);
    h.state.index = goodIndex;

    await h.inventory.plan('inc', VAULT);

    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(3);
  });
});

describe('BlobInventory.recheck', () => {
  it('returns the hashes that are no longer stored', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    h.state.listing = { entries: contentEntries('abdef01453'), requests: 1 };

    const missing = await h.inventory.recheck(VAULT);

    expect(missing).toEqual(hashes('c'));
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledTimes(2);
  });

  it('returns an empty set when every hash is stored', async () => {
    const h = walkthrough();

    await expect(h.inventory.recheck(hashes('abc'))).resolves.toEqual(new Set());
  });

  it('replaces the cached stored set: a vanished blob is uploaded by the next inc', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    h.state.listing = { entries: contentEntries('abdef0'), requests: 1 };
    await h.inventory.recheck(VAULT);
    const callsAfterRecheck = h.dropboxCalls();

    const plan = await h.inventory.plan('inc', hashes('bc'));

    expect(h.dropboxCalls()).toBe(callsAfterRecheck);
    expect(plan.reused).toEqual(hashes('b'));
    expect(plan.toUpload).toEqual(hashes('c'));
  });

  it('works without a cache and builds none', async () => {
    const h = walkthrough();

    const missing = await h.inventory.recheck(hashes('a4'));
    await h.inventory.plan('inc', VAULT);

    expect(missing).toEqual(hashes('4'));
    expect(h.snapshotIndexStore.read).toHaveBeenCalledTimes(1);
    expect(h.dropbox.listFolderMeasured).toHaveBeenCalledTimes(2);
  });

  it('throws retryable GC_IN_PROGRESS on a fresh gc_lock, without listing content/', async () => {
    const h = walkthrough();
    h.state.gcLock = lockAged(10 * 60 * 1000);

    const err: unknown = await h.inventory.recheck(VAULT).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GcInProgressError);
    expect(err).toBeInstanceOf(ArchivistError);
    expect(err).toMatchObject({ code: 'GC_IN_PROGRESS', retryable: true });
    expect(h.dropbox.listFolderMeasured).not.toHaveBeenCalled();
  });

  it('keeps the cache when it refuses on a fresh gc_lock', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    h.state.gcLock = lockAged(0);
    await expect(h.inventory.recheck(VAULT)).rejects.toBeInstanceOf(GcInProgressError);
    const callsAfterRecheck = h.dropboxCalls();

    const plan = await h.inventory.plan('inc', hashes('a'));

    expect(h.dropboxCalls()).toBe(callsAfterRecheck);
    expect(plan.reused).toEqual(hashes('a'));
  });

  it('ignores a stale gc_lock', async () => {
    const h = walkthrough();
    h.state.gcLock = lockAged(65 * 60 * 1000 + 1);

    await expect(h.inventory.recheck(hashes('a4'))).resolves.toEqual(hashes('4'));
  });

  it('propagates a listing error', async () => {
    const h = walkthrough();
    const listingError = new NetworkError('SERVER_ERROR', 'Dropbox 503', true);
    h.state.listing = listingError;

    await expect(h.inventory.recheck(VAULT)).rejects.toBe(listingError);
  });

  it('propagates an error reading the gc_lock, without listing content/', async () => {
    const h = walkthrough();
    const lockError = new NetworkError('NETWORK_ERROR', 'offline', true);
    h.dropbox.listFolder.mockRejectedValueOnce(lockError);

    await expect(h.inventory.recheck(VAULT)).rejects.toBe(lockError);
    expect(h.dropbox.listFolderMeasured).not.toHaveBeenCalled();
  });
});

describe('BlobInventory diagnostics', () => {
  it('logs blob_inventory_built with counts, list requests and duration', async () => {
    const h = walkthrough();
    h.dropbox.listFolderMeasured.mockImplementationOnce(async () => {
      h.advance(120);
      return { entries: contentEntries('abcdef03'), requests: 2 };
    });

    await h.inventory.plan('full', VAULT);

    expect(h.logger.debug.mock.calls).toEqual([
      ['blob_inventory_built', { referenced: 9, stored: 8, reusable: 7, list_requests: 2, ms: 120 }],
    ]);
  });

  it('logs nothing for an inc served from the cache', async () => {
    const h = walkthrough();
    await h.inventory.plan('full', VAULT);
    h.logger.debug.mockClear();

    await h.inventory.plan('inc', VAULT);

    expect(h.logger.debug).not.toHaveBeenCalled();
  });

  it('logs blob_recheck_done with counts, list requests and duration', async () => {
    const h = walkthrough();
    h.dropbox.listFolderMeasured.mockImplementationOnce(async () => {
      h.advance(40);
      return { entries: contentEntries('abdef0145'), requests: 3 };
    });

    await h.inventory.recheck(VAULT);

    expect(h.logger.debug.mock.calls).toEqual([
      ['blob_recheck_done', { checked: 10, missing: 1, foreign_gc_lock: false, list_requests: 3, ms: 40 }],
    ]);
  });

  it('logs blob_recheck_done with foreign_gc_lock when it refuses', async () => {
    const h = walkthrough();
    h.state.gcLock = lockAged(0);

    await h.inventory.recheck(VAULT).catch(() => undefined);

    expect(h.logger.debug.mock.calls).toEqual([
      ['blob_recheck_done', { checked: 10, missing: 0, foreign_gc_lock: true, list_requests: 0, ms: 0 }],
    ]);
  });

  it('logs only at debug on the happy paths, and never a hash or a path', async () => {
    const h = walkthrough();

    await h.inventory.plan('full', VAULT);
    h.inventory.recordCommitted([hash('4')]);
    await h.inventory.plan('inc', VAULT);
    await h.inventory.recheck(VAULT);
    h.inventory.invalidate();
    h.state.index = null;
    await h.inventory.plan('inc', VAULT);

    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(h.logger.error).not.toHaveBeenCalled();
    expect(h.logger.info).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify([...h.logger.debug.mock.calls, ...h.logger.info.mock.calls]);
    expect(logged).not.toMatch(/[0-9a-f]{64}/);
    expect(logged).not.toContain(VAULT_PREFIX);
    expect(logged).not.toContain('/');
  });
});
