// Integration test harness — boots a full Archivist service graph against a
// mocked Dropbox and in-memory vault. Used by all tests under tests/integration/.
//
// Design:
//   - MockDropboxClient holds an in-memory file map and satisfies the same
//     interface surface as the real DropboxClient.
//   - createArchivistFixture() constructs ALL services directly (not via the
//     plugin's onload()) so the mock Dropbox can be wired at construction time
//     without proxy indirection.
//   - The fixture exposes helpers to drive scenarios and assert outcomes.
//   - vi.useFakeTimers() is called by individual tests that need time control;
//     the harness does not manage timers.

import type { SnapshotManifest } from '../../src/model/Manifest';
import type { SnapshotIndex, SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { PathError, QuotaExceededError, AuthError, ConflictError } from '../../src/model/Errors';
import type { ListFolderEntry } from '../../src/infra/DropboxClient';
import type { PluginSettings } from '../../src/model/Settings';
import { DEFAULT_SETTINGS } from '../../src/model/Settings';
import type { LocalIndex } from '../../src/model/Index';
import type { EventQueue as EventQueueData } from '../../src/model/QueueEntry';
import { BackupService, type BackupRunResult, type ChainCorruptionInfo } from '../../src/services/BackupService';
import {
  bookRunSuccess,
  createRunKindTracker,
  startBackupRun,
  type EffectiveRun,
  type LastCommitTimes,
} from '../../src/services/backupRunOutcome';
import { S } from '../../src/ui/strings';
import { DeviceCoordinator } from '../../src/services/DeviceCoordinator';
import { SnapshotIndexStore } from '../../src/services/SnapshotIndexStore';
import { RetentionService } from '../../src/services/RetentionService';
import { GCService } from '../../src/services/GCService';
import { BlobInventory } from '../../src/services/BlobInventory';
import { JobQueue, type JobKind } from '../../src/services/JobQueue';
import { RepairService } from '../../src/services/RepairService';
import { MaintenanceScheduler } from '../../src/services/MaintenanceScheduler';
import { ManifestCache } from '../../src/services/ManifestCache';
import { VaultIdentity } from '../../src/services/VaultIdentity';
import { createManifestPersistence, runBackupWithCache } from '../../src/services/ManifestCacheWiring';
import type { FakeDataAdapter } from '../fixtures/fake-data-adapter';
import { testSetTimeoutFn, testClearTimeoutFn } from '../fixtures/fsm-timers';
import { RestoreService } from '../../src/services/RestoreService';
import { RestoreOperations } from '../../src/services/RestoreOperations';
import { NoticeCenter } from '../../src/ui/NoticeCenter';
import { SchedulerFSM } from '../../src/services/SchedulerFSM';
import { sha256hex } from '../../src/infra/Hasher';
import { createLogger, type Logger } from '../../src/infra/Logger';
import { App } from '../fixtures/obsidian-mock';
import { VaultAdapter } from '../../src/infra/VaultAdapter';
import { EventQueue } from '../../src/infra/EventQueue';
import type { Plugin } from 'obsidian';

// ---------------------------------------------------------------------------
// MockDropboxClient
// ---------------------------------------------------------------------------

export type DropboxError = PathError | QuotaExceededError | AuthError | ConflictError | Error;

export interface DropboxNextError {
  op: string;
  error: DropboxError;
}

export type MockDropboxOp =
  | 'uploadBlob'
  | 'uploadJson'
  | 'downloadBytes'
  | 'downloadJson'
  | 'listFolder'
  | 'listFolderMeasured'
  | 'deleteV2';

export class MockDropboxClient {
  readonly store = new Map<string, Uint8Array>();
  readonly nextErrors: DropboxNextError[] = [];
  readonly uploadLog: string[] = [];
  readonly deleteLog: string[] = [];
  readonly downloadLog: string[] = [];
  /**
   * Called before a request takes effect. Lets a test record requests, change
   * the store the way another device would, or hold a request (return a
   * promise) to make a job slow. Unset: requests behave as without it.
   */
  beforeOp: ((op: MockDropboxOp, path: string) => void | Promise<void>) | null = null;

  constructor(opts?: {
    files?: Map<string, Uint8Array>;
    nextErrors?: DropboxNextError[];
  }) {
    if (opts?.files) {
      for (const [k, v] of opts.files) this.store.set(k, v);
    }
    if (opts?.nextErrors) {
      this.nextErrors.push(...opts.nextErrors);
    }
  }

  private maybeThrow(op: string): void {
    const idx = this.nextErrors.findIndex((e) => e.op === op || e.op === '*');
    if (idx === -1) return;
    const { error } = this.nextErrors.splice(idx, 1)[0];
    throw error;
  }

  async uploadBlob(path: string, bytes: Uint8Array): Promise<void> {
    if (this.beforeOp) await this.beforeOp('uploadBlob', path);
    this.maybeThrow('uploadBlob');
    this.store.set(path, bytes);
    this.uploadLog.push(path);
  }

  async uploadJson(path: string, value: unknown): Promise<void> {
    if (this.beforeOp) await this.beforeOp('uploadJson', path);
    this.maybeThrow('uploadJson');
    this.store.set(path, new TextEncoder().encode(JSON.stringify(value)));
    this.uploadLog.push(path);
  }

  async downloadBytes(path: string): Promise<Uint8Array> {
    if (this.beforeOp) await this.beforeOp('downloadBytes', path);
    this.maybeThrow('downloadBytes');
    this.downloadLog.push(path);
    const bytes = this.store.get(path);
    if (!bytes) throw new PathError('PATH_NOT_FOUND', `Not found: ${path}`, false);
    return bytes;
  }

  async downloadJson<T>(path: string): Promise<T> {
    if (this.beforeOp) await this.beforeOp('downloadJson', path);
    this.maybeThrow('downloadJson');
    this.downloadLog.push(path);
    const bytes = this.store.get(path);
    if (!bytes) throw new PathError('PATH_NOT_FOUND', `Not found: ${path}`, false);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }

  async listFolder(path: string, _opts?: { recursive?: boolean }): Promise<ListFolderEntry[]> {
    if (this.beforeOp) await this.beforeOp('listFolder', path);
    return this.list(path);
  }

  private list(path: string): ListFolderEntry[] {
    this.maybeThrow('listFolder');
    const prefix = path.endsWith('/') ? path : path + '/';
    const entries: ListFolderEntry[] = [];
    for (const [key, val] of this.store) {
      if (key.startsWith(prefix)) {
        entries.push({ path: key, tag: 'file', size: val.length });
      }
    }
    return entries;
  }

  /** The fake has no pages: every listing costs one request. */
  async listFolderMeasured(
    path: string,
    _opts?: { recursive?: boolean },
  ): Promise<{ entries: ListFolderEntry[]; requests: number }> {
    if (this.beforeOp) await this.beforeOp('listFolderMeasured', path);
    return { entries: this.list(path), requests: 1 };
  }

  async deleteV2(path: string): Promise<void> {
    if (this.beforeOp) await this.beforeOp('deleteV2', path);
    this.maybeThrow('deleteV2');
    if (!this.store.delete(path)) {
      throw new PathError('PATH_NOT_FOUND', `Not found: ${path}`, false);
    }
    this.deleteLog.push(path);
  }

  async uploadLarge(path: string, bytes: Uint8Array): Promise<void> {
    return this.uploadBlob(path, bytes);
  }

  seedJson(path: string, value: unknown): void {
    this.store.set(path, new TextEncoder().encode(JSON.stringify(value)));
  }

  readJson<T>(path: string): T | null {
    const bytes = this.store.get(path);
    if (!bytes) return null;
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  }
}

// ---------------------------------------------------------------------------
// InMemoryPluginStore — replaces PluginStore for harness tests
// ---------------------------------------------------------------------------

export class InMemoryPluginStore {
  settings: PluginSettings;
  index: LocalIndex | null = null;
  queue: EventQueueData = { schema_version: '1.0', committed_through: null, entries: [] };
  device: { device_id: string | null; designated: boolean; device_label: string } = {
    device_id: null,
    designated: false,
    device_label: '',
  };
  /** Top-level `vault_id` of data.json (VaultIdentity reads and writes it). */
  vaultId: string | null = null;

  // Plugin-data shim retained for tests that still poke at it directly.
  // device.json now lives in its own sidecar (see PluginStore module doc) so
  // DeviceCoordinator no longer reads from this blob.
  private dataBlob: Record<string, unknown> = {};
  readonly plugin = {
    loadData: async (): Promise<Record<string, unknown>> => this.dataBlob,
    saveData: async (blob: Record<string, unknown>): Promise<void> => { this.dataBlob = blob; },
  };

  constructor(settings?: Partial<PluginSettings>) {
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...settings,
      advanced: { ...DEFAULT_SETTINGS.advanced, ...(settings?.advanced ?? {}) },
      schedule: { ...DEFAULT_SETTINGS.schedule, ...(settings?.schedule ?? {}) },
    };
  }

  async loadSettings(): Promise<PluginSettings> { return this.settings; }
  async saveSettings(s: PluginSettings): Promise<void> { this.settings = s; }
  async loadIndex(): Promise<LocalIndex | null> { return this.index; }
  async saveIndex(index: LocalIndex): Promise<void> { this.index = index; }
  async loadQueue(): Promise<EventQueueData> { return this.queue; }
  async saveQueue(q: EventQueueData): Promise<void> { this.queue = q; }
  async loadDevice(): Promise<typeof this.device> { return { ...this.device }; }
  async saveDevice(d: typeof this.device): Promise<void> { this.device = { ...d }; }
  async loadVaultId(): Promise<string | null> { return this.vaultId; }
  async saveVaultId(vaultId: string): Promise<void> { this.vaultId = vaultId; }
}

// ---------------------------------------------------------------------------
// InMemoryVault — replaces VaultAdapter for harness tests
// ---------------------------------------------------------------------------

export class InMemoryVaultAdapter {
  private readonly files = new Map<string, { hash?: string; content: Uint8Array; mtime: number; size: number }>();

  seedFile(path: string, content: string, mtime?: number): void {
    const bytes = new TextEncoder().encode(content);
    this.files.set(path, {
      content: bytes,
      mtime: mtime ?? Date.now(),
      size: bytes.length,
    });
  }

  removeFile(path: string): void { this.files.delete(path); }

  renameFile(from: string, to: string): void {
    const f = this.files.get(from);
    if (f) {
      this.files.set(to, f);
      this.files.delete(from);
    }
  }

  editFile(path: string, content: string): void {
    const bytes = new TextEncoder().encode(content);
    this.files.set(path, { content: bytes, mtime: Date.now(), size: bytes.length });
  }

  // VaultAdapter surface
  getFiles(): Array<{ path: string; mtime: number; size: number }> {
    return Array.from(this.files.entries()).map(([path, f]) => ({
      path,
      mtime: f.mtime,
      size: f.size,
    }));
  }

  async readBytes(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT: ${path}`);
    return f.content;
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    const f = this.files.get(path);
    return f ? { mtime: f.mtime, size: f.size } : null;
  }

  async writeAtomic(_path: string, _bytes: Uint8Array): Promise<void> {
    // In tests we accept writes but don't validate
  }

  hasPath(path: string): boolean { return this.files.has(path); }
}

// ---------------------------------------------------------------------------
// Fixture config + types
// ---------------------------------------------------------------------------

export interface FixtureConfig {
  vaultName?: string;
  vaultPrefix?: string;
  designated?: boolean;
  initialFiles?: Array<{ path: string; content: string }>;
  dropbox?: {
    files?: Map<string, Uint8Array>;
    nextErrors?: DropboxNextError[];
  };
  settings?: Partial<PluginSettings>;
  now?: () => number;
  /**
   * Gives the manifest cache a disk tier in MANIFEST_CACHE_DIR on this adapter,
   * built like main.ts does (createManifestPersistence). Pass a fresh adapter
   * per fixture; reuse one only to simulate a restart on the same device.
   */
  manifestDisk?: FakeDataAdapter;
  /** Local vault_id in data.json at start; default none. Reuse it across fixtures to keep a restart's identity. */
  vaultId?: string | null;
  /**
   * Wires blob reuse and the job queue like main.ts (spec 005): BackupService
   * gets the BlobInventory and the index self-heal, retention's GC trigger and
   * the MaintenanceScheduler go through `runQueued`. Off by default so older
   * scenarios keep their request pattern.
   */
  blobReuse?: boolean;
}

export const MANIFEST_CACHE_DIR = '.obsidian/plugins/archivist/manifest-cache';

export interface Fixture {
  // Core services
  backupService: BackupService;
  restoreService: RestoreService;
  manifestCache: ManifestCache;
  noticeCenter: NoticeCenter;
  fsm: SchedulerFSM;
  retentionService: RetentionService;
  gcService: GCService;
  maintenanceScheduler: MaintenanceScheduler;
  repairService: RepairService;
  /** Built for every fixture; the services use them only with `blobReuse`. */
  jobQueue: JobQueue;
  blobInventory: BlobInventory;
  /** main.ts's `runQueued`: a job on the queue; retention and GC kinds invalidate the inventory when they end. */
  runQueued<T>(kind: JobKind, job: (signal: AbortSignal) => Promise<T>): Promise<T>;
  deviceCoordinator: DeviceCoordinator;
  snapshotIndexStore: SnapshotIndexStore;
  /** Wired like main.ts: a vault_id write invalidates the manifest cache's index. Not given to BackupService. */
  vaultIdentity: VaultIdentity;
  // Infra
  mockDropbox: MockDropboxClient;
  pluginStore: InMemoryPluginStore;
  vault: InMemoryVaultAdapter;
  logger: Logger;
  // Helpers
  editFile(path: string, content: string): void;
  addFile(path: string, content: string): void;
  deleteFile(path: string): void;
  renameFile(from: string, to: string): void;
  triggerFull(): Promise<void>;
  triggerInc(): Promise<void>;
  /**
   * Runs the FSM's pending backup the way main.ts's BACKUP_RUNNING handler
   * does: seeds the run-kind tracker, starts the run, books the effective
   * kind into the FSM's last-commit times and calls onBackupSuccess. A
   * failed run calls onBackupFailure and rethrows.
   */
  runPendingBackup(): Promise<{ run: EffectiveRun; result: BackupRunResult }>;
  /** Last-commit times the FSM reads (getLastFullCommitAt / getLastIncCommitAt). */
  readonly lastCommit: Readonly<LastCommitTimes>;
  /** Every onChainCorruptionDetected call; each also raises the CHAIN_RECOVERY banner like main.ts. */
  chainCorruptions: ChainCorruptionInfo[];
  // Path helpers for Dropbox assertions
  paths: {
    head(): string;
    snapshotIndex(): string;
    snapshot(id: string): string;
    content(hash: string): string;
    gcLock(): string;
    contentFolder(): string;
  };
}

// ---------------------------------------------------------------------------
// createArchivistFixture
// ---------------------------------------------------------------------------

export async function createArchivistFixture(config: FixtureConfig = {}): Promise<Fixture> {
  const vaultName = config.vaultName ?? 'test-vault';
  const vaultPrefix = config.vaultPrefix ?? 'test-vault';

  const pluginStore = new InMemoryPluginStore({
    ...config.settings,
    advanced: {
      ...DEFAULT_SETTINGS.advanced,
      vault_prefix: vaultPrefix,
      ...(config.settings?.advanced ?? {}),
    },
  });

  pluginStore.vaultId = config.vaultId ?? null;

  const vault = new InMemoryVaultAdapter();
  for (const f of config.initialFiles ?? []) {
    vault.seedFile(f.path, f.content);
  }

  const mockDropbox = new MockDropboxClient(config.dropbox);
  const logger = createLogger(() => false);

  const deviceCoordinator = new DeviceCoordinator({
    pluginStore: pluginStore as unknown as Parameters<typeof DeviceCoordinator>[0]['pluginStore'],
    dropbox: mockDropbox as unknown as Parameters<typeof DeviceCoordinator>[0]['dropbox'],
    logger,
    vaultPrefix,
    // Default to 'no conflict' (fresh folder) unless a HEAD is seeded in mockDropbox
  });

  const snapshotIndexStore = new SnapshotIndexStore({
    dropbox: mockDropbox as unknown as Parameters<typeof SnapshotIndexStore>[0]['dropbox'],
    vaultPrefix,
  });

  const eventQueue = new EventQueue(
    pluginStore as unknown as Parameters<typeof EventQueue>[0],
  );
  await eventQueue.init();

  // Late-bound like main.ts: the chain check reads the session-cached
  // snapshot index of the ManifestCache built after BackupService.
  const manifestCacheRef: { current: ManifestCache | null } = { current: null };
  const runKind = createRunKindTracker();
  const chainCorruptions: ChainCorruptionInfo[] = [];

  // Snapshot ids are minute-granular (#164): a same-type backup in the same
  // minute waits for the next one. Instead of sleeping, skip the backup
  // clock ahead; it still follows Date.now(), so fake timers keep working.
  let backupClockOffsetMs = 0;

  const jobQueue = new JobQueue({ logger });
  const blobInventory = new BlobInventory({
    dropbox: mockDropbox as unknown as ConstructorParameters<typeof BlobInventory>[0]['dropbox'],
    snapshotIndexStore,
    vaultPrefix,
    logger,
  });
  const DELETES_BLOBS: ReadonlySet<JobKind> = new Set(['retention', 'retention_manual', 'gc', 'gc_manual']);
  const runQueued = <T>(kind: JobKind, job: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (!DELETES_BLOBS.has(kind)) return jobQueue.run(kind, job);
    return jobQueue.run(kind, async (signal) => {
      try {
        return await job(signal);
      } finally {
        blobInventory.invalidate();
      }
    });
  };
  // Late-bound like main.ts: RepairService is built after BackupService.
  const indexRebuilder: { rebuild: (() => Promise<void>) | null } = { rebuild: null };

  const backupService = new BackupService({
    ...(config.blobReuse
      ? {
        blobInventory,
        rebuildSnapshotIndex: () =>
          indexRebuilder.rebuild?.() ?? Promise.reject(new Error('snapshot-index rebuilder not wired')),
      }
      : {}),
    now: () => new Date(Date.now() + backupClockOffsetMs).toISOString(),
    sleep: async (ms) => { backupClockOffsetMs += ms; },
    dropbox: mockDropbox as unknown as Parameters<typeof BackupService>[0]['dropbox'],
    vault: vault as unknown as Parameters<typeof BackupService>[0]['vault'],
    hasher: sha256hex,
    deviceCoordinator,
    pluginStore: pluginStore as unknown as Parameters<typeof BackupService>[0]['pluginStore'],
    snapshotIndexStore,
    eventQueue,
    vaultPrefix,
    vaultName,
    listSnapshotEntries: () =>
      manifestCacheRef.current?.listSnapshotsNewestFirst() ??
      Promise.reject(new Error('manifest cache not wired')),
    onChainCorruptionDetected: (info) => {
      chainCorruptions.push(info);
      noticeCenter.showPersistent('CHAIN_RECOVERY', S.CHAIN_RECOVERY_BANNER);
    },
    onRunKindResolved: (kind, reason) => runKind.resolve(kind, reason),
  });

  const gcService = new GCService({
    dropbox: mockDropbox as unknown as Parameters<typeof GCService>[0]['dropbox'],
    snapshotIndexStore,
    logger,
    vaultPrefix,
    deviceId: 'test-device',
  });

  // Late-bound like main.ts: the cache is built after the services that invalidate it.
  const cacheInvalidator: { invalidate: (() => void) | null } = { invalidate: null };

  const vaultIdentity = new VaultIdentity({
    pluginStore: pluginStore as unknown as ConstructorParameters<typeof VaultIdentity>[0]['pluginStore'],
    dropbox: mockDropbox as unknown as ConstructorParameters<typeof VaultIdentity>[0]['dropbox'],
    vaultPrefix,
    vaultName,
    logger,
    onVaultIdChanged: () => cacheInvalidator.invalidate?.(),
  });

  const retentionService = new RetentionService({
    dropbox: mockDropbox as unknown as Parameters<typeof RetentionService>[0]['dropbox'],
    pluginStore: pluginStore as unknown as Parameters<typeof RetentionService>[0]['pluginStore'],
    snapshotIndexStore,
    logger,
    vaultPrefix,
    // With blobReuse the GC job is only enqueued from inside the retention
    // job, never awaited: it starts once retention has settled (main.ts).
    triggerGcSweep: config.blobReuse
      ? () => { runQueued('gc', (signal) => gcService.sweep(signal)).catch(() => {}); }
      : () => { void gcService.sweep().catch(() => {}); },
    invalidateManifestCache: () => cacheInvalidator.invalidate?.(),
  });

  const repairService = new RepairService({
    dropbox: mockDropbox as unknown as ConstructorParameters<typeof RepairService>[0]['dropbox'],
    snapshotIndexStore,
    gcService,
    vaultPrefix,
    logger,
    invalidateManifestCache: () => cacheInvalidator.invalidate?.(),
  });
  indexRebuilder.rebuild = () => repairService.rebuildSnapshotIndex().then(() => undefined);

  const maintenanceScheduler = new MaintenanceScheduler({
    ...(config.blobReuse
      ? { runExclusive: <T>(job: (signal: AbortSignal) => Promise<T>) => runQueued('retention', job) }
      : {}),
    runRetention: async (signal) => { await retentionService.runIfDue(undefined, signal); },
    loadIndex: async () => {
      const idx = await pluginStore.loadIndex();
      return idx ?? emptyIndex();
    },
    saveIndex: (idx) => pluginStore.saveIndex(idx),
    logger,
  });

  const manifestCache = new ManifestCache({
    dropbox: mockDropbox as unknown as Parameters<typeof ManifestCache>[0]['dropbox'],
    vaultPrefix,
    logger,
    persistence: config.manifestDisk
      ? createManifestPersistence({
        plugin: pluginFolderOn(config.manifestDisk),
        vaultPrefix,
        loadVaultId: () => pluginStore.loadVaultId(),
        logger,
      })
      : undefined,
  });
  cacheInvalidator.invalidate = () => manifestCache.invalidateIndex();
  manifestCacheRef.current = manifestCache;

  const restoreService = new RestoreService({
    loader: manifestCache,
    dropbox: mockDropbox as unknown as Parameters<typeof RestoreService>[0]['dropbox'],
    logger,
  });

  const restoreOperations = new RestoreOperations({
    restoreService,
    loader: manifestCache,
    vault: vault as unknown as Parameters<typeof RestoreOperations>[0]['vault'],
    logger,
  });
  void restoreOperations;

  const noticeCenter = new NoticeCenter({
    getSettings: () => pluginStore.settings.notifications,
    notify: () => ({ hide: () => {} }),
    logger,
  });

  const lastCommit: LastCommitTimes = { inc: null, full: null };

  const fsm = new SchedulerFSM({
    schedule: pluginStore.settings.schedule,
    isDesignated: () => config.designated ?? true,
    getQueueSize: () => pluginStore.queue.entries.length,
    getLastIncCommitAt: () => lastCommit.inc,
    getLastFullCommitAt: () => lastCommit.full,
    getEarliestPendingObservedAt: () => {
      const entries = pluginStore.queue.entries;
      if (entries.length === 0) return null;
      let min = Number.POSITIVE_INFINITY;
      for (const e of entries) {
        const ms = Date.parse(e.observed_at);
        if (Number.isFinite(ms) && ms < min) min = ms;
      }
      return min === Number.POSITIVE_INFINITY ? null : min;
    },
    preflightHost: noticeCenter,
    logger,
    setTimeoutFn: testSetTimeoutFn,
    clearTimeoutFn: testClearTimeoutFn,
  });

  const root = `${vaultPrefix}`;
  const paths: Fixture['paths'] = {
    head: () => `${root}/HEAD.json`,
    snapshotIndex: () => `${root}/snapshot_index.json`,
    snapshot: (id) => `${root}/snapshots/${id}.json`,
    content: (hash) => `${root}/content/${hash.slice(0, 2)}/${hash}`,
    gcLock: () => `${root}/gc_lock`,
    contentFolder: () => `${root}/content`,
  };

  return {
    backupService,
    restoreService,
    manifestCache,
    noticeCenter,
    fsm,
    retentionService,
    gcService,
    maintenanceScheduler,
    repairService,
    jobQueue,
    blobInventory,
    runQueued,
    deviceCoordinator,
    snapshotIndexStore,
    vaultIdentity,
    mockDropbox,
    pluginStore,
    vault,
    logger,

    editFile(path: string, content: string) {
      vault.editFile(path, content);
    },

    addFile(path: string, content: string) {
      vault.seedFile(path, content);
    },

    deleteFile(path: string) {
      vault.removeFile(path);
      // Add delete queue entry
      const ts = new Date().toISOString();
      pluginStore.queue.entries.push({
        id: crypto.randomUUID(),
        type: 'delete',
        path,
        prev_path: null,
        observed_at: ts,
      });
    },

    renameFile(from: string, to: string) {
      vault.renameFile(from, to);
      const ts = new Date().toISOString();
      pluginStore.queue.entries.push({
        id: crypto.randomUUID(),
        type: 'rename',
        path: to,
        prev_path: from,
        observed_at: ts,
      });
    },

    async triggerFull() {
      await runBackupWithCache(manifestCache, () => backupService.runFull(), logger);
      const now = Date.now();
      lastCommit.full = now;
      lastCommit.inc = null;
    },

    async triggerInc() {
      await runBackupWithCache(manifestCache, () => backupService.runIncremental(), logger);
      lastCommit.inc = Date.now();
    },

    async runPendingBackup() {
      const pending = fsm.getPendingBackup();
      if (fsm.getState() !== 'BACKUP_RUNNING' || pending === null) {
        throw new Error('runPendingBackup: the FSM has no backup running');
      }
      const startedAt = Date.now();
      runKind.begin(pending);
      let result: BackupRunResult;
      try {
        result = await runBackupWithCache(manifestCache, () => startBackupRun(backupService, pending), logger);
      } catch (err) {
        fsm.onBackupFailure();
        throw err;
      }
      const success = bookRunSuccess({ tracked: runKind.current(), result, lastCommit, startedAt, now: Date.now() });
      lastCommit.full = success.lastCommit.full;
      lastCommit.inc = success.lastCommit.inc;
      fsm.onBackupSuccess();
      return { run: { kind: success.doneLog.kind, reason: success.doneLog.reason }, result };
    },

    lastCommit,
    chainCorruptions,

    paths,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The plugin slice createManifestPersistence reads; resolves to MANIFEST_CACHE_DIR. */
function pluginFolderOn(adapter: FakeDataAdapter): Pick<Plugin, 'app' | 'manifest'> {
  return {
    app: { vault: { adapter, configDir: '.obsidian' } },
    manifest: { id: 'archivist' },
  } as unknown as Pick<Plugin, 'app' | 'manifest'>;
}

function emptyIndex(): LocalIndex {
  return {
    schema_version: '1.0',
    last_full_snapshot_id: null,
    last_full_commit_at: null,
    last_inc_snapshot_id: null,
    last_inc_commit_at: null,
    last_retention_at: null,
    index_missing_recovery_required: false,
    files: {},
  };
}

// Re-export types commonly used in tests
export type { SnapshotManifest, SnapshotIndex, SnapshotIndexEntry };
export { PathError, QuotaExceededError, AuthError, ConflictError };
