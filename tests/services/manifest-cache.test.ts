// ManifestCache — snapshot-index + tiered per-id manifest cache (T8.4, spec 003 T2.1).
//
// Fixtures are built so a manifest and its index entry match by construction
// (prefix and blob_hashes included); every rejection case flips exactly one
// field of that baseline. Downloads are counted by `snapshots/` path so index
// reloads never blur the numbers. Holds are deferreds, never wall-clock waits.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManifestCache, type DropboxReader, type ManifestSource } from '../../src/services/ManifestCache';
import { ManifestDiskStore, type CacheIdentity } from '../../src/infra/ManifestDiskStore';
import type { Logger, LogPayload } from '../../src/infra/Logger';
import type { FileEntry, SnapshotManifest } from '../../src/model/Manifest';
import type { SnapshotIndex, SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { NetworkError, PathError } from '../../src/model/Errors';
import { FakeDataAdapter, type FakeAdapterOp } from '../fixtures/fake-data-adapter';

const PREFIX = 'test-vault';
const DIR = '.obsidian/plugins/archivist/manifest-cache';
const IDENTITY: CacheIdentity = { vaultPrefix: PREFIX, vaultId: 'vid-1' };
const DEFAULT_BUDGET = 150_000;
const ID_FULL = '2026-04-20T03-00-full';
const ID_INC = '2026-04-20T03-15-inc';
const ID_OTHER = '2026-04-21T03-00-inc';
const SECRET = '/SECRET/vault/Notes/diary.md';
const INDEX_GATE = '<index>';
const ADAPTER_OPS: FakeAdapterOp[] = ['read', 'write', 'remove', 'list', 'stat', 'mkdir', 'rmdir', 'exists'];

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Snap {
  manifest: SnapshotManifest;
  entry: SnapshotIndexEntry;
}

const DEFAULT_FILES: Record<string, FileEntry> = {
  'a.md': { hash: 'h-a', size: 1, mtime: 0 },
  'b.md': { hash: 'h-b', size: 2, mtime: 0 },
  'copy-of-a.md': { hash: 'h-a', size: 1, mtime: 0 },
};

/** A manifest and the index entry BackupService would write for it (blob_hashes = unique file hashes). */
function snap(id: string, opts: { files?: Record<string, FileEntry>; parent?: string | null; deleted?: string[] } = {}): Snap {
  const manifest: SnapshotManifest = {
    schema_version: '1.0',
    id,
    type: id.endsWith('-full') ? 'full' : 'inc',
    parent_id: opts.parent ?? null,
    device_id: 'd0',
    created_at: `${id.slice(0, 10)}T${id.slice(11, 13)}:${id.slice(14, 16)}:00.000Z`,
    vault_name: 'v',
    vault_prefix: PREFIX,
    files: structuredClone(opts.files ?? DEFAULT_FILES),
    deleted: opts.deleted ?? [],
    renames: [],
    exclusions_applied: null,
  };
  const entry: SnapshotIndexEntry = {
    id,
    type: manifest.type,
    parent_id: manifest.parent_id,
    created_at: manifest.created_at,
    device_id: manifest.device_id,
    blob_hashes: [...new Set(Object.values(manifest.files).map((f) => f.hash))],
  };
  return { manifest, entry };
}

function indexOf(entries: SnapshotIndexEntry[]): SnapshotIndex {
  return { schema_version: '1.0', last_updated_at: '2026-04-24T00:00:00.000Z', snapshots: entries };
}

/** 2026-04-01T00-00-inc, 2026-04-01T00-15-inc, … — valid snapshot ids, 96 per day. */
function idAt(i: number): string {
  const day = String(1 + Math.floor(i / 96)).padStart(2, '0');
  const hh = String(Math.floor((i % 96) / 4)).padStart(2, '0');
  const mm = String((i % 4) * 15).padStart(2, '0');
  return `2026-04-${day}T${hh}-${mm}-inc`;
}

interface Gate {
  reached: Promise<void>;
  release(): void;
}

function makeGate(): Gate & { arrive(): void; wait: Promise<void> } {
  let release!: () => void;
  let arrive!: () => void;
  const wait = new Promise<void>((r) => { release = r; });
  const reached = new Promise<void>((r) => { arrive = r; });
  return { reached, release, arrive, wait };
}

/**
 * Fake Dropbox: serves the index and a fresh copy of each manifest per call
 * (so two downloads never share an object). Unknown ids fail like a 409 does.
 */
function makeDropbox(snaps: Snap[], opts: { indexError?: Error } = {}) {
  const manifests = new Map<string, unknown>(snaps.map((s) => [s.manifest.id, s.manifest]));
  const gates = new Map<string, ReturnType<typeof makeGate>>();
  const failures = new Map<string, Error>();

  const passGate = async (key: string): Promise<void> => {
    const gate = gates.get(key);
    if (!gate) return;
    gates.delete(key);
    gate.arrive();
    await gate.wait;
  };

  const downloadJson = vi.fn(async (path: string): Promise<unknown> => {
    if (path.endsWith('snapshot_index.json')) {
      await passGate(INDEX_GATE);
      if (opts.indexError) throw opts.indexError;
      return indexOf(snaps.map((s) => s.entry));
    }
    const match = /snapshots\/(.+)\.json$/.exec(path);
    if (!match) throw new Error('fixture: unexpected path');
    const id = match[1];
    await passGate(id);
    const failure = failures.get(id);
    if (failure) {
      failures.delete(id);
      throw failure;
    }
    const m = manifests.get(id);
    if (m === undefined) throw new PathError('PATH_NOT_FOUND', 'fixture: not found', false);
    return structuredClone(m);
  });

  return {
    reader: { downloadJson: downloadJson as DropboxReader['downloadJson'] } satisfies DropboxReader,
    downloadJson,
    manifests,
    /** Park the next download of `id` until released. */
    hold(id: string): Gate {
      const gate = makeGate();
      gates.set(id, gate);
      return gate;
    },
    /** Park the next snapshot_index.json download until released. */
    holdIndex(): Gate {
      const gate = makeGate();
      gates.set(INDEX_GATE, gate);
      return gate;
    },
    failNext(id: string, err: Error): void {
      failures.set(id, err);
    },
    snapshotDownloads(): number {
      return downloadJson.mock.calls.filter(([p]) => String(p).includes('/snapshots/')).length;
    },
  };
}

interface LogCall { level: keyof Logger; message: string; payload?: LogPayload }

function makeLogger(): Logger & { calls: LogCall[] } {
  const calls: LogCall[] = [];
  const at = (level: keyof Logger) => (message: string, payload?: LogPayload) => {
    calls.push({ level, message, payload });
  };
  return { calls, info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') };
}

function logged(logger: { calls: LogCall[] }, message: string): LogPayload[] {
  return logger.calls.filter((c) => c.message === message).map((c) => c.payload ?? {});
}

function filePath(id: string): string {
  return `${DIR}/${id}.json`;
}

interface SetupOptions {
  snaps: Snap[];
  persistence?: boolean;
  budget?: number;
  adapter?: FakeDataAdapter;
  indexError?: Error;
}

function setup(opts: SetupOptions) {
  const logger = makeLogger();
  const dropbox = makeDropbox(opts.snaps, { indexError: opts.indexError });
  const adapter = opts.adapter ?? new FakeDataAdapter({ now: () => 1_000 });
  const store = new ManifestDiskStore({ adapter, dir: DIR, logger });
  const queued: Promise<unknown>[] = [];
  for (const op of ['write', 'remove'] as const) {
    const original = store[op].bind(store) as (id: string, json?: string) => Promise<void>;
    vi.spyOn(store, op).mockImplementation((id: string, json?: string) => {
      const p = original(id, json);
      queued.push(p);
      return p;
    });
  }
  const readSpy = vi.spyOn(store, 'read');
  const cache = new ManifestCache({
    dropbox: dropbox.reader,
    vaultPrefix: PREFIX,
    logger,
    persistence: opts.persistence ? { store, getIdentity: async () => IDENTITY } : undefined,
    memoryBudgetWeight: opts.budget,
  });
  return {
    cache,
    dropbox,
    adapter,
    store,
    logger,
    readSpy,
    /** Awaits every queued disk write/remove issued so far. */
    flush: async (): Promise<void> => {
      await Promise.all(queued);
    },
  };
}

async function sourceOf(cache: ManifestCache, id: string, entry?: SnapshotIndexEntry): Promise<ManifestSource> {
  return (await cache.loadManifestWithSource(id, entry)).source;
}

// ManifestDiskStore uses window.setTimeout; the node env has no window.
beforeEach(() => {
  vi.stubGlobal('window', globalThis);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// ensureIndexLoaded
// ---------------------------------------------------------------------------

describe('ManifestCache.ensureIndexLoaded', () => {
  const snaps = [snap(ID_FULL)];

  it('downloads snapshot_index.json on first call', async () => {
    const h = setup({ snaps });
    const idx = await h.cache.ensureIndexLoaded();
    expect(idx.snapshots).toHaveLength(1);
    expect(h.dropbox.downloadJson).toHaveBeenCalledTimes(1);
  });

  it('returns cached index on subsequent calls (zero extra downloads)', async () => {
    const h = setup({ snaps });
    await h.cache.ensureIndexLoaded();
    await h.cache.ensureIndexLoaded();
    await h.cache.ensureIndexLoaded();
    expect(h.dropbox.downloadJson).toHaveBeenCalledTimes(1);
  });

  it('dedupes concurrent ensureIndexLoaded calls to ONE download', async () => {
    const h = setup({ snaps });
    await Promise.all([h.cache.ensureIndexLoaded(), h.cache.ensureIndexLoaded(), h.cache.ensureIndexLoaded()]);
    expect(h.dropbox.downloadJson).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed index download; next call retries', async () => {
    const h = setup({ snaps, indexError: new Error('network') });
    await expect(h.cache.ensureIndexLoaded()).rejects.toThrow('network');
    await expect(h.cache.ensureIndexLoaded()).rejects.toThrow('network');
    expect(h.dropbox.downloadJson).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// loadManifest basics
// ---------------------------------------------------------------------------

describe('ManifestCache.loadManifest', () => {
  it('downloads manifest on first call, caches on subsequent calls', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s] });

    const first = await h.cache.loadManifest(ID_FULL);
    const second = await h.cache.loadManifest(ID_FULL);
    expect(first).toEqual(s.manifest);
    expect(second).toBe(first);
    expect(h.dropbox.snapshotDownloads()).toBe(1);
  });

  it('wraps parse failures in PathError(MANIFEST_PARSE_FAILED)', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    h.dropbox.manifests.set(ID_FULL, { broken: true });
    await expect(h.cache.loadManifest(ID_FULL)).rejects.toMatchObject({ code: 'MANIFEST_PARSE_FAILED' });
    await expect(h.cache.loadManifest(ID_FULL)).rejects.toBeInstanceOf(PathError);
  });

  it('without persistence: memory first, then Dropbox, as before', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });

    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
    expect(await sourceOf(h.cache, ID_FULL)).toBe('memory');
    expect(h.dropbox.snapshotDownloads()).toBe(1);
    expect(h.readSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Tier order and disk validation (ADR-3)
// ---------------------------------------------------------------------------

describe('ManifestCache tiers', () => {
  it('serves a matching disk copy with source disk and no download, then from memory', async () => {
    const s = snap(ID_INC, { parent: ID_FULL });
    const h = setup({ snaps: [s], persistence: true });
    h.adapter.seedFile(filePath(ID_INC), JSON.stringify(s.manifest));

    const first = await h.cache.loadManifestWithSource(ID_INC);
    const second = await h.cache.loadManifestWithSource(ID_INC);

    expect(first.source).toBe('disk');
    expect(first.manifest).toEqual(s.manifest);
    expect(second.source).toBe('memory');
    expect(h.dropbox.snapshotDownloads()).toBe(0);
    expect(h.readSpy).toHaveBeenCalledTimes(1);
    expect(logged(h.logger, 'manifest_cache_rejected')).toEqual([]);
  });

  type Tamper = (m: SnapshotManifest) => void;
  const mismatches: Array<[string, Tamper]> = [
    ['id', (m) => { m.id = ID_OTHER; }],
    ['type', (m) => { m.type = 'full'; }],
    ['parent_id', (m) => { m.parent_id = '2026-04-19T03-00-full'; }],
    ['created_at', (m) => { m.created_at = '2026-04-20T03:16:00.000Z'; }],
    ['device_id', (m) => { m.device_id = 'd9'; }],
    ['vault_prefix', (m) => { m.vault_prefix = 'other-vault'; }],
    ['one file hash (new hash)', (m) => { m.files['b.md'].hash = 'h-evil'; }],
    ['one file hash (swapped to a sibling)', (m) => { m.files['b.md'].hash = 'h-a'; }],
  ];

  function tampered(base: SnapshotManifest, tamper: Tamper): string {
    const copy = structuredClone(base);
    tamper(copy);
    return JSON.stringify(copy);
  }

  const cases: Array<[string, (base: SnapshotManifest) => string, 'mismatch' | 'corrupt']> = [
    ...mismatches.map(([field, tamper]): [string, (b: SnapshotManifest) => string, 'mismatch'] => [
      `flipped ${field}`,
      (b) => tampered(b, tamper),
      'mismatch',
    ]),
    ['unparsable text', () => '{"schema_version":"1.0","id":', 'corrupt'],
    ['schema-invalid JSON', (b) => JSON.stringify({ ...b, files: { 'a.md': { hash: 1 } } }), 'corrupt'],
  ];

  it.each(cases)('rejects a disk copy with %s: removed, re-downloaded, re-written', async (_name, text, reason) => {
    const s = snap(ID_INC, { parent: ID_FULL });
    const h = setup({ snaps: [s], persistence: true });
    h.adapter.seedFile(filePath(ID_INC), text(s.manifest));

    const { manifest, source } = await h.cache.loadManifestWithSource(ID_INC);
    await h.flush();

    expect(source).toBe('dropbox');
    expect(manifest).toEqual(s.manifest);
    expect(h.dropbox.snapshotDownloads()).toBe(1);
    expect(logged(h.logger, 'manifest_cache_rejected')).toEqual([{ id: ID_INC, reason }]);
    expect(h.store.remove).toHaveBeenCalledWith(ID_INC);
    expect(h.adapter.peekFile(filePath(ID_INC))).toBe(JSON.stringify(s.manifest));
  });

  it('positive control: the untampered fixture is served from disk', async () => {
    const s = snap(ID_INC, { parent: ID_FULL });
    const h = setup({ snaps: [s], persistence: true });
    h.adapter.seedFile(filePath(ID_INC), tampered(s.manifest, () => undefined));

    expect(await sourceOf(h.cache, ID_INC)).toBe('disk');
    expect(h.store.remove).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Memory hits are validated like disk copies (ADR-3, PRD F5)
// ---------------------------------------------------------------------------

describe('ManifestCache memory validation', () => {
  it('does not serve a memory entry whose id is absent from the current index', async () => {
    const listed = snap(ID_FULL);
    const pruned = snap(ID_OTHER);
    const h = setup({ snaps: [listed] });
    h.dropbox.manifests.set(ID_OTHER, pruned.manifest);
    // Pinned entry (as HistoryLoader passes it) puts the manifest into memory.
    expect(await sourceOf(h.cache, ID_OTHER, pruned.entry)).toBe('dropbox');
    h.dropbox.manifests.delete(ID_OTHER);

    await expect(h.cache.loadManifest(ID_OTHER)).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' });
    expect(h.dropbox.snapshotDownloads()).toBe(2);
  });

  it('does not serve a memory entry that fails matchesEntry', async () => {
    const s = snap(ID_INC, { parent: ID_FULL });
    const h = setup({ snaps: [s] });
    await h.cache.loadManifest(ID_INC);
    const other = { ...s.entry, created_at: '2026-04-20T03:16:00.000Z' };

    expect(await sourceOf(h.cache, ID_INC, other)).toBe('dropbox');
    expect(h.dropbox.snapshotDownloads()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Downloads and persistence
// ---------------------------------------------------------------------------

describe('ManifestCache downloads', () => {
  it('persists a matching download as compact JSON', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });

    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
    await h.flush();

    expect(h.adapter.peekFile(filePath(ID_FULL))).toBe(JSON.stringify(s.manifest));
  });

  it('returns a #164-style mismatching download but does not persist or serve it again', async () => {
    const s = snap(ID_INC, { parent: ID_FULL });
    const h = setup({ snaps: [s], persistence: true });
    const drifted = { ...s.manifest, created_at: '2026-04-20T03:14:59.000Z' };
    h.dropbox.manifests.set(ID_INC, drifted);

    const first = await h.cache.loadManifestWithSource(ID_INC);
    const second = await h.cache.loadManifestWithSource(ID_INC);
    await h.flush();

    expect(first.source).toBe('dropbox');
    expect(first.manifest.created_at).toBe(drifted.created_at);
    expect(second.source).toBe('dropbox');
    expect(h.store.write).not.toHaveBeenCalled();
    expect(h.adapter.peekFile(filePath(ID_INC))).toBeUndefined();
    expect(h.cache.getStats().cached).toBe(0); // never servable, so it costs no budget
  });

  it('survives ENOSPC with a truncated file; the next session rejects the copy and re-downloads', async () => {
    const s = snap(ID_FULL);
    const adapter = new FakeDataAdapter({ now: () => 1_000 });
    adapter.injectFault('write', { code: 'ENOSPC', path: filePath(ID_FULL), truncateTo: 20 });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const h1 = setup({ snaps: [s], persistence: true, adapter });
      const result = await h1.cache.loadManifestWithSource(ID_FULL);
      await h1.flush();
      await new Promise<void>((r) => setImmediate(r));

      expect(result.source).toBe('dropbox');
      expect(result.manifest).toEqual(s.manifest);
      expect(logged(h1.logger, 'manifest_cache_write_failed')).toEqual([{ id: ID_FULL, code: 'ENOSPC' }]);
      expect(adapter.peekFile(filePath(ID_FULL))).toHaveLength(20);

      const h2 = setup({ snaps: [s], persistence: true, adapter });
      expect(await sourceOf(h2.cache, ID_FULL)).toBe('dropbox');
      await h2.flush();

      expect(logged(h2.logger, 'manifest_cache_rejected')).toEqual([{ id: ID_FULL, reason: 'corrupt' }]);
      expect(adapter.peekFile(filePath(ID_FULL))).toBe(JSON.stringify(s.manifest));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('never touches the disk for an id without an index entry', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    h.dropbox.manifests.set(ID_OTHER, snap(ID_OTHER).manifest);
    const spies = ADAPTER_OPS.map((op) => vi.spyOn(h.adapter, op));

    expect((await h.cache.loadManifest(ID_OTHER)).id).toBe(ID_OTHER);
    await h.flush();

    expect(h.readSpy).not.toHaveBeenCalled();
    expect(h.store.write).not.toHaveBeenCalled();
    expect(h.cache.getStats().cached).toBe(0);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Request sharing and generation capture (ADR-10)
// ---------------------------------------------------------------------------

describe('ManifestCache request sharing', () => {
  it('two concurrent loadManifest calls share one download and one manifest', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });

    const [a, b] = await Promise.all([h.cache.loadManifest(ID_FULL), h.cache.loadManifest(ID_FULL)]);

    expect(a).toBe(b);
    expect(h.dropbox.snapshotDownloads()).toBe(1);
  });

  it('a failed load clears its in-flight entry so a retry downloads again', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    h.dropbox.failNext(ID_FULL, new NetworkError('NETWORK', 'fixture: offline', true));

    await expect(h.cache.loadManifest(ID_FULL)).rejects.toBeInstanceOf(NetworkError);
    expect((await h.cache.loadManifest(ID_FULL)).id).toBe(ID_FULL);
    expect(h.dropbox.snapshotDownloads()).toBe(2);
  });

  it('cleans up in-flight entries by promise identity across a clearAll', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    const gateA = h.dropbox.hold(ID_FULL);
    const loadA = h.cache.loadManifestWithSource(ID_FULL);
    await gateA.reached;

    await h.cache.clearAll();
    const gateB = h.dropbox.hold(ID_FULL);
    const loadB = h.cache.loadManifestWithSource(ID_FULL);
    await gateB.reached;
    gateA.release();
    const a = await loadA;
    const loadC = h.cache.loadManifestWithSource(ID_FULL);
    gateB.release();
    const [b, c] = await Promise.all([loadB, loadC]);

    expect(c).toBe(b);
    expect(a.manifest).not.toBe(b.manifest); // A started before the clear: not remembered
    expect(h.dropbox.snapshotDownloads()).toBe(2);
  });

  it('a load that started before clearAll neither remembers nor persists its manifest', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    const gate = h.dropbox.hold(ID_FULL);
    const load = h.cache.loadManifestWithSource(ID_FULL);
    await gate.reached;

    const cleared = h.cache.clearAll();
    gate.release();
    expect((await load).source).toBe('dropbox');
    expect(await cleared).toEqual({ failed: 0 });
    await h.flush();

    expect(h.store.write).not.toHaveBeenCalled();
    expect((await h.adapter.list(DIR)).files).toEqual([`${DIR}/meta.json`]);
    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
  });

  it('a load whose index download straddles clearAll neither remembers nor persists', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    const indexGate = h.dropbox.holdIndex();
    const manifestGate = h.dropbox.hold(ID_FULL);
    const load = h.cache.loadManifestWithSource(ID_FULL);
    await indexGate.reached;

    await h.cache.clearAll();
    indexGate.release();
    await manifestGate.reached;
    manifestGate.release();
    expect((await load).source).toBe('dropbox');
    await h.flush();

    expect(h.store.write).not.toHaveBeenCalled();
    expect(h.cache.getStats().cached).toBe(0);
    expect(await sourceOf(h.cache, ID_FULL)).not.toBe('memory');
  });

  it('a load whose index download straddles clearAll is not shared with later loads', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    const indexGate = h.dropbox.holdIndex();
    const manifestGate = h.dropbox.hold(ID_FULL);
    const stale = h.cache.loadManifestWithSource(ID_FULL);
    await indexGate.reached;

    await h.cache.clearAll();
    indexGate.release();
    await manifestGate.reached;
    const fresh = h.cache.loadManifestWithSource(ID_FULL);
    manifestGate.release();
    const [a, b] = await Promise.all([stale, fresh]);

    expect(a.manifest).not.toBe(b.manifest);
    expect(h.dropbox.snapshotDownloads()).toBe(2);
    expect(await sourceOf(h.cache, ID_FULL)).toBe('memory'); // the post-clear load is cached
  });

  it('a load whose index download straddles clearAll does not join a load started after the clear', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s] });
    const indexGate = h.dropbox.holdIndex();
    const stale = h.cache.loadManifestWithSource(ID_FULL);
    await indexGate.reached;
    await h.cache.clearAll();
    const freshGate = h.dropbox.hold(ID_FULL);
    const fresh = h.cache.loadManifestWithSource(ID_FULL, s.entry); // pinned: skips the held index
    await freshGate.reached;

    const staleGate = h.dropbox.hold(ID_FULL);
    indexGate.release();
    await new Promise<void>((r) => setImmediate(r)); // the stale load now joins or starts its own
    freshGate.release();
    staleGate.release();
    const [a, b] = await Promise.all([stale, fresh]);

    expect(a.manifest).not.toBe(b.manifest);
    expect(h.dropbox.snapshotDownloads()).toBe(2);
  });

  /** Park the next disk read on a deferred, then answer it with `text`. */
  function holdDiskRead(h: ReturnType<typeof setup>, text: string): ReturnType<typeof makeGate> {
    const gate = makeGate();
    h.readSpy.mockImplementationOnce(async () => {
      gate.arrive();
      await gate.wait;
      return text;
    });
    return gate;
  }

  it('a disk read that straddles clearAll returns its copy but does not remember it', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    const gate = holdDiskRead(h, JSON.stringify(s.manifest));
    const load = h.cache.loadManifestWithSource(ID_FULL);
    await gate.reached;

    await h.cache.clearAll();
    gate.release();
    const result = await load;

    expect(result.source).toBe('disk');
    expect(result.manifest).toEqual(s.manifest);
    expect(h.cache.getStats().cached).toBe(0);
    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
  });

  it('a rejected disk copy whose re-download straddles clearAll is neither remembered nor persisted', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    const gate = holdDiskRead(h, '{"schema_version":"1.0","id":');
    const load = h.cache.loadManifestWithSource(ID_FULL);
    await gate.reached;

    await h.cache.clearAll();
    gate.release();
    expect((await load).source).toBe('dropbox');
    await h.flush();

    expect(h.store.write).not.toHaveBeenCalled();
    expect(h.cache.getStats().cached).toBe(0);
  });

  it('clearAll drops memory and disk copies', async () => {
    const h = setup({ snaps: [snap(ID_FULL), snap(ID_INC, { parent: ID_FULL })], persistence: true });
    await h.cache.loadManifest(ID_FULL);
    await h.cache.loadManifest(ID_INC);
    await h.flush();

    expect(await h.cache.clearAll()).toEqual({ failed: 0 });

    expect((await h.adapter.list(DIR)).files).toEqual([`${DIR}/meta.json`]);
    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
    expect(logged(h.logger, 'manifest_cache_cleared')).toEqual([{ failed: 0 }]);
  });

  it('clearAll without persistence only drops memory', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.loadManifest(ID_FULL);

    expect(await h.cache.clearAll()).toEqual({ failed: 0 });
    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
  });
});

// ---------------------------------------------------------------------------
// Memory budget: weighted LRU, weight = 1 + file count (ADR-6)
// ---------------------------------------------------------------------------

describe('ManifestCache memory budget', () => {
  // DEFAULT_FILES has 3 entries, so each default manifest weighs 4.
  const [a, b, c] = [snap(ID_FULL), snap(ID_INC, { parent: ID_FULL }), snap(ID_OTHER, { parent: ID_INC })];

  it('keeps manifests whose total weight equals the budget', async () => {
    const h = setup({ snaps: [a, b], budget: 8 });
    await h.cache.loadManifest(a.entry.id);
    await h.cache.loadManifest(b.entry.id);

    expect(await sourceOf(h.cache, a.entry.id)).toBe('memory');
    expect(await sourceOf(h.cache, b.entry.id)).toBe('memory');
  });

  it('keeps a single manifest heavier than the budget', async () => {
    const h = setup({ snaps: [a], budget: 2 });
    await h.cache.loadManifest(a.entry.id);

    expect(await sourceOf(h.cache, a.entry.id)).toBe('memory');
  });

  it('weighs a manifest with no files as 1', async () => {
    const empty1 = snap(ID_FULL, { files: {} });
    const empty2 = snap(ID_INC, { files: {}, parent: ID_FULL });
    const fits = setup({ snaps: [empty1, empty2], budget: 2 });
    await fits.cache.loadManifest(ID_FULL);
    await fits.cache.loadManifest(ID_INC);
    expect(await sourceOf(fits.cache, ID_FULL)).toBe('memory');

    const tight = setup({ snaps: [empty1, empty2], budget: 1 });
    await tight.cache.loadManifest(ID_FULL);
    await tight.cache.loadManifest(ID_INC);
    expect(await sourceOf(tight.cache, ID_INC)).toBe('memory');
    expect(await sourceOf(tight.cache, ID_FULL)).toBe('dropbox');
  });

  it('a memory hit touches the entry and changes the eviction order', async () => {
    const h = setup({ snaps: [a, b, c], budget: 8 });
    await h.cache.loadManifest(a.entry.id);
    await h.cache.loadManifest(b.entry.id);
    await h.cache.loadManifest(a.entry.id);
    await h.cache.loadManifest(c.entry.id);

    expect(await sourceOf(h.cache, a.entry.id)).toBe('memory');
    expect(await sourceOf(h.cache, b.entry.id)).toBe('dropbox');
  });

  it('a second scan over a working set just above the budget downloads nothing (evictions come back from disk)', async () => {
    const snaps = Array.from({ length: 264 }, (_, i) => snap(idAt(i)));
    const workingSet = snaps.length * 4;
    const h = setup({ snaps, persistence: true, budget: workingSet - 1 });

    for (const s of snaps) await h.cache.loadManifest(s.entry.id);
    await h.flush();
    const firstScan = h.dropbox.snapshotDownloads();
    const sources: ManifestSource[] = [];
    for (const s of snaps) sources.push(await sourceOf(h.cache, s.entry.id));

    expect(firstScan).toBe(264);
    expect(h.dropbox.snapshotDownloads() - firstScan).toBe(0);
    expect(sources.every((src) => src === 'disk')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Privacy sentinel: no path from a manifest or a parse error reaches a log
// ---------------------------------------------------------------------------

describe('ManifestCache privacy', () => {
  it('never logs manifest paths or parse error text', async () => {
    const secret = snap(ID_FULL, {
      files: { [SECRET]: { hash: 'h-s', size: 1, mtime: 0 } },
      deleted: [SECRET],
    });
    secret.manifest.renames = [{ from: SECRET, to: 'x.md' }];
    const broken = snap(ID_INC, { parent: ID_FULL });
    const corrupt = snap(ID_OTHER, { parent: ID_INC });
    const snaps = [secret, broken, corrupt];
    const adapter = new FakeDataAdapter({ now: () => 1_000 });
    const badText = JSON.stringify({ ...corrupt.manifest, files: { [SECRET]: { hash: 1 } } });
    adapter.seedFile(filePath(ID_OTHER), badText);

    const h1 = setup({ snaps, persistence: true, adapter });
    h1.dropbox.manifests.set(ID_INC, { ...broken.manifest, files: { [SECRET]: { hash: 1 } } });
    await h1.cache.loadManifest(ID_FULL);
    await h1.cache.loadManifest(ID_OTHER);
    const parseError = await h1.cache.loadManifest(ID_INC).catch((e: unknown) => e);
    await h1.cache.loadManifestsForHistory([ID_FULL, ID_INC, ID_OTHER]);
    await h1.flush();
    const h2 = setup({ snaps, persistence: true, adapter });
    expect(await sourceOf(h2.cache, ID_FULL)).toBe('disk');

    expect(String(parseError)).toContain(SECRET); // the sentinel is really in the error
    for (const logger of [h1.logger, h2.logger]) {
      const dump = JSON.stringify(logger.calls, (_k, v: unknown) =>
        v instanceof Error ? `${v.name}: ${v.message}` : v,
      );
      expect(dump).not.toContain('SECRET');
    }
  });
});

// ---------------------------------------------------------------------------
// listSnapshotsNewestFirst
// ---------------------------------------------------------------------------

describe('ManifestCache.listSnapshotsNewestFirst', () => {
  it('returns entries sorted newest-first by created_at', async () => {
    const h = setup({ snaps: [snap('2026-04-10T03-00-full'), snap('2026-04-20T03-00-full'), snap('2026-04-15T03-00-inc')] });
    const list = await h.cache.listSnapshotsNewestFirst();
    expect(list.map((s) => s.id)).toEqual(['2026-04-20T03-00-full', '2026-04-15T03-00-inc', '2026-04-10T03-00-full']);
  });
});

// ---------------------------------------------------------------------------
// invalidate (kept until T2.2 splits it into invalidateIndex / clearAll)
// ---------------------------------------------------------------------------

describe('ManifestCache.invalidate', () => {
  it('clears both caches; next ensureIndexLoaded re-downloads', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.ensureIndexLoaded();

    h.cache.invalidate();
    await h.cache.ensureIndexLoaded();
    expect(h.dropbox.downloadJson).toHaveBeenCalledTimes(2);
  });

  it('clears cached manifests; next loadManifest re-downloads index and manifest', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.loadManifest(ID_FULL);
    const callsBefore = h.dropbox.downloadJson.mock.calls.length;

    h.cache.invalidate();
    await h.cache.loadManifest(ID_FULL);
    expect(h.dropbox.downloadJson.mock.calls.length - callsBefore).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Diagnostic logs (#141) and stats (#143)
// ---------------------------------------------------------------------------

describe('ManifestCache diagnostic logs (#141)', () => {
  it('logs snapshot_index_loaded with counts and timings', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });

    await h.cache.ensureIndexLoaded();

    expect(logged(h.logger, 'snapshot_index_loaded')).toEqual([{
      snapshot_count: 1,
      blob_hash_count: 2,
      download_ms: expect.any(Number),
      parse_ms: expect.any(Number),
    }]);
  });

  it('logs manifest_loaded with its source tier', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    await h.cache.loadManifest(ID_FULL);
    await h.cache.loadManifest(ID_FULL);
    await h.flush();
    const h2 = setup({ snaps: [s], persistence: true, adapter: h.adapter });
    await h2.cache.loadManifest(ID_FULL);

    expect(logged(h.logger, 'manifest_loaded')).toEqual([
      { id: ID_FULL, source: 'dropbox', type: 'full', file_count: 3, ms: expect.any(Number) },
      { id: ID_FULL, source: 'memory' },
    ]);
    expect(logged(h2.logger, 'manifest_loaded')).toEqual([
      { id: ID_FULL, source: 'disk', type: 'full', file_count: 3, ms: expect.any(Number) },
    ]);
  });
});

describe('ManifestCache.getStats (#143)', () => {
  it('counts memory hits and misses and reports the cache size against the budget', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });

    await h.cache.loadManifest(ID_FULL);
    await h.cache.loadManifest(ID_FULL);
    await h.cache.loadManifest(ID_FULL);

    expect(h.cache.getStats()).toEqual({ cached: 1, max: DEFAULT_BUDGET, hits: 2, misses: 1 });
  });
});

// ---------------------------------------------------------------------------
// loadManifestsForHistory (#134) — kept until T3.3 replaces it with HistoryLoader
// ---------------------------------------------------------------------------

describe('ManifestCache.loadManifestsForHistory (#134)', () => {
  const a = snap(ID_INC, { parent: ID_FULL });
  const b = snap(ID_FULL);

  it('returns manifests in the given order and skips ones that fail to load', async () => {
    const h = setup({ snaps: [a, b] });

    const result = await h.cache.loadManifestsForHistory([ID_INC, 'missing', ID_FULL]);

    expect(result.map((m) => m.id)).toEqual([ID_INC, ID_FULL]);
  });

  it('logs a summary with load counts and cache hits/misses', async () => {
    const h = setup({ snaps: [a, b] });
    await h.cache.loadManifest(ID_INC);

    await h.cache.loadManifestsForHistory([ID_INC, ID_FULL, 'missing']);

    expect(logged(h.logger, 'history_manifests_loaded')).toEqual([{
      snapshot_count: 3,
      loaded: 2,
      failed: 1,
      cache_hits: 1,
      cache_misses: 2,
      cache_max: DEFAULT_BUDGET,
      ms: expect.any(Number),
    }]);
  });
});
