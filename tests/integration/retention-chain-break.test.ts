// retention-chain-break.test.ts — multi-day backup + auto-retention across a
// chain break (#67).
//
// Why it exists: retention-35d only seeds linear daily fulls. The scenario
// that bit PR #61 is different: with daily_days=1, chain integrity keeps a
// linear inc chain alive, so nothing is pruned until a forced full breaks
// the chain. This test drives real backups through that break and checks
// that the automatic retention path prunes exactly the orphaned chain.
//
// Scenario (only Date is faked; real backup and retention code paths):
//   day 1: full-A, inc-A1, inc-A2   (chain A)
//   day 2: force full-B, inc-B1     (chain break, chain B)
//   day 3: backup with no changes, then the auto-retention job runs
//
// Settings: always_keep_n 1, daily_days 1, every other tier 0.
//   - Daily-1 window on day 3 keeps the newest snapshot, inc-B1.
//   - Chain integrity walks inc-B1 → full-B and stops.
//   - Kept {full-B, inc-B1}; pruned {full-A, inc-A1, inc-A2}.
//
// The manifest cache has a disk tier and is warmed by a history load before
// retention, so the test also proves the pruned chain leaves memory and disk
// once the index is reloaded (spec 003, ADR-4, PRD F5.1).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArchivistFixture, MANIFEST_CACHE_DIR, type Fixture, type SnapshotIndex } from './_harness';
import { FakeDataAdapter } from '../fixtures/fake-data-adapter';

const DAY1 = '2026-03-02T10:00:00.000Z';

function at(iso: string, plusMinutes = 0, plusDays = 0): Date {
  return new Date(new Date(iso).getTime() + (plusDays * 24 * 60 + plusMinutes) * 60_000);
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

function snapshotIds(fix: Fixture): string[] {
  const index = fix.mockDropbox.readJson<SnapshotIndex>(fix.paths.snapshotIndex());
  return (index?.snapshots ?? []).map((s) => s.id);
}

/** Id of the snapshot the last backup committed. */
function newestId(fix: Fixture): string {
  const ids = snapshotIds(fix);
  return ids[ids.length - 1]!;
}

/** Snapshot ids with a manifest file in the disk tier, sorted. */
async function cachedIds(adapter: FakeDataAdapter): Promise<string[]> {
  const { files } = await adapter.list(MANIFEST_CACHE_DIR);
  return files
    .map((p) => p.slice(MANIFEST_CACHE_DIR.length + 1))
    .filter((name) => name !== 'meta.json')
    .map((name) => name.replace(/\.json$/, ''))
    .sort();
}

/** Run the auto-retention job and wait for it to finish. */
async function runAutoRetention(fix: Fixture): Promise<void> {
  const done = new Promise<string>((resolve) => {
    const unsubscribe = fix.maintenanceScheduler.subscribe((event) => {
      if (event.type === 'MAINTENANCE_STARTED') return;
      unsubscribe();
      resolve(event.type);
    });
  });
  await fix.maintenanceScheduler.scheduleRetentionIfDue();
  expect(await done).toBe('MAINTENANCE_DONE');
}

describe('Integration — retention across a chain break (#67)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('auto-retention prunes the orphaned chain and keeps the live one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(DAY1));
    vi.stubGlobal('window', globalThis); // ManifestDiskStore's read deadline uses window.setTimeout
    const manifestDisk = new FakeDataAdapter();

    const fix = await createArchivistFixture({
      manifestDisk,
      initialFiles: [
        { path: 'notes/a.md', content: 'a v1' },
        { path: 'notes/b.md', content: 'b v1' },
      ],
      settings: {
        retention: {
          always_keep_n: 1,
          never_prune_window_days: 0,
          recent_hours: 0,
          daily_days: 1,
          monthly_years: 0,
          storage_hard_limit_gb: 200,
          storage_warn_at_percent: 80,
        },
      },
    });

    // Day 1 — chain A.
    await fix.triggerFull();
    const fullA = newestId(fix);
    vi.setSystemTime(at(DAY1, 5));
    editAndQueue(fix, 'notes/a.md', 'a v2');
    await fix.triggerInc();
    const incA1 = newestId(fix);
    vi.setSystemTime(at(DAY1, 10));
    editAndQueue(fix, 'notes/b.md', 'b v2');
    await fix.triggerInc();
    const incA2 = newestId(fix);

    // Day 2 — forced full breaks the chain, chain B continues.
    vi.setSystemTime(at(DAY1, 0, 1));
    await fix.triggerFull();
    const fullB = newestId(fix);
    vi.setSystemTime(at(DAY1, 5, 1));
    editAndQueue(fix, 'notes/a.md', 'a v3');
    await fix.triggerInc();
    const incB1 = newestId(fix);

    const allIds = [fullA, incA1, incA2, fullB, incB1];
    expect(new Set(allIds).size).toBe(5);
    expect(snapshotIds(fix)).toEqual(allIds);

    // A history load warms memory and disk with every manifest, pruned chain included.
    // Index first, as HistoryLoader does: the first index load stamps the empty folder
    // (an identity reset), and loads already waiting on it are not cached (ADR-10).
    await fix.manifestCache.ensureIndexLoaded();
    expect(await fix.manifestCache.loadManifestsForHistory(allIds)).toHaveLength(5);
    await fix.manifestCache.whenIdle();
    expect(fix.manifestCache.getStats().memoryEntries).toBe(5);
    expect(await cachedIds(manifestDisk)).toEqual([...allIds].sort());

    // Day 3 — a backup with nothing to commit, then auto-retention.
    vi.setSystemTime(at(DAY1, -60, 2));
    await fix.triggerInc();
    expect(snapshotIds(fix)).toEqual(allIds);
    await runAutoRetention(fix);

    // Exactly the live chain survives in the index …
    expect(snapshotIds(fix)).toEqual([fullB, incB1]);
    // … and the orphaned chain's manifests are gone from Dropbox.
    for (const id of [fullA, incA1, incA2]) {
      expect(fix.mockDropbox.store.has(fix.paths.snapshot(id)), id).toBe(false);
    }
    for (const id of [fullB, incB1]) {
      expect(fix.mockDropbox.store.has(fix.paths.snapshot(id)), id).toBe(true);
    }

    // Reloading the index drops the pruned chain from memory and disk.
    fix.manifestCache.invalidateIndex();
    await fix.manifestCache.ensureIndexLoaded();
    await fix.manifestCache.whenIdle();
    expect(fix.manifestCache.getStats().memoryEntries).toBe(2);
    expect(await cachedIds(manifestDisk)).toEqual([fullB, incB1].sort());
    await expect(fix.manifestCache.loadManifest(fullA)).rejects.toMatchObject({ code: 'PATH_NOT_FOUND' });

    // The surviving chain still restores the day-2 vault state.
    const state = await fix.restoreService.materializeVaultStateAt(incB1);
    expect(Object.keys(state).sort()).toEqual(['notes/a.md', 'notes/b.md']);
    const a = await fix.restoreService.fetchContent(incB1, 'notes/a.md');
    expect(new TextDecoder().decode(a)).toBe('a v3');
    const b = await fix.restoreService.fetchContent(incB1, 'notes/b.md');
    expect(new TextDecoder().decode(b)).toBe('b v2');

    // The run is recorded, so a second tick the same day is throttled.
    const localIndex = await fix.pluginStore.loadIndex();
    expect(localIndex?.last_retention_at).toBe(at(DAY1, -60, 2).toISOString());
    vi.setSystemTime(at(DAY1, 0, 2));
    const again = await fix.retentionService.runIfDue();
    expect(again.state).toBe('skipped_throttle');
  });
});
