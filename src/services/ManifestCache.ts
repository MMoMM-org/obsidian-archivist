// ManifestCache — the read-through cache over snapshot_index.json and the
// per-id snapshot manifests (T8.4 / PERF-C3, spec 003).
//
// Invariants:
//   - First use downloads snapshot_index.json (1 request) and keeps it, plus
//     a `byId` map of its entries, in memory.
//   - A manifest is served from the first tier that holds a copy matching its
//     index entry: memory (weighted LRU), then the per-device disk folder
//     (optional `persistence`), then Dropbox. Every tier is validated against
//     the entry (ADR-3); an id with no entry never touches the disk (ADR-8).
//   - Concurrent loads of one id share a single in-flight promise. Its map
//     entry is removed only while it is still the registered promise.
//   - Each load captures the cache generation at start; if invalidateIndex,
//     clearAll or an identity reset happened meanwhile, its result is returned
//     but neither remembered nor persisted, and a stale index is not kept
//     (ADR-10). A load whose only bump is the reset of the identity check it
//     awaited (cold start) adopts the new generation: it read no disk before.
//   - Every fresh index load checks the disk identity stamp before any disk
//     read and reconciles: memory drops unlisted ids synchronously, the disk
//     in the background (ManifestDiskTier, ADR-4). A failing identity check
//     turns the disk tier off for the session.
//   - A local commit appends to the loaded index instead of dropping it
//     (applyCommittedSnapshot, ADR-4).
//   - Logs carry ids, sources, counts and error codes only — never paths,
//     error messages or manifest content.
//
// Satisfies the RestoreService.ManifestLoader contract so RestoreService can
// be wired either to a fixture loader (tests) or to a cache (production).

import type { SnapshotManifest } from '../model/Manifest';
import { parseSnapshotManifest } from '../model/Manifest';
import type { SnapshotIndex, SnapshotIndexEntry } from '../model/SnapshotIndex';
import type { Logger } from '../infra/Logger';
import { ManifestDiskTier, type DiskPersistence } from './ManifestDiskTier';
import { fetchManifest, fetchSnapshotIndex, timeSync, type DropboxReader } from './ManifestFetch';
import { matchesEntry } from './ManifestMatch';
import type { ManifestLoader } from './RestoreService';
import { WeightedLru } from './WeightedLru';

export type { DropboxReader };

export interface ManifestCacheDeps {
  dropbox: DropboxReader;
  vaultPrefix: string;
  logger: Logger;
  /** Absent → memory-only (existing tests, harness without disk). */
  persistence?: DiskPersistence;
  /** Memory-tier budget in weight units (1 + file count per manifest). */
  memoryBudgetWeight?: number;
  /** Clock for `parseMs`; default Date.now (as HistoryLoader). */
  now?: () => number;
}

export type ManifestSource = 'memory' | 'disk' | 'dropbox';

interface SourcedManifest {
  manifest: SnapshotManifest;
  source: ManifestSource;
  /** Synchronous parse + validation of a disk or Dropbox load; absent on a memory hit. */
  parseMs?: number;
}

interface LoadedIndex {
  index: SnapshotIndex;
  byId: Map<string, SnapshotIndexEntry>;
  /** Generation the download started under, and +1 when its own identity check reset. */
  startGen: number;
  settledGen: number;
}

export interface ManifestCacheStats {
  /** manifests held in memory */
  memoryEntries: number;
  /** sum of weights (1 + file count) */
  memoryWeight: number;
  memoryBudget: number;
  /** session counters */
  fromMemory: number;
  fromDisk: number;
  fromDropbox: number;
  /** local copies discarded (corrupt / mismatch) */
  rejected: number;
}

/**
 * ~3× the working set of the measured vault (264 snapshots, ~50,000 units),
 * roughly 45 MB at ~300 B per file entry (ADR-6).
 */
const DEFAULT_MEMORY_BUDGET_WEIGHT = 150_000;

function manifestWeight(m: SnapshotManifest): number {
  return 1 + Object.keys(m.files).length;
}

/** A local copy as a manifest, or null when it is not JSON or fails the schema. */
function parseLocalCopy(text: string): SnapshotManifest | null {
  try {
    return parseSnapshotManifest(JSON.parse(text));
  } catch {
    return null; // the parse error can quote vault paths: never surface it
  }
}

export class ManifestCache implements ManifestLoader {
  private indexCache: LoadedIndex | null = null;
  private indexPromise: Promise<LoadedIndex> | null = null;
  private readonly budget: number;
  private readonly memory: WeightedLru<SnapshotManifest>;
  private readonly inFlight = new Map<string, Promise<SourcedManifest>>();
  /** Bumped by invalidateIndex, clearAll and an identity reset; loads compare it with their start value (ADR-10). */
  private generation = 0;
  private readonly disk: ManifestDiskTier;
  private readonly counts = { fromMemory: 0, fromDisk: 0, fromDropbox: 0, rejected: 0, started: 0 };
  private readonly now: () => number;

  constructor(private readonly deps: ManifestCacheDeps) {
    this.budget = deps.memoryBudgetWeight ?? DEFAULT_MEMORY_BUDGET_WEIGHT;
    this.now = deps.now ?? ((): number => Date.now());
    this.memory = new WeightedLru(this.budget);
    this.disk = new ManifestDiskTier(deps.persistence, deps.logger, () => {
      this.generation += 1; // copies of another identity must not be remembered (ADR-10)
      this.dropManifests();
    });
  }

  /**
   * Ensure the snapshot-index is loaded. Idempotent — concurrent callers
   * share a single in-flight download via the promise latch pattern.
   */
  async ensureIndexLoaded(): Promise<SnapshotIndex> {
    return (await this.loadIndex()).index;
  }

  /** Tiered load; see loadManifestWithSource. */
  async loadManifest(id: string): Promise<SnapshotManifest> {
    return (await this.loadManifestWithSource(id)).manifest;
  }

  /** `entry` pins the index entry the caller already holds (HistoryLoader); otherwise it comes from the current index. */
  async loadManifestWithSource(id: string, entry?: SnapshotIndexEntry): Promise<SourcedManifest> {
    const startGen = this.generation; // before the index await, so a clear during it counts (ADR-10)
    const loaded = entry ? null : await this.loadIndex();
    const gen = loaded?.startGen === startGen ? this.adoptable(startGen, loaded.settledGen) : startGen;
    const resolved = entry ?? loaded?.byId.get(id) ?? null;
    const hit = this.memoryHit(id, resolved);
    if (hit) return hit;
    // Sharing is keyed by id only: a caller pinning another entry joins the running load (SDD example).
    const shared = gen === this.generation ? this.inFlight.get(id) : undefined;
    return shared ?? this.startLoad(id, resolved, gen);
  }

  /**
   * Load the manifests of `ids` for a per-path history (File versions view,
   * Show history command). Order follows `ids`; a missing or corrupt
   * manifest is skipped so one bad snapshot does not hide the others.
   *
   * Logs one diagnostic summary so the cost of opening a long history is
   * measurable (#134). Hit/miss counts are deltas of the shared counters, so
   * a concurrent load elsewhere can blur them slightly.
   */
  async loadManifestsForHistory(ids: readonly string[]): Promise<SnapshotManifest[]> {
    const t0 = Date.now();
    const hits0 = this.counts.fromMemory;
    const misses0 = this.counts.started;
    const settled = await Promise.allSettled(ids.map((id) => this.loadManifest(id)));
    const manifests: SnapshotManifest[] = [];
    for (const result of settled) {
      if (result.status === 'fulfilled') manifests.push(result.value);
    }
    this.deps.logger.debug('history_manifests_loaded', {
      snapshot_count: ids.length,
      loaded: manifests.length,
      failed: ids.length - manifests.length,
      cache_hits: this.counts.fromMemory - hits0,
      cache_misses: this.counts.started - misses0,
      cache_max: this.budget,
      ms: Date.now() - t0,
    });
    return manifests;
  }

  /** Cache counters for the diagnostics command (#143). Counts since plugin load. */
  getStats(): ManifestCacheStats {
    const { fromMemory, fromDisk, fromDropbox, rejected } = this.counts;
    return {
      memoryEntries: this.memory.size,
      memoryWeight: this.memory.weight,
      memoryBudget: this.budget,
      fromMemory,
      fromDisk,
      fromDropbox,
      rejected,
    };
  }

  /** Count and bytes of the disk copies; null without a disk tier or when the folder cannot be read. */
  getDiskStats(): Promise<{ count: number; bytes: number } | null> {
    return this.disk.stats();
  }

  /** Tests/diagnostics: resolves once background reconciliation and queued disk work are done. */
  whenIdle(): Promise<void> {
    return this.disk.whenIdle();
  }

  /** Return a newest-first copy of the cached index entries. */
  async listSnapshotsNewestFirst(): Promise<SnapshotIndex['snapshots']> {
    const idx = await this.ensureIndexLoaded();
    return idx.snapshots
      .slice()
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  }

  /**
   * Drop the index only (retention, repair, vault id change). Memory and disk
   * copies stay; the next index load reconciles them and re-checks identity.
   */
  invalidateIndex(): void {
    this.dropIndex();
    this.deps.logger.debug('manifest_cache_invalidated', {});
  }

  /**
   * After a local commit (ADR-4): append `entry` to the loaded index, or
   * invalidate when an index download is in flight (its result may predate
   * the append). Seeds memory and disk in every case; no generation bump.
   */
  applyCommittedSnapshot(entry: SnapshotIndexEntry, manifest: SnapshotManifest): void {
    if (this.indexCache) this.appendEntry(this.indexCache, entry);
    else if (this.indexPromise) this.invalidateIndex();
    this.remember(entry.id, manifest);
    this.seedDisk(entry.id, manifest);
    this.deps.logger.debug('manifest_cache_committed', { id: entry.id });
  }

  /**
   * Drop index, memory, in-flight references and disk copies. Running loads
   * still settle for their callers but neither remember nor persist (ADR-10).
   * Resolves with the number of disk files that could not be removed.
   */
  async clearAll(): Promise<{ failed: number }> {
    this.dropIndex();
    this.dropManifests();
    const { failed, code } = await this.disk.clear();
    this.deps.logger.debug('manifest_cache_cleared', code === undefined ? { failed } : { failed, code });
    return { failed };
  }

  // ---- Internals -------------------------------------------------------------

  /** Start a new generation without an index; the next index load re-checks identity. */
  private dropIndex(): void {
    this.generation += 1;
    this.indexCache = null;
    this.indexPromise = null;
    this.disk.forgetIdentity();
  }

  /** Forget memory and in-flight references; running loads still settle for their callers. */
  private dropManifests(): void {
    this.memory.clear();
    this.inFlight.clear();
  }

  private loadIndex(): Promise<LoadedIndex> {
    if (this.indexCache) return Promise.resolve(this.indexCache);
    if (this.indexPromise) return this.indexPromise;
    const pending = this.downloadIndex(this.generation);
    this.indexPromise = pending;
    const release = (): void => {
      // Success or failure, drop the latch so a later caller can retry.
      if (this.indexPromise === pending) this.indexPromise = null;
    };
    void pending.then(release, release);
    return pending;
  }

  /** Identity check and download run in parallel; the index is kept only if no other generation started. */
  private async downloadIndex(gen: number): Promise<LoadedIndex> {
    const { dropbox, vaultPrefix, logger } = this.deps;
    const [identity, index] = await Promise.all([this.disk.check(), fetchSnapshotIndex(dropbox, vaultPrefix, logger)]);
    const settledGen = gen + (identity === 'reset' ? 1 : 0); // a reset bumped once on this load's behalf
    const loaded: LoadedIndex = { index, byId: new Map(index.snapshots.map((s) => [s.id, s])), startGen: gen, settledGen };
    if (this.generation === settledGen) this.adoptIndex(loaded);
    return loaded;
  }

  /** Keep `loaded` and reconcile: memory synchronously, disk in the background. */
  private adoptIndex(loaded: LoadedIndex): void {
    this.indexCache = loaded;
    for (const id of this.memory.keys()) {
      if (!loaded.byId.has(id)) this.memory.delete(id);
    }
    const gen = this.generation;
    this.disk.reconcile(loaded.byId, () => gen === this.generation);
  }

  /** `settledGen` when the identity reset that produced it is the only bump since `startGen`, else `startGen` (ADR-10). */
  private adoptable(startGen: number, settledGen: number): number {
    return this.generation === settledGen ? settledGen : startGen;
  }

  /** In place, so a running reconcile sees the new id in `byId` and keeps its disk copy. */
  private appendEntry(loaded: LoadedIndex, entry: SnapshotIndexEntry): void {
    if (loaded.byId.has(entry.id)) return;
    loaded.byId.set(entry.id, entry);
    loaded.index = { ...loaded.index, snapshots: [...loaded.index.snapshots, entry] };
  }

  /** Memory hits are validated against the entry exactly like disk copies (ADR-3). */
  private memoryHit(id: string, entry: SnapshotIndexEntry | null): SourcedManifest | null {
    if (!entry) return null;
    const manifest = this.memory.get(id);
    if (!manifest || !matchesEntry(manifest, entry, this.deps.vaultPrefix)) return null;
    this.counts.fromMemory += 1;
    this.deps.logger.debug('manifest_loaded', { id, source: 'memory' });
    return { manifest, source: 'memory' };
  }

  /** A load from an outdated generation still runs for its caller but is never shared. */
  private startLoad(id: string, entry: SnapshotIndexEntry | null, gen: number): Promise<SourcedManifest> {
    this.counts.started += 1;
    const pending = this.loadFromDiskOrDropbox(id, entry, gen);
    if (gen !== this.generation) return pending;
    this.inFlight.set(id, pending);
    const release = (): void => {
      if (this.inFlight.get(id) === pending) this.inFlight.delete(id);
    };
    void pending.then(release, release);
    return pending;
  }

  private async loadFromDiskOrDropbox(id: string, entry: SnapshotIndexEntry | null, startGen: number): Promise<SourcedManifest> {
    const t0 = Date.now();
    const { on, gen } = entry ? await this.identityReady(startGen) : { on: false, gen: startGen };
    const local = entry && on ? await this.readLocal(id, entry, gen) : null;
    if (local) return this.loaded(id, local.manifest, 'disk', t0, local.parseMs);
    const { manifest: downloaded, parseMs } = await fetchManifest(this.deps.dropbox, this.deps.vaultPrefix, id, this.now);
    this.counts.fromDropbox += 1;
    const match = timeSync(this.now, () => entry !== null && matchesEntry(downloaded, entry, this.deps.vaultPrefix));
    // A #164 mismatch or an unlisted id is still used for this load, but never cached.
    if (gen === this.generation && match.value) {
      this.remember(id, downloaded);
      this.disk.write(id, JSON.stringify(downloaded)); // fire-and-forget: the store logs failures by code
    }
    return this.loaded(id, downloaded, 'dropbox', t0, parseMs + match.ms);
  }

  /** Disk reads wait for the identity check; a pinned load whose own check reset adopts that generation. */
  private async identityReady(gen: number): Promise<{ on: boolean; gen: number }> {
    const outcome = this.disk.store ? await this.disk.ready() : 'off';
    return { on: outcome !== 'off', gen: outcome === 'reset' ? this.adoptable(gen, gen + 1) : gen };
  }

  /** The disk copy of `id` when it matches `entry`; a bad copy is counted, logged by reason and removed. */
  private async readLocal(id: string, entry: SnapshotIndexEntry, gen: number): Promise<Required<Omit<SourcedManifest, 'source'>> | null> {
    const text = (await this.disk.store?.read(id)) ?? null;
    if (text === null) return null;
    const { value: local, ms } = timeSync(this.now, () => parseLocalCopy(text));
    const match = timeSync(this.now, () => local !== null && matchesEntry(local, entry, this.deps.vaultPrefix));
    if (local && match.value) {
      if (gen === this.generation) this.remember(id, local);
      this.counts.fromDisk += 1;
      return { manifest: local, parseMs: ms + match.ms };
    }
    this.counts.rejected += 1;
    this.deps.logger.debug('manifest_cache_rejected', { id, reason: local ? 'mismatch' : 'corrupt' });
    this.disk.remove(id); // queued, so it runs before the re-write of the download
    return null;
  }

  private loaded(id: string, manifest: SnapshotManifest, source: ManifestSource, t0: number, parseMs: number): SourcedManifest {
    this.deps.logger.debug('manifest_loaded', {
      id,
      source,
      type: manifest.type,
      file_count: Object.keys(manifest.files).length,
      ms: Date.now() - t0,
    });
    return { manifest, source, parseMs };
  }

  private remember(id: string, manifest: SnapshotManifest): void {
    this.memory.set(id, manifest, manifestWeight(manifest));
  }

  /**
   * A commit can precede the first identity check (cold start, no meta.json), whose stamp would delete
   * an early write: persist after it, unless another bump than its own reset intervened (ADR-10).
   */
  private seedDisk(id: string, manifest: SnapshotManifest): void {
    const gen = this.generation;
    this.disk.writeChecked(id, JSON.stringify(manifest), (outcome) => {
      if (this.generation !== (outcome === 'reset' ? gen + 1 : gen)) return false;
      if (outcome === 'reset') this.remember(id, manifest); // the reset dropped the seed from memory
      return true;
    });
  }
}
