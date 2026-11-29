// manifest-cache-e2e.test.ts — the persistent manifest cache end to end
// (spec 003 T4.2; PRD F1.1, F2.1, F2.5, F4.2, F5.1, F5.2, F5.4, F6.7).
//
// Why it exists: the unit suites prove each cache rule in isolation. These
// scenarios run real backups through the harness, then real HistoryLoader
// loads over the real ManifestCache and ManifestDiskStore, and read the mock
// Dropbox download log to prove what is and is not fetched: within a session,
// across a restart on the same plugin folder, around a backup or a prune that
// lands mid-load, after an identity change or a disconnect, and with damaged
// local files. A restart or another device is a new fixture on a copy of the
// Dropbox store, sharing the plugin-folder adapter for a restart only. Where
// order matters, manifest downloads park on deferreds (holdManifests); only
// Date is faked, and no assertion depends on elapsed time.

import { describe, expect, it, vi } from 'vitest';
import { FakeDataAdapter } from '../fixtures/fake-data-adapter';
import type { VersionEntry } from '../../src/services/RestoreService';
import { classifyTiers } from '../../src/services/retention/evaluator';
import { clearCacheOnAccountChange, disconnectWithCacheClear } from '../../src/services/ManifestCacheWiring';
import { createFileHistoryOpener } from '../../src/ui/fileHistoryOpener';
import type { ProgressClock } from '../../src/ui/historyProgress';
import type { Fixture, SnapshotIndex } from './_harness';
import {
  NOTE_A,
  NOTE_B,
  META_PATH,
  buildHistory,
  cacheFileOf,
  cacheFolderFiles,
  deviceOn,
  downloadsDuring,
  dropboxManifest,
  editAndQueue,
  historyLoaderFor,
  holdManifests,
  indexDownloads,
  loadHistory,
  manifestFileNames,
  reopen,
  setMinutesAfterStart,
  settleUntil,
  snapshotIds,
  useCacheTestClock,
  warmDevice,
} from './_manifest-cache-e2e';

const sorted = (ids: string[]): string[] => [...ids].sort();

const KEEP_NEWEST_ONLY = {
  always_keep_n: 1,
  never_prune_window_days: 0,
  recent_hours: 0,
  daily_days: 0,
  monthly_years: 0,
  storage_hard_limit_gb: 200,
  storage_warn_at_percent: 80,
};

const VAULT_ID_OLD = '11111111-1111-4111-8111-111111111111';
const VAULT_ID_NEW = '22222222-2222-4222-8222-222222222222';

/** The opener's 500 ms notice and 60 s deadline never fire: the run ends on the load alone. */
const NEVER_FIRING_CLOCK: ProgressClock = { now: () => Date.now(), schedule: () => 0, clear: () => undefined };

function withField(text: string, field: string, value: unknown): string {
  return JSON.stringify({ ...(JSON.parse(text) as Record<string, unknown>), [field]: value });
}

function withTamperedHash(text: string): string {
  const manifest = JSON.parse(text) as { files: Record<string, { hash: string }> };
  manifest.files[NOTE_A].hash = 'f'.repeat(64);
  return JSON.stringify(manifest);
}

const DAMAGES: Array<[string, (text: string) => string]> = [
  ['a truncated file', (text) => text.slice(0, Math.floor(text.length / 2))],
  ['a wrong schema', (text) => withField(text, 'schema_version', '9.9')],
  ['a mismatched created_at', (text) => withField(text, 'created_at', '2020-01-01T00:00:00.000Z')],
  ['a tampered hash', withTamperedHash],
];

const BAD_META: Array<[string, string]> = [
  ['corrupt', '{"schema": 1, "vault_pre'],
  ['schema-bumped', JSON.stringify({ schema: 2, vault_prefix: 'test-vault', vault_id: null })],
];

/** Another device pruned `id`: the shared index no longer lists it; its manifest file lingers until GC. */
function pruneElsewhere(fix: Fixture, id: string): void {
  const index = fix.mockDropbox.readJson<SnapshotIndex>(fix.paths.snapshotIndex());
  if (!index) throw new Error('no snapshot index');
  fix.mockDropbox.seedJson(fix.paths.snapshotIndex(), { ...index, snapshots: index.snapshots.filter((s) => s.id !== id) });
}

describe('Integration e2e — manifest cache within a session', () => {
  useCacheTestClock();

  it('a cold first load downloads each manifest once; a load for another note downloads none', async () => {
    const { fix: origin, ids } = await warmDevice();
    const device = await reopen(origin, new FakeDataAdapter());

    const first = await downloadsDuring(device, () => loadHistory(device, NOTE_A));
    const second = await downloadsDuring(device, () => loadHistory(device, NOTE_B));

    expect(sorted(first.manifests)).toEqual(sorted(ids));
    expect(first.indexLoads).toBe(1);
    expect(second.manifests).toEqual([]);
    expect(second.indexLoads).toBe(0);
    expect(second.value.versions.length).toBeGreaterThan(0);
  });

  it('a backup committed during a load leaves that list alone and shows on the next open without any download', async () => {
    const { fix, ids } = await warmDevice();
    const golden = (await loadHistory(fix, NOTE_A)).versions;
    await fix.manifestCache.clearAll(); // so the next load really downloads
    const gate = holdManifests(fix, ids);
    const loading = loadHistory(fix, NOTE_A);
    await Promise.all(ids.map((id) => gate.reached(id)));

    setMinutesAfterStart(60);
    editAndQueue(fix, NOTE_A, 'a v4');
    await fix.triggerInc();
    const committed = snapshotIds(fix)[ids.length];
    gate.releaseAll();
    const open = await loading;
    const next = await downloadsDuring(fix, () => loadHistory(fix, NOTE_A));

    expect(open).toMatchObject({ failed: 0, aborted: false, total: ids.length });
    expect(open.versions).toEqual(golden);
    expect(next.indexLoads).toBe(0);
    expect(next.manifests).toEqual([]);
    expect(next.value.versions[0].snapshot_id).toBe(committed);
    expect(next.value.versions.slice(1)).toEqual(golden);
  });

  it('a retention prune during a load counts the pruned id as failed, then drops it from memory, disk and the list', async () => {
    const disk = new FakeDataAdapter();
    const fix = await deviceOn(disk, { settings: { retention: KEEP_NEWEST_ONLY } });
    await buildHistory(fix);
    setMinutesAfterStart(60);
    await fix.triggerFull();
    const ids = snapshotIds(fix);
    const oldest = ids[0];
    await fix.manifestCache.clearAll();
    const gate = holdManifests(fix, [oldest]);
    const loading = loadHistory(fix, NOTE_A);
    await gate.reached(oldest);
    await settleUntil(() => fix.manifestCache.getStats().memoryEntries === ids.length - 1);
    await fix.manifestCache.whenIdle(); // every other manifest is now in memory and on disk

    const { pruned_ids: pruned } = await fix.retentionService.runNow();
    gate.release(oldest);
    const result = await loading;
    const listed = (await fix.manifestCache.listSnapshotsNewestFirst()).map((s) => s.id);
    await fix.manifestCache.whenIdle();
    const survivors = ids.filter((id) => !pruned.includes(id));

    expect(sorted(pruned)).toEqual(sorted(ids.slice(0, -1)));
    expect(result.failed).toBe(1);
    expect(listed).toEqual(survivors);
    expect(await cacheFolderFiles(disk)).toEqual(manifestFileNames(survivors));
    expect(fix.manifestCache.getStats().memoryEntries).toBe(survivors.length);
    for (const id of pruned) {
      await expect(fix.manifestCache.loadManifestWithSource(id)).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' });
    }
  });

  it('on the first delivered manifest of a note in the newest snapshot, onVersions has already fired', async () => {
    const { fix: origin, ids } = await warmDevice();
    const device = await reopen(origin, new FakeDataAdapter());
    const newest = ids[ids.length - 1];
    const gate = holdManifests(device, ids);
    let first: { released: string[]; batch: VersionEntry[] } | null = null;
    const loading = loadHistory(device, NOTE_A, {
      onVersions: (batch) => { first ??= { released: [...gate.released], batch }; },
    });
    await Promise.all(ids.map((id) => gate.reached(id)));

    gate.release(newest);
    await settleUntil(() => first !== null);
    gate.releaseAll();
    await loading;

    expect(first).toEqual({ released: [newest], batch: [expect.objectContaining({ snapshot_id: newest })] });
  });
});

describe('Integration e2e — a device that never reloads its index (#163)', () => {
  useCacheTestClock();

  it('loads the index once, keeps a snapshot pruned elsewhere until a reload, and never serves an unlisted id locally', async () => {
    const { fix: designated, ids } = await warmDevice();
    const disk = new FakeDataAdapter();
    const other = await reopen(designated, disk, { designated: false });
    await loadHistory(other, NOTE_A);
    await other.manifestCache.whenIdle();
    const pruned = ids[1];
    pruneElsewhere(other, pruned);

    const stale = await downloadsDuring(other, () => loadHistory(other, NOTE_A));
    other.manifestCache.invalidateIndex(); // the next reload: retention, repair or a vault id change
    const fresh = await downloadsDuring(other, () => loadHistory(other, NOTE_A));
    await other.manifestCache.whenIdle();
    const filesAfterReload = await cacheFolderFiles(disk);
    const direct = await other.manifestCache.loadManifestWithSource(pruned);
    await other.manifestCache.whenIdle();

    expect(stale).toMatchObject({ indexLoads: 0, manifests: [] });
    expect(stale.value.snapshots.map((s) => s.id)).toContain(pruned);
    expect(fresh.indexLoads).toBe(1);
    expect(fresh.value.snapshots.map((s) => s.id)).not.toContain(pruned);
    expect(indexDownloads(other)).toBe(2);
    expect(filesAfterReload).not.toContain(`${pruned}.json`);
    expect(direct.source).toBe('dropbox');
    expect(await cacheFolderFiles(disk)).not.toContain(`${pruned}.json`);
  });
});

describe('Integration e2e — restart on the same device', () => {
  useCacheTestClock();

  it('downloads only the index, lists the same versions and still hash-verifies restored content', async () => {
    const { fix: origin, disk } = await warmDevice();
    const golden = (await loadHistory(origin, NOTE_A)).versions;
    const restarted = await reopen(origin, disk);

    const after = await downloadsDuring(restarted, () => loadHistory(restarted, NOTE_A));
    const newest = golden[0];
    const restored = await downloadsDuring(restarted, () => restarted.restoreService.fetchContent(newest.snapshot_id, NOTE_A));
    restarted.mockDropbox.store.set(restarted.paths.content(newest.hash), new TextEncoder().encode('tampered'));

    expect(after).toMatchObject({ indexLoads: 1, manifests: [] });
    expect(after.value.versions).toEqual(golden);
    expect(new TextDecoder().decode(restored.value)).toBe('a v3');
    expect(restored.manifests).toEqual([]);
    await expect(restarted.restoreService.fetchContent(newest.snapshot_id, NOTE_A)).rejects.toMatchObject({
      code: 'CONTENT_HASH_MISMATCH',
    });
  });

  it('Show history on a warm cache opens the modal with every version and downloads no manifest', async () => {
    const { fix: origin, disk } = await warmDevice();
    const golden = (await loadHistory(origin, NOTE_A)).versions;
    const restarted = await reopen(origin, disk);
    const openModal = vi.fn();
    const notify = vi.fn(() => ({ hide: (): void => undefined }));
    const openHistory = createFileHistoryOpener({
      historyLoader: historyLoaderFor(restarted),
      tiersFor: (snaps) => classifyTiers(snaps, restarted.pluginStore.settings.retention, new Date()),
      openModal,
      notify,
      logger: restarted.logger,
      register: () => undefined,
      clock: NEVER_FIRING_CLOCK,
    });

    const run = await downloadsDuring(restarted, () => openHistory(NOTE_A));

    expect(run.manifests).toEqual([]);
    expect(openModal).toHaveBeenCalledTimes(1);
    expect(openModal).toHaveBeenCalledWith(NOTE_A, golden, expect.any(Function));
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(DAMAGES)('%s is re-downloaded and replaced, and only that one', async (_label, damage) => {
    const { fix: origin, disk, ids } = await warmDevice();
    const victim = ids[0];
    const untouched = ids.slice(1).map((id) => disk.peekFile(cacheFileOf(id)));
    disk.seedFile(cacheFileOf(victim), damage(disk.peekFile(cacheFileOf(victim)) ?? ''));
    const restarted = await reopen(origin, disk);

    const run = await downloadsDuring(restarted, () => loadHistory(restarted, NOTE_A));
    await restarted.manifestCache.whenIdle();

    expect(run.manifests).toEqual([victim]);
    expect(run.value.failed).toBe(0);
    expect(restarted.manifestCache.getStats().rejected).toBe(1);
    expect(JSON.parse(disk.peekFile(cacheFileOf(victim)) ?? 'null')).toEqual(dropboxManifest(restarted, victim));
    expect(ids.slice(1).map((id) => disk.peekFile(cacheFileOf(id)))).toEqual(untouched);
  });

  it.each(BAD_META)('a %s meta.json at restart resets the folder and re-downloads everything', async (_label, meta) => {
    const { fix: origin, disk, ids } = await warmDevice();
    const stamp = disk.peekFile(META_PATH);
    disk.seedFile(META_PATH, meta);
    const restarted = await reopen(origin, disk);

    const run = await downloadsDuring(restarted, () => loadHistory(restarted, NOTE_A));
    await restarted.manifestCache.whenIdle();

    expect(sorted(run.manifests)).toEqual(sorted(ids));
    expect(restarted.manifestCache.getStats().fromDisk).toBe(0);
    expect(disk.peekFile(META_PATH)).toBe(stamp);
    expect(await cacheFolderFiles(disk)).toEqual(manifestFileNames(ids));
  });

  it('after clearAll the folder holds only meta.json, and the next load repopulates it', async () => {
    const { fix, disk, ids } = await warmDevice();

    await fix.manifestCache.clearAll();
    const cleared = await cacheFolderFiles(disk);
    const run = await downloadsDuring(fix, () => loadHistory(fix, NOTE_A));
    await fix.manifestCache.whenIdle();

    expect(cleared).toEqual(['meta.json']);
    expect(run.indexLoads).toBe(1);
    expect(sorted(run.manifests)).toEqual(sorted(ids));
    expect(await cacheFolderFiles(disk)).toEqual(manifestFileNames(ids));
  });
});

describe('Integration e2e — identity and access', () => {
  useCacheTestClock();

  it('adopting another vault id (VaultIdentity → onVaultIdChanged) clears disk and memory and re-downloads', async () => {
    const { fix, disk, ids } = await warmDevice({ vaultId: VAULT_ID_OLD });
    await loadHistory(fix, NOTE_A); // index and memory warm
    const filesBefore = await cacheFolderFiles(disk);

    await fix.vaultIdentity.adoptVaultId(VAULT_ID_NEW);
    const run = await downloadsDuring(fix, () => loadHistory(fix, NOTE_A));
    await fix.manifestCache.whenIdle();

    expect(filesBefore).toEqual(manifestFileNames(ids));
    expect(run.indexLoads).toBe(1);
    expect(sorted(run.manifests)).toEqual(sorted(ids));
    expect(fix.manifestCache.getStats()).toMatchObject({ fromDisk: 0, memoryEntries: ids.length });
    expect(JSON.parse(disk.peekFile(META_PATH) ?? 'null')).toMatchObject({ vault_id: VAULT_ID_NEW });
    expect(await cacheFolderFiles(disk)).toEqual(manifestFileNames(ids));
  });

  it('disconnect clears the tokens first, then the cache, and the next load downloads again', async () => {
    const { fix, disk, ids } = await warmDevice();
    await loadHistory(fix, NOTE_A);
    let filesAtTokenClear = -1;
    const clearTokens = vi.fn(async () => { filesAtTokenClear = (await cacheFolderFiles(disk)).length; });
    const notify = vi.fn();

    const result = await disconnectWithCacheClear(clearTokens, fix.manifestCache, notify);
    const cleared = await cacheFolderFiles(disk);
    const memoryAfter = fix.manifestCache.getStats().memoryEntries;
    const run = await downloadsDuring(fix, () => loadHistory(fix, NOTE_A));

    expect(result).toEqual({ failed: 0 });
    expect(filesAtTokenClear).toBe(ids.length + 1);
    expect(notify).not.toHaveBeenCalled();
    expect(cleared).toEqual(['meta.json']);
    expect(memoryAfter).toBe(0);
    expect(sorted(run.manifests)).toEqual(sorted(ids));
  });

  it('re-authenticating with a different Dropbox account clears memory and disk', async () => {
    const { fix, disk, ids } = await warmDevice();
    await loadHistory(fix, NOTE_A);
    const notify = vi.fn();

    const cleared = await clearCacheOnAccountChange(
      { previousEmail: 'first@example.com', nextEmail: 'second@example.com' },
      fix.manifestCache,
      notify,
      fix.logger,
    );
    const files = await cacheFolderFiles(disk);
    const memoryAfter = fix.manifestCache.getStats().memoryEntries;
    const run = await downloadsDuring(fix, () => loadHistory(fix, NOTE_A));

    expect(cleared).toBe(true);
    expect(files).toEqual(['meta.json']);
    expect(memoryAfter).toBe(0);
    expect(notify).not.toHaveBeenCalled();
    expect(sorted(run.manifests)).toEqual(sorted(ids));
  });

  it('re-authenticating with the same account keeps the cache', async () => {
    const { fix, disk, ids } = await warmDevice();
    await loadHistory(fix, NOTE_A);

    const cleared = await clearCacheOnAccountChange(
      { previousEmail: 'first@example.com', nextEmail: 'First@Example.com' },
      fix.manifestCache,
      vi.fn(),
      fix.logger,
    );
    const run = await downloadsDuring(fix, () => loadHistory(fix, NOTE_A));

    expect(cleared).toBe(false);
    expect(await cacheFolderFiles(disk)).toEqual(manifestFileNames(ids));
    expect(run).toMatchObject({ indexLoads: 0, manifests: [] });
  });
});
