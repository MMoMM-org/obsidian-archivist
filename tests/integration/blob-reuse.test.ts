// blob-reuse.test.ts — full backups reuse content already on Dropbox, end to
// end (spec 005, #178).
//
// Why it exists: phases 1–3 cover BlobInventory, the JobQueue, the pre-commit
// re-check and the abortable GC/retention with unit tests. This file drives
// them together — BackupService, BlobInventory, RetentionService, GCService,
// RepairService and RestoreService on one JobQueue, wired like main.ts —
// against the mock Dropbox (PRD F1–F3, SDD Runtime View "Primary Flow" and
// Quality Requirements).
//
// The mock Dropbox's `beforeOp` hook is the only test seam: it records every
// request, plays "another device" (changes the store mid-run) and holds a
// request to make a job slow. No real timers; Date is faked only where
// retention needs old snapshots.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createArchivistFixture,
  type Fixture,
  type MockDropboxOp,
  type SnapshotIndex,
  type SnapshotManifest,
} from './_harness';
import { sha256hex } from '../../src/infra/Hasher';
import { DEFAULT_SETTINGS } from '../../src/model/Settings';
import type { ChangeType } from '../../src/model/QueueEntry';
import type { BackupRunResult } from '../../src/services/BackupService';
import { JobQueueClosedError } from '../../src/services/JobQueue';
import { runBackupWithCache } from '../../src/services/ManifestCacheWiring';

const DAY_MS = 24 * 60 * 60 * 1000;
const START = '2026-03-02T10:00:00.000Z';

const VAULT = [
  { path: 'notes/a.md', content: 'alpha v1' },
  { path: 'notes/b.md', content: 'beta v1' },
  { path: 'notes/c.md', content: 'gamma v1' },
];

interface Request {
  op: MockDropboxOp;
  path: string;
}

type RequestHook = (op: MockDropboxOp, path: string) => void | Promise<void>;

interface Session extends Fixture {
  /** Every request issued to the mock Dropbox, in order, logged before it takes effect. */
  requests: Request[];
  /** Adds a hook that runs before each request; a returned promise holds the request. */
  onRequest(hook: RequestHook): void;
}

async function startSession(config: Parameters<typeof createArchivistFixture>[0] = {}): Promise<Session> {
  const fix = await createArchivistFixture({ initialFiles: VAULT, ...config, blobReuse: true });
  const requests: Request[] = [];
  const hooks: RequestHook[] = [];
  fix.mockDropbox.beforeOp = async (op, path) => {
    requests.push({ op, path });
    for (const hook of hooks) await hook(op, path);
  };
  return { ...fix, requests, onRequest: (hook) => { hooks.push(hook); } };
}

/** Like main.ts's BACKUP_RUNNING handler: the backup is one job on the queue. */
function backup(s: Session, kind: 'full' | 'inc'): Promise<BackupRunResult> {
  return s.runQueued('backup', () =>
    runBackupWithCache(
      s.manifestCache,
      () => (kind === 'full' ? s.backupService.runFull() : s.backupService.runIncremental()),
      s.logger,
    ));
}

/** Resolves once every job enqueued so far has settled (the queue is FIFO). */
async function queueDrained(s: Session): Promise<void> {
  await s.jobQueue.run('repair', async () => undefined);
}

/**
 * Lets everything that can run, run: jobs that are not waiting for the queue
 * or a held request get far more event-loop turns here than they need
 * (hashing resolves off the microtask queue, hence turns rather than ticks).
 */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/** A request held open until `release()`; `reached` resolves when it arrives. */
function gate(): { hold(): Promise<void>; reached: Promise<void>; release(): void } {
  let markReached = (): void => {};
  let release = (): void => {};
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const open = new Promise<void>((resolve) => { release = resolve; });
  return { hold: () => { markReached(); return open; }, reached, release: () => release() };
}

function hashOf(content: string): Promise<string> {
  return sha256hex(new TextEncoder().encode(content));
}

function queueChange(s: Session, type: ChangeType, path: string): void {
  s.pluginStore.queue.entries.push({
    id: crypto.randomUUID(),
    type,
    path,
    prev_path: null,
    observed_at: new Date().toISOString(),
  });
}

function edit(s: Session, path: string, content: string): void {
  s.editFile(path, content);
  queueChange(s, 'modify', path);
}

function indexRows(s: Session): SnapshotIndex['snapshots'] {
  return s.mockDropbox.readJson<SnapshotIndex>(s.paths.snapshotIndex())?.snapshots ?? [];
}

function newestId(s: Session): string {
  const rows = indexRows(s);
  return rows[rows.length - 1]!.id;
}

function manifestOf(s: Session, id: string): SnapshotManifest {
  const manifest = s.mockDropbox.readJson<SnapshotManifest>(s.paths.snapshot(id));
  if (manifest === null) throw new Error(`no manifest for ${id}`);
  return manifest;
}

function isBlobPath(s: Session, path: string): boolean {
  return path.startsWith(`${s.paths.contentFolder()}/`);
}

function isManifestPath(s: Session, path: string): boolean {
  return path.startsWith(`${s.paths.snapshot('x').slice(0, -'x.json'.length)}`);
}

/** Content blobs uploaded since `mark` (an earlier `uploadLog.length`). */
function blobsUploadedSince(s: Session, mark: number): string[] {
  return s.mockDropbox.uploadLog.slice(mark).filter((path) => isBlobPath(s, path)).sort();
}

function isUpload(request: Request): boolean {
  return request.op === 'uploadBlob' || request.op === 'uploadJson';
}

/**
 * The snapshot restores through the real restore path: every file of its
 * state downloads, and the SHA-256 of the bytes equals the manifest hash.
 */
async function expectRestorable(s: Session, snapshotId: string): Promise<void> {
  const state = await s.restoreService.materializeVaultStateAt(snapshotId);
  expect(Object.keys(state).length).toBeGreaterThan(0);
  for (const [path, entry] of Object.entries(state)) {
    expect(s.mockDropbox.store.has(s.paths.content(entry.hash)), `blob of ${path} is stored`).toBe(true);
    const bytes = await s.restoreService.fetchContent(snapshotId, path);
    expect(await sha256hex(bytes), `restored bytes of ${path}`).toBe(entry.hash);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// F1 — a full backup uploads only content Dropbox does not already hold
// ---------------------------------------------------------------------------

describe('Integration — blob reuse: full backups (PRD F1)', () => {
  it('second FULL after edits and INCs uploads only the content changed since, and restores byte-identically', async () => {
    const s = await startSession();
    await backup(s, 'full');

    edit(s, 'notes/a.md', 'alpha v2');
    await backup(s, 'inc');
    edit(s, 'notes/b.md', 'beta v2');
    await backup(s, 'inc');

    // Changed after the last INC: the only content no snapshot refers to yet.
    edit(s, 'notes/c.md', 'gamma v2');
    s.addFile('notes/d.md', 'delta v1');
    queueChange(s, 'create', 'notes/d.md');

    const mark = s.mockDropbox.uploadLog.length;
    const result = await backup(s, 'full');

    expect(result.kind).toBe('full');
    expect(blobsUploadedSince(s, mark)).toEqual(
      [s.paths.content(await hashOf('gamma v2')), s.paths.content(await hashOf('delta v1'))].sort(),
    );

    const fullId = newestId(s);
    const manifest = manifestOf(s, fullId);
    expect(manifest.type).toBe('full');
    expect(Object.keys(manifest.files).sort()).toEqual(
      ['notes/a.md', 'notes/b.md', 'notes/c.md', 'notes/d.md'],
    );
    expect(manifest.files['notes/a.md']!.hash).toBe(await hashOf('alpha v2'));
    expect(manifest.files['notes/b.md']!.hash).toBe(await hashOf('beta v2'));
    await expectRestorable(s, fullId);
  });

  it('FULL on an unchanged vault issues listing and index requests only — no blob request', async () => {
    const s = await startSession();
    await backup(s, 'full');

    const mark = s.requests.length;
    await backup(s, 'full');
    const issued = s.requests.slice(mark);
    const fullId = newestId(s);

    // No blob is uploaded, downloaded or deleted.
    expect(issued.filter((r) => r.op === 'uploadBlob')).toEqual([]);
    expect(issued.filter((r) => r.path.startsWith(`${s.paths.contentFolder()}/`))).toEqual([]);
    // content/ is listed once for the inventory and once for the re-check.
    expect(issued.filter((r) => r.path === s.paths.contentFolder())).toEqual([
      { op: 'listFolderMeasured', path: s.paths.contentFolder() },
      { op: 'listFolderMeasured', path: s.paths.contentFolder() },
    ]);
    // The only uploads are the commit itself.
    expect(issued.filter(isUpload).map((r) => r.path)).toEqual([
      s.paths.snapshot(fullId),
      s.paths.snapshotIndex(),
      s.paths.head(),
    ]);
    // Everything else reads metadata: HEAD, the snapshot index, the vault root listing (gc_lock presence).
    const metadataOnly = new Set([s.paths.head(), s.paths.snapshotIndex(), s.paths.contentFolder(), 'test-vault']);
    expect(issued.filter((r) => !isUpload(r) && !metadataOnly.has(r.path))).toEqual([]);

    // The FULL still lists every file of the vault and restores.
    expect(Object.keys(manifestOf(s, fullId).files).sort()).toEqual(VAULT.map((f) => f.path).sort());
    await expectRestorable(s, fullId);
  });

  it('uploads a blob the index refers to but Dropbox no longer holds', async () => {
    const s = await startSession();
    await backup(s, 'full');

    const lostBlob = s.paths.content(await hashOf('alpha v1'));
    expect(s.mockDropbox.store.delete(lostBlob)).toBe(true);

    const mark = s.mockDropbox.uploadLog.length;
    await backup(s, 'full');

    expect(blobsUploadedSince(s, mark)).toEqual([lostBlob]);
    await expectRestorable(s, newestId(s));
  });

  it('falls back to uploading everything when the snapshot index is corrupt, and the FULL succeeds', async () => {
    const s = await startSession();
    await backup(s, 'full');
    const firstId = newestId(s);

    // Parses as JSON but fails the schema: SnapshotIndexStore reports SNAPSHOT_INDEX_INVALID.
    s.mockDropbox.seedJson(s.paths.snapshotIndex(), { schema_version: '1.0', snapshots: 'corrupt' });

    const mark = s.mockDropbox.uploadLog.length;
    const result = await backup(s, 'full');

    expect(result.kind).toBe('full');
    expect(blobsUploadedSince(s, mark)).toEqual(
      (await Promise.all(VAULT.map(async (f) => s.paths.content(await hashOf(f.content))))).sort(),
    );
    // The commit healed the index: both FULLs are listed again.
    const ids = indexRows(s).map((row) => row.id);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(firstId);
    const secondId = ids.find((id) => id !== firstId)!;
    expect(manifestOf(s, secondId).type).toBe('full');
    await expectRestorable(s, secondId);
  });
});

// ---------------------------------------------------------------------------
// F3 — an incremental backup reuses stored content too
// ---------------------------------------------------------------------------

describe('Integration — blob reuse: incremental backups (PRD F3)', () => {
  it('INC after copying files with existing content uploads no content', async () => {
    const s = await startSession();
    await backup(s, 'full');

    s.addFile('archive/a-copy.md', 'alpha v1');
    queueChange(s, 'create', 'archive/a-copy.md');
    s.addFile('archive/b-copy.md', 'beta v1');
    queueChange(s, 'create', 'archive/b-copy.md');

    const mark = s.mockDropbox.uploadLog.length;
    const result = await backup(s, 'inc');

    expect(result.kind).toBe('inc');
    expect(blobsUploadedSince(s, mark)).toEqual([]);

    const incId = newestId(s);
    const manifest = manifestOf(s, incId);
    expect(manifest.type).toBe('inc');
    expect(Object.keys(manifest.files).sort()).toEqual(['archive/a-copy.md', 'archive/b-copy.md']);
    await expectRestorable(s, incId);
  });
});

// ---------------------------------------------------------------------------
// F2 — a recorded backup never refers to deleted content
// ---------------------------------------------------------------------------

describe('Integration — blob reuse: commit safety across devices (PRD F2)', () => {
  it('re-uploads a reused blob another device deleted between plan and commit', async () => {
    const s = await startSession();
    await backup(s, 'full');

    const reusedBlob = s.paths.content(await hashOf('beta v1'));
    // The inventory lists content/ for the plan; the second listing is the
    // re-check. The other device deletes the blob after the plan, before it.
    let contentListings = 0;
    s.onRequest((op) => {
      if (op !== 'listFolderMeasured') return;
      contentListings += 1;
      if (contentListings === 2) expect(s.mockDropbox.store.delete(reusedBlob)).toBe(true);
    });

    const mark = s.mockDropbox.uploadLog.length;
    await backup(s, 'full');

    expect(contentListings).toBe(2);
    expect(blobsUploadedSince(s, mark)).toEqual([reusedBlob]);
    await expectRestorable(s, newestId(s));
  });

  it('records nothing while a foreign gc_lock is fresh, and commits on the next run once it is gone', async () => {
    const s = await startSession();
    await backup(s, 'full');
    const rowsBefore = indexRows(s);
    const headBefore = s.mockDropbox.readJson<{ snapshot_id: string }>(s.paths.head());

    // Another device starts a sweep while this FULL is planning.
    let lockWritten = false;
    s.onRequest((op) => {
      if (op !== 'listFolderMeasured' || lockWritten) return;
      lockWritten = true;
      s.mockDropbox.seedJson(s.paths.gcLock(), {
        schema_version: '1.0',
        started_at: new Date().toISOString(),
        device_id: 'another-device',
      });
    });

    const mark = s.requests.length;
    const failure: unknown = await backup(s, 'full').then(() => null, (err: unknown) => err);

    expect(failure).toMatchObject({ code: 'GC_IN_PROGRESS', retryable: true });
    expect(indexRows(s)).toEqual(rowsBefore);
    expect(s.mockDropbox.readJson(s.paths.head())).toEqual(headBefore);
    expect(s.requests.slice(mark).filter(isUpload)).toEqual([]);
    expect([...s.mockDropbox.store.keys()].filter((path) => isManifestPath(s, path))).toHaveLength(1);

    // The other device's sweep ends.
    s.mockDropbox.store.delete(s.paths.gcLock());
    const retried = await backup(s, 'full');

    expect(retried.kind).toBe('full');
    expect(indexRows(s)).toHaveLength(2);
    expect(s.mockDropbox.readJson<{ snapshot_id: string }>(s.paths.head())?.snapshot_id).toBe(newestId(s));
    await expectRestorable(s, newestId(s));
  });
});

describe('Integration — blob reuse: one job at a time on the device (PRD F2)', () => {
  it('retention due right after a backup: its GC sweep waits until the FULL queued behind it is committed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(START));
    const s = await startSession({
      initialFiles: VAULT.slice(0, 2),
      // Tiers only: without the safety floor and the monthly tier a 40-day-old FULL is prunable.
      settings: { retention: { ...DEFAULT_SETTINGS.retention, always_keep_n: 0, monthly_years: 0 } },
    });
    await backup(s, 'full');
    const oldFullId = newestId(s);

    vi.setSystemTime(Date.now() + 40 * DAY_MS);
    edit(s, 'notes/a.md', 'alpha v2');

    // Retention starts by deleting the old FULL's manifest. At that moment the
    // next FULL is queued; it needs 'alpha v1' again, which only the old FULL
    // refers to — exactly what the GC sweep retention triggers would delete.
    const slowCommit = gate();
    let holdNextManifest = false;
    // Held in an object: the hook assigns it, and a plain `let` would be narrowed to its initial value below.
    const nextFull: { started?: Promise<BackupRunResult> } = {};
    s.onRequest((op, path) => {
      if (op === 'deleteV2' && path === s.paths.snapshot(oldFullId) && nextFull.started === undefined) {
        edit(s, 'notes/a.md', 'alpha v1');
        nextFull.started = backup(s, 'full');
        holdNextManifest = true;
        return;
      }
      if (holdNextManifest && op === 'uploadJson' && isManifestPath(s, path)) {
        holdNextManifest = false;
        return slowCommit.hold();
      }
    });

    // main.ts: once the backup job has settled, retention is scheduled if due.
    await backup(s, 'full');
    await s.maintenanceScheduler.scheduleRetentionIfDue();

    // Retention is over once a job queued behind it has run; by then its hook must have queued the FULL.
    await queueDrained(s);
    const queuedFull = nextFull.started;
    if (queuedFull === undefined) throw new Error('the queued FULL never started: the request hook did not fire');

    // The queued FULL is long: it sits right before its manifest upload.
    await slowCommit.reached;
    await settle();
    expect(indexRows(s).map((row) => row.id)).not.toContain(oldFullId);
    const gcRequests = (): Request[] =>
      s.requests.filter((r) =>
        (r.op === 'uploadJson' && r.path === s.paths.gcLock()) || (r.op === 'deleteV2' && isBlobPath(s, r.path)));
    expect(gcRequests()).toEqual([]);

    slowCommit.release();
    const nextFullResult = await queuedFull;
    expect(nextFullResult.kind).toBe('full');
    expect(nextFullResult.committed).toBeDefined();
    const committedId = newestId(s);
    const headUploadAt = s.requests.map((r) => r.op === 'uploadJson' && r.path === s.paths.head()).lastIndexOf(true);
    await queueDrained(s);

    // The sweep ran, and only after the FULL's HEAD was written.
    const lockUploadAt = s.requests.findIndex((r) => r.op === 'uploadJson' && r.path === s.paths.gcLock());
    expect(lockUploadAt).toBeGreaterThan(headUploadAt);
    expect(s.mockDropbox.store.has(s.paths.gcLock())).toBe(false);

    const committed = manifestOf(s, committedId);
    expect(committed.files['notes/a.md']!.hash).toBe(await hashOf('alpha v1'));
    for (const entry of Object.values(committed.files)) {
      expect(s.mockDropbox.store.has(s.paths.content(entry.hash))).toBe(true);
    }
    await expectRestorable(s, committedId);
  });

  it('"Repair backup index" started during a backup runs after it; the rebuilt index has the backup\'s row', async () => {
    const s = await startSession();
    await backup(s, 'full');
    const firstId = newestId(s);

    const slowCommit = gate();
    let held = false;
    s.onRequest((op, path) => {
      if (held || op !== 'uploadJson' || !isManifestPath(s, path)) return;
      held = true;
      return slowCommit.hold();
    });

    edit(s, 'notes/a.md', 'alpha v2');
    const running = backup(s, 'full');
    await slowCommit.reached;

    // The command's job, as Commands.ts enqueues it.
    const mark = s.requests.length;
    const repair = s.runQueued('repair', () => s.repairService.rebuildSnapshotIndex());
    await settle();
    expect(s.requests.slice(mark)).toEqual([]);

    slowCommit.release();
    await running;
    const backupId = newestId(s);
    const repaired = await repair;

    expect(backupId).not.toBe(firstId);
    expect(repaired.kept.sort()).toEqual([firstId, backupId].sort());
    expect(repaired.phantomsRemoved).toEqual([]);
    expect(indexRows(s).map((row) => row.id).sort()).toEqual([firstId, backupId].sort());
    await expectRestorable(s, backupId);
  });

  it('unload during a GC sweep: no further delete after the abort, and a queued backup does not run', async () => {
    const s = await startSession();
    await backup(s, 'full');

    const orphans = await Promise.all(
      ['orphan one', 'orphan two', 'orphan three'].map(async (content) => s.paths.content(await hashOf(content))),
    );
    for (const path of orphans) s.mockDropbox.store.set(path, new TextEncoder().encode('orphan'));

    const firstDelete = gate();
    let held = false;
    s.onRequest((op, path) => {
      if (held || op !== 'deleteV2' || !isBlobPath(s, path)) return;
      held = true;
      return firstDelete.hold();
    });

    // "GC orphan content" as Commands.ts enqueues it, with a backup due behind it.
    const sweep = s.runQueued('gc_manual', (signal) => s.repairService.gcOrphanContent(signal));
    edit(s, 'notes/a.md', 'alpha v2');
    const mark = s.requests.length;
    const queuedBackup = backup(s, 'full').then(() => 'ran' as const, (err: unknown) => err);
    await firstDelete.reached;

    // Plugin unload.
    s.jobQueue.close();
    firstDelete.release();
    const result = await sweep;

    // The delete already in flight completes; the sweep stops before the next one.
    expect(result.state).toBe('aborted');
    expect(result.deleted).toEqual([orphans[0]]);
    expect(s.requests.filter((r) => r.op === 'deleteV2' && isBlobPath(s, r.path))).toHaveLength(1);
    expect(s.mockDropbox.store.has(orphans[1]!)).toBe(true);
    expect(s.mockDropbox.store.has(orphans[2]!)).toBe(true);
    expect(s.mockDropbox.store.has(s.paths.gcLock())).toBe(false);

    // The queued backup was dropped: no request of its own, nothing recorded.
    expect(await queuedBackup).toBeInstanceOf(JobQueueClosedError);
    await settle();
    // The sweep wrote its gc_lock after `mark`; nothing else was uploaded.
    expect(s.requests.slice(mark).filter(isUpload).map((r) => r.path)).toEqual([s.paths.gcLock()]);
    expect(indexRows(s)).toHaveLength(1);
  });

  it('a backup that becomes due during a GC sweep starts only after the sweep has settled', async () => {
    const s = await startSession();
    await backup(s, 'full');
    s.mockDropbox.store.set(s.paths.content(await hashOf('orphan')), new TextEncoder().encode('orphan'));

    const slowDelete = gate();
    let held = false;
    s.onRequest((op, path) => {
      if (held || op !== 'deleteV2' || !isBlobPath(s, path)) return;
      held = true;
      return slowDelete.hold();
    });

    let sweepEndedAt = -1;
    const sweep = s.runQueued('gc_manual', async (signal) => {
      try {
        return await s.repairService.gcOrphanContent(signal);
      } finally {
        sweepEndedAt = s.requests.length;
      }
    });
    await slowDelete.reached;

    edit(s, 'notes/a.md', 'alpha v2');
    const mark = s.requests.length;
    const due = backup(s, 'inc');
    await settle();
    expect(s.requests.slice(mark)).toEqual([]);

    slowDelete.release();
    expect((await sweep).state).toBe('swept');
    const result = await due;

    expect(result.kind).toBe('inc');
    expect(indexRows(s)).toHaveLength(2);
    const firstBackupRequestAt = mark;
    expect(sweepEndedAt).toBeGreaterThanOrEqual(0);
    // Every request the backup issued — uploads and commit included — comes after the sweep's last one.
    expect(s.requests.slice(firstBackupRequestAt, sweepEndedAt).filter(isUpload)).toEqual([]);
    expect(s.requests.slice(sweepEndedAt).filter(isUpload).map((r) => r.path)).toContain(s.paths.head());
    await expectRestorable(s, newestId(s));
  });

  it('a backup that becomes due during a retention run starts only after retention has settled', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(START));
    const s = await startSession({
      settings: { retention: { ...DEFAULT_SETTINGS.retention, always_keep_n: 0, monthly_years: 0 } },
    });
    await backup(s, 'full');
    const oldFullId = newestId(s);
    vi.setSystemTime(Date.now() + 40 * DAY_MS);
    edit(s, 'notes/a.md', 'alpha v2');
    await backup(s, 'full');

    const slowPrune = gate();
    let held = false;
    s.onRequest((op, path) => {
      if (held || op !== 'deleteV2' || path !== s.paths.snapshot(oldFullId)) return;
      held = true;
      return slowPrune.hold();
    });

    // "Run retention now" as Commands.ts enqueues it.
    let retentionEndedAt = -1;
    const retention = s.runQueued('retention_manual', async (signal) => {
      try {
        return await s.retentionService.runNow(undefined, signal);
      } finally {
        retentionEndedAt = s.requests.length;
      }
    });
    await slowPrune.reached;

    edit(s, 'notes/b.md', 'beta v2');
    const mark = s.requests.length;
    const due = backup(s, 'inc');
    await settle();
    expect(s.requests.slice(mark)).toEqual([]);

    slowPrune.release();
    expect((await retention).pruned_ids).toEqual([oldFullId]);
    const result = await due;
    await queueDrained(s);

    expect(result.kind).toBe('inc');
    expect(retentionEndedAt).toBeGreaterThanOrEqual(0);
    expect(s.requests.slice(mark, retentionEndedAt).filter(isUpload).map((r) => r.path)).toEqual([
      // Retention's own write: the index without the pruned row.
      s.paths.snapshotIndex(),
    ]);
    const incId = indexRows(s).find((row) => row.type === 'inc')!.id;
    expect(s.requests.slice(retentionEndedAt).filter(isUpload).map((r) => r.path)).toContain(s.paths.snapshot(incId));
    await expectRestorable(s, incId);
  });
});
