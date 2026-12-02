// chain-limit.test.ts — bounded backup chains end to end (spec 004, #146).
//
// Why it exists: Phases 1–3 cover the chain check, the chain-limit promotion
// and the booking helpers with unit tests. This file drives them together
// through the SchedulerFSM, BackupService, the ManifestCache-backed chain
// check and the RestoreService against the mock Dropbox, the way main.ts
// wires them (PRD F1/F3/F4, SDD Quality Requirements and Runtime View).
//
// Long chains are built in a "seed" session whose chain limit is out of
// reach, then a restart hands the same Dropbox folder and local state to a
// fresh session with the real limit — so the once-per-session start-up
// chain check sees the whole chain, as it would after an Obsidian restart.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArchivistFixture, type Fixture, type SnapshotIndex } from './_harness';
import { DEFAULT_SETTINGS } from '../../src/model/Settings';

/** A Monday: the weekly Sunday 03:00 slot is days away while chains are built. */
const START = '2026-03-02T10:00:00.000Z';
const MINUTE = 60_000;
/** Far beyond any chain these tests build, so the seed session never promotes. */
const UNREACHABLE_LIMIT = 100_000;
const FILES = ['notes/a.md', 'notes/b.md'];

/** Moves the faked Date on (vi.waitFor also nudges it while polling, so always from Date.now()). */
function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

function editAndQueue(fix: Fixture, n: number): void {
  const path = FILES[n % FILES.length]!;
  fix.editFile(path, `${path} v${n}`);
  fix.pluginStore.queue.entries.push({
    id: crypto.randomUUID(),
    type: 'modify',
    path,
    prev_path: null,
    observed_at: new Date().toISOString(),
  });
}

function indexEntries(fix: Fixture): SnapshotIndex['snapshots'] {
  return fix.mockDropbox.readJson<SnapshotIndex>(fix.paths.snapshotIndex())?.snapshots ?? [];
}

function newest(fix: Fixture): SnapshotIndex['snapshots'][number] {
  const entries = indexEntries(fix);
  return entries[entries.length - 1]!;
}

/** Seed session: one FULL plus `incs` INCs, one minute apart, all on one chain. */
async function seedChain(incs: number): Promise<Fixture> {
  const seed = await createArchivistFixture({
    initialFiles: FILES.map((path) => ({ path, content: `${path} v0` })),
    settings: { schedule: { ...DEFAULT_SETTINGS.schedule, chain_limit_incs: UNREACHABLE_LIMIT } },
  });
  await seed.triggerFull();
  for (let i = 1; i <= incs; i++) {
    advance(MINUTE);
    editAndQueue(seed, i);
    await seed.triggerInc();
  }
  const entries = indexEntries(seed);
  expect(entries).toHaveLength(incs + 1);
  expect(entries.filter((e) => e.type === 'full')).toHaveLength(1);
  return seed;
}

/**
 * A fresh session on the same Dropbox folder, device and local state, with
 * the given chain limit. Grace and quiet are 0 so the FSM reaches READY at
 * once; the inc interval is 5 minutes.
 */
async function restart(prev: Fixture, chainLimit: number): Promise<Fixture> {
  const fix = await createArchivistFixture({
    initialFiles: FILES.map((path) => ({ path, content: `${path} restarted` })),
    dropbox: { files: new Map(prev.mockDropbox.store) },
    settings: {
      schedule: {
        ...DEFAULT_SETTINGS.schedule,
        inc_interval_minutes: 5,
        startup_grace_minutes: 0,
        quiet_after_event_minutes: 0,
        chain_limit_incs: chainLimit,
      },
    },
  });
  fix.pluginStore.index = structuredClone(prev.pluginStore.index);
  fix.pluginStore.device = { ...prev.pluginStore.device };
  fix.pluginStore.vaultId = prev.pluginStore.vaultId;
  return fix;
}

async function fsmReady(fix: Fixture): Promise<void> {
  fix.fsm.onLayoutReady();
  await vi.waitFor(() => expect(fix.fsm.getState()).toBe('READY'));
}

/** One scheduler cycle: an edit, the inc interval elapses, the FSM ticks, the pending backup runs. */
async function editCycle(fix: Fixture, n: number) {
  editAndQueue(fix, n);
  advance(5 * MINUTE);
  fix.fsm.tick();
  expect(fix.fsm.getState()).toBe('BACKUP_RUNNING');
  return fix.runPendingBackup();
}

function chainRecoveryBanner(fix: Fixture): boolean {
  return fix.noticeCenter.getPersistentBanners().some((b) => b.code === 'CHAIN_RECOVERY');
}

describe('Integration — bounded backup chains (spec 004)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function useClock(): void {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(START));
  }

  it('long intact chain runs one chain_limit FULL without CHAIN_RECOVERY and later edits produce INCs', async () => {
    useClock();
    const limit = 50;
    const fix = await restart(await seedChain(limit + 30), limit);
    await fsmReady(fix);
    const before = indexEntries(fix).length;

    const { run, result } = await editCycle(fix, 1);

    expect(run).toEqual({ kind: 'full', reason: 'chain_limit' });
    expect(result.kind).toBe('full');
    expect(fix.chainCorruptions).toEqual([]);
    expect(chainRecoveryBanner(fix)).toBe(false);
    const full = newest(fix);
    expect(full.type).toBe('full');
    expect(indexEntries(fix)).toHaveLength(before + 1);
    // The scheduler books the promoted run as the last FULL.
    expect(fix.lastCommit).toEqual({ full: Date.now(), inc: null });
    expect(fix.fsm.getState()).toBe('READY');
    expect(fix.pluginStore.index?.last_full_snapshot_id).toBe(full.id);

    // Later edits chain INCs onto the new FULL again.
    let parent = full.id;
    for (let n = 2; n <= 4; n++) {
      const next = await editCycle(fix, n);
      expect(next.run).toEqual({ kind: 'inc', reason: null });
      const inc = newest(fix);
      expect(inc.type).toBe('inc');
      expect(inc.parent_id).toBe(parent);
      parent = inc.id;
    }
    expect(fix.lastCommit.full).not.toBeNull();
    expect(fix.lastCommit.inc).toBe(Date.now());
    expect(indexEntries(fix).filter((e) => e.type === 'full')).toHaveLength(2);
  });

  it.each([50, 200])('restore after a chain_limit FULL reads at most limit+1 manifests (limit %i)', async (limit) => {
    useClock();
    const fix = await restart(await seedChain(limit + 30), limit);
    const seeded = indexEntries(fix).length;

    // The first run promotes to a chain_limit FULL; `limit` INCs follow, then
    // the next run is a chain_limit FULL again, and a few INCs after it.
    for (let n = 1; n <= limit + 10; n++) {
      advance(MINUTE);
      editAndQueue(fix, n);
      await fix.triggerInc();
    }
    const sessionEntries = indexEntries(fix).slice(seeded);
    expect(sessionEntries).toHaveLength(limit + 10);
    expect(sessionEntries.map((e, i) => (e.type === 'full' ? i : -1)).filter((i) => i >= 0)).toEqual([0, limit + 1]);

    const loadManifest = vi.spyOn(fix.manifestCache, 'loadManifest');
    let maxReads = 0;
    for (const entry of sessionEntries) {
      loadManifest.mockClear();
      const state = await fix.restoreService.materializeVaultStateAt(entry.id);
      expect(Object.keys(state).sort()).toEqual([...FILES].sort());
      maxReads = Math.max(maxReads, loadManifest.mock.calls.length);
    }
    expect(maxReads).toBeLessThanOrEqual(limit + 1);

    // The deepest version still restores the right content.
    // sessionEntries[i] committed edit i + 1.
    const deepest = sessionEntries[limit]!;
    const path = FILES[(limit + 1) % FILES.length]!;
    const bytes = await fix.restoreService.fetchContent(deepest.id, path);
    expect(new TextDecoder().decode(bytes)).toBe(`${path} v${limit + 1}`);
  });

  it('scheduled FULL due when the limit is reached runs exactly one scheduled FULL', async () => {
    useClock();
    const limit = 50;
    const fix = await restart(await seedChain(limit - 1), limit);
    await fsmReady(fix);

    // This INC brings the chain to the limit.
    const atLimit = await editCycle(fix, 1);
    expect(atLimit.run).toEqual({ kind: 'inc', reason: null });
    const fullsBefore = indexEntries(fix).filter((e) => e.type === 'full').length;

    // The weekly slot arrives with an edit pending: the FSM picks the scheduled FULL.
    editAndQueue(fix, 2);
    vi.setSystemTime(fix.fsm.getNextScheduledFullAt());
    fix.fsm.tick();
    expect(fix.fsm.getPendingBackup()).toEqual({ type: 'full', reason: 'scheduled' });
    const scheduled = await fix.runPendingBackup();
    expect(scheduled.run).toEqual({ kind: 'full', reason: 'scheduled' });
    expect(scheduled.result.fullReason).toBe('scheduled');
    const full = newest(fix);

    // No chain-limit FULL follows: the next edit is an INC on the scheduled FULL.
    const after = await editCycle(fix, 3);
    expect(after.run).toEqual({ kind: 'inc', reason: null });
    expect(newest(fix).parent_id).toBe(full.id);
    expect(indexEntries(fix).filter((e) => e.type === 'full')).toHaveLength(fullsBefore + 1);
  });

  it('deleted manifest raises CHAIN_RECOVERY and runs a chain_repair FULL', async () => {
    useClock();
    const seed = await seedChain(5);
    const lost = indexEntries(seed)[2]!;
    seed.mockDropbox.store.delete(seed.paths.snapshot(lost.id));
    const fix = await restart(seed, 50);
    await fsmReady(fix);

    const { run } = await editCycle(fix, 1);

    expect(run).toEqual({ kind: 'full', reason: 'chain_repair' });
    expect(fix.chainCorruptions).toHaveLength(1);
    expect(fix.chainCorruptions[0]).toMatchObject({ reason: 'missing_manifest', missingId: lost.id });
    expect(chainRecoveryBanner(fix)).toBe(true);
    expect(newest(fix).type).toBe('full');
    expect(fix.lastCommit).toEqual({ full: Date.now(), inc: null });

    // The repaired chain takes INCs again.
    const next = await editCycle(fix, 2);
    expect(next.run).toEqual({ kind: 'inc', reason: null });
  });

  it('startup chain check on a long chain makes 1 listFolder call and 0 manifest downloads', async () => {
    useClock();
    const limit = 50;
    const fix = await restart(await seedChain(limit + 30), limit);
    await fsmReady(fix);
    const listFolder = vi.spyOn(fix.mockDropbox, 'listFolder');
    const downloadsBefore = fix.mockDropbox.downloadLog.length;

    const { run } = await editCycle(fix, 1);

    expect(run.kind).toBe('full');
    expect(listFolder).toHaveBeenCalledOnce();
    expect(listFolder.mock.calls[0]![0]).toBe('test-vault/snapshots');
    const snapshotsPrefix = 'test-vault/snapshots/';
    const manifestDownloads = fix.mockDropbox.downloadLog
      .slice(downloadsBefore)
      .filter((p) => p.startsWith(snapshotsPrefix));
    expect(manifestDownloads).toEqual([]);
  });
});
