// Spec 003 T2.4 — history load and preview running at the same time (PRD F2.2).
//
// Why it exists: opening "Restore…" used to download the same manifests up to
// three times, because the history walk and the auto-selected preview each
// fetched the chain on their own. This wires the real ManifestCache (with the
// real ManifestDiskStore on the fake adapter), the real HistoryLoader and the
// real RestoreService together and proves each manifest id is downloaded once,
// in either start order, on a cold (unstamped) and a warm (stamped) folder.
// Dropbox downloads park on per-id deferreds, so every interleaving is chosen
// by the test; no wall-clock waits.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManifestCache, type DropboxReader } from '../../src/services/ManifestCache';
import { HistoryLoader, type HistoryLoadHandlers, type HistorySource } from '../../src/services/HistoryLoader';
import { RestoreService } from '../../src/services/RestoreService';
import { ManifestDiskStore, type CacheIdentity } from '../../src/infra/ManifestDiskStore';
import type { Logger, LogPayload } from '../../src/infra/Logger';
import type { SnapshotManifest } from '../../src/model/Manifest';
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { FakeDataAdapter } from '../fixtures/fake-data-adapter';

const PREFIX = 'test-vault';
const DIR = '.obsidian/plugins/archivist/manifest-cache';
const META_PATH = `${DIR}/meta.json`;
const IDENTITY: CacheIdentity = { vaultPrefix: PREFIX, vaultId: 'vid-1' };
const PATH = 'notes/a.md';
const ID_FULL = '2026-04-20T03-00-full';
const ID_INC_1 = '2026-04-20T03-15-inc';
const ID_INC_2 = '2026-04-20T03-30-inc'; // newest
const CHAIN = [ID_FULL, ID_INC_1, ID_INC_2] as const;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A distinct 64-hex content hash per snapshot, so every version of PATH differs. */
function hashFor(id: string): string {
  return String(CHAIN.indexOf(id as (typeof CHAIN)[number]) + 1).repeat(64);
}

function createdAt(id: string): string {
  return `${id.slice(0, 10)}T${id.slice(11, 13)}:${id.slice(14, 16)}:00.000Z`;
}

/** A manifest and the index entry BackupService writes for it, matching by construction. */
function snap(id: string, parent: string | null): { manifest: SnapshotManifest; entry: SnapshotIndexEntry } {
  const type = id.endsWith('-full') ? 'full' : 'inc';
  const manifest: SnapshotManifest = {
    schema_version: '1.0',
    id,
    type,
    parent_id: parent,
    device_id: 'd0',
    created_at: createdAt(id),
    vault_name: 'v',
    vault_prefix: PREFIX,
    files: { [PATH]: { hash: hashFor(id), size: 1, mtime: 0 } },
    deleted: [],
    renames: [],
    exclusions_applied: null,
  };
  const entry: SnapshotIndexEntry = {
    id,
    type,
    parent_id: parent,
    created_at: manifest.created_at,
    device_id: 'd0',
    blob_hashes: [hashFor(id)],
  };
  return { manifest, entry };
}

const SNAPS = [snap(ID_FULL, null), snap(ID_INC_1, ID_FULL), snap(ID_INC_2, ID_INC_1)];

/**
 * Fake Dropbox: the index is served at once; each manifest download parks on
 * a per-id deferred. `reached(id)` resolves when the download was requested.
 */
function makeDropbox() {
  const gates = new Map<string, { reached: Deferred; release: Deferred }>();
  const gate = (id: string) => {
    let g = gates.get(id);
    if (!g) {
      g = { reached: deferred(), release: deferred() };
      gates.set(id, g);
    }
    return g;
  };
  const calls: string[] = [];
  const downloadJson = async (path: string): Promise<unknown> => {
    calls.push(path);
    if (path.endsWith('snapshot_index.json')) {
      return { schema_version: '1.0', last_updated_at: '2026-04-24T00:00:00.000Z', snapshots: SNAPS.map((s) => s.entry) };
    }
    const id = /snapshots\/(.+)\.json$/.exec(path)?.[1] ?? '';
    const g = gate(id);
    g.reached.resolve();
    await g.release.promise;
    const found = SNAPS.find((s) => s.manifest.id === id);
    if (!found) throw new Error('fixture: unknown id');
    return structuredClone(found.manifest);
  };
  return {
    reader: { downloadJson: downloadJson as DropboxReader['downloadJson'] } satisfies DropboxReader,
    reached: (id: string): Promise<void> => gate(id).reached.promise,
    release: (id: string): void => gate(id).release.resolve(),
    downloadsOf: (id: string): number => calls.filter((p) => p.endsWith(`/snapshots/${id}.json`)).length,
    indexDownloads: (): number => calls.filter((p) => p.endsWith('snapshot_index.json')).length,
  };
}

function makeLogger(): Logger & { messages: string[] } {
  const messages: string[] = [];
  const rec = (message: string, _payload?: LogPayload): void => {
    messages.push(message);
  };
  return { messages, info: rec, warn: rec, error: rec, debug: rec };
}

type Folder = 'cold' | 'warm';

function setup(folder: Folder) {
  const logger = makeLogger();
  const dropbox = makeDropbox();
  const adapter = new FakeDataAdapter({ now: () => 1_000 });
  if (folder === 'warm') {
    adapter.seedFile(META_PATH, JSON.stringify({ schema: 1, vault_prefix: PREFIX, vault_id: IDENTITY.vaultId }));
  }
  const store = new ManifestDiskStore({ adapter, dir: DIR, logger });
  const cache = new ManifestCache({
    dropbox: dropbox.reader,
    vaultPrefix: PREFIX,
    logger,
    persistence: { store, getIdentity: async () => IDENTITY },
  });
  // Type-level check: the real cache satisfies the loader's narrow source.
  const source: HistorySource = cache;
  const loader = new HistoryLoader({ source, logger, now: () => 0, yieldToHost: () => Promise.resolve() });

  // Records which chain manifests the preview asked for; loading itself stays the real cache.
  const previewAsked = new Map<string, Deferred>(CHAIN.map((id) => [id, deferred()]));
  const restore = new RestoreService({
    loader: {
      loadManifest: (id: string) => {
        previewAsked.get(id)?.resolve();
        return cache.loadManifest(id);
      },
    },
    dropbox: { downloadBytes: async (path: string) => new TextEncoder().encode(path.slice(-64)) },
    hasher: async (bytes: Uint8Array) => new TextDecoder().decode(bytes),
    logger,
  });
  const preview = (): Promise<Uint8Array> => restore.fetchContent(ID_INC_2, PATH);
  const history = (handlers: HistoryLoadHandlers = {}) => loader.load(PATH, handlers);
  return { cache, dropbox, adapter, logger, preview, history, previewAsked };
}

type Harness = ReturnType<typeof setup>;

async function expectOneDownloadPerId(h: Harness): Promise<void> {
  await h.cache.whenIdle();
  for (const id of CHAIN) expect(h.dropbox.downloadsOf(id), id).toBe(1);
  expect(h.dropbox.indexDownloads()).toBe(1);
  expect(h.cache.getStats().fromDropbox).toBe(CHAIN.length);
  expect(h.cache.getStats().memoryEntries).toBe(CHAIN.length);
  const onDisk = (await h.adapter.list(DIR)).files.sort();
  expect(onDisk).toEqual([...CHAIN.map((id) => `${DIR}/${id}.json`), META_PATH].sort());
}

function expectIdentityCheck(h: Harness, folder: Folder): void {
  const resets = h.logger.messages.filter((m) => m === 'manifest_cache_identity_reset');
  expect(resets).toHaveLength(folder === 'cold' ? 1 : 0);
}

const NEWEST_FIRST = [ID_INC_2, ID_INC_1, ID_FULL];

beforeEach(() => {
  vi.stubGlobal('window', globalThis); // HistoryLoader and ManifestDiskStore use window.setTimeout
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Both start orders, cold and warm folder
// ---------------------------------------------------------------------------

describe.each<Folder>(['cold', 'warm'])('history load + preview on a %s folder', (folder) => {
  it('history first: the preview joins the running loads, one download per id', async () => {
    const h = setup(folder);
    const history = h.history();
    await Promise.all(CHAIN.map((id) => h.dropbox.reached(id)));

    const preview = h.preview();
    h.dropbox.release(ID_INC_2);
    h.dropbox.release(ID_INC_1);
    await h.previewAsked.get(ID_FULL)?.promise; // the preview now waits on the still-pending full
    h.dropbox.release(ID_FULL);

    const [result, bytes] = await Promise.all([history, preview]);
    expect(new TextDecoder().decode(bytes)).toBe(hashFor(ID_INC_2));
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(NEWEST_FIRST);
    expect(result.failed).toBe(0);
    await expectOneDownloadPerId(h);
    expectIdentityCheck(h, folder);
  });

  it('preview first: the history load joins the preview chain, one download per id', async () => {
    const h = setup(folder);
    const preview = h.preview();
    await h.dropbox.reached(ID_INC_2); // the preview's newest inc is downloading

    const history = h.history();
    await Promise.all([h.dropbox.reached(ID_INC_1), h.dropbox.reached(ID_FULL)]); // history started the rest
    h.dropbox.release(ID_INC_2);
    await h.previewAsked.get(ID_INC_1)?.promise;
    h.dropbox.release(ID_INC_1);
    await h.previewAsked.get(ID_FULL)?.promise;
    h.dropbox.release(ID_FULL);

    const [bytes, result] = await Promise.all([preview, history]);
    expect(new TextDecoder().decode(bytes)).toBe(hashFor(ID_INC_2));
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(NEWEST_FIRST);
    expect(result.failed).toBe(0);
    await expectOneDownloadPerId(h);
    expectIdentityCheck(h, folder);
  });
});

// ---------------------------------------------------------------------------
// Ordering through the real cache
// ---------------------------------------------------------------------------

describe('history load ordering through the real cache', () => {
  it('delivers versions newest first when downloads complete oldest first', async () => {
    const h = setup('cold');
    const delivered: string[] = [];
    const history = h.history({ onVersions: (v) => delivered.push(...v.map((x) => x.snapshot_id)) });
    await Promise.all(CHAIN.map((id) => h.dropbox.reached(id)));

    for (const id of [ID_FULL, ID_INC_1]) {
      h.dropbox.release(id);
      await h.cache.loadManifest(id); // joins the running load: resolves once that download settled
    }
    expect(delivered).toEqual([]); // the newest head is still pending

    h.dropbox.release(ID_INC_2);
    const result = await history;
    expect(delivered).toEqual(NEWEST_FIRST);
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(NEWEST_FIRST);
    await expectOneDownloadPerId(h);
  });
});
