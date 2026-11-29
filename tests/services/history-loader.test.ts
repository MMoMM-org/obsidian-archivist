// Spec 003 T2.3 — HistoryLoader. The loader restores newest-first order over a
// window of concurrent manifest loads that finish in any order (ADR-5). Every
// test drives a fake HistorySource whose loads are per-id deferreds, so the
// completion order is chosen by the test; time comes from an injected clock.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HistoryLoader,
  type HistoryLoadHandlers,
  type HistorySource,
} from '../../src/services/HistoryLoader';
import type { ManifestSource } from '../../src/services/ManifestCache';
import type { VersionEntry } from '../../src/services/RestoreService';
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import type { FileEntry, RenameEntry, SnapshotManifest } from '../../src/model/Manifest';
import type { Logger, LogPayload } from '../../src/infra/Logger';
import { legacyListVersionsForPath } from './_legacy-list-versions';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const PATH = 'notes/a.md';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fe(hash: string): FileEntry {
  return { hash, size: 10, mtime: 1000 };
}

function entry(id: string, created_at: string): SnapshotIndexEntry {
  return { id, type: 'inc', parent_id: null, created_at, device_id: 'dev', blob_hashes: [] };
}

function manifestFor(
  e: SnapshotIndexEntry,
  files: Record<string, FileEntry> = { [PATH]: fe(`h-${e.id}`) },
  renames: RenameEntry[] = [],
): SnapshotManifest {
  return {
    schema_version: '1.0',
    id: e.id,
    type: e.type,
    parent_id: e.parent_id,
    device_id: e.device_id,
    created_at: e.created_at,
    vault_name: 'v',
    vault_prefix: 'v',
    files,
    deleted: [],
    renames,
    exclusions_applied: null,
  };
}

/** Newest first: index 0 has the latest created_at. */
function entries(ids: string[]): SnapshotIndexEntry[] {
  return ids.map((id, i) => entry(id, new Date(Date.UTC(2026, 0, 1) - i * 60_000).toISOString()));
}

type Loaded = { manifest: SnapshotManifest; source: ManifestSource; parseMs?: number };

/** A HistorySource whose loads stay pending until the test settles them by id. */
class FakeSource implements HistorySource {
  index: SnapshotIndexEntry[];
  readonly manifests = new Map<string, SnapshotManifest>();
  readonly sources = new Map<string, ManifestSource>();
  /** Reported parse time per id; absent ids omit `parseMs` like a memory hit. */
  readonly parseMs = new Map<string, number>();
  readonly pending = new Map<string, Deferred<Loaded>>();
  readonly started: string[] = [];
  readonly entriesSeen: Array<SnapshotIndexEntry | undefined> = [];
  listCalls = 0;
  settledCount = 0;
  indexError: Error | null = null;
  /** When true, loads resolve immediately instead of waiting for the test. */
  autoResolve = false;

  constructor(index: SnapshotIndexEntry[]) {
    this.index = index;
    for (const e of index) this.manifests.set(e.id, manifestFor(e));
  }

  listSnapshotsNewestFirst(): Promise<SnapshotIndexEntry[]> {
    this.listCalls++;
    if (this.indexError) return Promise.reject(this.indexError);
    return Promise.resolve([...this.index]);
  }

  loadManifestWithSource(id: string, e?: SnapshotIndexEntry): Promise<Loaded> {
    this.started.push(id);
    this.entriesSeen.push(e);
    const manifest = this.manifests.get(id);
    if (this.autoResolve && manifest) {
      this.settledCount++;
      return Promise.resolve({ manifest, source: this.sources.get(id) ?? 'dropbox' });
    }
    const d = deferred<Loaded>();
    this.pending.set(id, d);
    return d.promise;
  }

  /** Simulates ManifestCache.invalidateIndex(): the next index load differs. */
  invalidateIndex(): void {
    this.index = entries(['X', 'Y']);
  }

  async resolve(id: string): Promise<void> {
    const d = this.take(id);
    const manifest = this.manifests.get(id);
    if (!manifest) throw new Error(`no manifest ${id}`);
    d.resolve({ manifest, source: this.sources.get(id) ?? 'dropbox', parseMs: this.parseMs.get(id) });
    await flush();
  }

  async reject(id: string, err: unknown = new Error('boom')): Promise<void> {
    this.take(id).reject(err);
    await flush();
  }

  inFlight(): number {
    return this.started.length - this.settledCount;
  }

  private take(id: string): Deferred<Loaded> {
    const d = this.pending.get(id);
    if (!d) throw new Error(`load ${id} not started`);
    this.pending.delete(id);
    this.settledCount++;
    return d;
  }
}

/** Let every queued microtask (and chained continuation) run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface RecordingLogger extends Logger {
  calls: Array<{ message: string; payload?: LogPayload }>;
}

function recordingLogger(): RecordingLogger {
  const calls: RecordingLogger['calls'] = [];
  const rec = (message: string, payload?: LogPayload): void => {
    calls.push({ message, payload });
  };
  return { calls, info: rec, warn: rec, error: rec, debug: rec };
}

interface EventLog {
  events: string[];
  versions: VersionEntry[];
  progress: Array<[number, number]>;
  handlers: HistoryLoadHandlers;
}

function recordEvents(): EventLog {
  const log: EventLog = { events: [], versions: [], progress: [], handlers: {} };
  log.handlers = {
    onSnapshots: (s) => log.events.push(`snapshots:${s.length}`),
    onVersions: (v) => {
      log.events.push(`versions:${v.map((x) => x.snapshot_id).join(',')}`);
      log.versions.push(...v);
    },
    onProgress: (checked, total) => {
      log.events.push(`progress:${checked}/${total}`);
      log.progress.push([checked, total]);
    },
  };
  return log;
}

function delivered(log: EventLog): string[] {
  return log.versions.map((v) => v.snapshot_id);
}

interface Setup {
  source: FakeSource;
  logger: RecordingLogger;
  loader: HistoryLoader;
  clock: { t: number };
  yields: number[];
}

function setup(
  index: SnapshotIndexEntry[],
  opts: { window?: number; reorderBuffer?: number; itemTimeoutMs?: number } = {},
): Setup {
  const source = new FakeSource(index);
  const logger = recordingLogger();
  const clock = { t: 0 };
  const yields: number[] = [];
  const loader = new HistoryLoader({
    source,
    logger,
    ...opts,
    now: () => clock.t,
    yieldToHost: () => {
      yields.push(clock.t);
      return Promise.resolve();
    },
  });
  return { source, logger, loader, clock, yields };
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Traced table (SDD "Example: Ordered window, newest first")
// ---------------------------------------------------------------------------

describe('HistoryLoader — traced table', () => {
  it('matches the SDD walkthrough for window 3 and completion order C, A, B, E, D', async () => {
    const { source, loader } = setup(entries(['A', 'B', 'C', 'D', 'E']), { window: 3, reorderBuffer: 0 });
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();

    // start: A B C in flight, window full
    expect(source.started).toEqual(['A', 'B', 'C']);
    expect(delivered(log)).toEqual([]);

    // C done: waits for A
    await source.resolve('C');
    expect(source.started).toEqual(['A', 'B', 'C']);
    expect(delivered(log)).toEqual([]);

    // A done: A delivered, D starts, progress 1/5
    await source.resolve('A');
    expect(source.started).toEqual(['A', 'B', 'C', 'D']);
    expect(delivered(log)).toEqual(['A']);
    expect(log.progress[log.progress.length - 1]).toEqual([1, 5]);

    // B done: B and C delivered, E starts, progress 3/5
    await source.resolve('B');
    expect(source.started).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(delivered(log)).toEqual(['A', 'B', 'C']);
    expect(log.progress[log.progress.length - 1]).toEqual([3, 5]);

    // E done: waits for D
    await source.resolve('E');
    expect(delivered(log)).toEqual(['A', 'B', 'C']);

    // D done: D, E delivered, progress 5/5
    await source.resolve('D');
    const result = await done;
    expect(delivered(log)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(log.progress[log.progress.length - 1]).toEqual([5, 5]);
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(result).toMatchObject({ total: 5, failed: 0, aborted: false });
  });
});

// ---------------------------------------------------------------------------
// Window and reorder buffer
// ---------------------------------------------------------------------------

describe('HistoryLoader — window and buffer', () => {
  const IDS = Array.from({ length: 20 }, (_, i) => `S${String(i).padStart(2, '0')}`);

  it('never has more than `window` loads in flight', async () => {
    const { source, loader } = setup(entries(IDS), { window: 4, reorderBuffer: 6 });
    const done = loader.load(PATH, {});
    await flush();
    let maxInFlight = source.inFlight();
    // Settle in a scrambled order: always the newest-but-one pending, else the head.
    while (source.pending.size > 0) {
      const ids = [...source.pending.keys()];
      await source.resolve(ids.length > 1 ? ids[1] : ids[0]);
      maxInFlight = Math.max(maxInFlight, source.inFlight());
    }
    await done;
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(source.started).toEqual(IDS);
  });

  it('keeps starting behind a slow head until window + reorderBuffer items are outstanding', async () => {
    const { source, loader } = setup(entries(IDS), { window: 3, reorderBuffer: 5 });
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();
    // The head S00 never settles while everything behind it does.
    for (;;) {
      const next = [...source.pending.keys()].find((id) => id !== 'S00');
      if (next === undefined) break;
      await source.resolve(next);
      expect(source.inFlight()).toBeLessThanOrEqual(3);
    }
    // Outstanding (started, not delivered) stops at exactly window + reorderBuffer.
    expect(source.started).toHaveLength(8);
    // Every item behind the head has settled but none can be delivered: the
    // reorder backlog is bounded by window + reorderBuffer - 1 (head excluded).
    expect(source.settledCount).toBe(7);
    expect(source.pending.size).toBe(1);
    expect(delivered(log)).toEqual([]);

    await source.resolve('S00');
    for (;;) {
      const next = [...source.pending.keys()][0];
      if (next === undefined) break;
      await source.resolve(next);
    }
    const result = await done;
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(IDS);
  });

  it('counts an item that exceeds itemTimeoutMs as failed and continues', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { source, loader } = setup(entries(['A', 'B', 'C']), { window: 3, itemTimeoutMs: 1_000 });
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();
    await source.resolve('B');
    await source.resolve('C');
    // A hangs forever; its deadline passes.
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await done;
    expect(result.failed).toBe(1);
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(['B', 'C']);
    expect(log.progress[log.progress.length - 1]).toEqual([3, 3]);
  });

  it('rejects a non-positive window or negative reorderBuffer', () => {
    const source = new FakeSource([]);
    const logger = recordingLogger();
    expect(() => new HistoryLoader({ source, logger, window: 0 })).toThrow(RangeError);
    expect(() => new HistoryLoader({ source, logger, reorderBuffer: -1 })).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

describe('HistoryLoader — events', () => {
  it('fires onSnapshots once, before any version', async () => {
    const { source, loader } = setup(entries(['A', 'B']));
    source.autoResolve = true;
    const log = recordEvents();
    await loader.load(PATH, log.handlers);
    expect(log.events[0]).toBe('snapshots:2');
    expect(log.events.filter((e) => e.startsWith('snapshots'))).toHaveLength(1);
  });

  it('delivers onVersions batches newest first and append-only, and ends progress at (total, total)', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `S${String(i).padStart(2, '0')}`);
    const { source, loader } = setup(entries(ids), { window: 4 });
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();
    // Reverse completion order inside each window.
    while (source.pending.size > 0) {
      const pending = [...source.pending.keys()];
      await source.resolve(pending[pending.length - 1]);
    }
    await done;
    expect(delivered(log)).toEqual(ids);
    expect(log.progress[log.progress.length - 1]).toEqual([12, 12]);
    const checked = log.progress.map(([c]) => c);
    expect(checked).toEqual([...checked].sort((a, b) => a - b));
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe('HistoryLoader — edge cases', () => {
  it('reports onProgress(0, 0) for an empty index', async () => {
    const { loader } = setup([]);
    const log = recordEvents();
    const result = await loader.load(PATH, log.handlers);
    expect(log.events).toEqual(['snapshots:0', 'progress:0/0']);
    expect(result).toEqual({ versions: [], total: 0, failed: 0, aborted: false, snapshots: [] });
  });

  it('handles a single snapshot', async () => {
    const { source, loader } = setup(entries(['A']));
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();
    await source.resolve('A');
    const result = await done;
    expect(log.events).toEqual(['snapshots:1', 'versions:A', 'progress:1/1']);
    expect(result.versions).toHaveLength(1);
  });

  it('counts a failure at the window head and still delivers the rest in order', async () => {
    const { source, loader } = setup(entries(['A', 'B', 'C']), { window: 3 });
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();
    await source.resolve('C');
    await source.resolve('B');
    await source.reject('A');
    const result = await done;
    expect(delivered(log)).toEqual(['B', 'C']);
    expect(result.failed).toBe(1);
    expect(log.progress[log.progress.length - 1]).toEqual([3, 3]);
  });

  it('keeps index order for entries with equal created_at', async () => {
    const same = '2026-01-01T00:00:00.000Z';
    const index = [entry('Z', same), entry('A', same), entry('M', same)];
    const { source, loader } = setup(index);
    const done = loader.load(PATH, {});
    await flush();
    await source.resolve('M');
    await source.resolve('A');
    await source.resolve('Z');
    const result = await done;
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(['Z', 'A', 'M']);
    expect(result.versions).toEqual(legacyListVersionsForPath(PATH, index.map((e) => manifestFor(e))));
  });

  it('throws when the index cannot be loaded', async () => {
    const { source, loader } = setup(entries(['A']));
    source.indexError = new Error('index down');
    await expect(loader.load(PATH, {})).rejects.toThrow('index down');
  });
});

// ---------------------------------------------------------------------------
// Time slicing
// ---------------------------------------------------------------------------

describe('HistoryLoader — time slicing', () => {
  const READY = Array.from({ length: 264 }, (_, i) => `S${String(i).padStart(3, '0')}`);

  /** 264 ready manifests and a clock that advances 1 ms per read, so every step of loader work moves time forward. */
  function tickingLoader(yieldToHost: () => Promise<void>): { loader: HistoryLoader; logger: RecordingLogger } {
    const source = new FakeSource(entries(READY));
    source.autoResolve = true;
    const clock = { t: 0 };
    const logger = recordingLogger();
    return { logger, loader: new HistoryLoader({ source, logger, now: () => clock.t++, yieldToHost }) };
  }

  it('yields once per ~12 ms of work over 264 ready manifests and flushes versions per slice', async () => {
    const trace: string[] = [];
    const { loader } = tickingLoader(() => {
      trace.push('yield');
      return Promise.resolve();
    });
    const result = await loader.load(PATH, { onVersions: (v) => trace.push(`versions:${v.length}`) });

    expect(result.versions.map((v) => v.snapshot_id)).toEqual(READY);
    // Three clock reads per manifest: a slice passes 12 ms after 5 manifests, so 264 manifests make
    // 52 full slices (the last 4 are flushed by finish without a yield).
    const yields = trace.filter((e) => e === 'yield');
    expect(yields).toHaveLength(52);
    expect(trace.filter((e) => e === 'versions:5')).toHaveLength(52);
    expect(trace[trace.length - 1]).toBe('versions:4');
    // The slice's versions are flushed before the loader hands the thread back.
    trace.forEach((event, i) => {
      if (event === 'yield') expect(trace[i - 1]).toBe('versions:5');
    });
  });

  it('stops at once when aborted while yielded to the host', async () => {
    const ctrl = new AbortController();
    const log = recordEvents();
    let yields = 0;
    const { loader, logger } = tickingLoader(() => {
      yields++;
      if (yields === 2) ctrl.abort();
      return Promise.resolve();
    });
    const result = await loader.load(PATH, log.handlers, ctrl.signal);

    expect(yields).toBe(2);
    expect(log.events).toEqual([
      'snapshots:264',
      'versions:S000,S001,S002,S003,S004',
      'progress:5/264',
      'versions:S005,S006,S007,S008,S009',
      'progress:10/264',
    ]);
    expect(result).toMatchObject({ aborted: true, total: 264 });
    expect(logger.calls.some((c) => c.message === 'history_loaded')).toBe(false);
  });

  it('does not count the wait for a slow head as main-thread work', async () => {
    const { source, loader, logger, clock, yields } = setup(entries(['A', 'B']), { window: 2 });
    const done = loader.load(PATH, {});
    await flush();
    clock.t = 5_000; // 5 s idle on the network for A
    await source.resolve('A');
    clock.t = 5_003; // and another 3 ms idle for B
    await source.resolve('B');
    await done;

    expect(yields).toEqual([]);
    const payload = logger.calls.find((c) => c.message === 'history_loaded')?.payload;
    expect(payload).toMatchObject({ longest_task_ms: 0, ms: 5_003 });
  });
});

// ---------------------------------------------------------------------------
// Abort
// ---------------------------------------------------------------------------

describe('HistoryLoader — abort', () => {
  it('emits nothing after abort, even when the held item resolves later', async () => {
    const { source, loader } = setup(entries(['A', 'B', 'C']), { window: 3 });
    const log = recordEvents();
    const ctrl = new AbortController();
    const done = loader.load(PATH, log.handlers, ctrl.signal);
    await flush();
    await source.resolve('B');
    ctrl.abort();
    const result = await done;
    const before = log.events.length;
    await source.resolve('A');
    await source.resolve('C');
    expect(log.events).toHaveLength(before);
    expect(result.aborted).toBe(true);
    expect(result.versions).toEqual([]);
  });

  it('resolves {aborted: true} immediately when the head never settles', async () => {
    const { loader } = setup(entries(['A', 'B']), { window: 2 });
    const ctrl = new AbortController();
    const done = loader.load(PATH, {}, ctrl.signal);
    await flush();
    ctrl.abort();
    await expect(done).resolves.toMatchObject({ aborted: true, total: 2 });
  });

  it('starts no loads for a pre-aborted signal', async () => {
    const { source, loader } = setup(entries(['A', 'B']));
    const log = recordEvents();
    const ctrl = new AbortController();
    ctrl.abort();
    const result = await loader.load(PATH, log.handlers, ctrl.signal);
    expect(source.started).toEqual([]);
    expect(log.events).toEqual([]);
    expect(result.aborted).toBe(true);
  });

  it('starts no loads when aborted while the index is loading', async () => {
    const { source, loader } = setup(entries(['A', 'B']));
    const ctrl = new AbortController();
    const index = deferred<SnapshotIndexEntry[]>();
    source.listSnapshotsNewestFirst = () => index.promise;
    const done = loader.load(PATH, {}, ctrl.signal);
    ctrl.abort();
    await expect(done).resolves.toMatchObject({ aborted: true });
    index.resolve(entries(['A', 'B']));
    await flush();
    expect(source.started).toEqual([]);
  });

  it('leaves no unhandled rejection when in-flight items reject after abort', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { source, loader } = setup(entries(['A', 'B', 'C']), { window: 3 });
      const ctrl = new AbortController();
      const done = loader.load(PATH, {}, ctrl.signal);
      await flush();
      ctrl.abort();
      await done;
      await source.reject('A');
      await source.reject('B');
      await source.reject('C');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('emits no progress and logs nothing when onSnapshots aborts on an empty index', async () => {
    const { loader, logger } = setup([]);
    const log = recordEvents();
    const ctrl = new AbortController();
    const onSnapshots = log.handlers.onSnapshots;
    log.handlers.onSnapshots = (s): void => {
      onSnapshots?.(s);
      ctrl.abort();
    };
    const result = await loader.load(PATH, log.handlers, ctrl.signal);
    expect(log.events).toEqual(['snapshots:0']);
    expect(result.aborted).toBe(true);
    expect(logger.calls.some((c) => c.message === 'history_loaded')).toBe(false);
  });

  it('emits no final progress and logs nothing when the last onVersions aborts', async () => {
    const { source, loader, logger } = setup(entries(['A', 'B']), { window: 2 });
    const log = recordEvents();
    const ctrl = new AbortController();
    const onVersions = log.handlers.onVersions;
    log.handlers.onVersions = (v): void => {
      onVersions?.(v);
      ctrl.abort();
    };
    const done = loader.load(PATH, log.handlers, ctrl.signal);
    await flush();
    await source.resolve('B');
    await source.resolve('A'); // A and B become deliverable together: one final batch in finish
    const result = await done;
    expect(log.events).toEqual(['snapshots:2', 'versions:A,B']);
    expect(result.aborted).toBe(true);
    expect(logger.calls.some((c) => c.message === 'history_loaded')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Timer cleanup
// ---------------------------------------------------------------------------

describe('HistoryLoader — timer cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  it('leaves no timer after a normal load', async () => {
    const { source, loader } = setup(entries(['A', 'B', 'C']), { window: 3, itemTimeoutMs: 1_000 });
    const done = loader.load(PATH, {});
    await flush();
    expect(vi.getTimerCount()).toBe(3);
    for (const id of ['C', 'A', 'B']) await source.resolve(id);
    await done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer after an abort with items in flight', async () => {
    const { loader } = setup(entries(['A', 'B', 'C']), { window: 3, itemTimeoutMs: 1_000 });
    const ctrl = new AbortController();
    const done = loader.load(PATH, {}, ctrl.signal);
    await flush();
    ctrl.abort();
    await expect(done).resolves.toMatchObject({ aborted: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves no timer after an index-load failure', async () => {
    const { source, loader } = setup(entries(['A']), { itemTimeoutMs: 1_000 });
    source.indexError = new Error('index down');
    await expect(loader.load(PATH, {})).rejects.toThrow('index down');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a timed-out item that resolves later: no double count, no duplicate delivery', async () => {
    // reorderBuffer 0: D cannot start until A is delivered, so it gets a later deadline than A.
    const { source, loader } = setup(entries(['A', 'B', 'C', 'D']), { window: 3, reorderBuffer: 0, itemTimeoutMs: 1_000 });
    const log = recordEvents();
    const done = loader.load(PATH, log.handlers);
    await flush();
    await source.resolve('B');
    await source.resolve('C');
    await vi.advanceTimersByTimeAsync(1_000); // A times out; only now D starts, with its own deadline at 2 s
    expect(source.started).toEqual(['A', 'B', 'C', 'D']);
    const before = [...log.events];
    await source.resolve('A'); // late result for the timed-out head
    expect(log.events).toEqual(before);
    await source.resolve('D');
    const result = await done;
    expect(delivered(log)).toEqual(['B', 'C', 'D']);
    expect(result).toMatchObject({ failed: 1, aborted: false });
    expect(log.progress[log.progress.length - 1]).toEqual([4, 4]);
    expect(source.started).toEqual(['A', 'B', 'C', 'D']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Handler errors
// ---------------------------------------------------------------------------

describe('HistoryLoader — handler errors', () => {
  it('rejects when a handler throws and starts no further loads or timers afterwards', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { source, loader } = setup(entries(['A', 'B', 'C']), { window: 1, itemTimeoutMs: 1_000 });
    const handlers: HistoryLoadHandlers = {
      onVersions: () => {
        throw new Error('handler broke');
      },
    };
    const done = loader.load(PATH, handlers);
    const settledDone = done.catch((err: unknown) => err);
    await flush();
    await source.resolve('A'); // B starts, A's batch is emitted while blocking on B: the handler throws
    expect(await settledDone).toEqual(new Error('handler broke'));
    expect(source.started).toEqual(['A', 'B']);
    await source.resolve('B'); // a late completion must not pump C
    expect(source.started).toEqual(['A', 'B']);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Pinned entries
// ---------------------------------------------------------------------------

describe('HistoryLoader — pinned entries', () => {
  it('requests each manifest with its index entry and ignores an invalidateIndex mid-load', async () => {
    const index = entries(['A', 'B', 'C']);
    const { source, loader } = setup(index, { window: 1 });
    const done = loader.load(PATH, {});
    await flush();
    await source.resolve('A');
    source.invalidateIndex();
    await source.resolve('B');
    await source.resolve('C');
    const result = await done;
    expect(source.started).toEqual(['A', 'B', 'C']);
    expect(source.entriesSeen).toEqual(index);
    expect(source.listCalls).toBe(1);
    expect(result.snapshots).toEqual(index);
    expect(result.versions.map((v) => v.snapshot_id)).toEqual(['A', 'B', 'C']);
  });
});

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

describe('HistoryLoader — result', () => {
  it('equals the frozen oracle over the delivered manifests, renames included', async () => {
    const index = entries(['M0', 'M1', 'M2', 'M3']);
    const { source, loader } = setup(index, { window: 4 });
    source.manifests.set('M0', manifestFor(index[0], { 'B.md': fe('b0') }));
    source.manifests.set('M1', manifestFor(index[1], { 'B.md': fe('b1') }, [{ from: 'A.md', to: 'B.md' }]));
    source.manifests.set('M2', manifestFor(index[2], { 'A.md': fe('a2'), 'B.md': fe('old-b') }));
    source.manifests.set('M3', manifestFor(index[3], { 'A.md': fe('a3') }));
    const done = loader.load('B.md', {});
    await flush();
    for (const id of ['M3', 'M1', 'M2', 'M0']) await source.resolve(id);
    const result = await done;
    const oracle = legacyListVersionsForPath('B.md', index.map((e) => source.manifests.get(e.id) as SnapshotManifest));
    expect(result.versions).toEqual(oracle);
    expect(result.versions.map((v) => `${v.snapshot_id}:${v.path}`)).toEqual([
      'M0:B.md',
      'M1:B.md',
      'M2:A.md',
      'M3:A.md',
    ]);
    expect(result.snapshots).toEqual(index);
  });
});

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

describe('HistoryLoader — log', () => {
  it('logs history_loaded with every documented field, counts only, no paths', async () => {
    const index = entries(['A', 'B', 'C', 'D']);
    const { source, loader, logger, clock } = setup(index, { window: 4 });
    source.sources.set('A', 'memory');
    source.sources.set('B', 'disk');
    source.sources.set('C', 'dropbox');
    const done = loader.load(PATH, {});
    await flush();
    clock.t = 7;
    await source.resolve('A');
    await source.resolve('B');
    await source.resolve('C');
    clock.t = 20;
    await source.reject('D', Object.assign(new Error(`EACCES /abs/${PATH}`), { code: 'EACCES', path: PATH }));
    await done;

    const logs = logger.calls.filter((c) => c.message === 'history_loaded');
    expect(logs).toHaveLength(1);
    const payload = logs[0].payload ?? {};
    expect(Object.keys(payload).sort()).toEqual(
      [
        'snapshot_count',
        'versions',
        'from_memory',
        'from_disk',
        'from_dropbox',
        'failed',
        'first_version_ms',
        'parse_ms_max',
        'longest_task_ms',
        'ms',
      ].sort(),
    );
    expect(payload).toMatchObject({
      snapshot_count: 4,
      versions: 3,
      from_memory: 1,
      from_disk: 1,
      from_dropbox: 1,
      failed: 1,
      first_version_ms: 7,
      ms: 20,
    });
    const text = JSON.stringify(logger.calls);
    expect(text).not.toContain(PATH);
    expect(text).not.toContain('a.md');
    expect(text).not.toContain('EACCES');
  });

  it('parse_ms_max includes the parse time the source reports for a manifest', async () => {
    const index = entries(['A', 'B']);
    const { source, loader, logger } = setup(index);
    source.parseMs.set('B', 40);
    const done = loader.load(PATH, {});
    await flush();
    await source.resolve('A');
    await source.resolve('B');
    await done;

    const payload = logger.calls.find((c) => c.message === 'history_loaded')?.payload ?? {};
    expect(payload.parse_ms_max).toBeGreaterThanOrEqual(40);
  });

  it('parse_ms_max stays 0 when the source reports no parse time and the clock does not move', async () => {
    const { source, loader, logger } = setup(entries(['A']));
    const done = loader.load(PATH, {});
    await flush();
    await source.resolve('A');
    await done;

    expect(logger.calls.find((c) => c.message === 'history_loaded')?.payload).toMatchObject({ parse_ms_max: 0 });
  });

  it('logs first_version_ms as null when no version is found', async () => {
    const { logger, loader } = setup([]);
    await loader.load(PATH, {});
    const payload = logger.calls.find((c) => c.message === 'history_loaded')?.payload;
    expect(payload).toMatchObject({ first_version_ms: null, versions: 0, snapshot_count: 0 });
  });
});
