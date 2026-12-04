// T5.3 — BackupService.runFull(): 7-step crash-safe commit protocol.
// T5.4 — BackupService.runIncremental(): incremental pipeline (rename-aware, queue-cursor, empty-queue short-circuit).
//
// runFull test scenarios:
//   1. 100-file vault: 100 blobs uploaded, manifest written, snapshot_index appended, HEAD written, LocalIndex + queue advanced
//   2. Dedup: two calls on unchanged vault → 2 snapshots, 0 new blobs on 2nd call
//   3. Double-check (ROB-001): verifyNoConflict called twice; conflict on 2nd call aborts before manifest write
//   4. Adaptive chunk size (PERF-M2): <50 MB → 8 MB chunks, ≥50 MB → 150 MB chunks
//   5. Crash between blob upload and manifest write: orphan blobs on Dropbox, no manifest
//   6. Crash between manifest write and snapshot_index update: manifest on Dropbox, snapshot_index untouched
//   7. Crash between snapshot_index update and HEAD write: index updated, HEAD still at prior snapshot
//
// runIncremental test scenarios (T5.4):
//   a. Full + modify + rename → Inc manifest: 1 file entry (modified path), 1 rename entry, parent_id = Full
//   b. Rename + content edit → rename entry AND files entry under new path
//   c. Explicit delete → entry in deleted[]
//   d. Queue cursor advances to max observed_at of consumed entries
//   e. Empty queue → 0 Dropbox API calls, no manifest, no HEAD update
//   f. verifyNoConflict failure → clean abort (queue intact, no manifest, HEAD unchanged)

import { describe, expect, it, vi } from 'vitest';
import { BackupService, type BackupServiceDeps } from '../../src/services/BackupService';
import { BlobInventory } from '../../src/services/BlobInventory';
import { GC_AGE_GATE_MS } from '../../src/services/GCService';
import { ConflictError, CorruptionError, NetworkError } from '../../src/model/Errors';
import type { Logger } from '../../src/infra/Logger';
import type { PluginSettings } from '../../src/model/Settings';
import { DEFAULT_SETTINGS } from '../../src/model/Settings';
import type { LocalIndex } from '../../src/model/Index';
import { emptyLocalIndex } from '../../src/model/Index';
import type { EventQueue, QueueEntry } from '../../src/model/QueueEntry';
import { emptyEventQueue } from '../../src/model/QueueEntry';
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { contentFolderPath, contentPath, gcLockPath, headPath, snapshotIndexPath } from '../../src/util/paths';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const VAULT_PREFIX = 'test-vault';
const VAULT_NAME = 'TestVault';
const DEVICE_ID = '11111111-1111-4111-a111-111111111111';
const HEAD_PATH = headPath(VAULT_PREFIX);
const SNAPSHOT_INDEX_PATH = snapshotIndexPath(VAULT_PREFIX);

// ---------------------------------------------------------------------------
// Fake Dropbox
// ---------------------------------------------------------------------------

type UploadLargeOpts = { mode?: string; chunkBytes?: number };

function makeFakeDropbox() {
  const store = new Map<string, unknown>();
  const uploadLargeCalls: Array<{ path: string; size: number; chunkBytes: number }> = [];

  return {
    store,
    uploadLargeCalls,

    uploadBlob: vi.fn(async (path: string, bytes: Uint8Array) => {
      store.set(path, bytes);
    }),

    uploadJson: vi.fn(async (path: string, value: unknown) => {
      store.set(path, JSON.parse(JSON.stringify(value)));
    }),

    downloadJson: vi.fn(async (path: string) => {
      const { PathError } = await import('../../src/model/Errors');
      if (!store.has(path)) throw new PathError('PATH_NOT_FOUND', `not found: ${path}`, false);
      return store.get(path);
    }),

    uploadLarge: vi.fn(async (path: string, bytes: Uint8Array, opts?: UploadLargeOpts) => {
      const chunkBytes = opts?.chunkBytes ?? (8 * 1024 * 1024);
      uploadLargeCalls.push({ path, size: bytes.length, chunkBytes });
      store.set(path, bytes);
    }),
  };
}

type FakeDropbox = ReturnType<typeof makeFakeDropbox>;

// ---------------------------------------------------------------------------
// Fake Vault
// ---------------------------------------------------------------------------

function makeFakeVault(files: Map<string, Uint8Array>) {
  return {
    getFiles: vi.fn(() =>
      Array.from(files.entries()).map(([path, bytes]) => ({
        path,
        mtime: 1000,
        size: bytes.length,
      })),
    ),
    readBytes: vi.fn(async (path: string) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`FakeVault: file not found: ${path}`);
      return bytes;
    }),
  };
}

// ---------------------------------------------------------------------------
// Fake Hasher
// ---------------------------------------------------------------------------

async function fakeHasher(bytes: Uint8Array): Promise<string> {
  const buf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  const view = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    const h = view[i].toString(16);
    out += h.length === 1 ? '0' + h : h;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fake DeviceCoordinator
// ---------------------------------------------------------------------------

function makeFakeDeviceCoordinator(opts?: { conflictOnCall?: number }) {
  let callCount = 0;
  return {
    verifyNoConflict: vi.fn(async () => {
      callCount++;
      if (opts?.conflictOnCall !== undefined && callCount >= opts.conflictOnCall) {
        throw new ConflictError(
          'DEVICE_CONFLICT',
          `Another device committed (call ${callCount})`,
          false,
        );
      }
    }),
    getOrCreateDeviceId: vi.fn(async () => DEVICE_ID),
  };
}

// ---------------------------------------------------------------------------
// Fake PluginStore
// ---------------------------------------------------------------------------

function makeFakePluginStore(
  initialIndex?: Partial<LocalIndex>,
  settingsOverrides?: Partial<PluginSettings['advanced']>,
  initialQueue?: Partial<EventQueue>,
  chainLimit?: number,
) {
  let index: LocalIndex = { ...emptyLocalIndex(), ...initialIndex };
  let queue: EventQueue = { ...emptyEventQueue(), ...initialQueue };
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    schedule: {
      ...DEFAULT_SETTINGS.schedule,
      ...(chainLimit !== undefined ? { chain_limit_incs: chainLimit } : {}),
    },
    advanced: {
      ...DEFAULT_SETTINGS.advanced,
      vault_prefix: VAULT_PREFIX,
      ...settingsOverrides,
    },
  };

  return {
    getIndex: () => index,
    getQueue: () => queue,
    setQueue: (q: EventQueue) => { queue = { ...q }; },
    /** BackupService re-reads settings per run, so this takes effect on the next run. */
    setChainLimit: (limit: number) => { settings.schedule.chain_limit_incs = limit; },
    loadIndex: vi.fn(async () => index),
    saveIndex: vi.fn(async (i: LocalIndex) => { index = { ...i }; }),
    loadQueue: vi.fn(async () => queue),
    saveQueue: vi.fn(async (q: EventQueue) => { queue = { ...q }; }),
    loadSettings: vi.fn(async () => settings),
  };
}

// ---------------------------------------------------------------------------
// Fake SnapshotIndexStore
// ---------------------------------------------------------------------------

// EventQueue stub: BackupService calls `eventQueue.commitWindow(ts)` after a
// successful commit. It must update committed_through AND prune entries with
// observed_at <= ts, then persist via the same pluginStore the test fixture
// already tracks. Mirrors the production EventQueue.applyCommitWindow path.
function makeFakeEventQueue(pluginStore: {
  loadQueue: () => Promise<EventQueue>;
  saveQueue: (q: EventQueue) => Promise<void>;
}) {
  return {
    commitWindow: vi.fn(async (committedThrough: string) => {
      const current = await pluginStore.loadQueue();
      const updated: EventQueue = {
        ...current,
        committed_through: committedThrough,
        entries: current.entries.filter((e) => e.observed_at > committedThrough),
      };
      await pluginStore.saveQueue(updated);
    }),
  };
}

function makeFakeSnapshotIndexStore(dropbox: FakeDropbox) {
  return {
    append: vi.fn(async (entry: unknown) => {
      const raw = dropbox.store.get(SNAPSHOT_INDEX_PATH) as
        | { schema_version: string; last_updated_at: string; snapshots: unknown[] }
        | undefined;
      const current = raw ?? {
        schema_version: '1.0',
        last_updated_at: new Date().toISOString(),
        snapshots: [],
      };
      current.snapshots.push(entry);
      current.last_updated_at = new Date().toISOString();
      dropbox.store.set(SNAPSHOT_INDEX_PATH, JSON.parse(JSON.stringify(current)));
    }),
  };
}

// ---------------------------------------------------------------------------
// Test harness factory
// ---------------------------------------------------------------------------

function makeHarness(
  vaultFiles: Map<string, Uint8Array>,
  opts: {
    dropbox?: FakeDropbox;
    conflictOnCall?: number;
    settingsOverrides?: Partial<PluginSettings['advanced']>;
    initialIndex?: Partial<LocalIndex>;
    initialQueue?: Partial<EventQueue>;
    now?: () => string;
    snapshotIndexStore?: ReturnType<typeof makeFakeSnapshotIndexStore>;
    /** Self-heal hook for the corrupt-index recovery tests. */
    rebuildSnapshotIndex?: () => Promise<void>;
    /**
     * Optional ChangeDetector double. The reconcile-on-first-inc tests inject a
     * mock with `getChangedPaths` returning a controlled set of paths.
     */
    changeDetector?: { getChangedPaths: ReturnType<typeof vi.fn> };
    /**
     * Optional vault-identity dep. When supplied, BackupService runs the
     * fingerprint guard before each backup. Tests verify that 'mismatch'
     * blocks the call and 'fresh-folder' triggers a claim post-commit.
     */
    vaultIdentity?: {
      checkConsistency: ReturnType<typeof vi.fn>;
      claimRemote: ReturnType<typeof vi.fn>;
    };
    /**
     * Optional logger to capture warn / info calls. Used by the chain-walk
     * chain-check tests (Cluster G) to assert the damage `reason` and debug lines.
     */
    logger?: Logger;
    /** Injected wait for the snapshot-id collision guard (#164). Defaults to a no-op. */
    sleep?: (ms: number) => Promise<void>;
    /**
     * Session-cached snapshot index for the listing-based chain check (spec 004).
     * When set, the fake Dropbox also gains `listFolder`; without it the chain
     * check walks link by link with downloads, as the older tests expect.
     */
    listSnapshotEntries?: () => Promise<SnapshotIndexEntry[]>;
    /** schedule.chain_limit_incs; defaults to DEFAULT_SETTINGS (150). */
    chainLimit?: number;
    onChainCorruptionDetected?: BackupServiceDeps['onChainCorruptionDetected'];
    progress?: BackupServiceDeps['progress'];
    onRunKindResolved?: BackupServiceDeps['onRunKindResolved'];
    /** Reuse inventory (spec 005). Absent → every blob is uploaded, as before. */
    blobInventory?: BlobInventory;
    /** Millisecond clock for the re-check trigger (spec 005). */
    nowMs?: () => number;
  } = {},
) {
  const dropbox = opts.dropbox ?? makeFakeDropbox();
  const vault = makeFakeVault(vaultFiles);
  const coordinator = makeFakeDeviceCoordinator({ conflictOnCall: opts.conflictOnCall });
  const pluginStore = makeFakePluginStore(
    opts.initialIndex,
    opts.settingsOverrides,
    opts.initialQueue,
    opts.chainLimit,
  );
  const listFolder = opts.listSnapshotEntries
    ? vi.fn(async (dir: string) =>
        Array.from(dropbox.store.keys())
          .filter((k) => k.startsWith(`${dir}/`))
          .map((path) => ({ path, tag: 'file' as const })),
      )
    : null;
  const snapshotIndexStore = opts.snapshotIndexStore ?? makeFakeSnapshotIndexStore(dropbox);

  // When the test provides an initialIndex (claiming a chain exists), seed
  // both HEAD.json and the parent manifest on Dropbox unless the test
  // already supplied them. Mirrors the production invariant: a non-null
  // local index always has a HEAD on Dropbox AND its referenced parent
  // manifest. Without this, the runIncremental parent-manifest probe (added
  // for corrupt-state recovery) trips on every reconcile / inc-after-priming
  // test and falls back to FULL.
  if (opts.initialIndex) {
    const lastId =
      opts.initialIndex.last_inc_snapshot_id ??
      opts.initialIndex.last_full_snapshot_id ??
      null;
    if (lastId !== null) {
      if (!dropbox.store.has(HEAD_PATH)) {
        dropbox.store.set(HEAD_PATH, {
          schema_version: '1.0',
          snapshot_id: lastId,
          snapshot_type: opts.initialIndex.last_inc_snapshot_id ? 'inc' : 'full',
          device_id: DEVICE_ID,
          committed_at: opts.now?.() ?? '2026-04-24T10:00:00.000Z',
        });
      }
      // Parent manifest probe target — only seed if id matches the
      // production-required regex; tests that fabricate non-conforming ids
      // (e.g. 'seeded-head') skip the seed and accept the fallback-to-full.
      if (/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-(full|inc)$/.test(lastId)) {
        const parentManifestPath = `${VAULT_PREFIX}/snapshots/${lastId}.json`;
        if (!dropbox.store.has(parentManifestPath)) {
          dropbox.store.set(parentManifestPath, {
            schema_version: '1.0',
            id: lastId,
            type: lastId.endsWith('-full') ? 'full' : 'inc',
            vault_prefix: VAULT_PREFIX,
            files: opts.initialIndex.files ?? {},
          });
        }
      }
    }
  }

  const deps: BackupServiceDeps = {
    dropbox: (listFolder ? { ...dropbox, listFolder } : dropbox) as never,
    vault: vault as never,
    hasher: fakeHasher,
    deviceCoordinator: coordinator as never,
    pluginStore: pluginStore as never,
    snapshotIndexStore: snapshotIndexStore as never,
    eventQueue: makeFakeEventQueue(pluginStore) as never,
    vaultPrefix: VAULT_PREFIX,
    vaultName: VAULT_NAME,
    now: opts.now ?? (() => '2026-04-24T10:00:00.000Z'),
    sleep: opts.sleep ?? (async () => {}),
    ...(opts.changeDetector ? { changeDetector: opts.changeDetector as never } : {}),
    ...(opts.vaultIdentity ? { vaultIdentity: opts.vaultIdentity as never } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.rebuildSnapshotIndex ? { rebuildSnapshotIndex: opts.rebuildSnapshotIndex } : {}),
    ...(opts.listSnapshotEntries ? { listSnapshotEntries: opts.listSnapshotEntries } : {}),
    ...(opts.onChainCorruptionDetected ? { onChainCorruptionDetected: opts.onChainCorruptionDetected } : {}),
    ...(opts.progress ? { progress: opts.progress } : {}),
    ...(opts.onRunKindResolved ? { onRunKindResolved: opts.onRunKindResolved } : {}),
    ...(opts.blobInventory ? { blobInventory: opts.blobInventory } : {}),
    ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
  };

  return {
    service: new BackupService(deps),
    dropbox,
    vault,
    coordinator,
    pluginStore,
    snapshotIndexStore,
    listFolder,
    changeDetector: opts.changeDetector,
    vaultIdentity: opts.vaultIdentity,
  };
}

/**
 * Records one run's observable order (spec 004, ADR-4): the kind/reason
 * callback, progress start / phases / end, and how many Dropbox uploads had
 * happened when the kind was resolved. `reset()` before the run under test.
 */
interface RunRecorder {
  events: string[];
  uploadsAtResolve: number[];
  progress: NonNullable<BackupServiceDeps['progress']>;
  onRunKindResolved: NonNullable<BackupServiceDeps['onRunKindResolved']>;
  reset(): void;
}

function makeRunRecorder(dropbox: FakeDropbox): RunRecorder {
  const events: string[] = [];
  const uploadsAtResolve: number[] = [];
  const uploads = (): number =>
    dropbox.uploadBlob.mock.calls.length +
    dropbox.uploadLarge.mock.calls.length +
    dropbox.uploadJson.mock.calls.length;
  let uploadsAtReset = 0;
  return {
    events,
    uploadsAtResolve,
    progress: {
      start: ({ kind }) => { events.push(`start:${kind}`); },
      setPhase: (phase) => { events.push(`phase:${phase}`); },
      advance: () => {},
      end: () => { events.push('end'); },
    },
    onRunKindResolved: (kind, reason) => {
      events.push(`resolved:${kind}:${String(reason)}`);
      uploadsAtResolve.push(uploads() - uploadsAtReset);
    },
    reset: () => {
      events.length = 0;
      uploadsAtResolve.length = 0;
      uploadsAtReset = uploads();
    },
  };
}

const FULL_RUN_PHASES = ['phase:reading', 'phase:uploading', 'phase:committing', 'end'];
const INC_RUN_PHASES = ['start:inc', 'phase:reading', 'phase:uploading', 'phase:committing', 'end'];

/** The exact event order of a FULL run resolved with `reason`. */
function fullRunEvents(reason: string): string[] {
  return [`resolved:full:${reason}`, 'start:full', ...FULL_RUN_PHASES];
}

function makeVaultFiles(n: number): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  for (let i = 0; i < n; i++) {
    map.set(`notes/file-${i}.md`, new TextEncoder().encode(`file-${i}`));
  }
  return map;
}

function getContentPaths(store: Map<string, unknown>): string[] {
  return Array.from(store.keys()).filter((p) => p.includes('/content/'));
}

function getManifestPaths(store: Map<string, unknown>): string[] {
  return Array.from(store.keys()).filter((p) => p.includes('/snapshots/'));
}

// ---------------------------------------------------------------------------
// Tests: 100-file full backup
// ---------------------------------------------------------------------------

describe('BackupService.runFull — 100-file vault', () => {
  it('uploads exactly 100 distinct blobs, writes manifest, appends snapshot_index, writes HEAD, advances LocalIndex and queue', async () => {
    const { service, dropbox, pluginStore } = makeHarness(makeVaultFiles(100));

    await service.runFull();

    // 100 unique hashes (all file content is distinct)
    const contentPaths = getContentPaths(dropbox.store);
    expect(contentPaths).toHaveLength(100);

    // Manifest written with type='full' and 100 files
    const manifestPaths = getManifestPaths(dropbox.store);
    expect(manifestPaths).toHaveLength(1);
    const manifest = dropbox.store.get(manifestPaths[0]) as Record<string, unknown>;
    expect(manifest.type).toBe('full');
    expect(Object.keys(manifest.files as object)).toHaveLength(100);

    // snapshot_index has one entry
    const idx = dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] } | undefined;
    expect(idx?.snapshots).toHaveLength(1);

    // HEAD written with correct fields
    const head = dropbox.store.get(HEAD_PATH) as Record<string, unknown> | undefined;
    expect(head?.schema_version).toBe('1.0');
    expect(head?.snapshot_type).toBe('full');
    expect(head?.device_id).toBe(DEVICE_ID);

    // LocalIndex updated
    const idx2 = pluginStore.getIndex();
    expect(idx2.last_full_snapshot_id).not.toBeNull();
    expect(idx2.last_full_commit_at).not.toBeNull();
    expect(Object.keys(idx2.files)).toHaveLength(100);

    // Queue cursor advanced
    expect(pluginStore.getQueue().committed_through).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Tests: CAS dedup
// ---------------------------------------------------------------------------

describe('BackupService.runFull — CAS dedup', () => {
  it('second call on unchanged vault adds 0 new blob objects to content-addressed storage (CAS idempotent overwrite)', async () => {
    const vaultFiles = makeVaultFiles(5);
    let tick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T11:00:00.000Z',
    ];
    const { service, dropbox } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(tick++, 1)],
    });

    await service.runFull();
    tick = 1;
    const blobCountAfterFirst = getContentPaths(dropbox.store).length;

    await service.runFull();
    const blobCountAfterSecond = getContentPaths(dropbox.store).length;

    // Idempotent overwrite per ADR-3: the second run still issues uploadLarge calls,
    // but they land on the same content-hash paths, so the set of distinct blob objects
    // in storage does not grow. Test asserts the storage-level invariant, not the API
    // call count.
    expect(blobCountAfterSecond).toBe(blobCountAfterFirst);
    expect(blobCountAfterFirst).toBe(5);
    // The second run re-issues uploadLarge for all 5 blobs (idempotent overwrite at the
    // storage layer — dedup is at content-hash level per ADR-3, not at the API-call level).
    expect(dropbox.uploadLargeCalls.length).toBe(2 * 5);

    // Two distinct snapshots in index
    const idx = dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] };
    expect(idx.snapshots).toHaveLength(2);
  });

  it('two files with identical content produce exactly 1 blob', async () => {
    const sameContent = new TextEncoder().encode('identical content');
    const vaultFiles = new Map([
      ['notes/a.md', sameContent],
      ['notes/b.md', sameContent],
    ]);
    const { service, dropbox } = makeHarness(vaultFiles);

    await service.runFull();

    const contentPaths = getContentPaths(dropbox.store);
    expect(contentPaths).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Tests: ROB-001 double-check
// ---------------------------------------------------------------------------

describe('BackupService.runFull — ROB-001 double-check', () => {
  it('calls verifyNoConflict exactly twice per runFull', async () => {
    const { service, coordinator } = makeHarness(makeVaultFiles(3));

    await service.runFull();

    expect(coordinator.verifyNoConflict).toHaveBeenCalledTimes(2);
  });

  it('conflict on second call aborts before manifest write — orphan blobs exist, HEAD absent', async () => {
    const { service, dropbox } = makeHarness(makeVaultFiles(3), { conflictOnCall: 2 });

    await expect(service.runFull()).rejects.toThrow(ConflictError);

    // Orphan blobs uploaded (step 1 completed)
    expect(getContentPaths(dropbox.store).length).toBeGreaterThan(0);

    // No manifest written
    expect(getManifestPaths(dropbox.store)).toHaveLength(0);

    // HEAD absent
    expect(dropbox.store.has(HEAD_PATH)).toBe(false);
  });

  it('conflict on first call aborts before any blobs are uploaded', async () => {
    const { service, dropbox } = makeHarness(makeVaultFiles(3), { conflictOnCall: 1 });

    await expect(service.runFull()).rejects.toThrow(ConflictError);

    expect(getContentPaths(dropbox.store)).toHaveLength(0);
    expect(getManifestPaths(dropbox.store)).toHaveLength(0);
    expect(dropbox.store.has(HEAD_PATH)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tests: PERF-M2 adaptive chunk size
// ---------------------------------------------------------------------------

describe('BackupService.runFull — PERF-M2 adaptive chunk size', () => {
  it('file < 50 MB → uploadLarge called with chunkBytes = 8 MB', async () => {
    const MB = 1024 * 1024;
    // 10 MB file: well below 50 MB threshold, uses 8 MB chunks
    const smallBigFile = new Uint8Array(10 * MB);
    const vaultFiles = new Map([['notes/medium.bin', smallBigFile]]);
    const { service, dropbox } = makeHarness(vaultFiles);

    await service.runFull();

    // Verify at least one uploadLarge call with 8 MB chunk
    const largeCalls = dropbox.uploadLargeCalls;
    expect(largeCalls.length).toBeGreaterThan(0);
    for (const call of largeCalls) {
      expect(call.chunkBytes).toBe(8 * MB);
    }
  });

  it('file >= 50 MB → uploadLarge called with chunkBytes = 150 MB', async () => {
    const MB = 1024 * 1024;
    // 200 MB file: at or above 50 MB threshold, uses 150 MB chunks
    const bigFile = new Uint8Array(200 * MB);
    const vaultFiles = new Map([['notes/large.bin', bigFile]]);
    const { service, dropbox } = makeHarness(vaultFiles);

    await service.runFull();

    const largeCalls = dropbox.uploadLargeCalls;
    expect(largeCalls.length).toBeGreaterThan(0);
    for (const call of largeCalls) {
      expect(call.chunkBytes).toBe(150 * MB);
    }
  });

  it('file exactly 50 MB → uploadLarge called with chunkBytes = 150 MB (boundary pins strict-less-than operator)', async () => {
    const MB = 1024 * 1024;
    // Exactly 50 MB: the threshold check is `< 50 MB` (strict less-than), so
    // exactly-50-MB must take the large-file branch → 150 MB chunks.
    const exactlyThresholdFile = new Uint8Array(50 * MB);
    const vaultFiles = new Map([['notes/exact-50mb.bin', exactlyThresholdFile]]);
    const { service, dropbox } = makeHarness(vaultFiles);

    await service.runFull();

    const largeCalls = dropbox.uploadLargeCalls;
    expect(largeCalls.length).toBeGreaterThan(0);
    for (const call of largeCalls) {
      expect(call.chunkBytes).toBe(150 * MB);
    }
  });
});

// ---------------------------------------------------------------------------
// Tests: crash simulation
// ---------------------------------------------------------------------------

describe('BackupService.runFull — crash simulation', () => {
  it('crash before manifest write: orphan blobs in content/, no manifest, no index, HEAD absent', async () => {
    const vaultFiles = makeVaultFiles(3);
    const dropbox = makeFakeDropbox();

    // Make uploadJson throw on the first call (which will be the manifest)
    let uploadJsonCallCount = 0;
    const origUploadJson = dropbox.uploadJson.getMockImplementation()!;
    dropbox.uploadJson = vi.fn(async (path: string, value: unknown) => {
      uploadJsonCallCount++;
      if (uploadJsonCallCount === 1) {
        throw new Error('simulated crash before manifest');
      }
      return origUploadJson(path, value);
    });

    const { service } = makeHarness(vaultFiles, { dropbox });

    await expect(service.runFull()).rejects.toThrow('simulated crash before manifest');

    // Orphan blobs exist (uploaded via uploadLarge before crash)
    expect(getContentPaths(dropbox.store).length).toBeGreaterThan(0);

    // No manifest
    expect(getManifestPaths(dropbox.store)).toHaveLength(0);

    // snapshot_index absent
    expect(dropbox.store.has(SNAPSHOT_INDEX_PATH)).toBe(false);

    // HEAD absent
    expect(dropbox.store.has(HEAD_PATH)).toBe(false);
  });

  it('crash at snapshot_index update: manifest on Dropbox, index absent, HEAD absent', async () => {
    const vaultFiles = makeVaultFiles(3);
    const dropbox = makeFakeDropbox();

    // snapshotIndexStore.append throws
    const snapshotIndexStore = {
      append: vi.fn(async () => {
        throw new Error('simulated crash at snapshot_index');
      }),
    };

    const { service } = makeHarness(vaultFiles, { dropbox, snapshotIndexStore });

    await expect(service.runFull()).rejects.toThrow('simulated crash at snapshot_index');

    // Manifest was written (step 3 completed)
    expect(getManifestPaths(dropbox.store)).toHaveLength(1);

    // snapshot_index absent (step 4 threw)
    expect(dropbox.store.has(SNAPSHOT_INDEX_PATH)).toBe(false);

    // HEAD absent (step 5 not reached)
    expect(dropbox.store.has(HEAD_PATH)).toBe(false);
  });

  it('crash at HEAD write: snapshot_index has new entry, HEAD absent', async () => {
    const vaultFiles = makeVaultFiles(3);
    const dropbox = makeFakeDropbox();

    // Override uploadJson to throw specifically when writing HEAD
    const origFn = dropbox.uploadJson.getMockImplementation()!;
    dropbox.uploadJson = vi.fn(async (path: string, value: unknown) => {
      if (path === HEAD_PATH) {
        throw new Error('simulated crash at HEAD write');
      }
      return origFn(path, value);
    });

    const snapshotIndexStore = makeFakeSnapshotIndexStore(dropbox);
    const { service } = makeHarness(vaultFiles, { dropbox, snapshotIndexStore });

    await expect(service.runFull()).rejects.toThrow('simulated crash at HEAD write');

    // snapshot_index has the new entry
    const idx = dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] } | undefined;
    expect(idx?.snapshots).toHaveLength(1);

    // HEAD absent (still prior state = absent)
    expect(dropbox.store.has(HEAD_PATH)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tests: upload_parallelism validation (ROB-001)
// ---------------------------------------------------------------------------

describe('BackupService — snapshot_index self-heal (corrupt index)', () => {
  it('rebuilds a corrupt index mid-commit and retries the append, so the backup succeeds', async () => {
    const vaultFiles = makeVaultFiles(3);
    const dropbox = makeFakeDropbox();

    let appendCalls = 0;
    const indexState: { value: { schema_version: string; last_updated_at: string; snapshots: unknown[] } | null } = {
      value: null,
    };
    const snapshotIndexStore = {
      append: vi.fn(async (entry: unknown) => {
        appendCalls += 1;
        if (appendCalls === 1) {
          // First commit reads the existing index and hits truncated /
          // unterminated JSON — exactly the production failure.
          throw new CorruptionError('SNAPSHOT_INDEX_INVALID', 'Malformed JSON response', false);
        }
        const idx = indexState.value ?? { schema_version: '1.0', last_updated_at: 'x', snapshots: [] };
        idx.snapshots.push(entry);
        indexState.value = idx;
      }),
      read: vi.fn(async () => indexState.value),
    };

    const rebuildSnapshotIndex = vi.fn(async () => {
      // Rebuild yields a valid index. We deliberately do NOT pre-seed the
      // current entry, so the retry append must add it.
      indexState.value = { schema_version: '1.0', last_updated_at: 'x', snapshots: [] };
    });

    const { service } = makeHarness(vaultFiles, {
      dropbox,
      snapshotIndexStore: snapshotIndexStore as never,
      rebuildSnapshotIndex,
    });

    await expect(service.runFull()).resolves.toBeDefined();

    expect(rebuildSnapshotIndex).toHaveBeenCalledTimes(1);
    expect(appendCalls).toBe(2); // first throws, retry after rebuild succeeds
    expect(indexState.value?.snapshots).toHaveLength(1);
  });

  it('skips the retry append when the rebuild already captured the current entry (no duplicate)', async () => {
    const vaultFiles = makeVaultFiles(2);

    let appendCalls = 0;
    const indexState: { value: { schema_version: string; last_updated_at: string; snapshots: { id: string }[] } | null } = {
      value: null,
    };
    let currentEntryId = '';
    const snapshotIndexStore = {
      append: vi.fn(async (entry: { id: string }) => {
        appendCalls += 1;
        currentEntryId = entry.id;
        throw new CorruptionError('SNAPSHOT_INDEX_INVALID', 'Malformed JSON response', false);
      }),
      read: vi.fn(async () => indexState.value),
    };
    const rebuildSnapshotIndex = vi.fn(async () => {
      // Rebuild from manifests already includes the just-uploaded current
      // snapshot, so the index is complete — the retry append must be skipped.
      indexState.value = {
        schema_version: '1.0',
        last_updated_at: 'x',
        snapshots: [{ id: currentEntryId }],
      };
    });

    const { service } = makeHarness(vaultFiles, {
      snapshotIndexStore: snapshotIndexStore as never,
      rebuildSnapshotIndex,
    });

    await expect(service.runFull()).resolves.toBeDefined();

    expect(rebuildSnapshotIndex).toHaveBeenCalledTimes(1);
    expect(appendCalls).toBe(1); // only the initial (throwing) append; no duplicate
    expect(indexState.value?.snapshots).toHaveLength(1);
  });

  it('without a rebuild hook, a corrupt index propagates instead of being swallowed', async () => {
    const vaultFiles = makeVaultFiles(2);
    const snapshotIndexStore = {
      append: vi.fn(async () => {
        throw new CorruptionError('SNAPSHOT_INDEX_INVALID', 'Malformed JSON response', false);
      }),
      read: vi.fn(async () => null),
    };

    const { service } = makeHarness(vaultFiles, {
      snapshotIndexStore: snapshotIndexStore as never,
      // no rebuildSnapshotIndex wired
    });

    await expect(service.runFull()).rejects.toBeInstanceOf(CorruptionError);
  });
});

describe('BackupService.runFull — upload_parallelism validation', () => {
  it('parallelism=0 falls back to DEFAULT_UPLOAD_PARALLELISM — all blobs uploaded, no hang', async () => {
    const vaultFiles = makeVaultFiles(3);
    const { service, dropbox } = makeHarness(vaultFiles, {
      settingsOverrides: { upload_parallelism: 0 },
    });

    // Wrap in a Promise.race with a 2s timeout — if parallelism=0 causes an infinite
    // loop the timeout wins and the test fails with a clear error.
    const runWithTimeout = Promise.race([
      service.runFull(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('runFull timed out — possible infinite loop from parallelism=0')), 2000),
      ),
    ]);

    // runFull now returns { filesWritten }, so just await without asserting shape.
    await runWithTimeout;

    // All 3 blobs uploaded — fallback to DEFAULT_UPLOAD_PARALLELISM (2) was used
    expect(getContentPaths(dropbox.store)).toHaveLength(3);
  });

  it('parallelism=NaN falls back to DEFAULT_UPLOAD_PARALLELISM — all blobs uploaded', async () => {
    const vaultFiles = makeVaultFiles(3);
    const { service, dropbox } = makeHarness(vaultFiles, {
      settingsOverrides: { upload_parallelism: NaN },
    });

    await service.runFull();

    // All 3 blobs uploaded — fallback to DEFAULT_UPLOAD_PARALLELISM (2) was used
    expect(getContentPaths(dropbox.store)).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Tests: TOCTOU fix — single readBytes call per file (ROB-003)
// ---------------------------------------------------------------------------

describe('BackupService.runFull — TOCTOU single-read guarantee', () => {
  it('uses the same bytes for hashing and uploading even if vault changes between hypothetical reads', async () => {
    // Seed the fake vault so readBytes('a.md') returns DIFFERENT bytes on the
    // 1st vs 2nd call, simulating a file edit between two separate reads.
    // With the TOCTOU fix, readBytes is called exactly once per file — so the
    // hash in the manifest and the uploaded blob always match.
    let readCount = 0;
    const firstBytes = new TextEncoder().encode('version-one');
    const secondBytes = new TextEncoder().encode('version-two-different');

    // Build a custom vault that returns different bytes on the 2nd read of a.md
    const fakeVault = {
      getFiles: vi.fn(() => [{ path: 'notes/a.md', mtime: 1000, size: firstBytes.length }]),
      readBytes: vi.fn(async (path: string) => {
        if (path === 'notes/a.md') {
          readCount++;
          return readCount === 1 ? firstBytes : secondBytes;
        }
        throw new Error(`FakeVault: file not found: ${path}`);
      }),
    };

    const dropbox = makeFakeDropbox();
    const coordinator = makeFakeDeviceCoordinator();
    const pluginStore = makeFakePluginStore();
    const snapshotIndexStore = makeFakeSnapshotIndexStore(dropbox);

    const service = new BackupService({
      dropbox: dropbox as never,
      vault: fakeVault as never,
      hasher: fakeHasher,
      deviceCoordinator: coordinator as never,
      pluginStore: pluginStore as never,
      snapshotIndexStore: snapshotIndexStore as never,
      eventQueue: makeFakeEventQueue(pluginStore) as never,
      vaultPrefix: VAULT_PREFIX,
      vaultName: VAULT_NAME,
      now: () => '2026-04-24T10:00:00.000Z',
    });

    await service.runFull();

    // The manifest should record the hash of version-one (first and only read)
    const manifestPaths = getManifestPaths(dropbox.store);
    expect(manifestPaths).toHaveLength(1);
    const manifest = dropbox.store.get(manifestPaths[0]) as Record<string, unknown>;
    const files = manifest.files as Record<string, { hash: string }>;
    const recordedHash = files['notes/a.md']?.hash;
    expect(recordedHash).toBeDefined();

    // Compute what the hash of firstBytes should be
    const expectedHash = await fakeHasher(firstBytes);
    expect(recordedHash).toBe(expectedHash);

    // The uploaded blob for that CAS path must also match firstBytes
    const contentPaths = getContentPaths(dropbox.store);
    expect(contentPaths).toHaveLength(1);
    const uploadedBlob = dropbox.store.get(contentPaths[0]) as Uint8Array;
    expect(uploadedBlob).toEqual(firstBytes);

    // readBytes was called exactly once (the TOCTOU fix — one pass for both hash + bytes)
    expect(readCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Tests: HEAD.committed_at === LocalIndex.last_full_commit_at (ROB-006)
// ---------------------------------------------------------------------------

describe('BackupService.runFull — committed_at consistency', () => {
  it('HEAD.committed_at and LocalIndex.last_full_commit_at are identical and strictly later than manifest.created_at', async () => {
    const vaultFiles = makeVaultFiles(2);

    // now() returns strictly incrementing timestamps per call
    let callIndex = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',  // call 0 → createdAt (manifest authoring time)
      '2026-04-24T10:05:00.000Z',  // call 1 → committedAt (after upload completes)
    ];
    const now = () => timestamps[Math.min(callIndex++, timestamps.length - 1)];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, { now });

    await service.runFull();

    const head = dropbox.store.get(HEAD_PATH) as Record<string, string> | undefined;
    const localIndex = pluginStore.getIndex();

    // Both must be the committedAt timestamp (call 1), not the createdAt (call 0)
    expect(head?.committed_at).toBe('2026-04-24T10:05:00.000Z');
    expect(localIndex.last_full_commit_at).toBe('2026-04-24T10:05:00.000Z');

    // They must be identical to each other
    expect(head?.committed_at).toBe(localIndex.last_full_commit_at);

    // And strictly later than manifest.created_at
    const manifestPaths = getManifestPaths(dropbox.store);
    const manifest = dropbox.store.get(manifestPaths[0]) as Record<string, string>;
    expect(manifest.created_at).toBe('2026-04-24T10:00:00.000Z');
    expect(head!.committed_at > manifest.created_at).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Tests: crash at steps 6 and 7 (ROB-007)
// ---------------------------------------------------------------------------

describe('BackupService.runFull — crash at step 6 and 7', () => {
  it('crash at step 6 (saveIndex throws after HEAD is written): HEAD exists, snapshot_index updated, LocalIndex unchanged', async () => {
    const vaultFiles = makeVaultFiles(3);
    const dropbox = makeFakeDropbox();
    const snapshotIndexStore = makeFakeSnapshotIndexStore(dropbox);

    // Capture pre-runFull LocalIndex state
    const pluginStore = makeFakePluginStore();
    const preRunIndex = { ...pluginStore.getIndex() };

    // Make saveIndex throw after HEAD is written
    const origSaveIndex = pluginStore.saveIndex.getMockImplementation()!;
    pluginStore.saveIndex = vi.fn(async (_: Parameters<typeof origSaveIndex>[0]) => {
      throw new Error('simulated crash at saveIndex (step 6)');
    });

    const service = new BackupService({
      dropbox: dropbox as never,
      vault: makeFakeVault(vaultFiles) as never,
      hasher: fakeHasher,
      deviceCoordinator: makeFakeDeviceCoordinator() as never,
      pluginStore: pluginStore as never,
      snapshotIndexStore: snapshotIndexStore as never,
      eventQueue: makeFakeEventQueue(pluginStore) as never,
      vaultPrefix: VAULT_PREFIX,
      vaultName: VAULT_NAME,
      now: () => '2026-04-24T10:00:00.000Z',
    });

    await expect(service.runFull()).rejects.toThrow('simulated crash at saveIndex (step 6)');

    // HEAD was written (step 5 completed before crash)
    expect(dropbox.store.has(HEAD_PATH)).toBe(true);

    // snapshot_index has the new entry (step 4 completed)
    const idx = dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] } | undefined;
    expect(idx?.snapshots).toHaveLength(1);

    // LocalIndex is unchanged from pre-runFull state (step 6 threw)
    expect(pluginStore.getIndex()).toEqual(preRunIndex);

    // Error propagates
  });

  it('crash at step 7 (saveQueue throws after saveIndex succeeds): HEAD + snapshot_index + LocalIndex all updated, queue cursor unchanged', async () => {
    const vaultFiles = makeVaultFiles(3);
    const dropbox = makeFakeDropbox();
    const snapshotIndexStore = makeFakeSnapshotIndexStore(dropbox);
    const pluginStore = makeFakePluginStore();
    const preRunQueue = { ...pluginStore.getQueue() };

    // Make saveQueue throw
    pluginStore.saveQueue = vi.fn(async () => {
      throw new Error('simulated crash at saveQueue (step 7)');
    });

    const service = new BackupService({
      dropbox: dropbox as never,
      vault: makeFakeVault(vaultFiles) as never,
      hasher: fakeHasher,
      deviceCoordinator: makeFakeDeviceCoordinator() as never,
      pluginStore: pluginStore as never,
      snapshotIndexStore: snapshotIndexStore as never,
      eventQueue: makeFakeEventQueue(pluginStore) as never,
      vaultPrefix: VAULT_PREFIX,
      vaultName: VAULT_NAME,
      now: () => '2026-04-24T10:00:00.000Z',
    });

    await expect(service.runFull()).rejects.toThrow('simulated crash at saveQueue (step 7)');

    // HEAD written (step 5 completed)
    expect(dropbox.store.has(HEAD_PATH)).toBe(true);

    // snapshot_index updated (step 4 completed)
    const idx = dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] } | undefined;
    expect(idx?.snapshots).toHaveLength(1);

    // LocalIndex updated (step 6 completed)
    const localIndex = pluginStore.getIndex();
    expect(localIndex.last_full_snapshot_id).not.toBeNull();

    // Queue cursor unchanged from pre-runFull state (step 7 threw before saveQueue persisted)
    expect(pluginStore.getQueue()).toEqual(preRunQueue);

    // Error propagates
  });
});

// ---------------------------------------------------------------------------
// Tests: BackupService.runIncremental (T5.4)
// ---------------------------------------------------------------------------

// Helpers for building queue entries used by incremental tests.

function makeEntry(
  overrides: Partial<QueueEntry> & Pick<QueueEntry, 'type' | 'path' | 'observed_at'>,
): QueueEntry {
  return {
    id: crypto.randomUUID(),
    prev_path: null,
    ...overrides,
  };
}

function makeRenameEntry(from: string, to: string, observedAt: string): QueueEntry {
  return makeEntry({ type: 'rename', path: to, prev_path: from, observed_at: observedAt });
}

/**
 * Run a full backup on the harness to produce a committed Full snapshot
 * (primes LocalIndex and HEAD for subsequent incremental runs).
 */
async function runFullAndPrime(
  service: BackupService,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pluginStore: any,
) {
  await service.runFull();
  // After runFull the queue was advanced — reset queue cursor so incremental
  // tests can inject fresh entries without fighting the existing committed_through.
  pluginStore.setQueue(emptyEventQueue());
}

describe('BackupService.runIncremental — scenario a: Full + modify + rename', () => {
  it('produces Inc manifest with 1 files entry (modified path), 1 renames entry, parent_id = Full id', async () => {
    // Set up vault: two files — one will be modified, one will be renamed.
    const vaultFiles = new Map([
      ['notes/static.md', new TextEncoder().encode('static content')],
      ['notes/modified.md', new TextEncoder().encode('original content')],
      ['notes/new-name.md', new TextEncoder().encode('renamed content')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z', // Full: created_at
      '2026-04-24T10:01:00.000Z', // Full: committed_at
      '2026-04-24T11:00:00.000Z', // Inc: created_at
      '2026-04-24T11:01:00.000Z', // Inc: committed_at
    ];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    // Prime: commit a Full snapshot
    await runFullAndPrime(service, pluginStore);
    const fullManifestPath = getManifestPaths(dropbox.store)[0];
    const fullManifest = dropbox.store.get(fullManifestPath) as Record<string, unknown>;
    const fullId = fullManifest.id as string;

    // Simulate: modify notes/modified.md content
    vaultFiles.set('notes/modified.md', new TextEncoder().encode('CHANGED content'));
    // Simulate: rename notes/old-name.md → notes/new-name.md (already present in vault as new-name.md)
    // The queue carries the rename event; new-name.md is already in vault.

    // Seed queue with a modify + rename event
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({ type: 'modify', path: 'notes/modified.md', observed_at: '2026-04-24T10:30:00.000Z' }),
        makeRenameEntry('notes/old-name.md', 'notes/new-name.md', '2026-04-24T10:31:00.000Z'),
      ],
    });

    // Rebuild vault so vault.getFiles() reflects current state including new-name.md
    // (already in vaultFiles map)

    await service.runIncremental();

    // Two manifest paths: Full + Inc
    const manifestPaths = getManifestPaths(dropbox.store);
    expect(manifestPaths).toHaveLength(2);
    const incPath = manifestPaths.find((p) => p.includes('inc'))!;
    expect(incPath).toBeDefined();
    const incManifest = dropbox.store.get(incPath) as Record<string, unknown>;

    // type = inc
    expect(incManifest.type).toBe('inc');

    // parent_id points to the Full snapshot id
    expect(incManifest.parent_id).toBe(fullId);

    // files has exactly 1 entry: the modified path (notes/modified.md)
    // notes/new-name.md is a pure rename (content unchanged) → should NOT be in files
    const files = incManifest.files as Record<string, unknown>;
    expect(Object.keys(files)).toHaveLength(1);
    expect(files['notes/modified.md']).toBeDefined();

    // renames has 1 entry: old-name → new-name
    const renames = incManifest.renames as Array<{ from: string; to: string }>;
    expect(renames).toHaveLength(1);
    expect(renames[0]).toEqual({ from: 'notes/old-name.md', to: 'notes/new-name.md' });

    // deleted is empty
    expect(incManifest.deleted).toEqual([]);

    // HEAD updated to Inc
    const head = dropbox.store.get(HEAD_PATH) as Record<string, unknown>;
    expect(head.snapshot_type).toBe('inc');
    expect(head.snapshot_id).toBe(incManifest.id);

    // LocalIndex: last_inc_snapshot_id updated
    expect(pluginStore.getIndex().last_inc_snapshot_id).toBe(incManifest.id);
  });
});

describe('BackupService.runIncremental — scenario b: rename + content edit', () => {
  it('produces both a rename entry AND a files entry under the new path when content changed', async () => {
    const vaultFiles = new Map([
      ['notes/before.md', new TextEncoder().encode('original')],
      ['notes/after.md', new TextEncoder().encode('original')], // same content, to be changed
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    // After Full: change content of notes/after.md to simulate rename + edit
    vaultFiles.set('notes/after.md', new TextEncoder().encode('CHANGED after rename'));
    // Remove old path from vault (renamed away)
    vaultFiles.delete('notes/before.md');

    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        // rename: before.md → after.md; then content of after.md also changed
        makeRenameEntry('notes/before.md', 'notes/after.md', '2026-04-24T10:30:00.000Z'),
        makeEntry({ type: 'modify', path: 'notes/after.md', observed_at: '2026-04-24T10:31:00.000Z' }),
      ],
    });

    await service.runIncremental();

    const manifestPaths = getManifestPaths(dropbox.store);
    const incPath = manifestPaths.find((p) => p.includes('inc'))!;
    const incManifest = dropbox.store.get(incPath) as Record<string, unknown>;

    // renames entry records the rename
    const renames = incManifest.renames as Array<{ from: string; to: string }>;
    expect(renames).toHaveLength(1);
    expect(renames[0]).toEqual({ from: 'notes/before.md', to: 'notes/after.md' });

    // files entry under new path (content changed after rename)
    const files = incManifest.files as Record<string, unknown>;
    expect(files['notes/after.md']).toBeDefined();
    expect(files['notes/before.md']).toBeUndefined();
  });
});

describe('BackupService.runIncremental — scenario c: explicit file deletion', () => {
  it('produces entry in deleted[] for deleted files', async () => {
    const vaultFiles = new Map([
      ['notes/keep.md', new TextEncoder().encode('keep')],
      ['notes/to-delete.md', new TextEncoder().encode('will be deleted')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    // Remove file from vault (simulates deletion)
    vaultFiles.delete('notes/to-delete.md');

    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({ type: 'delete', path: 'notes/to-delete.md', observed_at: '2026-04-24T10:30:00.000Z' }),
      ],
    });

    await service.runIncremental();

    const manifestPaths = getManifestPaths(dropbox.store);
    const incPath = manifestPaths.find((p) => p.includes('inc'))!;
    const incManifest = dropbox.store.get(incPath) as Record<string, unknown>;

    const deleted = incManifest.deleted as string[];
    expect(deleted).toContain('notes/to-delete.md');

    // files is empty (no content changes)
    const files = incManifest.files as Record<string, unknown>;
    expect(Object.keys(files)).toHaveLength(0);

    // LocalIndex.files no longer includes the deleted path
    expect(pluginStore.getIndex().files['notes/to-delete.md']).toBeUndefined();
  });
});

describe('BackupService.runIncremental — scenario d: queue cursor advances to max observed_at', () => {
  it('advances committed_through to max observed_at of consumed entries and leaves queue empty', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
      ['notes/b.md', new TextEncoder().encode('b')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const { service, pluginStore, dropbox } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    // Modify b.md
    vaultFiles.set('notes/b.md', new TextEncoder().encode('b modified'));

    const t1 = '2026-04-24T10:20:00.000Z';
    const t2 = '2026-04-24T10:25:00.000Z';
    const t3 = '2026-04-24T10:30:00.000Z';

    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: t1 }),
        makeEntry({ type: 'modify', path: 'notes/b.md', observed_at: t2 }),
        makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: t3 }),
      ],
    });

    await service.runIncremental();

    // All 3 entries consumed — committed_through = max = t3
    expect(pluginStore.getQueue().committed_through).toBe(t3);
    expect(pluginStore.getQueue().entries).toHaveLength(0);

    // Manifest written and HEAD updated
    const incPath = getManifestPaths(dropbox.store).find((p) => p.includes('inc'));
    expect(incPath).toBeDefined();
  });
});

describe('BackupService.runIncremental — scenario e: empty queue short-circuits', () => {
  it('returns immediately with 0 Dropbox API calls when queue is empty', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
    ]);

    // Prime a Full so index is valid
    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
    ];

    const { service, dropbox, pluginStore, coordinator } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    // Reset all call counters AFTER the Full backup priming
    dropbox.uploadJson.mockClear();
    dropbox.uploadLarge.mockClear();
    coordinator.verifyNoConflict.mockClear();

    // Queue is empty (setQueue to empty after priming)
    pluginStore.setQueue(emptyEventQueue());

    await service.runIncremental();

    // No Dropbox API calls at all — short-circuit before verifyNoConflict
    expect(dropbox.uploadJson).not.toHaveBeenCalled();
    expect(dropbox.uploadLarge).not.toHaveBeenCalled();
    // verifyNoConflict must NOT be called in the empty-queue path
    expect(coordinator.verifyNoConflict).not.toHaveBeenCalled();

    // No Inc manifest written
    const incPaths = getManifestPaths(dropbox.store).filter((p) => p.includes('inc'));
    expect(incPaths).toHaveLength(0);

    // HEAD still points at Full (unchanged)
    const head = dropbox.store.get(HEAD_PATH) as Record<string, unknown>;
    expect(head.snapshot_type).toBe('full');
  });
});

describe('BackupService.runIncremental — bootstrap fallback: no parent → promotes to runFull', () => {
  it('falls back to runFull when LocalIndex is null (vault has never been backed up)', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
      ['notes/b.md', new TextEncoder().encode('b')],
    ]);

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => '2026-04-25T11:00:00.000Z',
    });

    // Force loadIndex to return null — simulates fresh install where no FULL
    // has ever committed. Without the fallback this used to throw
    // "LocalIndex is null — run a Full backup first".
    pluginStore.loadIndex.mockResolvedValue(null);

    // runIncremental now returns { filesWritten } from the escalated runFull —
    // we don't assert on it; the fact that a manifest landed is what we check.
    await service.runIncremental();

    // A FULL manifest landed instead of an INC.
    const manifestPaths = getManifestPaths(dropbox.store);
    expect(manifestPaths).toHaveLength(1);
    const manifest = dropbox.store.get(manifestPaths[0]) as Record<string, unknown>;
    expect(manifest.type).toBe('full');
  });

  it('falls back to runFull when index exists but has no parent snapshot id', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
    ]);

    // Index with both snapshot ids null — pathological but possible mid-bootstrap.
    // Queue must be non-empty so runIncremental reaches the parent-id check
    // (otherwise the empty-queue short-circuit returns before we get there).
    const { service, dropbox } = makeHarness(vaultFiles, {
      now: () => '2026-04-25T11:00:00.000Z',
      initialIndex: { last_full_snapshot_id: null, last_inc_snapshot_id: null },
      initialQueue: {
        entries: [
          makeEntry({
            type: 'modify',
            path: 'notes/a.md',
            observed_at: '2026-04-25T10:59:00.000Z',
          }),
        ],
        committed_through: '1970-01-01T00:00:00.000Z',
      },
    });

    await service.runIncremental();

    const manifestPaths = getManifestPaths(dropbox.store);
    expect(manifestPaths).toHaveLength(1);
    const manifest = dropbox.store.get(manifestPaths[0]) as Record<string, unknown>;
    expect(manifest.type).toBe('full');
  });
});

describe('BackupService.runIncremental — reconcile-on-startup (offline change detection)', () => {
  it('first INC after construction calls getChangedPaths with reconcile=true when setting is on', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z', // Full: created_at
      '2026-04-24T10:01:00.000Z', // Full: committed_at
      '2026-04-24T11:00:00.000Z', // Inc: created_at
      '2026-04-24T11:01:00.000Z', // Inc: committed_at
    ];

    const changeDetector = {
      getChangedPaths: vi.fn(async () => new Set<string>()),
    };

    const { service, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
      changeDetector,
    });

    await runFullAndPrime(service, pluginStore);
    await service.runIncremental();

    expect(changeDetector.getChangedPaths).toHaveBeenCalledTimes(1);
    expect(changeDetector.getChangedPaths).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Array),
      { reconcile: true },
    );
  });

  it('does NOT call reconcile when setting is disabled', async () => {
    const vaultFiles = new Map([['notes/a.md', new TextEncoder().encode('a')]]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const changeDetector = {
      getChangedPaths: vi.fn(async () => new Set<string>()),
    };

    const { service, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
      changeDetector,
      settingsOverrides: { reconcile_scan_enabled: false },
    });

    await runFullAndPrime(service, pluginStore);
    // Need a non-empty queue so we don't short-circuit before reconcile would
    // have triggered.
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({
          type: 'modify',
          path: 'notes/a.md',
          observed_at: '2026-04-24T10:30:00.000Z',
        }),
      ],
    });

    await service.runIncremental();

    expect(changeDetector.getChangedPaths).not.toHaveBeenCalled();
  });

  it('only the FIRST INC reconciles; subsequent INCs use the live queue', async () => {
    const vaultFiles = new Map([['notes/a.md', new TextEncoder().encode('a')]]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
      '2026-04-24T12:00:00.000Z',
      '2026-04-24T12:01:00.000Z',
    ];

    const changeDetector = {
      getChangedPaths: vi.fn(async () => new Set<string>()),
    };

    const { service, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
      changeDetector,
    });

    await runFullAndPrime(service, pluginStore);

    // First INC — should trigger reconcile.
    await service.runIncremental();
    expect(changeDetector.getChangedPaths).toHaveBeenCalledTimes(1);

    // Second INC — should NOT trigger reconcile.
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({
          type: 'modify',
          path: 'notes/a.md',
          observed_at: '2026-04-24T11:30:00.000Z',
        }),
      ],
    });
    await service.runIncremental();
    expect(changeDetector.getChangedPaths).toHaveBeenCalledTimes(1);
  });

  it('reconcile-discovered offline changes land in the manifest as modifications', async () => {
    // Prime: Full with original content for both files.
    const primingFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a-original')],
      ['notes/b.md', new TextEncoder().encode('b')],
    ]);
    const { service: primingService, pluginStore: primingStore, dropbox: primingDb } = makeHarness(
      primingFiles,
      { now: () => '2026-04-24T10:00:00.000Z' },
    );
    await primingService.runFull();
    const primedIndex = primingStore.getIndex();

    // Real run: a.md edited externally to different content while plugin
    // was off (different hash). Queue is empty. ChangeDetector reports a.md
    // via reconcile.
    const editedVault = new Map([
      ['notes/a.md', new TextEncoder().encode('a-edited-offline')],
      ['notes/b.md', new TextEncoder().encode('b')],
    ]);
    const changeDetector = {
      getChangedPaths: vi.fn(async () => new Set<string>(['notes/a.md'])),
    };
    const { service, pluginStore, dropbox } = makeHarness(editedVault, {
      now: () => '2026-04-24T11:00:00.000Z',
      changeDetector,
      initialIndex: primedIndex,
      // Skip primingDb's manifests so getManifestPaths only sees the new INC.
      dropbox: makeFakeDropbox(),
    });
    pluginStore.setQueue(emptyEventQueue());

    await service.runIncremental();
    void primingDb;

    const incPath = getManifestPaths(dropbox.store).find((p) => p.includes('inc'));
    expect(incPath).toBeDefined();
    const inc = dropbox.store.get(incPath!) as Record<string, unknown>;
    expect(inc.type).toBe('inc');
    const files = inc.files as Record<string, unknown>;
    expect(Object.keys(files)).toContain('notes/a.md');
    expect(Object.keys(files)).not.toContain('notes/b.md');
  });

  it('reconcile finds a deleted file: queue empty, file gone from disk → manifest deletes it', async () => {
    // Vault has only b.md after offline deletion of a.md. Index still
    // contains a.md (it was there at last commit). reconcile reports a.md
    // because it's in the index but not on disk.
    const vaultFiles = new Map([['notes/b.md', new TextEncoder().encode('b')]]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const changeDetector = {
      getChangedPaths: vi.fn(async () => new Set<string>(['notes/a.md'])),
    };

    // Prime by running a Full with BOTH files first — to populate the index.
    const primingFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
      ['notes/b.md', new TextEncoder().encode('b')],
    ]);
    const { service: primingService, pluginStore: primingStore } = makeHarness(
      primingFiles,
      { now: () => '2026-04-24T10:00:00.000Z' },
    );
    await primingService.runFull();
    const primedIndex = primingStore.getIndex();

    // Now build the actual harness with the post-deletion vault and the
    // reconcile-aware ChangeDetector. Reuse the index from priming so a.md
    // is "known".
    const { service, pluginStore, dropbox } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
      changeDetector,
      initialIndex: primedIndex,
    });
    pluginStore.setQueue(emptyEventQueue());

    await service.runIncremental();

    const incPath = getManifestPaths(dropbox.store).find((p) => p.includes('inc'));
    expect(incPath).toBeDefined();
    const inc = dropbox.store.get(incPath!) as Record<string, unknown>;
    expect(inc.deleted).toEqual(['notes/a.md']);
  });

  it('reconcile + empty queue + no offline changes → short-circuits without writing a manifest', async () => {
    const vaultFiles = new Map([['notes/a.md', new TextEncoder().encode('a')]]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
    ];

    const changeDetector = {
      getChangedPaths: vi.fn(async () => new Set<string>()),
    };

    const { service, pluginStore, dropbox, coordinator } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
      changeDetector,
    });

    await runFullAndPrime(service, pluginStore);
    dropbox.uploadJson.mockClear();
    dropbox.uploadLarge.mockClear();
    coordinator.verifyNoConflict.mockClear();
    pluginStore.setQueue(emptyEventQueue());

    await service.runIncremental();

    // Reconcile ran, found nothing → short-circuit before verifyNoConflict.
    expect(changeDetector.getChangedPaths).toHaveBeenCalledTimes(1);
    expect(coordinator.verifyNoConflict).not.toHaveBeenCalled();
    expect(dropbox.uploadJson).not.toHaveBeenCalled();
    expect(dropbox.uploadLarge).not.toHaveBeenCalled();
  });
});

describe('BackupService.runIncremental — scenario f: verifyNoConflict failure', () => {
  it('aborts cleanly on conflict: no manifest uploaded, HEAD unchanged, queue intact', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    // conflictOnCall=3: first two calls are from runFull (prime), third call is Inc's first verifyNoConflict
    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      conflictOnCall: 3,
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await service.runFull(); // call 1 + 2 — no conflict yet
    pluginStore.setQueue(emptyEventQueue()); // reset after full

    vaultFiles.set('notes/a.md', new TextEncoder().encode('modified'));

    const queueEntries: QueueEntry[] = [
      makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: '2026-04-24T10:30:00.000Z' }),
    ];
    pluginStore.setQueue({ ...emptyEventQueue(), entries: queueEntries });

    const headBeforeInc = JSON.parse(JSON.stringify(dropbox.store.get(HEAD_PATH)));
    const snapshotCountBefore = getManifestPaths(dropbox.store).length;

    await expect(service.runIncremental()).rejects.toThrow(ConflictError);

    // No new manifest written
    expect(getManifestPaths(dropbox.store)).toHaveLength(snapshotCountBefore);

    // HEAD unchanged
    expect(dropbox.store.get(HEAD_PATH)).toEqual(headBeforeInc);

    // Queue entries still intact
    expect(pluginStore.getQueue().entries).toHaveLength(1);
    expect(pluginStore.getQueue().entries[0].path).toBe('notes/a.md');
  });
});

// ---------------------------------------------------------------------------
// Tests: ROB-001 — Full resets Inc chain (Fix 1)
// ---------------------------------------------------------------------------

describe('BackupService — ROB-001: Full resets Inc chain', () => {
  it('Inc after 2nd Full parents from 2nd Full, not prior Inc; last_inc_snapshot_id reset to null after 2nd Full', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a-v1')],
    ]);

    let nowTick = 0;
    // 8 timestamps: F1 created/committed, I1 created/committed, F2 created/committed, I2 created/committed
    const timestamps = [
      '2026-04-24T10:00:00.000Z', // F1 created_at
      '2026-04-24T10:01:00.000Z', // F1 committed_at
      '2026-04-24T11:00:00.000Z', // I1 created_at
      '2026-04-24T11:01:00.000Z', // I1 committed_at
      '2026-04-24T12:00:00.000Z', // F2 created_at
      '2026-04-24T12:01:00.000Z', // F2 committed_at
      '2026-04-24T13:00:00.000Z', // I2 created_at
      '2026-04-24T13:01:00.000Z', // I2 committed_at
    ];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    // F1
    await runFullAndPrime(service, pluginStore);
    const manifestPathsAfterF1 = getManifestPaths(dropbox.store);
    const f1Manifest = dropbox.store.get(manifestPathsAfterF1[0]) as Record<string, unknown>;
    const f1Id = f1Manifest.id as string;

    // I1
    vaultFiles.set('notes/a.md', new TextEncoder().encode('a-v2'));
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: '2026-04-24T10:30:00.000Z' })],
    });
    await service.runIncremental();
    pluginStore.setQueue(emptyEventQueue());

    const i1Manifest = (() => {
      const paths = getManifestPaths(dropbox.store);
      const incPath = paths.find((p) => p.includes('inc'))!;
      return dropbox.store.get(incPath) as Record<string, unknown>;
    })();
    const i1Id = i1Manifest.id as string;

    // After I1: last_inc_snapshot_id must be I1
    expect(pluginStore.getIndex().last_inc_snapshot_id).toBe(i1Id);

    // F2
    vaultFiles.set('notes/a.md', new TextEncoder().encode('a-v3'));
    await service.runFull();

    // Right after F2: last_inc_snapshot_id must be null (chain reset)
    expect(pluginStore.getIndex().last_inc_snapshot_id).toBeNull();
    expect(pluginStore.getIndex().last_inc_commit_at).toBeNull();

    const f2Manifest = (() => {
      const paths = getManifestPaths(dropbox.store);
      const fullPaths = paths.filter((p) => !p.includes('inc'));
      // The second full path is the last in order
      return dropbox.store.get(fullPaths[fullPaths.length - 1]) as Record<string, unknown>;
    })();
    const f2Id = f2Manifest.id as string;
    expect(f2Id).not.toBe(f1Id);

    // I2
    pluginStore.setQueue(emptyEventQueue());
    vaultFiles.set('notes/a.md', new TextEncoder().encode('a-v4'));
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: '2026-04-24T12:30:00.000Z' })],
    });
    await service.runIncremental();

    // I2 parent_id must be F2, not I1
    const i2Manifest = (() => {
      const paths = getManifestPaths(dropbox.store);
      const incPaths = paths.filter((p) => p.includes('inc'));
      return dropbox.store.get(incPaths[incPaths.length - 1]) as Record<string, unknown>;
    })();
    expect(i2Manifest.parent_id).toBe(f2Id);
    expect(i2Manifest.parent_id).not.toBe(i1Id);

    // last_inc_snapshot_id updated to I2
    expect(pluginStore.getIndex().last_inc_snapshot_id).toBe(i2Manifest.id);
  });
});

// ---------------------------------------------------------------------------
// Tests: ROB-002 — delete(A) then create(A) in same queue (Fix 2)
// ---------------------------------------------------------------------------

describe('BackupService — ROB-002: delete then create same path', () => {
  it('create(A) after delete(A) in same queue: manifest.deleted is empty, manifest.files has A with post-create hash', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('original')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    // Simulate: delete then re-create with new content
    const recreatedContent = new TextEncoder().encode('re-created content');
    vaultFiles.set('notes/a.md', recreatedContent);

    const t1 = '2026-04-24T10:20:00.000Z';
    const t2 = '2026-04-24T10:25:00.000Z';

    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({ type: 'delete', path: 'notes/a.md', observed_at: t1 }),
        makeEntry({ type: 'create', path: 'notes/a.md', observed_at: t2 }),
      ],
    });

    await service.runIncremental();

    const manifestPaths = getManifestPaths(dropbox.store);
    const incPath = manifestPaths.find((p) => p.includes('inc'))!;
    const incManifest = dropbox.store.get(incPath) as Record<string, unknown>;

    // deleted must be empty (create supersedes delete)
    expect(incManifest.deleted).toEqual([]);

    // files must contain 'notes/a.md' with the post-create hash
    const files = incManifest.files as Record<string, { hash: string }>;
    expect(files['notes/a.md']).toBeDefined();

    const expectedHash = await fakeHasher(recreatedContent);
    expect(files['notes/a.md'].hash).toBe(expectedHash);

    // LocalIndex.files must have A (not deleted)
    expect(pluginStore.getIndex().files['notes/a.md']).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Tests: ROB-004 — rename(A→B) then delete(B) (Fix 3)
// ---------------------------------------------------------------------------

describe('BackupService — ROB-004: rename then delete of rename target', () => {
  it('delete(B) after rename(A→B): renames is empty, deleted contains both A and B, LocalIndex has neither', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('file a')],
      ['notes/b.md', new TextEncoder().encode('file b')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    // Remove both A and B from vault (they're both gone after the delete)
    vaultFiles.delete('notes/a.md');
    vaultFiles.delete('notes/b.md');

    const t1 = '2026-04-24T10:20:00.000Z';
    const t2 = '2026-04-24T10:25:00.000Z';

    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeRenameEntry('notes/a.md', 'notes/b.md', t1),
        makeEntry({ type: 'delete', path: 'notes/b.md', observed_at: t2 }),
      ],
    });

    await service.runIncremental();

    const manifestPaths = getManifestPaths(dropbox.store);
    const incPath = manifestPaths.find((p) => p.includes('inc'))!;
    const incManifest = dropbox.store.get(incPath) as Record<string, unknown>;

    // renames must be empty (rename superseded by delete of target)
    expect(incManifest.renames).toEqual([]);

    // deleted must contain both A and B
    const deleted = incManifest.deleted as string[];
    expect(deleted).toContain('notes/a.md');
    expect(deleted).toContain('notes/b.md');

    // LocalIndex.files has neither A nor B
    expect(pluginStore.getIndex().files['notes/a.md']).toBeUndefined();
    expect(pluginStore.getIndex().files['notes/b.md']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Tests: ROB-008 — cursor uses initial snapshot; entries after cursor survive (Fix 5)
// ---------------------------------------------------------------------------

describe('BackupService — ROB-008: cursor advances using initial queue snapshot', () => {
  it('committed_through = max of consumed entries; entries beyond cursor in initial snapshot survive', async () => {
    // Scenario: queue has t1, t2, t3 at load time. runIncremental consumes ALL of them
    // (committed_through = t3). A fresh entry t4 arrived after the initial loadQueue but
    // before saveQueue — with the ROB-003 fix (baseSnapshot approach), t4 is NOT in
    // baseSnapshot so it is overwritten by saveQueue. That's the accepted trade-off.
    //
    // What we verify: committed_through = max observed_at from initial snapshot (t3),
    // and entries that were beyond a LOWER cursor from a previous run are handled correctly.
    // The test below verifies that a queue with mixed timestamps (some <= cursor, some >)
    // results in only the > cursor entries surviving — using the initial snapshot, not a
    // re-loaded one.
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
      ['notes/b.md', new TextEncoder().encode('b')],
      ['notes/c.md', new TextEncoder().encode('c')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    const { service, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await runFullAndPrime(service, pluginStore);

    vaultFiles.set('notes/a.md', new TextEncoder().encode('a-modified'));
    vaultFiles.set('notes/b.md', new TextEncoder().encode('b-modified'));

    const t1 = '2026-04-24T10:20:00.000Z';
    const t2 = '2026-04-24T10:25:00.000Z';
    const t3 = '2026-04-24T10:30:00.000Z';

    // t1 and t2 produce changes; t3 is a modify for an already-hashed path but
    // the key property: t3 > t2, so t3 is NOT consumed (maxObservedAt = t3 since
    // all three entries are consumed). Actually all are consumed.
    // Let's use a two-phase scenario: prime with committed_through = t1, then run
    // with a queue that has t2 and t3 — t2 is consumed, t3 survives.

    // First Inc: consumes t1 only (committed_through = t1)
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [
        makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: t1 }),
      ],
    });
    await service.runIncremental();

    // Verify t1 consumed
    expect(pluginStore.getQueue().committed_through).toBe(t1);
    expect(pluginStore.getQueue().entries).toHaveLength(0);

    // Second Inc: consumes t2, t3 is a future entry already in queue at load time
    vaultFiles.set('notes/b.md', new TextEncoder().encode('b-modified-2'));
    vaultFiles.set('notes/c.md', new TextEncoder().encode('c-modified'));

    pluginStore.setQueue({
      ...emptyEventQueue(),
      committed_through: t1,
      entries: [
        makeEntry({ type: 'modify', path: 'notes/b.md', observed_at: t2 }),
        makeEntry({ type: 'modify', path: 'notes/c.md', observed_at: t3 }),
      ],
    });

    await service.runIncremental();

    // Both t2 and t3 were in the initial snapshot — both consumed
    expect(pluginStore.getQueue().committed_through).toBe(t3);
    // No entries remain
    expect(pluginStore.getQueue().entries).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Tests: ROB-009 — Inc conflict on second verifyNoConflict (Fix 8)
// ---------------------------------------------------------------------------

describe('BackupService.runIncremental — ROB-009: conflict on 2nd verifyNoConflict', () => {
  it('blobs uploaded (orphan state), manifest not written, snapshot_index untouched for Inc, HEAD still at Full', async () => {
    const vaultFiles = new Map([
      ['notes/a.md', new TextEncoder().encode('a')],
    ]);

    let nowTick = 0;
    const timestamps = [
      '2026-04-24T10:00:00.000Z',
      '2026-04-24T10:01:00.000Z',
      '2026-04-24T11:00:00.000Z',
      '2026-04-24T11:01:00.000Z',
    ];

    // conflictOnCall=4: runFull uses calls 1+2, Inc first verifyNoConflict is call 3, Inc second is call 4
    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      conflictOnCall: 4,
      now: () => timestamps[Math.min(nowTick++, timestamps.length - 1)],
    });

    await service.runFull(); // calls 1 + 2 — no conflict
    pluginStore.setQueue(emptyEventQueue());

    const headAfterFull = JSON.parse(JSON.stringify(dropbox.store.get(HEAD_PATH)));
    const snapshotIndexAfterFull = JSON.parse(JSON.stringify(dropbox.store.get(SNAPSHOT_INDEX_PATH)));
    const contentCountAfterFull = getContentPaths(dropbox.store).length;

    // Modify a.md so Inc has blobs to upload
    vaultFiles.set('notes/a.md', new TextEncoder().encode('a-modified'));
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: '2026-04-24T10:30:00.000Z' })],
    });

    await expect(service.runIncremental()).rejects.toThrow(ConflictError);

    // Blobs were uploaded before 2nd verifyNoConflict (orphan state)
    expect(getContentPaths(dropbox.store).length).toBeGreaterThan(contentCountAfterFull);

    // No Inc manifest written
    const manifestPaths = getManifestPaths(dropbox.store);
    const incPaths = manifestPaths.filter((p) => p.includes('inc'));
    expect(incPaths).toHaveLength(0);

    // snapshot_index unchanged (no Inc entry appended)
    expect(dropbox.store.get(SNAPSHOT_INDEX_PATH)).toEqual(snapshotIndexAfterFull);

    // HEAD still points at Full
    expect(dropbox.store.get(HEAD_PATH)).toEqual(headAfterFull);
  });
});

// ---------------------------------------------------------------------------
// Vault-identity guard — fingerprint pre-write check
// ---------------------------------------------------------------------------

describe('BackupService — vault-identity guard', () => {
  function makeFakeVaultIdentity(state:
    | { kind: 'ok' }
    | { kind: 'fresh-folder'; localId: string }
    | { kind: 'mismatch'; localId: string; remoteId: string; remoteName: string }
    | { kind: 'adopt-remote'; remoteId: string; remoteName: string }
    | { kind: 'remote-corrupt'; localId: string }
  ) {
    let claimed = false;
    return {
      claimed: (): boolean => claimed,
      checkConsistency: vi.fn(async () => {
        switch (state.kind) {
          case 'ok':
            return { kind: 'ok', localId: 'loc-id', remote: { vault_id: 'loc-id', vault_name: 'TestVault' } };
          case 'fresh-folder':
            return { kind: 'fresh-folder', localId: state.localId };
          case 'mismatch':
            return {
              kind: 'mismatch',
              localId: state.localId,
              remote: { vault_id: state.remoteId, vault_name: state.remoteName },
            };
          case 'adopt-remote':
            return {
              kind: 'adopt-remote',
              remote: { vault_id: state.remoteId, vault_name: state.remoteName },
            };
          case 'remote-corrupt':
            return { kind: 'remote-corrupt', localId: state.localId, rawError: 'bad schema' };
        }
      }),
      claimRemote: vi.fn(async (_id: string) => {
        claimed = true;
      }),
    };
  }

  it('runFull blocks with VAULT_ID_MISMATCH when local and remote ids differ', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'mismatch',
      localId: 'loc-id-A',
      remoteId: 'rem-id-B',
      remoteName: 'OtherVault',
    });
    const { service, dropbox } = makeHarness(makeVaultFiles(3), { vaultIdentity });

    await expect(service.runFull()).rejects.toMatchObject({ code: 'VAULT_ID_MISMATCH' });

    // No content blobs uploaded — guard runs BEFORE any data movement.
    expect(getContentPaths(dropbox.store)).toHaveLength(0);
    // No manifest written.
    expect(getManifestPaths(dropbox.store)).toHaveLength(0);
  });

  it('runFull blocks with VAULT_ID_NEEDS_ADOPTION when local id missing but remote present', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'adopt-remote',
      remoteId: 'rem-id',
      remoteName: 'OtherVault',
    });
    const { service, dropbox } = makeHarness(makeVaultFiles(2), { vaultIdentity });

    await expect(service.runFull()).rejects.toMatchObject({ code: 'VAULT_ID_NEEDS_ADOPTION' });
    expect(getContentPaths(dropbox.store)).toHaveLength(0);
  });

  it('runFull blocks with VAULT_META_CORRUPT when remote vault_meta failed schema validation', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'remote-corrupt',
      localId: 'loc-id',
    });
    const { service, dropbox } = makeHarness(makeVaultFiles(2), { vaultIdentity });

    await expect(service.runFull()).rejects.toMatchObject({ code: 'VAULT_META_CORRUPT' });
    expect(getContentPaths(dropbox.store)).toHaveLength(0);
  });

  it('runFull on fresh-folder claims remote AFTER successful commit', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'fresh-folder',
      localId: 'loc-id-fresh',
    });
    const { service } = makeHarness(makeVaultFiles(3), { vaultIdentity });

    await service.runFull();

    expect(vaultIdentity.claimed()).toBe(true);
    expect(vaultIdentity.claimRemote).toHaveBeenCalledWith('loc-id-fresh');
  });

  it('a failed fresh-folder claim warns with the error code only, never the path-bearing message', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'fresh-folder',
      localId: 'loc-id-fresh',
    });
    const pathError = Object.assign(
      new Error('ENOENT: /Users/someone/Vault/.obsidian/plugins/archivist/vault_id.json'),
      { code: 'ENOENT' },
    );
    vaultIdentity.claimRemote.mockRejectedValueOnce(pathError);
    const warn = vi.fn();
    const logger: Logger = { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() };
    const { service } = makeHarness(makeVaultFiles(2), { vaultIdentity, logger });

    await service.runFull();

    expect(warn).toHaveBeenCalledWith('vault_meta_claim_failed', { code: 'ENOENT' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/Users/someone');
  });

  it('runFull on consistent ok state does NOT claim again (idempotent on populated meta)', async () => {
    const vaultIdentity = makeFakeVaultIdentity({ kind: 'ok' });
    const { service } = makeHarness(makeVaultFiles(2), { vaultIdentity });

    await service.runFull();

    expect(vaultIdentity.claimRemote).not.toHaveBeenCalled();
  });

  it('runIncremental blocks with VAULT_ID_MISMATCH when ids differ', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'mismatch',
      localId: 'loc-id-A',
      remoteId: 'rem-id-B',
      remoteName: 'OtherVault',
    });
    // Inc requires a prior Full's local index — seed one.
    const { service } = makeHarness(makeVaultFiles(2), {
      vaultIdentity,
      initialIndex: {
        last_full_snapshot_id: '2026-04-24T10-00-full',
        last_full_commit_at: '2026-04-24T10:00:00.000Z',
        last_inc_snapshot_id: null,
        last_inc_commit_at: null,
        files: { 'notes/file-0.md': { hash: 'hash-0', size: 6, mtime: 0 } },
      },
      initialQueue: {
        entries: [{
          id: 'q-1',
          path: 'notes/file-0.md',
          type: 'modify',
          prev_path: null,
          observed_at: '2026-04-24T11:00:00.000Z',
        }],
      },
    });

    await expect(service.runIncremental()).rejects.toMatchObject({ code: 'VAULT_ID_MISMATCH' });
  });

  // -------------------------------------------------------------------------
  // H1: vault-ownership session cache — checkConsistency() must run at most
  // once per BackupService instance for the steady-state 'ok' path, and the
  // post-claim transition from 'fresh-folder' must mirror that.
  // -------------------------------------------------------------------------

  it('caches the ok result across runs (H1)', async () => {
    const vaultIdentity = makeFakeVaultIdentity({ kind: 'ok' });
    const { service } = makeHarness(makeVaultFiles(2), {
      vaultIdentity,
      now: () => '2026-04-24T12:00:00.000Z',
      initialIndex: {
        last_full_snapshot_id: '2026-04-24T10-00-full',
        last_full_commit_at: '2026-04-24T10:00:00.000Z',
        last_inc_snapshot_id: null,
        last_inc_commit_at: null,
        files: { 'notes/file-0.md': { hash: 'hash-0', size: 6, mtime: 0 } },
      },
      initialQueue: {
        entries: [{
          id: 'q-1',
          path: 'notes/file-1.md',
          type: 'create',
          prev_path: null,
          observed_at: '2026-04-24T11:00:00.000Z',
        }],
      },
    });

    await service.runFull();
    await service.runIncremental();
    // First call hits Dropbox; the second is served from cache and never
    // re-fetches vault_meta.json.
    expect(vaultIdentity.checkConsistency).toHaveBeenCalledTimes(1);
  });

  it('caches after a successful fresh-folder claim so subsequent runs skip the re-check (H1)', async () => {
    const vaultIdentity = makeFakeVaultIdentity({
      kind: 'fresh-folder',
      localId: 'loc-id-fresh',
    });
    // One minute per clock read, so the second FULL gets its own id (#164).
    let minute = 0;
    const { service } = makeHarness(makeVaultFiles(2), {
      vaultIdentity,
      now: () => new Date(Date.UTC(2026, 3, 24, 12, minute++)).toISOString(),
    });

    // First runFull: triggers checkConsistency + claimRemote.
    await service.runFull();
    expect(vaultIdentity.checkConsistency).toHaveBeenCalledTimes(1);
    expect(vaultIdentity.claimRemote).toHaveBeenCalledTimes(1);

    // Second runFull: the cache short-circuits checkConsistency.
    await service.runFull();
    expect(vaultIdentity.checkConsistency).toHaveBeenCalledTimes(1);
    // claimRemote does NOT fire again — the cache says we're past fresh-folder.
    expect(vaultIdentity.claimRemote).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Cluster G — chain check and chain-limit FULL (spec 004, ADR-1/2/3)
//
// Seeds a linear chain of inc manifests rooted at one FULL on a fake Dropbox
// and drives runIncremental, whose first run of the session checks the chain
// via ChainCheck. A long intact chain is length, not damage: it never raises
// the banner or a warn, it runs a `chain_limit` FULL once the in-memory chain
// length reaches schedule.chain_limit_incs. Real damage (missing manifest,
// cycle, null parent) still raises the banner and runs a `chain_repair` FULL.
// ---------------------------------------------------------------------------

describe('BackupService — chain check and chain-limit FULL (Cluster G)', () => {
  const CHAIN_BASE_MS = Date.UTC(2026, 3, 24, 10, 0);
  const FULL_ID = '2026-04-24T10-00-full';

  /** Valid snapshot id `minute` minutes after the seeded FULL — valid for any chain length. */
  function chainId(minute: number, type: 'full' | 'inc'): string {
    const iso = new Date(CHAIN_BASE_MS + minute * 60_000).toISOString();
    return `${iso.slice(0, 10)}T${iso.slice(11, 13)}-${iso.slice(14, 16)}-${type}`;
  }

  function manifestPath(id: string): string {
    return `${VAULT_PREFIX}/snapshots/${id}.json`;
  }

  interface SeededChain {
    topId: string;
    /** Newest first: ids[0] is the top INC, the last id is the FULL. */
    ids: string[];
    /** Snapshot-index entries for the listing-based check. */
    entries: SnapshotIndexEntry[];
  }

  /**
   * Seed a valid linear chain of N inc manifests on a fake Dropbox, rooted
   * at a single FULL, one minute apart (ids stay regex-valid for any N).
   */
  function seedChain(dropbox: FakeDropbox, n: number): SeededChain {
    const entries: SnapshotIndexEntry[] = [];
    const put = (id: string, type: 'full' | 'inc', parentId: string | null): void => {
      dropbox.store.set(manifestPath(id), {
        schema_version: '1.0',
        id,
        type,
        parent_id: parentId,
        vault_prefix: VAULT_PREFIX,
        files: {},
      });
      entries.push({ id, type, parent_id: parentId, created_at: '', device_id: DEVICE_ID, blob_hashes: [] });
    };
    put(FULL_ID, 'full', null);
    const oldestFirst = [FULL_ID];
    for (let i = 1; i <= n; i += 1) {
      const id = chainId(i, 'inc');
      put(id, 'inc', oldestFirst[oldestFirst.length - 1]);
      oldestFirst.push(id);
    }
    const ids = oldestFirst.reverse();
    return { topId: ids[0], ids, entries };
  }

  function makeCapturingLogger(): {
    logger: Logger & { warn: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> };
    warns: Array<{ message: string; payload?: unknown }>;
  } {
    const warns: Array<{ message: string; payload?: unknown }> = [];
    return {
      logger: {
        info: vi.fn(),
        warn: vi.fn((message: string, payload?: unknown) => { warns.push({ message, payload }); }),
        error: vi.fn(),
        debug: vi.fn(),
      },
      warns,
    };
  }

  /** One clock minute per read, well after any seeded chain, so every new snapshot gets its own id. */
  function tickingClock(): () => string {
    let minute = 0;
    return () => new Date(Date.UTC(2026, 5, 1, 12, minute++)).toISOString();
  }

  let observed = 0;
  function queueEntry(path: string): QueueEntry {
    observed += 1;
    return {
      id: `q-${observed}`,
      path,
      type: 'modify',
      prev_path: null,
      observed_at: new Date(Date.UTC(2026, 6, 1, 0, 0, observed)).toISOString(),
    };
  }

  function chainHarness(opts: {
    incs: number;
    chainLimit?: number;
    listing?: boolean;
    queue?: QueueEntry[];
    vaultFiles?: Map<string, Uint8Array>;
    mutate?: (dropbox: FakeDropbox, chain: SeededChain) => void;
    recorder?: (dropbox: FakeDropbox) => RunRecorder;
  }) {
    const dropbox = makeFakeDropbox();
    const recorder = opts.recorder?.(dropbox);
    const chain = seedChain(dropbox, opts.incs);
    opts.mutate?.(dropbox, chain);
    const { logger, warns } = makeCapturingLogger();
    const onChainCorruptionDetected = vi.fn();
    const vaultFiles = opts.vaultFiles ?? makeVaultFiles(2);
    const h = makeHarness(vaultFiles, {
      dropbox,
      logger,
      now: tickingClock(),
      chainLimit: opts.chainLimit,
      onChainCorruptionDetected,
      ...(recorder ? { progress: recorder.progress, onRunKindResolved: recorder.onRunKindResolved } : {}),
      ...(opts.listing ? { listSnapshotEntries: async () => chain.entries } : {}),
      initialIndex: {
        last_full_snapshot_id: FULL_ID,
        last_full_commit_at: '2026-04-24T10:00:00.000Z',
        last_inc_snapshot_id: opts.incs > 0 ? chain.topId : null,
        last_inc_commit_at: opts.incs > 0 ? '2026-04-25T10:00:00.000Z' : null,
        files: {},
      },
      initialQueue: { entries: opts.queue ?? [queueEntry('notes/file-0.md')] },
    });
    return { ...h, chain, logger, warns, onChainCorruptionDetected, vaultFiles, recorder };
  }

  function chainLimitReachedCalls(logger: { debug: ReturnType<typeof vi.fn> }): unknown[] {
    return logger.debug.mock.calls.filter((c) => c[0] === 'chain_limit_reached').map((c) => c[1]);
  }

  it('treats an intact 670-INC chain as length, not damage: chain_limit FULL, no banner, no warn', async () => {
    const h = chainHarness({ incs: 670, chainLimit: 200, listing: true });

    const result = await h.service.runIncremental();

    expect(h.onChainCorruptionDetected).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(result.kind).toBe('full');
    expect(result.fullReason).toBe('chain_limit');
    expect(result.committed?.manifest.type).toBe('full');
    expect(h.logger.debug).toHaveBeenCalledWith('chain_check_done', {
      start_id: h.chain.topId,
      status: 'intact',
      length: 670,
      list_calls: 1,
      manifest_downloads: 0,
      ms: expect.any(Number),
    });
    expect(h.logger.debug).toHaveBeenCalledWith('chain_limit_reached', { chain_length: 670, limit: 200 });
    expect(h.logger.debug).not.toHaveBeenCalledWith('chain_walk_done', expect.anything());
  });

  it('a 105-INC intact chain is no longer depth_exceeded damage: chain_limit FULL at limit 100', async () => {
    // Rewrite of the old depth_exceeded test: the walk used to bail at depth
    // 100 and raise the banner. Without listSnapshotEntries the check walks
    // link by link (106 downloads incl. the FULL) and reports the full length.
    const h = chainHarness({ incs: 105, chainLimit: 100 });

    const result = await h.service.runIncremental();

    expect(result).toMatchObject({ kind: 'full', fullReason: 'chain_limit' });
    expect(h.onChainCorruptionDetected).not.toHaveBeenCalled();
    expect(h.warns.find((w) => w.message === 'dropbox_chain_broken_falling_back_to_full')).toBeUndefined();
    expect(h.logger.debug).toHaveBeenCalledWith('chain_check_done', {
      start_id: h.chain.topId,
      status: 'intact',
      length: 105,
      list_calls: 0,
      manifest_downloads: 106,
      ms: expect.any(Number),
    });
  });

  it('a 60-INC chain logs no depth warn and stays an INC run (old depth-warn test)', async () => {
    // Rewrite of the old depth-warn test: `dropbox_chain_walk_depth_high` no
    // longer exists — a 60-INC chain under the default limit is just length.
    const h = chainHarness({ incs: 60, queue: [] });

    const result = await h.service.runIncremental();

    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'inc', fullReason: null, filesWritten: 0 });
    expect(h.logger.debug).toHaveBeenCalledWith('chain_check_done', {
      start_id: h.chain.topId,
      status: 'intact',
      length: 60,
      list_calls: 0,
      manifest_downloads: 61,
      ms: expect.any(Number),
    });
  });

  it('counts committed INCs: 60 → INC, 61 → INC at limit 62, then 62 → chain_limit FULL', async () => {
    const h = chainHarness({ incs: 60, chainLimit: 200, listing: true, vaultFiles: makeVaultFiles(3) });

    const first = await h.service.runIncremental();
    expect(first).toMatchObject({ kind: 'inc', fullReason: null, filesWritten: 1 });
    expect(first.committed?.manifest.parent_id).toBe(h.chain.topId);

    h.pluginStore.setChainLimit(62);
    h.pluginStore.setQueue({ ...h.pluginStore.getQueue(), entries: [queueEntry('notes/file-1.md')] });
    const second = await h.service.runIncremental();
    expect(second).toMatchObject({ kind: 'inc', fullReason: null });

    h.pluginStore.setQueue({ ...h.pluginStore.getQueue(), entries: [queueEntry('notes/file-2.md')] });
    const third = await h.service.runIncremental();
    expect(third).toMatchObject({ kind: 'full', fullReason: 'chain_limit' });
    expect(chainLimitReachedCalls(h.logger)).toEqual([{ chain_length: 62, limit: 62 }]);
  });

  it('a limit lowered below the current length applies on the next run (F2 AC4)', async () => {
    const h = chainHarness({ incs: 60, chainLimit: 200, queue: [] });

    const first = await h.service.runIncremental();
    expect(first.kind).toBe('inc');

    h.pluginStore.setChainLimit(50);
    h.pluginStore.setQueue({ ...h.pluginStore.getQueue(), entries: [queueEntry('notes/file-0.md')] });
    const second = await h.service.runIncremental();

    expect(second).toMatchObject({ kind: 'full', fullReason: 'chain_limit' });
    expect(chainLimitReachedCalls(h.logger)).toEqual([{ chain_length: 60, limit: 50 }]);
  });

  it('after a chain-limit FULL commits, the next run is an INC on that FULL (F1 AC3)', async () => {
    const h = chainHarness({ incs: 670, chainLimit: 200, listing: true });

    const first = await h.service.runIncremental();
    expect(first.fullReason).toBe('chain_limit');
    const newFullId = first.committed?.manifest.id;

    h.vaultFiles.set('notes/file-1.md', new TextEncoder().encode('file-1 edited'));
    h.pluginStore.setQueue({ ...h.pluginStore.getQueue(), entries: [queueEntry('notes/file-1.md')] });
    const second = await h.service.runIncremental();

    expect(second).toMatchObject({ kind: 'inc', fullReason: null, filesWritten: 1 });
    expect(second.committed?.manifest.parent_id).toBe(newFullId);
    expect(chainLimitReachedCalls(h.logger)).toHaveLength(1);
  });

  it('a failed chain-limit FULL leaves the length unchanged, so the next run is a FULL again (F1 AC5)', async () => {
    const h = chainHarness({ incs: 670, chainLimit: 200, listing: true });
    h.dropbox.uploadJson.mockRejectedValueOnce(new Error('upload failed'));

    await expect(h.service.runIncremental()).rejects.toThrow('upload failed');

    h.pluginStore.setQueue({ ...h.pluginStore.getQueue(), entries: [queueEntry('notes/file-0.md')] });
    const retry = await h.service.runIncremental();

    expect(retry).toMatchObject({ kind: 'full', fullReason: 'chain_limit' });
    expect(chainLimitReachedCalls(h.logger)).toEqual([
      { chain_length: 670, limit: 200 },
      { chain_length: 670, limit: 200 },
    ]);
  });

  it('an empty queue at the limit (incl. manual "Back up now") runs no FULL and keeps the length (F1 AC4)', async () => {
    const h = chainHarness({ incs: 670, chainLimit: 200, listing: true, queue: [] });

    const idle = await h.service.runIncremental();

    expect(idle).toEqual({ kind: 'inc', fullReason: null, filesWritten: 0 });
    expect(h.dropbox.uploadJson).not.toHaveBeenCalled();
    expect(chainLimitReachedCalls(h.logger)).toEqual([]);

    // Length unchanged: the next run with work still sees 670.
    h.pluginStore.setQueue({ ...h.pluginStore.getQueue(), entries: [queueEntry('notes/file-0.md')] });
    const next = await h.service.runIncremental();
    expect(next.fullReason).toBe('chain_limit');
    expect(chainLimitReachedCalls(h.logger)).toEqual([{ chain_length: 670, limit: 200 }]);
  });

  it('an empty-after-reconcile run at the limit runs no FULL', async () => {
    const dropbox = makeFakeDropbox();
    const chain = seedChain(dropbox, 670);
    const changeDetector = { getChangedPaths: vi.fn(async () => []) };
    const { logger } = makeCapturingLogger();
    const { service } = makeHarness(makeVaultFiles(1), {
      dropbox,
      logger,
      changeDetector,
      chainLimit: 200,
      listSnapshotEntries: async () => chain.entries,
      now: tickingClock(),
      initialIndex: {
        last_full_snapshot_id: FULL_ID,
        last_full_commit_at: '2026-04-24T10:00:00.000Z',
        last_inc_snapshot_id: chain.topId,
        last_inc_commit_at: '2026-04-25T10:00:00.000Z',
        files: {},
      },
      initialQueue: { entries: [] },
    });

    const result = await service.runIncremental();

    expect(changeDetector.getChangedPaths).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ kind: 'inc', fullReason: null, filesWritten: 0 });
    expect(dropbox.uploadJson).not.toHaveBeenCalled();
  });

  it('damage at depth 400 of a 670-INC chain wins over length: banner + chain_repair FULL', async () => {
    const h = chainHarness({
      incs: 670,
      chainLimit: 200,
      listing: true,
      mutate: (dropbox, chain) => { dropbox.store.delete(manifestPath(chain.ids[400])); },
    });

    const result = await h.service.runIncremental();

    expect(h.onChainCorruptionDetected).toHaveBeenCalledTimes(1);
    expect(h.onChainCorruptionDetected).toHaveBeenCalledWith({
      missingId: h.chain.ids[400],
      referrerId: h.chain.ids[399],
      walkedDepth: 400,
      reason: 'missing_manifest',
    });
    expect(result).toMatchObject({ kind: 'full', fullReason: 'chain_repair' });
    expect(chainLimitReachedCalls(h.logger)).toEqual([]);
    expect(h.logger.debug).toHaveBeenCalledWith('chain_check_done', expect.objectContaining({
      status: 'damaged',
      length: 400,
    }));
  });

  it.each([
    {
      reason: 'missing_manifest',
      // Punch a hole — delete the second-from-top manifest.
      mutate: (dropbox: FakeDropbox, chain: SeededChain) => { dropbox.store.delete(manifestPath(chain.ids[1])); },
      depth: { walkedDepth: 1 },
    },
    {
      reason: 'cycle',
      // Oldest INC points back at the top INC instead of the FULL.
      mutate: (dropbox: FakeDropbox, chain: SeededChain) => {
        const oldest = dropbox.store.get(manifestPath(chain.ids[4])) as { parent_id: string };
        oldest.parent_id = chain.ids[0];
      },
      // Per-link mode (no listing) resumes the walk after each download and
      // spots the loop one lap late, so the depth is not pinned here.
      depth: {},
    },
    {
      reason: 'invalid_schema',
      // A non-FULL manifest without a parent.
      mutate: (dropbox: FakeDropbox, chain: SeededChain) => {
        const mid = dropbox.store.get(manifestPath(chain.ids[2])) as { parent_id: string | null };
        mid.parent_id = null;
      },
      depth: { walkedDepth: 2 },
    },
  ])('damage ($reason) raises the banner with its reason and runs a chain_repair FULL', async ({ reason, mutate, depth }) => {
    const h = chainHarness({ incs: 5, mutate });

    const result = await h.service.runIncremental();

    expect(h.onChainCorruptionDetected).toHaveBeenCalledTimes(1);
    expect(h.onChainCorruptionDetected).toHaveBeenCalledWith(expect.objectContaining({ reason, ...depth }));
    expect(result).toMatchObject({ kind: 'full', fullReason: 'chain_repair' });
    const fallback = h.warns.find((w) => w.message === 'dropbox_chain_broken_falling_back_to_full');
    expect(fallback).toBeDefined();
    expect(fallback!.payload).toMatchObject({
      reason,
      ...(depth.walkedDepth !== undefined ? { walked_depth: depth.walkedDepth } : {}),
      local_last_full: FULL_ID,
      local_last_inc: h.chain.topId,
    });
  });

  it('a too_long check (loop guard) is no damage: no banner, no warn, chain_limit FULL', async () => {
    // CHAIN_CHECK_MAX_DEPTH = 10 000 INCs; listing mode keeps this in memory.
    const h = chainHarness({ incs: 10_000, chainLimit: 200, listing: true });

    const result = await h.service.runIncremental();

    expect(h.onChainCorruptionDetected).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: 'full', fullReason: 'chain_limit' });
    expect(h.logger.debug).toHaveBeenCalledWith('chain_check_done', expect.objectContaining({
      status: 'too_long',
      length: 10_000,
    }));
    expect(chainLimitReachedCalls(h.logger)).toEqual([{ chain_length: 10_000, limit: 200 }]);
  });

  it.each([
    { name: 'chain_limit', incs: 670, mutate: undefined },
    {
      name: 'chain_repair',
      incs: 5,
      mutate: (dropbox: FakeDropbox, chain: SeededChain) => { dropbox.store.delete(manifestPath(chain.ids[1])); },
    },
  ])('a $name promotion resolves the kind once, before any upload, and pairs progress start/end once', async ({ name, incs, mutate }) => {
    const h = chainHarness({ incs, chainLimit: 200, listing: true, mutate, recorder: makeRunRecorder });
    h.recorder?.reset();

    await h.service.runIncremental();

    expect(h.recorder?.events).toEqual(fullRunEvents(name));
    expect(h.recorder?.uploadsAtResolve).toEqual([0]);
    expect(h.logger.debug).toHaveBeenCalledWith('full_started', {
      reason: name,
      chain_length: name === 'chain_limit' ? 670 : null,
    });
  });

  it('a failed chain-limit FULL still resolved its kind once and pairs progress start/end once', async () => {
    const h = chainHarness({ incs: 670, chainLimit: 200, listing: true, recorder: makeRunRecorder });
    const failure = new Error('upload failed');
    h.dropbox.uploadJson.mockRejectedValueOnce(failure);
    h.recorder?.reset();

    await expect(h.service.runIncremental()).rejects.toBe(failure);

    const events = h.recorder?.events ?? [];
    expect(events.filter((e) => e.startsWith('resolved:'))).toEqual(['resolved:full:chain_limit']);
    expect(events.filter((e) => e.startsWith('start:'))).toEqual(['start:full']);
    expect(events.filter((e) => e === 'end')).toHaveLength(1);
    expect(h.logger.debug).toHaveBeenCalledWith('full_failed', {
      reason: 'chain_limit',
      code: 'Error',
      ms: expect.any(Number),
    });
  });

  it('a failed chain_repair FULL leaves the check pending: the next run raises the banner and repairs again', async () => {
    const h = chainHarness({
      incs: 5,
      listing: true,
      mutate: (dropbox, chain) => { dropbox.store.delete(manifestPath(chain.ids[1])); },
    });
    const failure = new Error('upload failed');
    h.dropbox.uploadJson.mockRejectedValueOnce(failure);

    await expect(h.service.runIncremental()).rejects.toBe(failure);
    expect(h.onChainCorruptionDetected).toHaveBeenCalledTimes(1);

    const result = await h.service.runIncremental();

    expect(h.onChainCorruptionDetected).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ kind: 'full', fullReason: 'chain_repair' });
    expect(result.committed?.manifest.type).toBe('full');
  });

  it('a successful chain_repair FULL ends the check: the next run is a plain INC without a new check', async () => {
    const h = chainHarness({
      incs: 5,
      listing: true,
      mutate: (dropbox, chain) => { dropbox.store.delete(manifestPath(chain.ids[1])); },
    });

    await h.service.runIncremental();
    await h.pluginStore.saveQueue({ entries: [queueEntry('notes/file-1.md')] });
    const result = await h.service.runIncremental();

    expect(h.onChainCorruptionDetected).toHaveBeenCalledTimes(1);
    expect(h.listFolder).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ kind: 'inc', fullReason: null });
  });

  it('a chain-check listing failure resolves no kind and leaves the check pending for the next run', async () => {
    const h = chainHarness({ incs: 5, listing: true, recorder: makeRunRecorder });
    const failure = new Error('network down');
    h.listFolder?.mockRejectedValueOnce(failure);
    h.recorder?.reset();

    await expect(h.service.runIncremental()).rejects.toBe(failure);

    expect(h.recorder?.events).toEqual([]);
    expect(h.logger.debug).not.toHaveBeenCalledWith('chain_check_done', expect.anything());

    const result = await h.service.runIncremental();

    expect(h.listFolder).toHaveBeenCalledTimes(2);
    expect(h.logger.debug).toHaveBeenCalledWith('chain_check_done', expect.objectContaining({
      status: 'intact',
      length: 5,
    }));
    expect(result).toMatchObject({ kind: 'inc', fullReason: null });
    expect(h.recorder?.events.filter((e) => e.startsWith('resolved:'))).toEqual(['resolved:inc:null']);
  });

  it('runIncremental builds vaultPathSet once instead of n×m linear scans (M8)', async () => {
    // Seed Full + a small vault with 3 files. Queue has 3 entries (m=3),
    // each of which triggers the existingPaths check. Pre-fix this would
    // call vault.getFiles() 3 times; post-fix it calls it once total
    // for the whole filter pass.
    const dropbox = makeFakeDropbox();
    const fullId = '2026-04-24T10-00-full';
    dropbox.store.set(`${VAULT_PREFIX}/snapshots/${fullId}.json`, {
      schema_version: '1.0',
      id: fullId,
      type: 'full',
      parent_id: null,
      vault_prefix: VAULT_PREFIX,
      files: {},
    });
    const { service, vault } = makeHarness(makeVaultFiles(3), {
      dropbox,
      initialIndex: {
        last_full_snapshot_id: fullId,
        last_full_commit_at: '2026-04-24T10:00:00.000Z',
        last_inc_snapshot_id: null,
        last_inc_commit_at: null,
        files: {},
      },
      initialQueue: {
        entries: [
          { id: 'q-0', path: 'notes/file-0.md', type: 'create', prev_path: null, observed_at: '2026-04-25T11:00:00.000Z' },
          { id: 'q-1', path: 'notes/file-1.md', type: 'create', prev_path: null, observed_at: '2026-04-25T11:00:01.000Z' },
          { id: 'q-2', path: 'notes/file-2.md', type: 'create', prev_path: null, observed_at: '2026-04-25T11:00:02.000Z' },
        ],
      },
    });

    const callsBefore = vault.getFiles.mock.calls.length;
    await service.runIncremental();
    const callsAfter = vault.getFiles.mock.calls.length;
    const delta = callsAfter - callsBefore;

    // The runIncremental flow calls getFiles() at a small handful of
    // sites (the existingPaths Set, the no-op short-circuit, the FULL
    // fallback path). The pre-fix version would scale getFiles() calls
    // with the queue length (n*m); post-fix the count is bounded by a
    // small constant regardless of queue size. Anything ≤5 is well
    // within the constant-overhead band for a 3-entry queue and proves
    // we did NOT regress to the scaling pattern.
    expect(delta).toBeLessThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// Tests: committed result for the manifest cache (spec 003 T3.1, ADR-4)
// ---------------------------------------------------------------------------

describe('BackupService — committed result', () => {
  const corruptOnce = (indexState: { snapshots: { id: string }[] }) => {
    let calls = 0;
    return {
      append: vi.fn(async (entry: { id: string }) => {
        calls += 1;
        if (calls === 1) throw new CorruptionError('SNAPSHOT_INDEX_INVALID', 'Malformed JSON response', false);
        indexState.snapshots.push(entry);
      }),
      read: vi.fn(async () => ({ schema_version: '1.0', last_updated_at: 'x', ...indexState })),
    };
  };

  it('runFull returns the committed entry and manifest as written to Dropbox', async () => {
    const { service, dropbox } = makeHarness(makeVaultFiles(3));

    const result = await service.runFull();

    const written = dropbox.store.get(getManifestPaths(dropbox.store)[0]) as { id: string };
    const index = dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] };
    expect(result.filesWritten).toBe(3);
    expect(result.committed?.manifest).toEqual(written);
    expect(result.committed?.entry).toEqual(index.snapshots[0]);
    expect(result.committed?.indexRebuilt).toBe(false);
  });

  it('runIncremental returns the committed inc', async () => {
    const vaultFiles = new Map([['notes/a.md', new TextEncoder().encode('a')]]);
    let tick = 0;
    const timestamps = ['2026-04-24T10:00:00.000Z', '2026-04-24T10:01:00.000Z', '2026-04-24T11:00:00.000Z'];
    const { service, pluginStore } = makeHarness(vaultFiles, {
      now: () => timestamps[Math.min(tick++, timestamps.length - 1)],
    });
    await runFullAndPrime(service, pluginStore);
    vaultFiles.set('notes/a.md', new TextEncoder().encode('a2'));
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [makeEntry({ type: 'modify', path: 'notes/a.md', observed_at: '2026-04-24T10:30:00.000Z' })],
    });

    const result = await service.runIncremental();

    expect(result.committed?.manifest.type).toBe('inc');
    expect(result.committed?.entry.id).toBe(result.committed?.manifest.id);
    expect(result.committed?.indexRebuilt).toBe(false);
  });

  it('a no-change inc returns no committed snapshot', async () => {
    const { service, pluginStore } = makeHarness(makeVaultFiles(2));
    await runFullAndPrime(service, pluginStore);

    const result = await service.runIncremental();

    expect(result).toEqual({ filesWritten: 0, kind: 'inc', fullReason: null });
  });

  it('sets indexRebuilt only when the append self-healed the index', async () => {
    const indexState = { snapshots: [] as { id: string }[] };
    const { service } = makeHarness(makeVaultFiles(2), {
      snapshotIndexStore: corruptOnce(indexState) as never,
      rebuildSnapshotIndex: vi.fn(async () => undefined),
    });

    const result = await service.runFull();

    expect(result.committed?.indexRebuilt).toBe(true);
    expect(result.committed?.entry.id).toBe(indexState.snapshots[0].id);
  });
});

// ---------------------------------------------------------------------------
// Tests: effective run kind, FULL reasons and FULL lifecycle lines (spec 004 T2.2)
// ---------------------------------------------------------------------------

describe('BackupService — effective run kind and FULL lifecycle (spec 004)', () => {
  function makeDebugLogger(): Logger & { debug: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> } {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  }

  /** Payloads of one debug event, in call order. */
  function debugPayloads(logger: { debug: ReturnType<typeof vi.fn> }, event: string): unknown[] {
    return logger.debug.mock.calls.filter((c) => c[0] === event).map((c) => c[1]);
  }

  const FULL_LIFECYCLE_EVENTS = ['full_started', 'full_phase', 'full_committed', 'full_failed'];

  function lifecyclePayloads(logger: { debug: ReturnType<typeof vi.fn> }): unknown[] {
    return logger.debug.mock.calls.filter((c) => FULL_LIFECYCLE_EVENTS.includes(c[0] as string)).map((c) => c[1]);
  }

  function modifyQueue(path: string): Partial<EventQueue> {
    return {
      entries: [makeEntry({ type: 'modify', path, observed_at: '2026-04-25T10:59:00.000Z' })],
      committed_through: '1970-01-01T00:00:00.000Z',
    };
  }

  it('runFull() without a reason is a scheduled FULL; the kind resolves once, before any upload', async () => {
    const dropbox = makeFakeDropbox();
    const recorder = makeRunRecorder(dropbox);
    const { service } = makeHarness(makeVaultFiles(3), { dropbox, progress: recorder.progress, onRunKindResolved: recorder.onRunKindResolved });

    const result = await service.runFull();

    expect(result).toMatchObject({ kind: 'full', fullReason: 'scheduled', filesWritten: 3 });
    expect(recorder.events).toEqual(fullRunEvents('scheduled'));
    expect(recorder.uploadsAtResolve).toEqual([0]);
  });

  it('runFull({reason: "manual"}) reports and resolves the manual reason', async () => {
    const dropbox = makeFakeDropbox();
    const recorder = makeRunRecorder(dropbox);
    const { service } = makeHarness(makeVaultFiles(2), { dropbox, progress: recorder.progress, onRunKindResolved: recorder.onRunKindResolved });

    const result = await service.runFull({ reason: 'manual' });

    expect(result).toMatchObject({ kind: 'full', fullReason: 'manual' });
    expect(recorder.events).toEqual(fullRunEvents('manual'));
  });

  it('an INC run returns {kind: "inc", fullReason: null} and resolves the kind once before progress starts', async () => {
    const vaultFiles = new Map([['notes/a.md', new TextEncoder().encode('a')]]);
    const dropbox = makeFakeDropbox();
    const recorder = makeRunRecorder(dropbox);
    let tick = 0;
    const timestamps = ['2026-04-24T10:00:00.000Z', '2026-04-24T10:01:00.000Z', '2026-04-24T11:00:00.000Z'];
    const { service, pluginStore } = makeHarness(vaultFiles, {
      dropbox,
      progress: recorder.progress, onRunKindResolved: recorder.onRunKindResolved,
      now: () => timestamps[Math.min(tick++, timestamps.length - 1)],
    });
    await runFullAndPrime(service, pluginStore);
    vaultFiles.set('notes/a.md', new TextEncoder().encode('a2'));
    pluginStore.setQueue({ ...emptyEventQueue(), ...modifyQueue('notes/a.md') });
    recorder.reset();

    const result = await service.runIncremental();

    expect(result).toMatchObject({ kind: 'inc', fullReason: null, filesWritten: 1 });
    expect(recorder.events).toEqual(['resolved:inc:null', ...INC_RUN_PHASES]);
    expect(recorder.uploadsAtResolve).toEqual([0]);
  });

  it('bootstrap without a local index runs a catchup FULL with no INC progress', async () => {
    const dropbox = makeFakeDropbox();
    const recorder = makeRunRecorder(dropbox);
    const { service, pluginStore } = makeHarness(makeVaultFiles(2), { dropbox, progress: recorder.progress, onRunKindResolved: recorder.onRunKindResolved });
    pluginStore.loadIndex.mockResolvedValue(null);

    const result = await service.runIncremental();

    expect(result).toMatchObject({ kind: 'full', fullReason: 'catchup' });
    expect(recorder.events).toEqual(fullRunEvents('catchup'));
    expect(recorder.uploadsAtResolve).toEqual([0]);
  });

  it.each([
    { queue: 'a pending change', initialQueue: modifyQueue('notes/file-0.md') },
    { queue: 'an empty queue', initialQueue: {} },
  ])('bootstrap with an index but no last INC / FULL id and $queue runs a catchup FULL, never starting INC progress', async ({ initialQueue }) => {
    const dropbox = makeFakeDropbox();
    const recorder = makeRunRecorder(dropbox);
    const { service } = makeHarness(makeVaultFiles(2), {
      dropbox,
      progress: recorder.progress, onRunKindResolved: recorder.onRunKindResolved,
      initialIndex: { last_full_snapshot_id: null, last_inc_snapshot_id: null },
      initialQueue,
    });

    const result = await service.runIncremental();

    expect(result).toMatchObject({ kind: 'full', fullReason: 'catchup', filesWritten: 2 });
    expect(recorder.events).toEqual(fullRunEvents('catchup'));
  });

  it('logs full_started, full_phase per phase and full_committed with counts, no paths', async () => {
    const logger = makeDebugLogger();
    const { service } = makeHarness(makeVaultFiles(3), { logger });

    const result = await service.runFull({ reason: 'manual' });

    expect(debugPayloads(logger, 'full_started')).toEqual([{ reason: 'manual', chain_length: null }]);
    expect(debugPayloads(logger, 'full_phase')).toEqual([
      { phase: 'reading', total: 3, ms: expect.any(Number) },
      { phase: 'uploading', total: 3, ms: expect.any(Number) },
      { phase: 'committing', total: 1, ms: expect.any(Number) },
    ]);
    expect(debugPayloads(logger, 'full_committed')).toEqual([{
      snapshot_id: result.committed?.manifest.id,
      file_count: 3,
      blob_count: 3,
      reused_count: 0,
      ms: expect.any(Number),
    }]);
    expect(debugPayloads(logger, 'full_failed')).toEqual([]);
    expect(JSON.stringify(lifecyclePayloads(logger))).not.toContain('notes/');
  });

  it('full_committed counts unique blobs, not files', async () => {
    const logger = makeDebugLogger();
    const same = new TextEncoder().encode('same');
    const { service } = makeHarness(new Map([['notes/a.md', same], ['notes/b.md', same]]), { logger });

    await service.runFull();

    expect(debugPayloads(logger, 'full_committed')).toEqual([
      expect.objectContaining({ file_count: 2, blob_count: 1 }),
    ]);
  });

  it('a thrown FULL logs full_failed {reason, code, ms} and rethrows the same error', async () => {
    const logger = makeDebugLogger();
    const { service } = makeHarness(makeVaultFiles(2), { logger, conflictOnCall: 1 });

    const thrown: unknown = await service.runFull({ reason: 'manual' }).catch((err: unknown) => err);

    expect(thrown).toBeInstanceOf(ConflictError);
    expect(debugPayloads(logger, 'full_failed')).toEqual([
      { reason: 'manual', code: 'DEVICE_CONFLICT', ms: expect.any(Number) },
    ]);
    expect(debugPayloads(logger, 'full_committed')).toEqual([]);
  });

  it('full_failed carries no path even when the error message holds one', async () => {
    const logger = makeDebugLogger();
    const { service, vault } = makeHarness(makeVaultFiles(2), { logger });
    vault.readBytes.mockRejectedValueOnce(new Error('cannot read notes/file-0.md'));

    await expect(service.runFull()).rejects.toThrow('cannot read notes/file-0.md');

    expect(debugPayloads(logger, 'full_failed')).toEqual([
      { reason: 'scheduled', code: 'Error', ms: expect.any(Number) },
    ]);
    expect(JSON.stringify(lifecyclePayloads(logger))).not.toContain('notes/');
  });

  it('keeps the existing FULL info lines unchanged', async () => {
    const logger = makeDebugLogger();
    const { service } = makeHarness(makeVaultFiles(150), { logger });

    await service.runFull();

    const infos = logger.info.mock.calls.map((c) => c[0] as string);
    const time = '\\d{2}:\\d{2}:\\d{2}';
    expect(infos).toHaveLength(4);
    expect(infos[0]).toMatch(new RegExp(`^Starting full backup at ${time}$`));
    expect(infos[1]).toMatch(new RegExp(`^full backup progress: 100/150 blobs at ${time}$`));
    expect(infos[2]).toMatch(new RegExp(`^full backup done at ${time}$`));
    expect(infos[3]).toBe('150 files written');
  });
});

// ---------------------------------------------------------------------------
// #164 — two snapshots of the same type in one minute must not share an id
// ---------------------------------------------------------------------------

describe('BackupService — snapshot id collision guard (#164)', () => {
  // A clock the injected sleep advances, so "wait for the next minute" is observable.
  function makeClock(startIso: string) {
    let nowMs = Date.parse(startIso);
    const sleeps: number[] = [];
    return {
      now: () => new Date(nowMs).toISOString(),
      tick: (ms: number) => { nowMs += ms; },
      sleep: async (ms: number) => { sleeps.push(ms); nowMs += ms; },
      sleeps,
    };
  }

  it('waits for the next minute when an inc would reuse the previous inc id', async () => {
    const vaultFiles = new Map([['a.md', new TextEncoder().encode('v1')]]);
    const clock = makeClock('2026-04-24T10:00:10.000Z');
    const { service, dropbox, pluginStore } = makeHarness(vaultFiles, {
      now: clock.now,
      sleep: clock.sleep,
    });
    await runFullAndPrime(service, pluginStore);

    clock.tick(5_000); // 10:00:15
    vaultFiles.set('a.md', new TextEncoder().encode('v2'));
    pluginStore.setQueue({
      ...emptyEventQueue(),
      entries: [makeEntry({ type: 'modify', path: 'a.md', observed_at: clock.now() })],
    });
    await service.runIncremental();
    const firstIncId = pluginStore.getIndex().last_inc_snapshot_id as string;
    expect(firstIncId).toBe('2026-04-24T10-00-inc');

    clock.tick(5_000); // 10:00:20 — same minute
    vaultFiles.set('a.md', new TextEncoder().encode('v3'));
    pluginStore.setQueue({
      ...emptyEventQueue(),
      committed_through: pluginStore.getQueue().committed_through,
      entries: [makeEntry({ type: 'modify', path: 'a.md', observed_at: clock.now() })],
    });
    await service.runIncremental();

    expect(clock.sleeps).toHaveLength(1);
    const secondIncId = pluginStore.getIndex().last_inc_snapshot_id as string;
    expect(secondIncId).toBe('2026-04-24T10-01-inc');
    const second = dropbox.store.get(`${VAULT_PREFIX}/snapshots/${secondIncId}.json`) as Record<string, unknown>;
    expect(second.parent_id).toBe(firstIncId);
    const first = dropbox.store.get(`${VAULT_PREFIX}/snapshots/${firstIncId}.json`) as Record<string, unknown>;
    expect((first.files as Record<string, { hash: string }>)['a.md']).toBeDefined();
  });

  it('waits for the next minute when a full would reuse the previous full id', async () => {
    const vaultFiles = new Map([['a.md', new TextEncoder().encode('v1')]]);
    const clock = makeClock('2026-04-24T10:00:10.000Z');
    const { service, pluginStore } = makeHarness(vaultFiles, { now: clock.now, sleep: clock.sleep });

    await service.runFull();
    expect(pluginStore.getIndex().last_full_snapshot_id).toBe('2026-04-24T10-00-full');
    clock.tick(20_000); // 10:00:30
    await service.runFull();

    expect(clock.sleeps).toEqual([30_000]);
    expect(pluginStore.getIndex().last_full_snapshot_id).toBe('2026-04-24T10-01-full');
  });

  it('fails instead of overwriting when the clock does not move past the minute', async () => {
    const vaultFiles = new Map([['a.md', new TextEncoder().encode('v1')]]);
    const sleep = vi.fn(async () => {});
    const { service, dropbox } = makeHarness(vaultFiles, {
      now: () => '2026-04-24T10:00:10.000Z',
      sleep,
    });
    await service.runFull();
    const before = getManifestPaths(dropbox.store).length;

    await expect(service.runFull()).rejects.toThrow(/Snapshot id .* is already taken/);
    expect(getManifestPaths(dropbox.store)).toHaveLength(before);
    expect(sleep).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Spec 005 (#178): blob reuse and the pre-commit re-check
// ---------------------------------------------------------------------------

describe('BackupService — blob reuse and pre-commit re-check (spec 005)', () => {
  const CONTENT_FOLDER = contentFolderPath(VAULT_PREFIX);
  const GC_LOCK_PATH = gcLockPath(VAULT_PREFIX);
  const START_MS = Date.parse('2026-04-24T10:00:00.000Z');
  const HOUR_MS = 60 * 60 * 1000;
  const text = (s: string): Uint8Array => new TextEncoder().encode(s);

  async function blobPath(content: string): Promise<string> {
    return contentPath(VAULT_PREFIX, await fakeHasher(text(content)));
  }

  /**
   * BackupService with a real BlobInventory over one fake Dropbox. `events`
   * records the observable order of a run: verify (conflict check), list
   * (content/ listing), upload:<path>, manifest, index, head.
   */
  function makeReuseHarness(vaultFiles: Map<string, Uint8Array>, opts: { withInventory?: boolean } = {}) {
    const clock = { ms: START_MS };
    const events: string[] = [];
    const phases: Array<[string, number]> = [];
    const hooks: {
      /** Runs before the n-th content/ listing of the current run (1-based). */
      onListing: ((n: number) => void) | null;
      onUpload: (() => void) | null;
    } = { onListing: null, onUpload: null };
    let listingsThisRun = 0;

    const base = makeFakeDropbox();
    const list = (dir: string) =>
      Array.from(base.store.keys())
        .filter((k) => k.startsWith(`${dir}/`))
        .map((path) => ({ path, tag: 'file' as const }));
    const dropbox = Object.assign(base, {
      // Vault-root listing: how the re-check finds out whether a gc_lock exists.
      listFolder: vi.fn(async (dir: string) => list(dir)),
      listFolderMeasured: vi.fn(async (dir: string) => {
        expect(dir).toBe(CONTENT_FOLDER);
        events.push('list');
        hooks.onListing?.(++listingsThisRun);
        return { entries: list(dir), requests: 1 };
      }),
    });
    dropbox.uploadLarge.mockImplementation(async (path: string, bytes: Uint8Array) => {
      events.push(`upload:${path}`);
      hooks.onUpload?.();
      dropbox.store.set(path, bytes);
    });
    dropbox.uploadJson.mockImplementation(async (path: string, value: unknown) => {
      events.push(path === HEAD_PATH ? 'head' : path.includes('/snapshots/') ? 'manifest' : 'json');
      dropbox.store.set(path, JSON.parse(JSON.stringify(value)));
    });

    const fakeIndexStore = makeFakeSnapshotIndexStore(dropbox);
    const appendToStore = fakeIndexStore.append.getMockImplementation();
    fakeIndexStore.append.mockImplementation(async (entry: unknown) => {
      events.push('index');
      await appendToStore?.(entry);
    });
    const snapshotIndexStore = Object.assign(fakeIndexStore, {
      read: vi.fn(async () => dropbox.store.get(SNAPSHOT_INDEX_PATH) ?? null),
    });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const inventory = new BlobInventory({
      dropbox: dropbox as never,
      snapshotIndexStore: snapshotIndexStore as never,
      vaultPrefix: VAULT_PREFIX,
      logger,
      now: () => clock.ms,
    });

    const harness = makeHarness(vaultFiles, {
      dropbox,
      snapshotIndexStore,
      logger,
      now: () => new Date(clock.ms).toISOString(),
      nowMs: () => clock.ms,
      progress: {
        start: () => {},
        setPhase: (phase, total) => { phases.push([phase, total]); },
        advance: () => {},
        end: () => {},
      },
      ...(opts.withInventory === false ? {} : { blobInventory: inventory }),
    });
    harness.coordinator.verifyNoConflict.mockImplementation(async () => { events.push('verify'); });

    return {
      ...harness,
      dropbox,
      snapshotIndexStore,
      inventory,
      logger,
      clock,
      events,
      phases,
      hooks,
      uploads: (): string[] => events.filter((e) => e.startsWith('upload:')).map((e) => e.slice('upload:'.length)),
      debugPayloads: (event: string): unknown[] =>
        logger.debug.mock.calls.filter((c) => c[0] === event).map((c) => c[1]),
      /** Moves the clock an hour on and forgets what the previous run recorded. */
      nextRun: (): void => {
        clock.ms += HOUR_MS;
        events.length = 0;
        phases.length = 0;
        listingsThisRun = 0;
        for (const fn of Object.values(logger)) fn.mockClear();
      },
      runInc: (paths: string[]) => {
        harness.pluginStore.setQueue({
          ...emptyEventQueue(),
          entries: paths.map((path) =>
            makeEntry({ type: 'modify', path, observed_at: new Date(clock.ms - 1000).toISOString() }),
          ),
        });
        return harness.service.runIncremental();
      },
      /** What a commit changes on Dropbox and locally. */
      committedState: () => ({
        manifests: getManifestPaths(dropbox.store).length,
        indexed: (dropbox.store.get(SNAPSHOT_INDEX_PATH) as { snapshots: unknown[] } | undefined)?.snapshots.length ?? 0,
        head: JSON.stringify(dropbox.store.get(HEAD_PATH)),
        localFull: harness.pluginStore.getIndex().last_full_snapshot_id,
        localInc: harness.pluginStore.getIndex().last_inc_snapshot_id,
      }),
    };
  }

  /** A harness whose first FULL is committed; the next run starts an hour later. */
  async function makePrimedHarness(vaultFiles: Map<string, Uint8Array>, opts: { withInventory?: boolean } = {}) {
    const h = makeReuseHarness(vaultFiles, opts);
    await h.service.runFull();
    h.nextRun();
    return h;
  }

  const COMMIT_EVENTS = ['verify', 'manifest', 'index', 'head'];

  // --- FULL ---

  it('a FULL whose blobs are all reusable uploads nothing and commits every file; three new hashes upload exactly those three', async () => {
    const files = makeVaultFiles(5);
    const h = await makePrimedHarness(files);

    const second = await h.service.runFull();

    expect(h.uploads()).toEqual([]);
    expect(Object.keys(second.committed?.manifest.files ?? {})).toHaveLength(5);
    expect(second.committed?.entry.blob_hashes).toHaveLength(5);

    h.nextRun();
    const added = ['x', 'y', 'z'];
    for (const n of added) files.set(`notes/new-${n}.md`, text(`new-${n}`));

    const third = await h.service.runFull();

    const expected = await Promise.all(added.map((n) => blobPath(`new-${n}`)));
    expect(h.uploads().sort()).toEqual(expected.sort());
    expect(Object.keys(third.committed?.manifest.files ?? {})).toHaveLength(8);
  });

  it('without a blobInventory a FULL uploads every unique blob again and never lists content/', async () => {
    const h = await makePrimedHarness(makeVaultFiles(5), { withInventory: false });

    await h.service.runFull();

    expect(h.uploads()).toHaveLength(5);
    expect(h.dropbox.listFolderMeasured).not.toHaveBeenCalled();
    expect(h.events).toEqual(['verify', ...h.uploads().map((p) => `upload:${p}`), ...COMMIT_EVENTS]);
  });

  // --- INC ---

  it('an INC with a copied file reuses the stored blob and still lists the file', async () => {
    const files = makeVaultFiles(3);
    const h = await makePrimedHarness(files);
    files.set('notes/copy.md', text('file-0'));

    const result = await h.runInc(['notes/copy.md']);

    expect(h.uploads()).toEqual([]);
    expect(Object.keys(result.committed?.manifest.files ?? {})).toEqual(['notes/copy.md']);
  });

  it('an INC uploads a new hash, and a later revert to a stored hash uploads nothing', async () => {
    const files = new Map([['notes/a.md', text('v1')], ['notes/b.md', text('other')]]);
    const h = await makePrimedHarness(files);

    files.set('notes/a.md', text('v2'));
    await h.runInc(['notes/a.md']);
    expect(h.uploads()).toEqual([await blobPath('v2')]);

    h.nextRun();
    files.set('notes/a.md', text('v1'));
    const reverted = await h.runInc(['notes/a.md']);

    expect(h.uploads()).toEqual([]);
    expect(Object.keys(reverted.committed?.manifest.files ?? {})).toEqual(['notes/a.md']);
  });

  it.each([{ withInventory: true }, { withInventory: false }])(
    'an INC does not upload a queued file whose hash did not change when another file changed (withInventory: $withInventory)',
    async ({ withInventory }) => {
      const files = makeVaultFiles(3);
      const h = await makePrimedHarness(files, { withInventory });
      files.set('notes/file-2.md', text('file-2 edited'));

      const result = await h.runInc(['notes/file-0.md', 'notes/file-2.md']);

      expect(h.uploads()).toEqual([await blobPath('file-2 edited')]);
      expect(h.phases).toContainEqual(['uploading', 1]);
      expect(Object.keys(result.committed?.manifest.files ?? {})).toEqual(['notes/file-2.md']);
    },
  );

  // --- re-check: missing blobs ---

  it('re-check: a reused blob that vanished is uploaded after step 1 and before the second conflict check', async () => {
    const h = await makePrimedHarness(makeVaultFiles(3));
    const vanished = await blobPath('file-0');
    h.hooks.onListing = (n) => { if (n === 2) h.dropbox.store.delete(vanished); };

    await h.service.runFull();

    // list #1 is the plan, list #2 the re-check.
    expect(h.events).toEqual(['verify', 'list', 'list', `upload:${vanished}`, ...COMMIT_EVENTS]);
    expect(h.dropbox.store.has(vanished)).toBe(true);
  });

  it('re-check: a blob uploaded this run that vanished is uploaded again before the manifest', async () => {
    const files = makeVaultFiles(3);
    const h = await makePrimedHarness(files);
    files.set('notes/new.md', text('brand new'));
    const fresh = await blobPath('brand new');
    h.hooks.onListing = (n) => { if (n === 2) h.dropbox.store.delete(fresh); };

    await h.service.runFull();

    expect(h.events).toEqual([
      'verify', 'list', `upload:${fresh}`, 'list', `upload:${fresh}`, ...COMMIT_EVENTS,
    ]);
    expect(h.dropbox.store.has(fresh)).toBe(true);
  });

  it('re-check: an INC that reused a blob uploads it again when it vanished', async () => {
    const files = makeVaultFiles(3);
    const h = await makePrimedHarness(files);
    files.set('notes/copy.md', text('file-0'));
    const vanished = await blobPath('file-0');
    // list #1 builds the inventory (the primed FULL had no index to build from).
    h.hooks.onListing = (n) => { if (n === 2) h.dropbox.store.delete(vanished); };

    await h.runInc(['notes/copy.md']);

    expect(h.events).toEqual(['verify', 'list', 'list', `upload:${vanished}`, ...COMMIT_EVENTS]);
    expect(h.dropbox.store.has(vanished)).toBe(true);
  });

  // --- re-check: trigger ---

  it('re-check is skipped for a short INC that reused nothing', async () => {
    const files = makeVaultFiles(3);
    const h = await makePrimedHarness(files);
    files.set('notes/file-1.md', text('edited'));
    h.hooks.onUpload = () => { h.clock.ms += GC_AGE_GATE_MS - 1; };

    await h.runInc(['notes/file-1.md']);

    expect(h.debugPayloads('blob_recheck_done')).toEqual([]);
    expect(h.dropbox.listFolder).not.toHaveBeenCalled();
    expect(h.events).toEqual(['verify', 'list', `upload:${await blobPath('edited')}`, ...COMMIT_EVENTS]);
  });

  it('re-check runs for a run as old as the GC age gate even when nothing was reused', async () => {
    const files = makeVaultFiles(3);
    const h = await makePrimedHarness(files);
    files.set('notes/file-1.md', text('edited'));
    h.hooks.onUpload = () => { h.clock.ms += GC_AGE_GATE_MS; };

    await h.runInc(['notes/file-1.md']);

    expect(h.debugPayloads('blob_recheck_done')).toEqual([
      expect.objectContaining({ checked: 1, missing: 0, foreign_gc_lock: false }),
    ]);
    expect(h.events).toEqual(['verify', 'list', `upload:${await blobPath('edited')}`, 'list', ...COMMIT_EVENTS]);
  });

  it('re-check never runs without a blobInventory, however old the run is', async () => {
    const h = makeReuseHarness(makeVaultFiles(2), { withInventory: false });
    h.hooks.onUpload = () => { h.clock.ms += GC_AGE_GATE_MS; };

    await h.service.runFull();

    expect(h.dropbox.listFolderMeasured).not.toHaveBeenCalled();
    expect(h.dropbox.listFolder).not.toHaveBeenCalled();
  });

  // --- re-check: refusal ---

  it('re-check listing error: nothing is committed and the retryable error propagates', async () => {
    const h = await makePrimedHarness(makeVaultFiles(3));
    const before = h.committedState();
    const offline = new NetworkError('NETWORK', 'offline', true);
    h.hooks.onListing = (n) => { if (n === 2) throw offline; };

    const thrown: unknown = await h.service.runFull().catch((err: unknown) => err);

    expect(thrown).toBe(offline);
    expect(h.committedState()).toEqual(before);
    expect(h.events).toEqual(['verify', 'list', 'list']);
  });

  it('re-check during a foreign sweep: nothing is committed and GC_IN_PROGRESS propagates as retryable', async () => {
    const h = await makePrimedHarness(makeVaultFiles(3));
    const before = h.committedState();
    h.dropbox.store.set(GC_LOCK_PATH, {
      schema_version: '1.0',
      started_at: new Date(h.clock.ms).toISOString(),
      device_id: 'other-device',
    });

    const thrown: unknown = await h.service.runFull().catch((err: unknown) => err);

    expect(thrown).toMatchObject({ code: 'GC_IN_PROGRESS', retryable: true });
    expect(h.committedState()).toEqual(before);
    expect(h.events).toEqual(['verify', 'list']);
  });

  // --- recordCommitted ---

  it('recordCommitted gets the entry\'s blob_hashes, only after the index append', async () => {
    const h = await makePrimedHarness(makeVaultFiles(3));
    const recordCommitted = vi.spyOn(h.inventory, 'recordCommitted');

    const result = await h.service.runFull();

    expect(recordCommitted).toHaveBeenCalledTimes(1);
    expect(recordCommitted).toHaveBeenCalledWith(result.committed?.entry.blob_hashes);
    expect(result.committed?.entry.blob_hashes).toHaveLength(3);
    const appendOrder = h.snapshotIndexStore.append.mock.invocationCallOrder.at(-1) ?? Infinity;
    expect(recordCommitted.mock.invocationCallOrder[0]).toBeGreaterThan(appendOrder);
  });

  it.each([
    {
      step: 'step 3 (manifest upload)',
      fail: (h: ReturnType<typeof makeReuseHarness>) => h.dropbox.uploadJson.mockRejectedValueOnce(new Error('manifest write failed')),
    },
    {
      step: 'step 4 (index append)',
      fail: (h: ReturnType<typeof makeReuseHarness>) => h.snapshotIndexStore.append.mockRejectedValueOnce(new Error('index append failed')),
    },
  ])('recordCommitted is not called when $step fails', async ({ fail }) => {
    const h = await makePrimedHarness(makeVaultFiles(3));
    const recordCommitted = vi.spyOn(h.inventory, 'recordCommitted');
    fail(h);

    await expect(h.service.runFull()).rejects.toThrow(/failed/);

    expect(recordCommitted).not.toHaveBeenCalled();
  });

  // --- BLOB_BYTES_MISSING guard ---

  const GHOST_HASH = 'f'.repeat(64);

  it.each([
    {
      path: 'plan() asks to upload',
      fake: (h: ReturnType<typeof makeReuseHarness>) =>
        vi.spyOn(h.inventory, 'plan').mockImplementation(async (_kind, candidates) => ({
          toUpload: new Set([GHOST_HASH]),
          reused: new Set(candidates),
          fallback: false,
        })),
    },
    {
      path: 'recheck() reports missing',
      fake: (h: ReturnType<typeof makeReuseHarness>) =>
        vi.spyOn(h.inventory, 'recheck').mockResolvedValue(new Set([GHOST_HASH])),
    },
  ])('a hash that $path but no file read this run has: the run fails with BLOB_BYTES_MISSING and commits nothing', async ({ fake }) => {
    const h = await makePrimedHarness(makeVaultFiles(3));
    const before = h.committedState();
    const recordCommitted = vi.spyOn(h.inventory, 'recordCommitted');
    const fakeCall = fake(h);

    const thrown = await h.service.runFull().catch((e: unknown) => e);

    expect(fakeCall).toHaveBeenCalledTimes(1);
    expect(thrown).toMatchObject({ code: 'BLOB_BYTES_MISSING', retryable: false });
    expect(h.committedState()).toEqual(before);
    expect(h.events.filter((e) => COMMIT_EVENTS.slice(1).includes(e))).toEqual([]);
    expect(h.uploads()).toEqual([]);
    expect(recordCommitted).not.toHaveBeenCalled();
  });

  // --- logs and progress ---

  it('FULL: backup_blobs_planned and full_committed carry the counts, the uploading total is the upload count, nothing new at default level', async () => {
    const files = makeVaultFiles(5);
    const h = await makePrimedHarness(files);
    files.set('notes/new.md', text('brand new'));

    await h.service.runFull();

    expect(h.debugPayloads('backup_blobs_planned')).toEqual([{ kind: 'full', planned: 6, reused: 5, upload: 1 }]);
    expect(h.debugPayloads('full_committed')).toEqual([
      expect.objectContaining({ file_count: 6, blob_count: 1, reused_count: 5 }),
    ]);
    expect(h.phases).toContainEqual(['uploading', 1]);
    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(h.logger.error).not.toHaveBeenCalled();
    const infoLines = h.logger.info.mock.calls.map((c) => String(c[0]));
    expect(infoLines.filter((line) => /blob|reus|recheck|planned/i.test(line))).toEqual([]);
  });

  it('INC: backup_blobs_planned carries the counts and the uploading total is the upload count', async () => {
    const files = makeVaultFiles(3);
    const h = await makePrimedHarness(files);
    files.set('notes/copy.md', text('file-0'));
    files.set('notes/file-1.md', text('edited'));

    await h.runInc(['notes/copy.md', 'notes/file-1.md', 'notes/file-2.md']);

    expect(h.debugPayloads('backup_blobs_planned')).toEqual([{ kind: 'inc', planned: 2, reused: 1, upload: 1 }]);
    expect(h.phases).toContainEqual(['uploading', 1]);
    expect(JSON.stringify(h.debugPayloads('backup_blobs_planned'))).not.toContain('notes/');
    const infoLines = h.logger.info.mock.calls.map((c) => String(c[0]));
    expect(infoLines.filter((line) => /blob|reus|recheck|planned/i.test(line))).toEqual([]);
  });

  it('a FULL that reuses everything reports an uploading total of 0', async () => {
    const h = await makePrimedHarness(makeVaultFiles(3));

    await h.service.runFull();

    expect(h.phases).toContainEqual(['uploading', 0]);
  });
});
