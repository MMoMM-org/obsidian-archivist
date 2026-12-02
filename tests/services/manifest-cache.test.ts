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
const MEASURED_DOWNLOAD_MS = 40;
const MEASURED_PARSE_MS = 5;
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
function makeDropbox(snaps: Snap[], opts: { indexError?: Error; measured?: boolean } = {}) {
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
      const index = indexOf(snaps.map((s) => s.entry)); // taken before the gate, like a request already sent
      await passGate(INDEX_GATE);
      if (opts.indexError) throw opts.indexError;
      return index;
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

  // Like DropboxClient.downloadJsonMeasured: fixed transfer/parse times, bytes = encoded body length.
  const downloadJsonMeasured = vi.fn(async (path: string) => {
    const value = await downloadJson(path);
    return { value, bytes: new TextEncoder().encode(JSON.stringify(value)).length, downloadMs: MEASURED_DOWNLOAD_MS, parseMs: MEASURED_PARSE_MS };
  });

  const reader: DropboxReader = { downloadJson: downloadJson as DropboxReader['downloadJson'] };
  if (opts.measured) reader.downloadJsonMeasured = downloadJsonMeasured as DropboxReader['downloadJsonMeasured'];

  return {
    reader,
    downloadJson,
    downloadJsonMeasured,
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
    indexDownloads(): number {
      return downloadJson.mock.calls.filter(([p]) => String(p).endsWith('snapshot_index.json')).length;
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

const META_PATH = `${DIR}/meta.json`;

function stampOf(identity: CacheIdentity): string {
  return JSON.stringify({ schema: 1, vault_prefix: identity.vaultPrefix, vault_id: identity.vaultId });
}

async function folderFiles(adapter: FakeDataAdapter): Promise<string[]> {
  return (await adapter.list(DIR)).files.sort();
}

interface SetupOptions {
  snaps: Snap[];
  persistence?: boolean;
  budget?: number;
  adapter?: FakeDataAdapter;
  indexError?: Error;
  /** Give the fake reader `downloadJsonMeasured` (the real DropboxClient has it). */
  measured?: boolean;
  /** Default true: seed a meta.json stamp for IDENTITY unless the adapter already has one. */
  stamp?: boolean;
  now?: () => number;
}

function setup(opts: SetupOptions) {
  const logger = makeLogger();
  const dropbox = makeDropbox(opts.snaps, { indexError: opts.indexError, measured: opts.measured });
  const adapter = opts.adapter ?? new FakeDataAdapter({ now: () => 1_000 });
  if (opts.persistence && opts.stamp !== false && adapter.peekFile(META_PATH) === undefined) {
    adapter.seedFile(META_PATH, stampOf(IDENTITY));
  }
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
  const identity = { current: IDENTITY };
  const getIdentity = vi.fn(async (): Promise<CacheIdentity> => identity.current);
  const cache = new ManifestCache({
    dropbox: dropbox.reader,
    vaultPrefix: PREFIX,
    logger,
    persistence: opts.persistence ? { store, getIdentity } : undefined,
    memoryBudgetWeight: opts.budget,
    now: opts.now,
  });
  return {
    cache,
    dropbox,
    adapter,
    store,
    logger,
    readSpy,
    identity,
    getIdentity,
    /** Awaits every queued disk write/remove issued so far. */
    flush: async (): Promise<void> => {
      await Promise.all(queued);
    },
  };
}

async function sourceOf(cache: ManifestCache, id: string, entry?: SnapshotIndexEntry): Promise<ManifestSource> {
  return (await cache.loadManifestWithSource(id, entry)).source;
}

/** The calls HistoryLoader makes: the index once, then every manifest with its own entry. Failures are skipped. */
async function loadLikeHistory(cache: ManifestCache): Promise<SnapshotManifest[]> {
  const entries = await cache.listSnapshotsNewestFirst();
  const settled = await Promise.allSettled(entries.map((e) => cache.loadManifestWithSource(e.id, e)));
  return settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value.manifest] : []));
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
    // Every listed hash is still present, so only the set-size check catches this.
    [
      'an extra file whose hash is not in blob_hashes',
      (b) => tampered(b, (m) => { m.files['c.md'] = { hash: 'h-extra', size: 3, mtime: 0 }; }),
      'mismatch',
    ],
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

  /** Advances 5 ms on every read, so any timed step reports a positive duration. */
  function steppingClock(): () => number {
    let t = 0;
    return () => (t += 5);
  }

  it('reports parseMs from the injected clock for disk and Dropbox loads, none for a memory hit', async () => {
    const full = snap(ID_FULL);
    const inc = snap(ID_INC, { parent: ID_FULL });
    const h = setup({ snaps: [full, inc], persistence: true, now: steppingClock() });
    h.adapter.seedFile(filePath(ID_INC), JSON.stringify(inc.manifest));

    const disk = await h.cache.loadManifestWithSource(ID_INC);
    const dropbox = await h.cache.loadManifestWithSource(ID_FULL);
    const memory = await h.cache.loadManifestWithSource(ID_INC);

    expect(disk.source).toBe('disk');
    expect(disk.parseMs).toBeGreaterThanOrEqual(5);
    expect(dropbox.source).toBe('dropbox');
    expect(dropbox.parseMs).toBeGreaterThanOrEqual(5);
    expect(memory.source).toBe('memory');
    expect(memory.parseMs).toBeUndefined();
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
    expect(h.cache.getStats().memoryEntries).toBe(0); // never servable, so it costs no budget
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
    await h.cache.ensureIndexLoaded(); // identity check and reconciliation touch the folder by design
    await h.cache.whenIdle();
    const spies = ADAPTER_OPS.map((op) => vi.spyOn(h.adapter, op));

    expect((await h.cache.loadManifest(ID_OTHER)).id).toBe(ID_OTHER);
    await h.flush();

    expect(h.readSpy).not.toHaveBeenCalled();
    expect(h.store.write).not.toHaveBeenCalled();
    expect(h.cache.getStats().memoryEntries).toBe(0);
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
    expect(h.cache.getStats().memoryEntries).toBe(0);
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
    expect(h.cache.getStats().memoryEntries).toBe(0);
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
    expect(h.cache.getStats().memoryEntries).toBe(0);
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
    await loadLikeHistory(h1.cache);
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

  it('lists from the index only: a disk copy of an unlisted id is not listed and is evicted (SDD F5)', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    h.adapter.seedFile(filePath(ID_OTHER), JSON.stringify(snap(ID_OTHER).manifest));

    const list = await h.cache.listSnapshotsNewestFirst();
    await h.cache.whenIdle();

    expect(list.map((s) => s.id)).toEqual([ID_FULL]);
    expect(h.readSpy).not.toHaveBeenCalled();
    expect(h.adapter.peekFile(filePath(ID_OTHER))).toBeUndefined();
    expect(logged(h.logger, 'manifest_cache_evicted')).toEqual([{ count: 1, reason: 'not_in_index' }]);
  });
});

// ---------------------------------------------------------------------------
// invalidateIndex (ADR-4): drops the index only; memory is reconciled on reload
// ---------------------------------------------------------------------------

describe('ManifestCache.invalidateIndex', () => {
  it('drops the index; the next ensureIndexLoaded re-downloads it', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.ensureIndexLoaded();

    h.cache.invalidateIndex();
    await h.cache.ensureIndexLoaded();

    expect(h.dropbox.indexDownloads()).toBe(2);
    expect(logged(h.logger, 'manifest_cache_invalidated')).toEqual([{}]);
  });

  it('keeps listed manifests: the next load re-downloads only the index', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.loadManifest(ID_FULL);

    h.cache.invalidateIndex();

    expect(await sourceOf(h.cache, ID_FULL)).toBe('memory');
    expect(h.dropbox.indexDownloads()).toBe(2);
    expect(h.dropbox.snapshotDownloads()).toBe(1);
  });

  it('the old invalidate() is gone (split into invalidateIndex and clearAll)', () => {
    const h = setup({ snaps: [] });
    expect('invalidate' in h.cache).toBe(false);
  });

  it('prune regression: a pruned id is not served from memory or disk after invalidateIndex', async () => {
    const full = snap(ID_FULL);
    const pruned = snap(ID_INC, { parent: ID_FULL });
    const snaps = [full, pruned];
    const h = setup({ snaps, persistence: true });
    await h.cache.loadManifest(ID_FULL);
    await h.cache.loadManifest(ID_INC);
    await h.cache.whenIdle();
    expect(h.adapter.peekFile(filePath(ID_INC))).toBeDefined();

    snaps.splice(1, 1); // retention removes P from the index …
    h.dropbox.manifests.delete(ID_INC); // … and from Dropbox
    h.cache.invalidateIndex();
    h.readSpy.mockClear();

    await expect(h.cache.loadManifest(ID_INC)).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' });
    await h.cache.whenIdle();

    expect(h.readSpy).not.toHaveBeenCalled();
    expect(h.cache.getStats().memoryEntries).toBe(1);
    expect(h.adapter.peekFile(filePath(ID_INC))).toBeUndefined();
  });

  it('an invalidateIndex during an in-flight index download keeps the stale result out of the cache', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    const gate = h.dropbox.holdIndex();
    const stale = h.cache.ensureIndexLoaded();
    await gate.reached;

    h.cache.invalidateIndex();
    gate.release();
    await stale;
    await h.cache.ensureIndexLoaded();

    expect(h.dropbox.indexDownloads()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Identity check on index load (ADR-2, ADR-4)
// ---------------------------------------------------------------------------

describe('ManifestCache identity', () => {
  it('concurrent index loads run getIdentity, ensureIdentity and reconciliation once, before any disk read', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    h.adapter.seedFile(filePath(ID_FULL), JSON.stringify(s.manifest));
    const ensureIdentity = vi.spyOn(h.store, 'ensureIdentity');
    const listIds = vi.spyOn(h.store, 'listIds');

    const [, , , source] = await Promise.all([
      h.cache.ensureIndexLoaded(),
      h.cache.ensureIndexLoaded(),
      h.cache.listSnapshotsNewestFirst(),
      sourceOf(h.cache, ID_FULL),
    ]);
    await h.cache.whenIdle();

    expect(source).toBe('disk');
    expect(h.getIdentity).toHaveBeenCalledTimes(1);
    expect(ensureIdentity).toHaveBeenCalledTimes(1);
    expect(listIds).toHaveBeenCalledTimes(1);
    expect(h.readSpy).toHaveBeenCalledTimes(1);
    expect(ensureIdentity.mock.invocationCallOrder[0]).toBeLessThan(h.readSpy.mock.invocationCallOrder[0]);
  });

  it('a pinned load before any index load still checks the identity before reading the disk', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    h.adapter.seedFile(filePath(ID_FULL), JSON.stringify(s.manifest));
    h.identity.current = { vaultPrefix: PREFIX, vaultId: 'vid-other' };

    expect(await sourceOf(h.cache, ID_FULL, s.entry)).toBe('dropbox');
    expect(h.getIdentity).toHaveBeenCalledTimes(1);
  });

  it('an identity reset drops the old identity from memory and the disk, and bumps the generation', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    await h.cache.loadManifest(ID_FULL);
    await h.cache.whenIdle();

    h.identity.current = { vaultPrefix: PREFIX, vaultId: 'vid-2' }; // adoption
    h.cache.invalidateIndex();
    const gate = h.dropbox.holdIndex();
    const raced = h.cache.loadManifestWithSource(ID_FULL); // captures the generation before the reset
    await gate.reached;
    await vi.waitFor(() => expect(logged(h.logger, 'manifest_cache_identity_reset')).toEqual([{}]));
    expect(h.cache.getStats().memoryEntries).toBe(0); // the old identity's copy is gone

    h.cache.invalidateIndex(); // a second, unrelated bump: the reset alone no longer explains the generation
    gate.release();
    expect((await raced).source).toBe('dropbox');
    await h.cache.whenIdle();

    expect(h.cache.getStats().memoryEntries).toBe(0);
    expect(await folderFiles(h.adapter)).toEqual([META_PATH]);
    expect(h.adapter.peekFile(META_PATH)).toBe(stampOf(h.identity.current));
  });

  it('a cold-start reset keeps a preview load concurrent with a history load cacheable (one download)', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true, stamp: false });
    const gate = h.dropbox.holdIndex();
    const history = loadLikeHistory(h.cache);
    await gate.reached;
    const preview = h.cache.loadManifest(ID_FULL);

    gate.release();
    const [[fromHistory], fromPreview] = await Promise.all([history, preview]);
    await h.cache.whenIdle();

    expect(fromPreview).toBe(fromHistory);
    expect(h.dropbox.snapshotDownloads()).toBe(1);
    expect(h.cache.getStats().memoryEntries).toBe(1);
    expect(await folderFiles(h.adapter)).toEqual([filePath(ID_FULL), META_PATH].sort());
    expect(await sourceOf(h.cache, ID_FULL)).toBe('memory');
  });

  it('a cold-start history load without a pre-warmed index warms memory and disk', async () => {
    const snaps = [snap(ID_FULL), snap(ID_INC, { parent: ID_FULL })];
    const h = setup({ snaps, persistence: true, stamp: false });

    expect(await loadLikeHistory(h.cache)).toHaveLength(2);
    await h.cache.whenIdle();

    expect(logged(h.logger, 'manifest_cache_identity_reset')).toEqual([{}]);
    expect(h.cache.getStats().memoryEntries).toBe(2);
    expect(await folderFiles(h.adapter)).toEqual([filePath(ID_FULL), filePath(ID_INC), META_PATH].sort());
  });

  it('a cold-start pinned load whose own identity check reset is remembered and persisted', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true, stamp: false });

    expect(await sourceOf(h.cache, ID_FULL, s.entry)).toBe('dropbox');
    await h.cache.whenIdle();

    expect(logged(h.logger, 'manifest_cache_identity_reset')).toEqual([{}]);
    expect(h.cache.getStats().memoryEntries).toBe(1);
    expect(await folderFiles(h.adapter)).toEqual([filePath(ID_FULL), META_PATH].sort());
  });

  // A settled cold-start reset belongs to the loads that waited on it: a later pinned load must not
  // mistake a clear or an invalidation for "its own" reset (ADR-10).
  const laterBumps = {
    clearAll: (cache: ManifestCache) => cache.clearAll(),
    invalidateIndex: (cache: ManifestCache) => cache.invalidateIndex(),
  };
  for (const [bumpName, bump] of Object.entries(laterBumps)) {
    for (const together of [false, true]) {
      const how = together ? 'started together with Promise.all' : 'awaited one after the other';
      it(`a pinned load after a settled cold-start reset is not cached across ${bumpName}, ${how}`, async () => {
        const s = snap(ID_FULL);
        const h = setup({ snaps: [s], persistence: true, stamp: false });
        await h.cache.ensureIndexLoaded();
        await h.cache.whenIdle();
        expect(logged(h.logger, 'manifest_cache_identity_reset')).toEqual([{}]);

        let source: ManifestSource;
        if (together) {
          [{ source }] = await Promise.all([h.cache.loadManifestWithSource(ID_FULL, s.entry), bump(h.cache)]);
        } else {
          const load = h.cache.loadManifestWithSource(ID_FULL, s.entry);
          await bump(h.cache);
          ({ source } = await load);
        }
        await h.cache.whenIdle();

        expect(source).toBe('dropbox');
        expect(h.cache.getStats().memoryEntries).toBe(0);
        expect(vi.mocked(h.store.write).mock.calls.map(([id]) => id)).not.toContain(ID_FULL);
        expect(h.adapter.peekFile(filePath(ID_FULL))).toBeUndefined();
      });
    }
  }

  it('an index load concurrent with a pinned load joins its running identity check', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true, stamp: false });
    const ensureIdentity = vi.spyOn(h.store, 'ensureIdentity');

    await Promise.all([sourceOf(h.cache, ID_FULL, s.entry), h.cache.ensureIndexLoaded()]);
    await h.cache.ensureIndexLoaded();

    expect(ensureIdentity).toHaveBeenCalledTimes(1);
    expect(h.dropbox.indexDownloads()).toBe(1); // the index was kept despite the reset
  });

  it('an identity change between two loads: old memory entries are not served and are re-downloaded', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    const before = await h.cache.loadManifest(ID_FULL);

    h.identity.current = { vaultPrefix: PREFIX, vaultId: 'vid-2' };
    h.cache.invalidateIndex();
    const after = await h.cache.loadManifestWithSource(ID_FULL);

    expect(after.source).toBe('dropbox');
    expect(after.manifest).not.toBe(before);
    expect(h.dropbox.snapshotDownloads()).toBe(2);
  });

  it('a failing ensureIdentity disables the disk tier for the session', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true, stamp: false });
    h.adapter.seedFile(filePath(ID_FULL), JSON.stringify(s.manifest));
    h.adapter.injectFault('remove', { code: 'EACCES', path: filePath(ID_FULL) });
    const ensureIdentity = vi.spyOn(h.store, 'ensureIdentity');

    expect(await sourceOf(h.cache, ID_FULL)).toBe('dropbox');
    h.cache.invalidateIndex();
    expect(await sourceOf(h.cache, ID_FULL)).toBe('memory');
    await h.cache.whenIdle();

    expect(logged(h.logger, 'manifest_cache_disabled')).toEqual([{ code: 'MANIFEST_CACHE_CLEAR_INCOMPLETE' }]);
    expect(ensureIdentity).toHaveBeenCalledTimes(1);
    expect(h.readSpy).not.toHaveBeenCalled();
    expect(h.store.write).not.toHaveBeenCalled();
    expect(await h.cache.getDiskStats()).toBeNull();
  });

  it('a raw adapter error from ensureIdentity is logged by code only', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true, stamp: false });
    h.adapter.injectFault('write', { code: 'EPERM', path: META_PATH });

    await h.cache.loadManifest(ID_FULL);

    expect(logged(h.logger, 'manifest_cache_disabled')).toEqual([{ code: 'EPERM' }]);
    expect(JSON.stringify(h.logger.calls)).not.toContain('/fake/vault');
  });
});

// ---------------------------------------------------------------------------
// Reconciliation with a fresh index (SDD Complex Logic)
// ---------------------------------------------------------------------------

describe('ManifestCache reconciliation', () => {
  it('drops memory entries missing from the fresh index before the index promise resolves', async () => {
    const snaps = [snap(ID_FULL), snap(ID_INC, { parent: ID_FULL })];
    const h = setup({ snaps });
    await h.cache.loadManifest(ID_FULL);
    await h.cache.loadManifest(ID_INC);

    snaps.splice(1, 1);
    h.cache.invalidateIndex();
    const entriesAtResolve = await h.cache.ensureIndexLoaded().then(() => h.cache.getStats().memoryEntries);

    expect(entriesAtResolve).toBe(1);
  });

  it('removes disk copies missing from the index in the background and logs a count only', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    h.adapter.seedFile(filePath(ID_FULL), JSON.stringify(s.manifest));
    h.adapter.seedFile(filePath(ID_OTHER), JSON.stringify(snap(ID_OTHER).manifest));
    h.adapter.seedFile(filePath(ID_INC), JSON.stringify(snap(ID_INC).manifest));

    await h.cache.ensureIndexLoaded();
    await h.cache.whenIdle();

    expect(await folderFiles(h.adapter)).toEqual([filePath(ID_FULL), META_PATH]);
    expect(logged(h.logger, 'manifest_cache_evicted')).toEqual([{ count: 2, reason: 'not_in_index' }]);
  });

  it('an empty index skips disk eviction', async () => {
    const h = setup({ snaps: [], persistence: true });
    h.adapter.seedFile(filePath(ID_FULL), JSON.stringify(snap(ID_FULL).manifest));
    const listIds = vi.spyOn(h.store, 'listIds');

    await h.cache.ensureIndexLoaded();
    await h.cache.whenIdle();

    expect(listIds).not.toHaveBeenCalled();
    expect(h.adapter.peekFile(filePath(ID_FULL))).toBeDefined();
    expect(logged(h.logger, 'manifest_cache_evicted')).toEqual([]);
  });

  it('a reconcile overtaken by a newer generation stops before removing anything', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    h.adapter.seedFile(filePath(ID_OTHER), JSON.stringify(snap(ID_OTHER).manifest));
    const listHold = h.adapter.hold('list');

    await h.cache.ensureIndexLoaded();
    await listHold.reached;
    h.cache.invalidateIndex();
    listHold.release();
    await h.cache.whenIdle();

    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.adapter.peekFile(filePath(ID_OTHER))).toBeDefined();
    expect(logged(h.logger, 'manifest_cache_evicted')).toEqual([]);
  });

  it('a failing listIds is logged as manifest_cache_reconcile_failed with no unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
      h.adapter.injectFault('list', { code: 'EIO' });

      await h.cache.ensureIndexLoaded();
      await h.cache.whenIdle();
      await new Promise<void>((r) => setImmediate(r));

      expect(logged(h.logger, 'manifest_cache_reconcile_failed')).toEqual([{ code: 'EIO' }]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a rejecting remove is logged as manifest_cache_reconcile_failed with no unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
      h.adapter.seedFile(filePath(ID_OTHER), JSON.stringify(snap(ID_OTHER).manifest));
      const boom = Object.assign(new Error(`EPERM ${SECRET}`), { code: 'EPERM' });
      vi.mocked(h.store.remove).mockRejectedValueOnce(boom);

      await h.cache.ensureIndexLoaded();
      await h.cache.whenIdle();
      await new Promise<void>((r) => setImmediate(r));

      expect(logged(h.logger, 'manifest_cache_reconcile_failed')).toEqual([{ code: 'EPERM' }]);
      expect(JSON.stringify(h.logger.calls)).not.toContain('SECRET');
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

// ---------------------------------------------------------------------------
// Local commit (ADR-4): applyCommittedSnapshot
// ---------------------------------------------------------------------------

describe('ManifestCache.applyCommittedSnapshot', () => {
  const committed = snap(ID_INC, { parent: ID_FULL });

  it('appends to a loaded index without a download and seeds memory and disk', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    await h.cache.ensureIndexLoaded();

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);
    await h.cache.whenIdle();

    expect((await h.cache.listSnapshotsNewestFirst()).map((e) => e.id)).toEqual([ID_INC, ID_FULL]);
    expect(await sourceOf(h.cache, ID_INC)).toBe('memory');
    expect(h.adapter.peekFile(filePath(ID_INC))).toBe(JSON.stringify(committed.manifest));
    expect(h.dropbox.indexDownloads()).toBe(1);
    expect(h.dropbox.snapshotDownloads()).toBe(0);
    expect(logged(h.logger, 'manifest_cache_committed')).toEqual([{ id: ID_INC }]);
  });

  it('does not bump the generation: a load in flight across the commit is still remembered', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.ensureIndexLoaded();
    const gate = h.dropbox.hold(ID_FULL);
    const running = h.cache.loadManifest(ID_FULL);
    await gate.reached;

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);
    gate.release();
    await running;

    expect(await sourceOf(h.cache, ID_FULL)).toBe('memory');
  });

  it('a commit seeded while the reconcile lists the disk is kept on disk', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true });
    const listHold = h.adapter.hold('list');
    await h.cache.ensureIndexLoaded();
    await listHold.reached; // the reconcile holds the index it started with

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);
    await h.flush(); // the seeded copy is on disk before the listing runs
    listHold.release();
    await h.cache.whenIdle();

    expect(h.adapter.peekFile(filePath(ID_INC))).toBe(JSON.stringify(committed.manifest));
    expect(logged(h.logger, 'manifest_cache_evicted')).toEqual([]);
  });

  it('does not append an id the index already lists', async () => {
    const h = setup({ snaps: [snap(ID_FULL), committed] });
    await h.cache.ensureIndexLoaded();

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);

    expect((await h.cache.listSnapshotsNewestFirst()).map((e) => e.id)).toEqual([ID_INC, ID_FULL]);
  });

  it('with no index loaded, leaves the index alone and downloads nothing', async () => {
    const h = setup({ snaps: [snap(ID_FULL), committed] }); // the backup already wrote it to Dropbox

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);

    expect(h.dropbox.downloadJson).not.toHaveBeenCalled();
    expect(await sourceOf(h.cache, ID_INC)).toBe('memory');
    expect(h.dropbox.indexDownloads()).toBe(1);
  });

  it('with an index download in flight, invalidates instead; the snapshot survives the next load', async () => {
    const snaps = [snap(ID_FULL)];
    const h = setup({ snaps, persistence: true });
    const gate = h.dropbox.holdIndex();
    const stale = h.cache.ensureIndexLoaded(); // its index predates the commit
    await gate.reached;

    snaps.push(committed); // the backup appended to the Dropbox index
    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);
    gate.release();
    await stale;
    const listed = (await h.cache.listSnapshotsNewestFirst()).map((e) => e.id);
    await h.cache.whenIdle();

    expect(listed).toEqual([ID_INC, ID_FULL]);
    expect(h.dropbox.indexDownloads()).toBe(2);
    expect(logged(h.logger, 'manifest_cache_invalidated')).toEqual([{}]);
    expect(h.adapter.peekFile(filePath(ID_INC))).toBe(JSON.stringify(committed.manifest));
    expect(await sourceOf(h.cache, ID_INC)).toBe('memory');
  });

  it('on the first commit (no meta.json yet) the seed survives the identity stamp', async () => {
    const h = setup({ snaps: [snap(ID_FULL), committed], persistence: true, stamp: false });

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);
    await h.cache.whenIdle();

    expect(h.adapter.peekFile(META_PATH)).toBe(stampOf(IDENTITY));
    expect(h.adapter.peekFile(filePath(ID_INC))).toBe(JSON.stringify(committed.manifest));
    expect(await sourceOf(h.cache, ID_INC)).toBe('memory');
  });

  it('a clear before the identity check settles keeps the seed off the disk', async () => {
    const h = setup({ snaps: [snap(ID_FULL)], persistence: true, stamp: false });
    const readHold = h.adapter.hold('read'); // parks the meta.json read of the identity check

    h.cache.applyCommittedSnapshot(committed.entry, committed.manifest);
    await readHold.reached;
    const cleared = h.cache.clearAll();
    readHold.release();
    await cleared;
    await h.cache.whenIdle();

    expect(await folderFiles(h.adapter)).toEqual([META_PATH]);
  });
});

// ---------------------------------------------------------------------------
// Hash memo: memory hits do not rebuild the file-hash Set
// ---------------------------------------------------------------------------

describe('ManifestCache hash memo', () => {
  it('repeated memory hits on the same full do not rebuild its hash Set', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });
    await h.cache.loadManifest(ID_FULL);
    let hashSets = 0;
    const RealSet = Set;
    class CountingSet<T> extends Set<T> {
      constructor(items?: Iterable<T> | null) {
        const list = items ? [...items] : [];
        super(list);
        if (list.some((v) => typeof v === 'string' && v.startsWith('h-'))) hashSets += 1;
      }
    }
    vi.stubGlobal('Set', CountingSet);
    const sources: ManifestSource[] = [];
    for (let i = 0; i < 5; i++) sources.push(await sourceOf(h.cache, ID_FULL));
    vi.stubGlobal('Set', RealSet);

    expect(sources).toEqual(['memory', 'memory', 'memory', 'memory', 'memory']);
    expect(hashSets).toBe(0);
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

  it('adds the index size and reports transfer-only download time when the reader measures', async () => {
    const h = setup({ snaps: [snap(ID_FULL), snap(ID_INC, { parent: ID_FULL })], measured: true });
    const fixtureBytes = new TextEncoder().encode(JSON.stringify(indexOf([snap(ID_FULL).entry, snap(ID_INC, { parent: ID_FULL }).entry]))).length;

    await h.cache.ensureIndexLoaded();

    const lines = logged(h.logger, 'snapshot_index_loaded');
    expect(lines).toEqual([{
      snapshot_count: 2,
      blob_hash_count: 4,
      bytes: fixtureBytes,
      download_ms: MEASURED_DOWNLOAD_MS,
      parse_ms: expect.any(Number),
    }]);
    // parse_ms = JSON.parse inside the client + index validation here.
    expect(lines[0].parse_ms).toBeGreaterThanOrEqual(MEASURED_PARSE_MS);
    expect(h.dropbox.downloadJsonMeasured).toHaveBeenCalledTimes(1);
    expect(h.dropbox.indexDownloads()).toBe(1);
    expect((await h.cache.listSnapshotsNewestFirst()).map((e) => e.id)).toEqual([ID_INC, ID_FULL]);
  });

  it('keeps the line without bytes and still loads when the reader cannot measure', async () => {
    const h = setup({ snaps: [snap(ID_FULL)] });

    await h.cache.ensureIndexLoaded();

    const [line] = logged(h.logger, 'snapshot_index_loaded');
    expect(line).not.toHaveProperty('bytes');
    expect(h.dropbox.downloadJsonMeasured).not.toHaveBeenCalled();
    expect((await h.cache.listSnapshotsNewestFirst()).map((e) => e.id)).toEqual([ID_FULL]);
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

describe('ManifestCache.getStats / getDiskStats (#143, PRD F7.2)', () => {
  it('reports memory entries, weight and budget plus per-tier session counters', async () => {
    const full = snap(ID_FULL);
    const inc = snap(ID_INC, { parent: ID_FULL });
    const other = snap(ID_OTHER, { parent: ID_INC });
    const h = setup({ snaps: [full, inc, other], persistence: true });
    h.adapter.seedFile(filePath(ID_INC), JSON.stringify(inc.manifest));
    h.adapter.seedFile(filePath(ID_OTHER), '{"broken":');

    await h.cache.loadManifest(ID_FULL); // dropbox
    await h.cache.loadManifest(ID_FULL); // memory
    await h.cache.loadManifest(ID_INC); // disk
    await h.cache.loadManifest(ID_OTHER); // rejected, then dropbox
    await h.cache.whenIdle();

    expect(h.cache.getStats()).toEqual({
      memoryEntries: 3,
      memoryWeight: 12,
      memoryBudget: DEFAULT_BUDGET,
      fromMemory: 1,
      fromDisk: 1,
      fromDropbox: 2,
      rejected: 1,
    });
  });

  it('getDiskStats returns count and bytes of the manifest files', async () => {
    const s = snap(ID_FULL);
    const h = setup({ snaps: [s], persistence: true });
    await h.cache.loadManifest(ID_FULL);
    await h.cache.whenIdle();

    expect(await h.cache.getDiskStats()).toEqual({
      count: 1,
      bytes: new TextEncoder().encode(JSON.stringify(s.manifest)).byteLength,
    });
  });

  it('getDiskStats is null without persistence', async () => {
    const h = setup({ snaps: [] });
    expect(await h.cache.getDiskStats()).toBeNull();
  });
});
