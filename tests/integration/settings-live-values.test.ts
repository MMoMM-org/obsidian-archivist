// Settings live values end to end (spec 007 T4.2, #187).
//
// Why it exists: the unit tests prove each piece of spec 007 alone (probe,
// profile, estimator, service, tab). This file runs them together along the
// SDD Runtime View — the real ArchivistSettingTab with the real Retention
// section, the real SettingsLiveValues, StorageProbe, historyProfile and
// estimator — and fakes only the boundaries: the Dropbox listing (a scripted,
// deferred listFolderMeasured, or the integration harness's in-memory
// Dropbox), the local index stats, and Obsidian's keyed render runtime.
//
// Flows covered:
//   - Primary: open → "not measured yet" → the listing lands → usage and
//     estimate rows show values, while a text input being edited keeps its
//     Setting (identity) and nothing is written to settings (PRD AC-F1.5).
//   - Secondary: a committed backup → invalidate('backup_succeeded') →
//     refresh(); while shown the tab measures again and the row changes,
//     while hidden nothing is listed (PRD AC-F1.6).
//   - Usage over the warning threshold shows the STORAGE banner, and the
//     scheduler and backup path still run and commit (PRD AC-F2.6).
//
// The Setting-identity check relies on this file's emulation of Obsidian's
// keyed render (rowKey + the `mounted` map in renderPass), a stand-in for the
// real runtime — it proves the tab keeps row keys stable across update(), not
// Obsidian-level behaviour. The typed text itself is not modelled: the mock
// text control holds no value, so only identity and "no write" are asserted.
//
// The backup-success steps call invalidate() then refresh() in the order
// main.ts does after a committed backup; the plugin-level wiring of that
// order is covered by tests/lifecycle/settings-live-values-wiring.test.ts.
//
// References: SDD 007 Runtime View (Primary flow, Secondary flow); PRD
// AC-F1.5, AC-F1.6, AC-F2.6.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Plugin, SettingDefinition, SettingDefinitionGroup } from 'obsidian';
import { Setting, _reconcileRenderRow, type MockEl } from '../fixtures/obsidian-mock';
import { ArchivistSettingTab } from '../../src/ui/SettingsTab';
import type { NoticeCenter } from '../../src/ui/NoticeCenter';
import type { SettingsContext } from '../../src/ui/settings/context';
import { SettingsLiveValues } from '../../src/services/SettingsLiveValues';
import { StorageProbe } from '../../src/services/StorageProbe';
import { vaultStatsOf, type VaultStats } from '../../src/services/retention/historyProfile';
import { estimateRetention } from '../../src/services/retention/estimator';
import type { DropboxClient, ListFolderEntry, MeasuredListing } from '../../src/infra/DropboxClient';
import type { Logger } from '../../src/infra/Logger';
import { DEFAULT_SETTINGS, type PluginSettings } from '../../src/model/Settings';
import { S } from '../../src/ui/strings';
import { createArchivistFixture, type Fixture } from './_harness';

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const NOW_MS = Date.parse('2026-12-15T12:00:00Z');
const DAY_MS = 86_400_000;
/** Matches SettingsTab's update() debounce. */
const UPDATE_DEBOUNCE_MS = 150;

const VAULT_PREFIX = 'my-vault';
const ROOT = '/My-Vault';
const EDITED_KEY = 'advanced.vault_prefix';

// ---------------------------------------------------------------------------
// Scripted Dropbox listing
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** listFolderMeasured answers the n-th call with the n-th scripted listing, when the test resolves it. */
class ScriptedDropbox {
  readonly calls: Array<{ path: string; recursive: boolean | undefined }> = [];
  private readonly pending: Array<Deferred<MeasuredListing>> = [];

  listFolderMeasured(path: string, opts?: { recursive?: boolean }): Promise<MeasuredListing> {
    this.calls.push({ path, recursive: opts?.recursive });
    const next = deferred<MeasuredListing>();
    this.pending.push(next);
    return next.promise;
  }

  /** Resolves the oldest listing request still open. */
  answer(listing: MeasuredListing): void {
    const next = this.pending.shift();
    if (!next) throw new Error('no listing request is open');
    next.resolve(listing);
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Snapshot id (YYYY-MM-DDThh-mm-<type>) for an epoch ms on the minute. */
function snapshotId(ms: number, type: 'full' | 'inc'): string {
  return `${iso(ms).slice(0, 16).replace(':', '-')}-${type}`;
}

function hashOf(n: number): string {
  return n.toString(16).padStart(64, '0');
}

/**
 * Eight days of history: a FULL eight days ago, one INC per day since, one
 * new blob per day, plus `blobBytes` of older content and the root files.
 * History window: 7 days (the profile caps at a week).
 */
function historyListing(blobBytes: number): MeasuredListing {
  const entries: ListFolderEntry[] = [
    { tag: 'folder', path: `${ROOT}/snapshots` },
    { tag: 'file', path: `${ROOT}/HEAD.json`, size: 200, server_modified: iso(NOW_MS - DAY_MS) },
    { tag: 'file', path: `${ROOT}/snapshot_index.json`, size: 4_000, server_modified: iso(NOW_MS - DAY_MS) },
    { tag: 'file', path: `${ROOT}/content/00/${hashOf(0)}`, size: blobBytes, server_modified: iso(NOW_MS - 8 * DAY_MS) },
  ];
  const fullAt = NOW_MS - 8 * DAY_MS;
  entries.push({ tag: 'file', path: `${ROOT}/snapshots/${snapshotId(fullAt, 'full')}.json`, size: 160_000, server_modified: iso(fullAt + 60_000) });
  for (let day = 7; day >= 1; day--) {
    const at = NOW_MS - day * DAY_MS;
    entries.push({ tag: 'file', path: `${ROOT}/snapshots/${snapshotId(at, 'inc')}.json`, size: 4_000, server_modified: iso(at + 60_000) });
    entries.push({ tag: 'file', path: `${ROOT}/content/00/${hashOf(day)}`, size: 5 * MB, server_modified: iso(at + 30_000) });
  }
  return { entries, requests: 2 };
}

function totalBytes(listing: MeasuredListing): number {
  return listing.entries.reduce((sum, e) => sum + (e.tag === 'file' ? e.size ?? 0 : 0), 0);
}

// ---------------------------------------------------------------------------
// Tab harness — real tab + real live-values stack, fake Obsidian surfaces
// ---------------------------------------------------------------------------

type ListingSource = Pick<DropboxClient, 'listFolderMeasured'>;

interface LiveHarness {
  /** The mock base class records update() calls and keeps the last build in settingItems. */
  tab: ArchivistSettingTab & { _updateCalls: number };
  ctx: SettingsContext;
  live: SettingsLiveValues;
  logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn>; debug: ReturnType<typeof vi.fn> };
  /** What Obsidian's keyed runtime holds: row key → Setting, across update(). */
  mounted: Map<string, Setting>;
}

interface LiveHarnessOptions {
  dropbox: ListingSource;
  vaultPrefix: string;
  settings: PluginSettings;
  loadVaultStats: () => Promise<VaultStats | null>;
}

/** Built like main.ts Step 15: the context is pre-populated from live.current() before the tab exists. */
function buildTab(opts: LiveHarnessOptions): LiveHarness {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const cachedRef = { settings: opts.settings };
  const live = new SettingsLiveValues({
    probe: new StorageProbe({ dropbox: opts.dropbox, vaultPrefix: opts.vaultPrefix }),
    loadVaultStats: opts.loadVaultStats,
    getRetention: () => cachedRef.settings.retention,
    connected: true,
    logger: logger as unknown as Logger,
  });
  const ctx: SettingsContext = {
    getSettings: () => cachedRef.settings,
    updateSettings: async (patch) => {
      cachedRef.settings = { ...cachedRef.settings, ...patch };
    },
    deviceDesignated: true,
    dropboxAccountEmail: 'me@example.com',
    liveValues: live.current(),
    live: { fetch: () => live.refresh(), current: () => live.current() },
    device: {
      isDesignated: async () => true,
      takeOwnership: async () => {},
      releaseOwnership: async () => {},
    },
    dropbox: { getAccountEmail: async () => 'me@example.com', disconnect: async () => {} },
    oauth: { isConnected: async () => true, beginAuth: async () => {} },
    estimateRetention,
    confirm: async () => true,
    manifestCache: { clear: async () => {} },
  };
  const plugin = {
    manifest: { id: 'archivist', dir: '.obsidian/plugins/archivist', name: 'Archivist', version: '0.12.0' },
  } as unknown as Plugin;
  const noticeCenter = {
    getPersistentBanners: () => [],
    subscribePersistentBanners: () => () => {},
  } as unknown as NoticeCenter;
  const tab = new ArchivistSettingTab({} as App, { plugin, noticeCenter, context: ctx, logger, register: () => {} });
  return { tab: tab as LiveHarness['tab'], ctx, live, logger, mounted: new Map() };
}

function allRows(groups: SettingDefinitionGroup[]): SettingDefinition[] {
  return groups.flatMap((g) => (g.items ?? []) as SettingDefinition[]);
}

function rowKey(row: SettingDefinition): string {
  return row.control?.key ?? row.name;
}

/**
 * One render pass of Obsidian's keyed runtime over `groups`: a row whose key
 * survives keeps its Setting; render rows are reconciled on that Setting. Rendering the header row starts the
 * tab's async-field fetch, as in Obsidian.
 */
function renderPass(h: LiveHarness, groups: SettingDefinitionGroup[]): void {
  const keys = new Set<string>();
  for (const row of allRows(groups)) {
    const key = rowKey(row);
    keys.add(key);
    let setting = h.mounted.get(key);
    if (!setting) {
      setting = new Setting({});
      h.mounted.set(key, setting);
    }
    if ('render' in row && typeof row.render === 'function') {
      _reconcileRenderRow(setting, row as unknown as Parameters<typeof _reconcileRenderRow>[1]);
    }
  }
  for (const key of [...h.mounted.keys()]) if (!keys.has(key)) h.mounted.delete(key);
}

/** Opens the tab: Obsidian builds the definitions and renders them. */
function open(h: LiveHarness): void {
  renderPass(h, h.tab.getSettingDefinitions() as SettingDefinitionGroup[]);
}

/**
 * Lets a settled fetch finish, fires the debounced update(), and renders its
 * result while the tab is shown (a hidden tab's update() only re-indexes the
 * definitions in Obsidian; nothing is rendered).
 */
async function settleAndRender(h: LiveHarness): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  const updatesBefore = h.tab._updateCalls;
  await vi.advanceTimersByTimeAsync(UPDATE_DEBOUNCE_MS);
  if (h.tab._updateCalls > updatesBefore && h.tab.containerEl.isShown()) {
    renderPass(h, h.tab.settingItems as SettingDefinitionGroup[]);
    await vi.advanceTimersByTimeAsync(0);
  }
}

function currentGroups(h: LiveHarness): SettingDefinitionGroup[] {
  return h.tab._updateCalls > 0
    ? (h.tab.settingItems as SettingDefinitionGroup[])
    : (h.tab.getSettingDefinitions() as SettingDefinitionGroup[]);
}

function retentionRows(h: LiveHarness): SettingDefinition[] {
  const group = currentGroups(h).find((g) => g.heading === S.SETTINGS_SECTION_RETENTION);
  if (!group) throw new Error('no Retention group');
  return (group.items ?? []) as SettingDefinition[];
}

/** Text the mounted Setting for a static row currently shows. */
function shownText(h: LiveHarness, name: string): string {
  const setting = h.mounted.get(name);
  if (!setting) throw new Error(`row ${name} is not mounted`);
  return (setting.settingEl as unknown as MockEl)
    .querySelectorAll('.archivist-static-text')
    .map((p) => p.textContent)
    .join('\n');
}

const usageText = (h: LiveHarness): string => shownText(h, 'static:Retention:0');
const estimateText = (h: LiveHarness): string => shownText(h, 'static:Retention:1');

function hasStorageBanner(h: LiveHarness): boolean {
  return retentionRows(h).some((row) => row.name === 'banner:STORAGE');
}

function setShown(h: LiveHarness, shown: boolean): void {
  (h.tab.containerEl as unknown as { _shown: boolean })._shown = shown;
}

function measuredLogs(h: LiveHarness): unknown[] {
  return h.logger.debug.mock.calls.filter(([event]) => event === 'storage_measured').map(([, data]) => data);
}

/** The usage row's text for a measured, just-now value. */
function usageLine(used: string, percent: number): string {
  return `Storage in use: ${used} GB of 200 GB (${percent} %), measured just now.`;
}

const STATS: VaultStats = { vault_bytes: 2 * GB, file_count: 5_000 };
const ESTIMATE_RE = /^Estimate: about \d+ snapshots kept, about [\d.]+ GB\. Based on this vault's size and its backups over the last 7 days\.$/;

function scriptedTab(dropbox: ScriptedDropbox, settings: PluginSettings = DEFAULT_SETTINGS): LiveHarness {
  const s = structuredClone(settings);
  s.advanced.vault_prefix = VAULT_PREFIX;
  return buildTab({ dropbox, vaultPrefix: VAULT_PREFIX, settings: s, loadVaultStats: async () => STATS });
}

// ---------------------------------------------------------------------------
// Primary and secondary flows over a scripted listing
// ---------------------------------------------------------------------------

describe('Settings live values end to end — scripted Dropbox listing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('open → "not measured yet" → the listing lands → usage and estimate show values; an input being edited keeps its Setting and writes nothing', async () => {
    const dropbox = new ScriptedDropbox();
    const h = scriptedTab(dropbox);
    const listing = historyListing(3 * GB);

    open(h);
    expect(usageText(h)).toBe(S.SETTINGS_STORAGE_USAGE_UNMEASURED);
    expect(estimateText(h)).toBe(S.SETTINGS_RETENTION_ESTIMATE_NO_HISTORY);
    expect(dropbox.calls).toEqual([{ path: VAULT_PREFIX, recursive: true }]);

    // The owner types into the vault-folder input while the listing runs.
    const editedSetting = h.mounted.get(EDITED_KEY);
    if (!editedSetting) throw new Error('vault-folder input is not mounted');

    dropbox.answer(listing);
    await settleAndRender(h);

    expect(h.tab._updateCalls).toBe(1);
    expect(usageText(h)).toBe(usageLine('3.0', 2));
    expect(h.ctx.liveValues.usage).toEqual({ state: 'measured', bytes: totalBytes(listing), measured_at: NOW_MS });
    expect(estimateText(h)).toMatch(ESTIMATE_RE);
    expect(hasStorageBanner(h)).toBe(false);
    // Keyed re-render (harness emulation): same Setting, nothing was written.
    expect(h.mounted.get(EDITED_KEY)).toBe(editedSetting);
    expect(h.tab.getControlValue(EDITED_KEY)).toBe(VAULT_PREFIX);
    // The header render after update() reuses the fresh value: one listing, no update loop.
    expect(dropbox.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('a retention edit re-estimates on the next build from the stored profile, without a listing', async () => {
    const dropbox = new ScriptedDropbox();
    const h = scriptedTab(dropbox);
    open(h);
    dropbox.answer(historyListing(3 * GB));
    await settleAndRender(h);
    const before = estimateText(h);

    await h.tab.setControlValue('retention.daily_days', 90);
    await settleAndRender(h);

    expect(estimateText(h)).toMatch(ESTIMATE_RE);
    expect(estimateText(h)).not.toBe(before);
    expect(dropbox.calls).toHaveLength(1);
  });

  it('a committed backup with the tab shown measures again (after_backup) and the usage row changes', async () => {
    const dropbox = new ScriptedDropbox();
    const h = scriptedTab(dropbox);
    const first = historyListing(3 * GB);
    const second = historyListing(5 * GB);
    open(h);
    dropbox.answer(first);
    await settleAndRender(h);
    expect(usageText(h)).toBe(usageLine('3.0', 2));

    // main.ts after a committed backup: invalidate, then refresh the tab.
    h.live.invalidate('backup_succeeded');
    const refreshed = h.tab.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(dropbox.calls).toHaveLength(2);
    // Until the new listing lands, the last good value stays.
    expect(h.ctx.liveValues.usage).toMatchObject({ state: 'measured', bytes: totalBytes(first) });

    dropbox.answer(second);
    await refreshed;
    await settleAndRender(h);

    expect(usageText(h)).toBe(usageLine('5.0', 3));
    expect(estimateText(h)).toMatch(ESTIMATE_RE);
    expect(measuredLogs(h)).toEqual([
      expect.objectContaining({ trigger: 'settings_opened' }),
      expect.objectContaining({ trigger: 'after_backup', bytes: totalBytes(second) }),
    ]);
  });

  it('a committed backup with the tab hidden lists nothing; the next open measures', async () => {
    const dropbox = new ScriptedDropbox();
    const h = scriptedTab(dropbox);
    open(h);
    dropbox.answer(historyListing(3 * GB));
    await settleAndRender(h);

    setShown(h, false);
    h.live.invalidate('backup_succeeded');
    await h.tab.refresh();
    await settleAndRender(h);
    expect(dropbox.calls).toHaveLength(1);

    setShown(h, true);
    open(h);
    await vi.advanceTimersByTimeAsync(0);
    expect(dropbox.calls).toHaveLength(2);
    dropbox.answer(historyListing(5 * GB));
    await settleAndRender(h);
    expect(usageText(h)).toBe(usageLine('5.0', 3));
  });

  it('usage at or above warn % of the cap shows the STORAGE banner once measured', async () => {
    const dropbox = new ScriptedDropbox();
    const h = scriptedTab(dropbox); // 200 GB cap, warn at 80 % → 160 GB
    open(h);
    expect(hasStorageBanner(h)).toBe(false);

    dropbox.answer(historyListing(170 * GB));
    await settleAndRender(h);

    expect(hasStorageBanner(h)).toBe(true);
    expect(usageText(h)).toBe(usageLine('170.0', 85));
  });
});

// ---------------------------------------------------------------------------
// Over the threshold, the backup path is unaffected
// ---------------------------------------------------------------------------

/** 1 KiB, in GB: the harness's few-KB backup crosses it, so usage is over the threshold. */
const TINY_CAP_GB = 1 / (1024 * 1024);

function snapshotCount(fix: Fixture): number {
  return fix.mockDropbox.readJson<{ snapshots: unknown[] }>(fix.paths.snapshotIndex())?.snapshots.length ?? 0;
}

describe('Settings live values end to end — backup over the storage threshold', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('with the STORAGE banner shown, the scheduler still starts a backup and it commits; the tab re-measures after it', async () => {
    const fix = await createArchivistFixture({
      initialFiles: [
        { path: 'notes/a.md', content: '# A\n'.repeat(200) },
        { path: 'notes/b.md', content: '# B\n'.repeat(200) },
      ],
      settings: {
        schedule: { ...DEFAULT_SETTINGS.schedule, startup_grace_minutes: 0, quiet_after_event_minutes: 0 },
        retention: { ...DEFAULT_SETTINGS.retention, storage_hard_limit_gb: TINY_CAP_GB, storage_warn_at_percent: 50 },
      },
    });
    await fix.triggerFull();
    const h = buildTab({
      dropbox: fix.mockDropbox,
      vaultPrefix: 'test-vault',
      settings: fix.pluginStore.settings,
      loadVaultStats: async () => vaultStatsOf(fix.pluginStore.index),
    });

    open(h);
    await settleAndRender(h);
    const firstUsage = h.live.current().usage;
    if (firstUsage.state !== 'measured') throw new Error('usage was not measured');
    expect(firstUsage.bytes).toBeGreaterThan(TINY_CAP_GB * GB * 0.5);
    expect(hasStorageBanner(h)).toBe(true);

    // Over the threshold: the scheduler still starts a backup and it commits.
    fix.fsm.onLayoutReady();
    await vi.waitFor(() => expect(fix.fsm.getState()).toBe('READY'));
    fix.editFile('notes/a.md', '# A edited\n'.repeat(400));
    fix.pluginStore.queue.entries.push({
      id: crypto.randomUUID(), type: 'modify', path: 'notes/a.md', prev_path: null, observed_at: new Date().toISOString(),
    });
    expect(fix.fsm.triggerBackupNow('inc')).toBe('started');
    const { run } = await fix.runPendingBackup();
    expect(run.kind).toBe('inc');
    expect(snapshotCount(fix)).toBe(2);
    expect(fix.fsm.getState()).toBe('READY');

    // main.ts after the committed backup: invalidate, then refresh the shown tab.
    h.live.invalidate('backup_succeeded');
    await h.tab.refresh();
    await settleAndRender(h);
    const secondUsage = h.live.current().usage;
    if (secondUsage.state !== 'measured') throw new Error('usage was not re-measured');
    expect(secondUsage.bytes).toBeGreaterThan(firstUsage.bytes);
    expect(hasStorageBanner(h)).toBe(true);
  });
});
