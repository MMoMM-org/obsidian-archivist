// HistoryLoader — streams a note's version history (spec 003, ADR-5).
//
// Why it exists: "Restore…" needs every manifest in the index, and loading
// them one after another is slow while loading them all at once floods
// Dropbox. This runs an ordered window of loads: up to `window` in flight,
// results re-ordered so the VersionWalker always sees manifests strictly
// newest first (the token bucket is not FIFO, so completion order is
// arbitrary). Versions and progress are emitted as they become deliverable,
// the main thread is handed back every ~12 ms, and an abort stops the load
// at once with no further events.
//
// Guarantees:
// - The index entries are read once and pinned for the whole load; each
//   manifest is requested with its own entry.
// - A manifest that fails or exceeds `itemTimeoutMs` is counted, never fatal.
//   Only an index failure rejects `load()`.
// - Logs carry counts and durations only — no paths, no error details.

import type { Logger } from '../infra/Logger';
import type { SnapshotManifest } from '../model/Manifest';
import type { SnapshotIndexEntry } from '../model/SnapshotIndex';
import type { ManifestSource } from './ManifestCache';
import type { VersionEntry } from './RestoreService';
import { VersionWalker } from './VersionWalker';

export interface HistoryLoadHandlers {
  /** Index loaded; tiers can be computed. Fires once, before any version. */
  onSnapshots?(snapshots: SnapshotIndexEntry[]): void;
  /** Newest first, append-only. */
  onVersions?(entries: VersionEntry[]): void;
  /** After delivered snapshots; ends at (total, total). */
  onProgress?(checked: number, total: number): void;
}

export interface HistoryLoadResult {
  /** All versions in delivery order (index created_at, newest first). Equals listVersionsForPath,
   *  except for a #164 manifest whose own created_at differs from its index entry. */
  versions: VersionEntry[];
  /** Snapshots in the index. */
  total: number;
  /** Manifests that could not be loaded. */
  failed: number;
  aborted: boolean;
  /** The index entries the load used (show history needs them for tier labels). */
  snapshots: SnapshotIndexEntry[];
}

/** Narrow source so tests can drive the loader with a deferred fake (repo convention: subset interfaces). */
export interface HistorySource {
  listSnapshotsNewestFirst(): Promise<SnapshotIndexEntry[]>;
  loadManifestWithSource(
    id: string,
    entry?: SnapshotIndexEntry,
  ): Promise<{ manifest: SnapshotManifest; source: ManifestSource; parseMs?: number }>;
}

export interface HistoryLoaderDeps {
  source: HistorySource;
  logger: Logger;
  /** Max loads in flight, default 8. */
  window?: number;
  /** Max completed-but-undelivered beyond the window, default 24. */
  reorderBuffer?: number;
  /** Per-manifest deadline → counted as failed, default 30_000. */
  itemTimeoutMs?: number;
  now?: () => number;
  yieldToHost?: () => Promise<void>;
}

const DEFAULT_WINDOW = 8;
const DEFAULT_REORDER_BUFFER = 24;
const DEFAULT_ITEM_TIMEOUT_MS = 30_000;
const SLICE_MS = 12;

type Outcome = { ok: true; manifest: SnapshotManifest; source: ManifestSource; parseMs: number } | { ok: false };
const FAILED: Outcome = { ok: false };
const ABORTED = Symbol('aborted');

/** Deps with defaults applied. */
type LoaderConfig = Required<HistoryLoaderDeps>;

function requireInt(name: string, value: number, min: number): number {
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}, got ${value}`);
  }
  return value;
}

/** Resolves with ABORTED as soon as `signal` aborts; a late rejection of `work` stays handled. */
async function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | typeof ABORTED> {
  if (!signal) return work;
  if (signal.aborted) return ABORTED;
  let onAbort = (): void => undefined;
  const abort = new Promise<typeof ABORTED>((resolve) => {
    onAbort = (): void => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, abort]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class HistoryLoader {
  private readonly config: LoaderConfig;

  constructor(deps: HistoryLoaderDeps) {
    if (deps.itemTimeoutMs !== undefined && !(deps.itemTimeoutMs > 0)) {
      throw new RangeError(`itemTimeoutMs must be > 0, got ${deps.itemTimeoutMs}`);
    }
    this.config = {
      source: deps.source,
      logger: deps.logger,
      window: requireInt('window', deps.window ?? DEFAULT_WINDOW, 1),
      reorderBuffer: requireInt('reorderBuffer', deps.reorderBuffer ?? DEFAULT_REORDER_BUFFER, 0),
      itemTimeoutMs: deps.itemTimeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS,
      now: deps.now ?? ((): number => Date.now()),
      yieldToHost: deps.yieldToHost ?? ((): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, 0))),
    };
  }

  /** Throws only if the index cannot be loaded. Per-manifest failures are counted in `failed`. */
  load(path: string, handlers: HistoryLoadHandlers, signal?: AbortSignal): Promise<HistoryLoadResult> {
    return new HistoryRun(this.config, path, handlers, signal).execute();
  }
}

/** State of one load. Not reused: every `load()` gets a fresh run. */
class HistoryRun {
  private entries: SnapshotIndexEntry[] = [];
  private readonly results: Array<Promise<Outcome>> = [];
  private readonly outcomes: Array<Outcome | undefined> = [];
  private readonly timers = new Set<number>();
  private readonly walker: VersionWalker;
  private readonly versions: VersionEntry[] = [];
  private batch: VersionEntry[] = [];
  private next = 0;
  private settled = 0;
  private delivered = 0;
  private failed = 0;
  private lastProgress = -1;
  /** Set once execute() returns or throws; late completions then start nothing. */
  private closed = false;
  private readonly fromSource: Record<ManifestSource, number> = { memory: 0, disk: 0, dropbox: 0 };
  private readonly t0: number;
  private sliceStart = 0;
  private firstVersionMs: number | null = null;
  /** Max per manifest of the source's parse + validation (`parseMs`) plus the walker step:
   *  the synchronous work one manifest costs the main thread, checked against the ~50 ms budget. */
  private parseMsMax = 0;
  private longestTaskMs = 0;

  constructor(
    private readonly config: LoaderConfig,
    path: string,
    private readonly handlers: HistoryLoadHandlers,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.walker = new VersionWalker(path);
    this.t0 = config.now();
  }

  async execute(): Promise<HistoryLoadResult> {
    if (this.aborted()) return this.result(true);
    const listed = await raceAbort(this.config.source.listSnapshotsNewestFirst(), this.signal);
    if (listed === ABORTED || this.aborted()) return this.result(true);
    this.entries = [...listed];
    this.handlers.onSnapshots?.(this.entries);
    this.sliceStart = this.config.now();
    this.pump();
    try {
      return (await this.deliverAll()) ? this.finish() : this.result(true);
    } finally {
      this.closed = true;
      this.clearTimers();
    }
  }

  /** Deliver every entry in index order. Returns false when aborted. */
  private async deliverAll(): Promise<boolean> {
    while (this.delivered < this.entries.length) {
      if (this.outcomes[this.delivered] === undefined) {
        this.emit(); // about to block on the head: show what is ready
        this.endSlice();
        await raceAbort(this.results[this.delivered], this.signal);
        if (this.aborted()) return false;
        this.sliceStart = this.config.now(); // the network wait is not main-thread work
      }
      this.deliverHead();
      this.pump();
      if (this.config.now() - this.sliceStart > SLICE_MS && !(await this.yieldSlice())) return false;
    }
    return true;
  }

  private deliverHead(): void {
    const outcome = this.outcomes[this.delivered] ?? FAILED;
    this.delivered++;
    if (!outcome.ok) {
      this.failed++;
      return;
    }
    this.fromSource[outcome.source]++;
    const t = this.config.now();
    const found = this.walker.add(outcome.manifest);
    this.parseMsMax = Math.max(this.parseMsMax, outcome.parseMs + this.config.now() - t);
    this.versions.push(...found);
    this.batch.push(...found);
  }

  /** Flush the slice, hand the thread back, start a new slice. Returns false when aborted meanwhile. */
  private async yieldSlice(): Promise<boolean> {
    this.emit();
    this.endSlice();
    await this.config.yieldToHost();
    if (this.aborted()) return false;
    this.sliceStart = this.config.now();
    return true;
  }

  /** Start loads while the window has room and the outstanding total stays within window + reorderBuffer. */
  private pump(): void {
    const { window: size, reorderBuffer } = this.config;
    while (
      !this.aborted() &&
      this.next < this.entries.length &&
      this.next - this.settled < size &&
      this.next - this.delivered < size + reorderBuffer
    ) {
      this.start(this.next++);
    }
  }

  private start(i: number): void {
    const entry = this.entries[i];
    let timer = 0;
    const deadline = new Promise<Outcome>((resolve) => {
      timer = window.setTimeout(() => resolve(FAILED), this.config.itemTimeoutMs);
    });
    this.timers.add(timer);
    const work = this.invoke(entry);
    this.results[i] = Promise.race([work, deadline]).then((outcome) => {
      window.clearTimeout(timer);
      this.timers.delete(timer);
      this.outcomes[i] = outcome;
      this.settled++;
      this.pump();
      return outcome;
    });
  }

  /** Load one manifest as an Outcome. A rejection or a synchronous throw counts as failed. */
  private invoke(entry: SnapshotIndexEntry): Promise<Outcome> {
    try {
      return this.config.source.loadManifestWithSource(entry.id, entry).then(
        ({ manifest, source, parseMs }): Outcome => ({ ok: true, manifest, source, parseMs: parseMs ?? 0 }),
        (): Outcome => FAILED,
      );
    } catch {
      return Promise.resolve(FAILED);
    }
  }

  /** Emit pending versions and progress. Re-checks abort before each handler. */
  private emit(): void {
    if (this.batch.length > 0 && !this.aborted()) {
      if (this.firstVersionMs === null) this.firstVersionMs = this.config.now() - this.t0;
      const batch = this.batch;
      this.batch = [];
      this.handlers.onVersions?.(batch);
    }
    if (this.delivered > 0 && this.delivered !== this.lastProgress && !this.aborted()) {
      this.lastProgress = this.delivered;
      this.handlers.onProgress?.(this.delivered, this.entries.length);
    }
  }

  /** Final flush and log. A handler that aborts during the flush turns the result into an abort. */
  private finish(): HistoryLoadResult {
    if (this.aborted()) return this.result(true);
    this.emit();
    if (this.aborted()) return this.result(true);
    this.endSlice();
    const total = this.entries.length;
    if (this.lastProgress !== total) {
      this.lastProgress = total;
      this.handlers.onProgress?.(total, total); // also covers the empty index: (0, 0)
    }
    this.config.logger.debug('history_loaded', {
      snapshot_count: total,
      versions: this.versions.length,
      from_memory: this.fromSource.memory,
      from_disk: this.fromSource.disk,
      from_dropbox: this.fromSource.dropbox,
      failed: this.failed,
      first_version_ms: this.firstVersionMs,
      parse_ms_max: this.parseMsMax,
      longest_task_ms: this.longestTaskMs,
      ms: this.config.now() - this.t0,
    });
    return this.result(false);
  }

  private result(aborted: boolean): HistoryLoadResult {
    return {
      versions: this.versions,
      total: this.entries.length,
      failed: this.failed,
      aborted,
      snapshots: this.entries,
    };
  }

  /** Record the current slice of main-thread work in `longestTaskMs`. */
  private endSlice(): void {
    this.longestTaskMs = Math.max(this.longestTaskMs, this.config.now() - this.sliceStart);
  }

  private aborted(): boolean {
    return this.closed || this.signal?.aborted === true;
  }

  private clearTimers(): void {
    for (const timer of this.timers) window.clearTimeout(timer);
    this.timers.clear();
  }
}
