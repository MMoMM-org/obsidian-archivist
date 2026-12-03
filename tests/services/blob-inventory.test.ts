// blob-inventory.test.ts — spec 005 (#178), helpers part.
//
// Covers the pure building blocks of the reuse inventory:
//   - referencedHashes: the one definition of "referenced", shared with GC
//   - listStoredBlobs:  which blobs are stored under content/, and what the listing cost
//   - planUploads:      split of candidate hashes into upload / reuse

import { describe, expect, it, vi } from 'vitest';
import { listStoredBlobs, planUploads, referencedHashes } from '../../src/services/BlobInventory';
import type { ListFolderEntry } from '../../src/infra/DropboxClient';
import { NetworkError, PathError } from '../../src/model/Errors';
import type { SnapshotIndex, SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { contentFolderPath, contentPath } from '../../src/util/paths';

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
