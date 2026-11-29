// Shared fixture for the manifest-cache end-to-end tests (spec 003 T4.2).
//
// Why it exists: the e2e scenarios are split by theme (session reuse, restart,
// identity, damage), and all of them need the same moves: build a real backup
// history through the harness, start another "device" or a restart on the same
// plugin-folder adapter, run a real HistoryLoader over the real ManifestCache,
// count what Dropbox served, and park chosen manifest downloads on deferreds.
// Everything is driven by deferreds, whenIdle() and Date-only fake timers;
// nothing waits on the wall clock.

import { afterEach, beforeEach, vi } from 'vitest';
import { FakeDataAdapter } from '../fixtures/fake-data-adapter';
import { HistoryLoader, type HistoryLoadHandlers, type HistoryLoadResult } from '../../src/services/HistoryLoader';
import { createArchivistFixture, MANIFEST_CACHE_DIR, type Fixture, type FixtureConfig, type SnapshotIndex } from './_harness';

export const START = '2026-03-02T10:00:00.000Z';
export const NOTE_A = 'notes/a.md';
export const NOTE_B = 'notes/b.md';
export const META_PATH = `${MANIFEST_CACHE_DIR}/meta.json`;

/** Date-only fake timers plus the `window` the disk store and HistoryLoader use; call at describe level. */
export function useCacheTestClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(START));
    vi.stubGlobal('window', globalThis);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
}

export function setMinutesAfterStart(minutes: number): void {
  vi.setSystemTime(new Date(new Date(START).getTime() + minutes * 60_000));
}

// ---------------------------------------------------------------------------
// Fixtures and backup history
// ---------------------------------------------------------------------------

export async function deviceOn(disk: FakeDataAdapter, extra: Partial<FixtureConfig> = {}): Promise<Fixture> {
  return createArchivistFixture({
    manifestDisk: disk,
    initialFiles: [
      { path: NOTE_A, content: 'a v1' },
      { path: NOTE_B, content: 'b v1' },
    ],
    ...extra,
  });
}

/** A restart (same disk) or another device (fresh disk) on a copy of `from`'s Dropbox state. */
export async function reopen(from: Fixture, disk: FakeDataAdapter, extra: Partial<FixtureConfig> = {}): Promise<Fixture> {
  return deviceOn(disk, { dropbox: { files: new Map(from.mockDropbox.store) }, ...extra });
}

export function editAndQueue(fix: Fixture, path: string, content: string): void {
  fix.editFile(path, content);
  fix.pluginStore.queue.entries.push({
    id: crypto.randomUUID(),
    type: 'modify',
    path,
    prev_path: null,
    observed_at: new Date().toISOString(),
  });
}

/** Snapshot ids in the Dropbox index, oldest first. */
export function snapshotIds(fix: Fixture): string[] {
  const index = fix.mockDropbox.readJson<SnapshotIndex>(fix.paths.snapshotIndex());
  return (index?.snapshots ?? []).map((s) => s.id);
}

/** full + 3 incs (a, b, a edited), 15 minutes apart. Returns the ids oldest first; the cache is idle. */
export async function buildHistory(fix: Fixture): Promise<string[]> {
  await fix.triggerFull();
  const edits: Array<[string, string]> = [[NOTE_A, 'a v2'], [NOTE_B, 'b v2'], [NOTE_A, 'a v3']];
  for (const [i, [path, content]] of edits.entries()) {
    setMinutesAfterStart(15 * (i + 1));
    editAndQueue(fix, path, content);
    await fix.triggerInc();
  }
  await fix.manifestCache.whenIdle();
  return snapshotIds(fix);
}

/** A device whose history is built and whose disk holds every committed manifest. */
export async function warmDevice(extra: Partial<FixtureConfig> = {}): Promise<{ fix: Fixture; disk: FakeDataAdapter; ids: string[] }> {
  const disk = new FakeDataAdapter();
  const fix = await deviceOn(disk, extra);
  const ids = await buildHistory(fix);
  return { fix, disk, ids };
}

// ---------------------------------------------------------------------------
// History loads and Dropbox accounting
// ---------------------------------------------------------------------------

export function historyLoaderFor(fix: Fixture): HistoryLoader {
  return new HistoryLoader({ source: fix.manifestCache, logger: fix.logger, yieldToHost: () => Promise.resolve() });
}

export function loadHistory(fix: Fixture, path: string, handlers: HistoryLoadHandlers = {}): Promise<HistoryLoadResult> {
  return historyLoaderFor(fix).load(path, handlers);
}

function isManifestPath(fix: Fixture, path: string): boolean {
  const folder = fix.paths.snapshot('x').slice(0, -'x.json'.length);
  return path.startsWith(folder);
}

export function manifestDownloads(fix: Fixture): string[] {
  return fix.mockDropbox.downloadLog.filter((p) => isManifestPath(fix, p));
}

export function indexDownloads(fix: Fixture): number {
  return fix.mockDropbox.downloadLog.filter((p) => p === fix.paths.snapshotIndex()).length;
}

export interface DownloadDelta<T> {
  value: T;
  /** Snapshot ids whose manifest Dropbox served during the work. */
  manifests: string[];
  indexLoads: number;
}

/** What `work` downloaded: manifest ids and index loads, as a delta around it. */
export async function downloadsDuring<T>(fix: Fixture, work: () => Promise<T>): Promise<DownloadDelta<T>> {
  const manifestsBefore = manifestDownloads(fix).length;
  const indexBefore = indexDownloads(fix);
  const value = await work();
  const manifests = manifestDownloads(fix).slice(manifestsBefore).map((p) => idOf(p));
  return { value, manifests, indexLoads: indexDownloads(fix) - indexBefore };
}

function idOf(manifestPath: string): string {
  return manifestPath.slice(manifestPath.lastIndexOf('/') + 1, -'.json'.length);
}

// ---------------------------------------------------------------------------
// Plugin-folder inspection
// ---------------------------------------------------------------------------

/** File names in the manifest-cache folder, sorted. */
export async function cacheFolderFiles(disk: FakeDataAdapter): Promise<string[]> {
  if (!(await disk.exists(MANIFEST_CACHE_DIR))) return [];
  const { files } = await disk.list(MANIFEST_CACHE_DIR);
  return files.map((p) => p.slice(p.lastIndexOf('/') + 1)).sort();
}

export function cacheFileOf(id: string): string {
  return `${MANIFEST_CACHE_DIR}/${id}.json`;
}

export function manifestFileNames(ids: string[]): string[] {
  return [...ids.map((id) => `${id}.json`), 'meta.json'].sort();
}

/** The manifest Dropbox holds for `id`, parsed. */
export function dropboxManifest(fix: Fixture, id: string): Record<string, unknown> {
  const manifest = fix.mockDropbox.readJson<Record<string, unknown>>(fix.paths.snapshot(id));
  if (!manifest) throw new Error(`no manifest on Dropbox for ${id}`);
  return manifest;
}

// ---------------------------------------------------------------------------
// Deferred Dropbox: park chosen manifest downloads
// ---------------------------------------------------------------------------

interface Parked {
  reached: Promise<void>;
  arrive(): void;
  gate: Promise<void>;
  open(): void;
}

function parked(): Parked {
  let arrive = (): void => undefined;
  let open = (): void => undefined;
  const reached = new Promise<void>((r) => { arrive = r; });
  const gate = new Promise<void>((r) => { open = r; });
  return { reached, arrive, gate, open };
}

export interface ManifestGate {
  /** Resolves once the held download of `id` was requested. */
  reached(id: string): Promise<void>;
  release(id: string): void;
  releaseAll(): void;
  /** Ids released so far, in release order. */
  readonly released: string[];
}

/**
 * Wraps the fixture's mock Dropbox so the FIRST download of each held id parks
 * until released; it then reads the store at release time (so a prune while
 * parked is seen). Later downloads and every other path pass straight through.
 */
export function holdManifests(fix: Fixture, ids: string[]): ManifestGate {
  const holds = new Map(ids.map((id) => [fix.paths.snapshot(id), { id, slot: parked(), used: false }]));
  const released: string[] = [];
  const original = fix.mockDropbox.downloadJson.bind(fix.mockDropbox);
  fix.mockDropbox.downloadJson = async <T>(path: string): Promise<T> => {
    const hold = holds.get(path);
    if (hold && !hold.used) {
      hold.used = true;
      hold.slot.arrive();
      await hold.slot.gate;
    }
    return original<T>(path);
  };
  const slotOf = (id: string): Parked => {
    const hold = holds.get(fix.paths.snapshot(id));
    if (!hold) throw new Error(`no hold for ${id}`);
    return hold.slot;
  };
  return {
    reached: (id) => slotOf(id).reached,
    release: (id) => { released.push(id); slotOf(id).open(); },
    releaseAll: () => {
      for (const { id } of holds.values()) {
        if (released.includes(id)) continue;
        released.push(id);
        slotOf(id).open();
      }
    },
    released,
  };
}

/** Lets pending promise chains run, up to `rounds` zero-delay macrotask turns, until `done()` holds. No wall-clock wait. */
export async function settleUntil(done: () => boolean, rounds = 200): Promise<void> {
  for (let i = 0; i < rounds && !done(); i++) await new Promise<void>((r) => setTimeout(r, 0));
  if (!done()) throw new Error('condition not reached');
}
