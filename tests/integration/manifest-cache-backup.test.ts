// manifest-cache-backup.test.ts — local backups keep the manifest cache
// (spec 003 T3.1, ADR-4, PRD F2.3 / F2.5 / F1.3).
//
// Why it exists: before spec 003 every 15-minute backup dropped the cache,
// so the next "Restore…" re-downloaded the ~3 MB snapshot index and every
// manifest. Real backups run through the harness, which wires the cache the
// way main.ts does (runBackupWithCache, createManifestPersistence), and the
// Dropbox download log proves what is and is not fetched again.
//
// Only Date is faked; the disk tier runs on a FakeDataAdapter. BackupService
// reads the index itself when appending, so index downloads are counted as a
// delta around the cache calls only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createArchivistFixture, MANIFEST_CACHE_DIR, type Fixture, type FixtureConfig, type SnapshotIndex } from './_harness';
import { FakeDataAdapter } from '../fixtures/fake-data-adapter';

const START = '2026-03-02T10:00:00.000Z';

function minutesAfterStart(minutes: number): Date {
  return new Date(new Date(START).getTime() + minutes * 60_000);
}

function editAndQueue(fix: Fixture, path: string, content: string): void {
  fix.editFile(path, content);
  fix.pluginStore.queue.entries.push({
    id: crypto.randomUUID(),
    type: 'modify',
    path,
    prev_path: null,
    observed_at: new Date().toISOString(),
  });
}

function newestId(fix: Fixture): string {
  const index = fix.mockDropbox.readJson<SnapshotIndex>(fix.paths.snapshotIndex());
  const ids = (index?.snapshots ?? []).map((s) => s.id);
  return ids[ids.length - 1] ?? '';
}

function downloads(fix: Fixture, path: string): number {
  return fix.mockDropbox.downloadLog.filter((p) => p === path).length;
}

async function fixtureOn(manifestDisk: FakeDataAdapter, extra: Partial<FixtureConfig> = {}): Promise<Fixture> {
  return createArchivistFixture({
    manifestDisk,
    initialFiles: [{ path: 'notes/a.md', content: 'a v1' }],
    ...extra,
  });
}

/** Index downloads `work` causes. */
async function indexDownloadsDuring(fix: Fixture, work: () => Promise<unknown>): Promise<number> {
  const before = downloads(fix, fix.paths.snapshotIndex());
  await work();
  return downloads(fix, fix.paths.snapshotIndex()) - before;
}

describe('Integration — local backups keep the manifest cache', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(START));
    vi.stubGlobal('window', globalThis); // ManifestDiskStore's read deadline uses window.setTimeout
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a committed backup extends the loaded index and seeds the new manifest without any download', async () => {
    const disk = new FakeDataAdapter();
    const fix = await fixtureOn(disk);
    await fix.triggerFull();
    await fix.manifestCache.ensureIndexLoaded();

    vi.setSystemTime(minutesAfterStart(15));
    editAndQueue(fix, 'notes/a.md', 'a v2');
    await fix.triggerInc();
    const inc = newestId(fix);
    let listed: string[] = [];
    const indexLoads = await indexDownloadsDuring(fix, async () => {
      listed = (await fix.manifestCache.listSnapshotsNewestFirst()).map((s) => s.id);
    });
    const loaded = await fix.manifestCache.loadManifestWithSource(inc);
    await fix.manifestCache.whenIdle();

    expect(listed[0]).toBe(inc);
    expect(indexLoads).toBe(0);
    expect(loaded.source).toBe('memory');
    expect(downloads(fix, fix.paths.snapshot(inc))).toBe(0);
    expect(disk.peekFile(`${MANIFEST_CACHE_DIR}/${inc}.json`)).toBe(JSON.stringify(loaded.manifest));
  });

  it('after a restart on the same device the committed manifests come from the plugin folder', async () => {
    const disk = new FakeDataAdapter();
    const first = await fixtureOn(disk);
    await first.triggerFull();
    const full = newestId(first);
    await first.manifestCache.whenIdle();

    const restarted = await fixtureOn(disk, { dropbox: { files: new Map(first.mockDropbox.store) } });
    const loaded = await restarted.manifestCache.loadManifestWithSource(full);

    expect(loaded.source).toBe('disk');
    expect(downloads(restarted, restarted.paths.snapshot(full))).toBe(0);
  });

  it('a no-change backup leaves the cached index alone', async () => {
    const fix = await fixtureOn(new FakeDataAdapter());
    await fix.triggerFull();
    await fix.manifestCache.ensureIndexLoaded();
    const invalidate = vi.spyOn(fix.manifestCache, 'invalidateIndex');
    const apply = vi.spyOn(fix.manifestCache, 'applyCommittedSnapshot');

    await fix.triggerInc(); // empty queue

    expect(await indexDownloadsDuring(fix, () => fix.manifestCache.ensureIndexLoaded())).toBe(0);
    expect(invalidate).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('a backup that fails after the index append drops the cached index', async () => {
    const fix = await fixtureOn(new FakeDataAdapter());
    await fix.triggerFull();
    await fix.manifestCache.ensureIndexLoaded();
    vi.setSystemTime(minutesAfterStart(15));
    editAndQueue(fix, 'notes/a.md', 'a v2');
    vi.spyOn(fix.pluginStore, 'saveIndex').mockRejectedValueOnce(new Error('EIO')); // step 6, after HEAD

    await expect(fix.triggerInc()).rejects.toThrow('EIO');
    let listed: string[] = [];
    const indexLoads = await indexDownloadsDuring(fix, async () => {
      listed = (await fix.manifestCache.listSnapshotsNewestFirst()).map((s) => s.id);
    });

    expect(indexLoads).toBe(1);
    expect(listed[0]).toBe(newestId(fix)); // re-read from Dropbox, so the appended entry is visible
  });

  it('retention that prunes drops the cached index through the shared invalidator', async () => {
    const keepNewestOnly = {
      always_keep_n: 1,
      never_prune_window_days: 0,
      recent_hours: 0,
      daily_days: 0,
      monthly_years: 0,
      storage_hard_limit_gb: 200,
      storage_warn_at_percent: 80,
    };
    const fix = await fixtureOn(new FakeDataAdapter(), { settings: { retention: keepNewestOnly } });
    await fix.triggerFull();
    vi.setSystemTime(minutesAfterStart(60));
    await fix.triggerFull(); // the older full is now prunable
    await fix.manifestCache.ensureIndexLoaded();
    const invalidate = vi.spyOn(fix.manifestCache, 'invalidateIndex');

    const result = await fix.retentionService.runNow();

    expect(result.pruned_ids).toHaveLength(1);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});
