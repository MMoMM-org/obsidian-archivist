// T3.1 (spec 002) — declarative ArchivistSettingTab contract.
//
// The tab runs the header, the top banners and the five real sections through
// a fresh DefinitionBuilderHost on every getSettingDefinitions() call, and
// routes Obsidian's getControlValue / setControlValue back to the emitting
// spec through the per-build key registry. These tests drive the tab the way
// Obsidian does (definitions → control get/set → debounced update()) against
// the vitest obsidian mock; no DOM beyond the mock Setting is involved.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  App,
  Plugin,
  Setting as ObsidianSetting,
  SettingDefinition,
  SettingDefinitionGroup,
  SettingDefinitionRender,
  SettingGroup,
} from 'obsidian';
import { Setting, type MockEl } from '../fixtures/obsidian-mock';
import { ArchivistSettingTab, persistentToBannerSpec } from '../../src/ui/SettingsTab';
import type { NoticeCenter, PersistentBanner } from '../../src/ui/NoticeCenter';
import type { LiveValues, SettingsContext } from '../../src/ui/settings/context';
import type { Logger } from '../../src/infra/Logger';
import { DEFAULT_SETTINGS, type PluginSettings } from '../../src/model/Settings';
import { S } from '../../src/ui/strings';
import { measuredLive, staticLive, UNMEASURED } from '../fixtures/settings-live';
import { SettingsLiveValues } from '../../src/services/SettingsLiveValues';
import type { StorageListingSummary } from '../../src/services/StorageProbe';

const GB = 1024 * 1024 * 1024;
const UPDATE_DEBOUNCE_MS = 150;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  tab: ArchivistSettingTab & { _updateCalls: number; containerEl: unknown };
  ctx: SettingsContext;
  /** Call recorders only; the promises the context returns come from plain functions (see makeHarness). */
  updateSettings: ReturnType<typeof vi.fn>;
  takeOwnership: ReturnType<typeof vi.fn>;
  releaseOwnership: ReturnType<typeof vi.fn>;
  /** Fake plugin logger; every method is a spy. */
  logger: { [K in keyof Logger]: ReturnType<typeof vi.fn> };
  /** Makes every later updateSettings() call reject with `err`. */
  failSaves: (err: Error) => void;
  /** Makes every later takeOwnership() call reject with `err`. */
  failTakeOwnership: (err: Error) => void;
  setBanners: (banners: PersistentBanner[]) => void;
  /** Sets the banners and notifies every live NoticeCenter subscriber. */
  emitBanners: (banners: PersistentBanner[]) => void;
  /** Number of live NoticeCenter banner subscribers. */
  subscriberCount: () => number;
  /** Teardowns the tab handed to deps.register, in order. */
  teardowns: Array<() => void>;
}

interface HarnessOptions {
  settings?: (s: PluginSettings) => void;
  usedBytes?: number;
  deviceDesignated?: boolean;
  banners?: PersistentBanner[];
}

function cloneDefaults(): PluginSettings {
  return structuredClone(DEFAULT_SETTINGS);
}

function makeHarness(opts: HarnessOptions = {}): Harness {
  let settings = cloneDefaults();
  opts.settings?.(settings);
  let banners = opts.banners ?? [];

  // vi.fn() attaches settle handlers to the promises it returns, which would
  // mask an unhandled rejection. The spies only record calls; the promise is
  // built by a plain function so a rejection stays observable to Node.
  const updateSettings = vi.fn();
  const takeOwnership = vi.fn();
  const releaseOwnership = vi.fn();
  let saveError: Error | null = null;
  let takeError: Error | null = null;

  const ctx: SettingsContext = {
    getSettings: () => settings,
    updateSettings: (patch) => {
      updateSettings(patch);
      if (saveError) return Promise.reject(saveError);
      settings = { ...settings, ...patch };
      return Promise.resolve();
    },
    deviceDesignated: opts.deviceDesignated ?? true,
    dropboxAccountEmail: null,
    device: {
      isDesignated: async () => true,
      takeOwnership: () => {
        takeOwnership();
        return takeError ? Promise.reject(takeError) : Promise.resolve();
      },
      releaseOwnership: () => {
        releaseOwnership();
        return Promise.resolve();
      },
    },
    dropbox: {
      getAccountEmail: async () => null,
      disconnect: async () => {},
    },
    oauth: {
      isConnected: async () => false,
      beginAuth: async () => {},
    },
    ...staticLive(opts.usedBytes === undefined ? UNMEASURED : measuredLive(opts.usedBytes)),
    estimateRetention: () => ({ snapshots: 0, gb: 0 }),
    confirm: async () => true,
    manifestCache: { clear: async () => {} },
  };

  let subscribers: Array<() => void> = [];
  const noticeCenter = {
    getPersistentBanners: () => banners,
    subscribePersistentBanners: (handler: () => void) => {
      subscribers.push(handler);
      return () => {
        subscribers = subscribers.filter((s) => s !== handler);
      };
    },
  } as unknown as NoticeCenter;
  const teardowns: Array<() => void> = [];

  const plugin = {
    manifest: {
      id: 'archivist',
      name: 'Archivist',
      version: '0.11.1',
      author: 'Marcus <marcus@example.org>',
      authorUrl: 'https://example.org/marcus',
    },
  } as unknown as Plugin;

  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const register = (fn: () => void): void => {
    teardowns.push(fn);
  };
  const tab = new ArchivistSettingTab({} as App, {
    plugin,
    noticeCenter,
    context: ctx,
    logger,
    register,
  }) as Harness['tab'];
  return {
    tab,
    ctx,
    logger,
    updateSettings,
    takeOwnership,
    releaseOwnership,
    failSaves: (err) => {
      saveError = err;
    },
    failTakeOwnership: (err) => {
      takeError = err;
    },
    setBanners: (next) => {
      banners = next;
    },
    emitBanners: (next) => {
      banners = next;
      for (const handler of [...subscribers]) handler();
    },
    subscriberCount: () => subscribers.length,
    teardowns,
  };
}

function groupsOf(tab: ArchivistSettingTab): SettingDefinitionGroup[] {
  return tab.getSettingDefinitions() as SettingDefinitionGroup[];
}

function itemsOf(group: SettingDefinitionGroup): SettingDefinition[] {
  return (group.items ?? []) as SettingDefinition[];
}

function namesOf(group: SettingDefinitionGroup): string[] {
  return itemsOf(group).map((d) => d.name);
}

function groupByHeading(tab: ArchivistSettingTab, heading: string): SettingDefinitionGroup {
  const group = groupsOf(tab).find((g) => g.heading === heading);
  if (!group) throw new Error(`no group "${heading}"`);
  return group;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets pending microtasks and Node's unhandled-rejection pass run. */
async function flushRejections(): Promise<void> {
  vi.useRealTimers();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------

describe('ArchivistSettingTab — getSettingDefinitions', () => {
  it('is synchronous: returns an array, not a Promise', () => {
    const { tab } = makeHarness();
    const result = tab.getSettingDefinitions();
    expect(Array.isArray(result)).toBe(true);
    expect(result).not.toBeInstanceOf(Promise);
  });

  it('returns six groups: untitled top, then the five sections in documented order', () => {
    const { tab } = makeHarness();
    const groups = groupsOf(tab);
    expect(groups.every((g) => g.type === 'group')).toBe(true);
    expect(groups.map((g) => g.heading)).toEqual([
      undefined,
      S.SETTINGS_SECTION_SCHEDULE,
      S.SETTINGS_SECTION_RETENTION,
      S.SETTINGS_SECTION_NOTIFICATIONS,
      S.SETTINGS_SECTION_ADVANCED,
      S.SETTINGS_SECTION_DROPBOX,
    ]);
  });

  it('top group holds the header followed by banners in getPersistentBanners() order', () => {
    const { tab } = makeHarness({
      banners: [
        { code: 'AUTH_LOST', message: 'auth lost' },
        { code: 'CHAIN_RECOVERY', message: 'recovering' },
      ],
    });
    const [top] = groupsOf(tab);
    expect(namesOf(top)).toEqual(['header', 'banner:AUTH_LOST', 'banner:CHAIN_RECOVERY']);
  });

  it('rebuilds the top banners from the latest getPersistentBanners() on each call', () => {
    const h = makeHarness({ banners: [{ code: 'AUTH_LOST', message: 'a' }] });
    h.tab.getSettingDefinitions();
    h.setBanners([]);
    const [top] = groupsOf(h.tab);
    expect(namesOf(top)).toEqual(['header']);
  });

  it('header row renders plugin name, version, author (email stripped) and docs link from the manifest', () => {
    const { tab } = makeHarness();
    const [top] = groupsOf(tab);
    const header = itemsOf(top)[0] as SettingDefinitionRender;
    const setting = new Setting({}).setName('header');
    header.render(setting as unknown as ObsidianSetting, {} as SettingGroup);

    const root = setting.settingEl as unknown as MockEl;
    const [box] = root.querySelectorAll('.archivist-version-header');
    expect(box.querySelectorAll('.archivist-plugin-name')[0].textContent).toBe('Archivist ');
    const links = box.querySelectorAll('a');
    expect(links.map((l) => l.textContent)).toEqual(['Marcus', 'Documentation']);
    expect(links[0].attrs.href).toBe('https://example.org/marcus');
    expect(links[1].attrs.href).toBe('https://github.com/MMoMM-org/obsidian-archivist#readme');
  });

  it('emits every section input as a control row keyed by its dotted path', () => {
    const { tab } = makeHarness();
    const keys = groupsOf(tab)
      .flatMap(itemsOf)
      .flatMap((d) => (d.control ? [d.control.key] : []));
    expect(keys).toEqual(
      expect.arrayContaining([
        'ui.device_designated',
        'schedule.full_cadence',
        'schedule.active_window_enabled',
        'retention.daily_days',
        'notifications.toast_on_error',
        'advanced.exclusion_globs',
        'advanced.vault_prefix',
        'advanced.chunk_size_mb',
      ]),
    );
  });

  it('places the STORAGE banner in the Retention group when usage is at the warn threshold', () => {
    const { tab } = makeHarness({
      settings: (s) => {
        s.retention.storage_hard_limit_gb = 10;
        s.retention.storage_warn_at_percent = 80;
      },
      usedBytes: 8 * GB,
    });
    expect(namesOf(groupByHeading(tab, S.SETTINGS_SECTION_RETENTION))).toContain('banner:STORAGE');
    const [top] = groupsOf(tab);
    expect(namesOf(top)).not.toContain('banner:STORAGE');
  });

  it('omits the STORAGE banner when usage is below the warn threshold', () => {
    const { tab } = makeHarness({
      settings: (s) => {
        s.retention.storage_hard_limit_gb = 10;
        s.retention.storage_warn_at_percent = 80;
      },
      usedBytes: 8 * GB - 1,
    });
    expect(namesOf(groupByHeading(tab, S.SETTINGS_SECTION_RETENTION))).not.toContain('banner:STORAGE');
  });

  it('omits the STORAGE banner when the hard limit is 0', () => {
    const { tab } = makeHarness({
      settings: (s) => {
        s.retention.storage_hard_limit_gb = 0;
      },
      usedBytes: 50 * GB,
    });
    expect(namesOf(groupByHeading(tab, S.SETTINGS_SECTION_RETENTION))).not.toContain('banner:STORAGE');
  });
});

// ---------------------------------------------------------------------------
// Control values
// ---------------------------------------------------------------------------

describe('ArchivistSettingTab — getControlValue', () => {
  it('returns the value from the current build', () => {
    const { tab } = makeHarness({ settings: (s) => (s.retention.daily_days = 30) });
    tab.getSettingDefinitions();
    expect(tab.getControlValue('retention.daily_days')).toBe(30);
    expect(tab.getControlValue('ui.device_designated')).toBe(true);
  });

  it('reflects the latest settings after a rebuild', async () => {
    const h = makeHarness({ settings: (s) => (s.retention.daily_days = 30) });
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('retention.daily_days', 45);
    h.tab.getSettingDefinitions();
    expect(h.tab.getControlValue('retention.daily_days')).toBe(45);
  });

  it('returns undefined for an unknown key', () => {
    const { tab } = makeHarness();
    tab.getSettingDefinitions();
    expect(tab.getControlValue('nope.missing')).toBeUndefined();
  });
});

describe('ArchivistSettingTab — setControlValue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls the spec onChange exactly once for an accepted number', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('retention.daily_days', 45);
    expect(h.updateSettings).toHaveBeenCalledTimes(1);
    expect(h.ctx.getSettings().retention.daily_days).toBe(45);
  });

  it('coerces a numeric string for a number control, as the legacy text input did', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('retention.daily_days', '12');
    expect(h.ctx.getSettings().retention.daily_days).toBe(12);
  });

  it('keeps dropdown coercion in the section (day of week string → number)', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('schedule.full_day_of_week', '3');
    expect(h.updateSettings).toHaveBeenCalledTimes(1);
    expect(h.ctx.getSettings().schedule.full_day_of_week).toBe(3);
  });

  it('keeps glob splitting in the section (textarea lines trimmed, empties dropped)', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('advanced.exclusion_globs', ' a/**\n\n  b/*.md ');
    expect(h.ctx.getSettings().advanced.exclusion_globs).toEqual(['a/**', 'b/*.md']);
  });

  it.each([
    ['NaN', 'abc'],
    ['below min', -1],
    ['above max', 91],
  ])('silently drops a %s number', async (_label, value) => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('retention.daily_days', value);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.updateSettings).not.toHaveBeenCalled();
    expect(h.tab._updateCalls).toBe(0);
  });

  it('silently drops a textarea value that fails validation', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('advanced.exclusion_globs', 'ok/**\n/abs/path');
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.updateSettings).not.toHaveBeenCalled();
    expect(h.tab._updateCalls).toBe(0);
  });

  it('rejects a text value that fails validate (parity with Obsidian inline validation)', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('schedule.full_time_of_day', '25:99');
    expect(h.updateSettings).not.toHaveBeenCalled();
  });

  it('ignores an unknown key', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('nope.missing', 1);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.updateSettings).not.toHaveBeenCalled();
    expect(h.tab._updateCalls).toBe(0);
  });

  it('ui.device_designated on calls takeOwnership and writes no settings', async () => {
    const h = makeHarness({ deviceDesignated: false });
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('ui.device_designated', true);
    expect(h.takeOwnership).toHaveBeenCalledTimes(1);
    expect(h.releaseOwnership).not.toHaveBeenCalled();
    expect(h.updateSettings).not.toHaveBeenCalled();
    expect(h.ctx.deviceDesignated).toBe(true);
  });

  it('ui.device_designated off calls releaseOwnership and writes no settings', async () => {
    const h = makeHarness({ deviceDesignated: true });
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('ui.device_designated', false);
    expect(h.releaseOwnership).toHaveBeenCalledTimes(1);
    expect(h.takeOwnership).not.toHaveBeenCalled();
    expect(h.updateSettings).not.toHaveBeenCalled();
    expect(h.ctx.deviceDesignated).toBe(false);
  });

  it('schedules update() after every accepted write', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('notifications.toast_on_error', false);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS - 1);
    expect(h.tab._updateCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.tab._updateCalls).toBe(1);

    await h.tab.setControlValue('notifications.toast_on_error', true);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(2);
  });

  it('defers update() until a pending save has settled', async () => {
    const h = makeHarness();
    const save = deferred();
    h.ctx.updateSettings = () => save.promise;
    h.tab.getSettingDefinitions();

    const write = h.tab.setControlValue('notifications.toast_on_error', false);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS + 1);
    expect(h.tab._updateCalls).toBe(0);

    save.resolve();
    await write;
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS + 1);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('serializes quick designated toggles: last request wins even when ownership calls settle out of order', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = makeHarness({ deviceDesignated: false });
      const take = deferred();
      const release = deferred();
      const calls: string[] = [];
      h.ctx.device.takeOwnership = () => (calls.push('take'), take.promise);
      h.ctx.device.releaseOwnership = () => (calls.push('release'), release.promise);
      h.tab.getSettingDefinitions();

      const on = h.tab.setControlValue('ui.device_designated', true);
      const off = h.tab.setControlValue('ui.device_designated', false);
      release.resolve();
      await Promise.resolve();
      take.resolve();
      await Promise.all([on, off]);

      expect(calls).toEqual(['take', 'release']);
      expect(h.ctx.deviceDesignated).toBe(false);
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('keeps applying later writes after an earlier write failed', async () => {
    const h = makeHarness();
    h.failSaves(new Error('disk full'));
    h.tab.getSettingDefinitions();
    const first = h.tab.setControlValue('advanced.diagnostic_logging', true);
    h.ctx.updateSettings = () => Promise.resolve();
    const second = h.tab.setControlValue('ui.device_designated', false);
    await Promise.all([first, second]);
    expect(h.ctx.deviceDesignated).toBe(false);
  });

  it('logs a failed write through the plugin logger with the key and without the value', async () => {
    const h = makeHarness();
    h.failSaves(new Error('disk full'));
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('advanced.vault_prefix', 'secret-prefix');

    expect(h.logger.error).toHaveBeenCalledTimes(1);
    const [event, payload] = h.logger.error.mock.calls[0] as [string, Record<string, unknown>];
    expect(event).toBe('setting_apply_failed');
    expect(payload).toMatchObject({ key: 'advanced.vault_prefix' });
    expect(JSON.stringify(payload)).not.toContain('secret-prefix');
  });

  it('coalesces rapid toggling inside 150 ms into one update() and saves the last value', async () => {
    const h = makeHarness();
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('schedule.active_window_enabled', true);
    vi.advanceTimersByTime(50);
    await h.tab.setControlValue('schedule.active_window_enabled', false);
    vi.advanceTimersByTime(50);
    await h.tab.setControlValue('schedule.active_window_enabled', true);
    vi.advanceTimersByTime(1000);
    expect(h.tab._updateCalls).toBe(1);
    expect(h.ctx.getSettings().schedule.active_window_enabled).toBe(true);
  });

  it('survives an updateSettings rejection: no unhandled rejection, one update(), no loop', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = makeHarness();
      h.failSaves(new Error('disk full'));
      h.tab.getSettingDefinitions();

      await expect(h.tab.setControlValue('advanced.diagnostic_logging', true)).resolves.toBeUndefined();
      vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
      expect(h.tab._updateCalls).toBe(1);
      vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
      expect(h.tab._updateCalls).toBe(1);
      expect(h.updateSettings).toHaveBeenCalledTimes(1);

      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('survives a takeOwnership rejection: no settings write, deviceDesignated unchanged', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = makeHarness({ deviceDesignated: false });
      h.failTakeOwnership(new Error('conflict'));
      h.tab.getSettingDefinitions();

      await expect(h.tab.setControlValue('ui.device_designated', true)).resolves.toBeUndefined();
      expect(h.updateSettings).not.toHaveBeenCalled();
      expect(h.ctx.deviceDesignated).toBe(false);
      h.tab.getSettingDefinitions();
      expect(h.tab.getControlValue('ui.device_designated')).toBe(false);

      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

// ---------------------------------------------------------------------------
// Class shape
// ---------------------------------------------------------------------------

describe('ArchivistSettingTab — class shape', () => {
  it('has no own display or hide member (declarative API only)', () => {
    const proto = ArchivistSettingTab.prototype as unknown as object;
    expect(Object.prototype.hasOwnProperty.call(proto, 'display')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(proto, 'hide')).toBe(false);
  });

  it('keeps the archivist-settings class on containerEl for scoped styles', () => {
    const { tab } = makeHarness();
    const el = tab.containerEl as unknown as { _classes: string[] };
    expect(el._classes).toContain('archivist-settings');
  });

  it('refresh() forces an update() after the async fetch even when nothing changed', async () => {
    vi.useFakeTimers();
    try {
      const { tab } = makeHarness();
      tab.getSettingDefinitions();
      await tab.refresh();
      vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
      expect(tab._updateCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Refresh orchestration (T3.2)
// ---------------------------------------------------------------------------
//
// Visibility: the mock's update() only records the call and rebuilds the
// definitions; it has no notion of an open modal. In Obsidian, update()
// re-renders when the tab is shown and otherwise only refreshes the search
// index, so "open" vs "closed" is modelled by whether the header row has been
// rendered (Obsidian renders it only while the tab is shown). The tab must
// call update() the same way in both cases. A re-render after update() is
// modelled by rendering the header row again by hand.

interface AsyncValues {
  designated: boolean;
  email: string | null;
  live: LiveValues;
}

interface FetchStub {
  /** Number of refreshAsyncFields fetches started (one isDesignated call each). */
  calls: () => number;
  /** Number of live.fetch() calls (may measure). */
  liveFetches: () => number;
  /** Number of live.current() calls (never measures). */
  liveReads: () => number;
}

/** Makes the async surfaces resolve with `values`, defaulting to the cached ctx (no change). */
function stubFetch(h: Harness, values: Partial<AsyncValues> = {}): FetchStub {
  const v: AsyncValues = {
    designated: h.ctx.deviceDesignated,
    email: h.ctx.dropboxAccountEmail,
    live: h.ctx.liveValues,
    ...values,
  };
  let calls = 0;
  let liveFetches = 0;
  let liveReads = 0;
  h.ctx.device.isDesignated = () => {
    calls += 1;
    return Promise.resolve(v.designated);
  };
  h.ctx.dropbox.getAccountEmail = () => Promise.resolve(v.email);
  h.ctx.live = {
    fetch: () => {
      liveFetches += 1;
      return Promise.resolve(v.live);
    },
    current: () => {
      liveReads += 1;
      return v.live;
    },
  };
  return { calls: () => calls, liveFetches: () => liveFetches, liveReads: () => liveReads };
}

/** Models Obsidian showing or hiding the settings tab (containerEl.isShown()). */
function setShown(h: Harness, shown: boolean): void {
  (h.tab.containerEl as unknown as { _shown: boolean })._shown = shown;
}

interface ValueDeferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function valueDeferred<T>(): ValueDeferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Renders the header row the way Obsidian does on every renderTab. */
function renderHeader(tab: ArchivistSettingTab): void {
  const [top] = groupsOf(tab);
  const header = itemsOf(top).find((d) => d.name === 'header') as SettingDefinitionRender;
  header.render(new Setting({}) as unknown as ObsidianSetting, {} as SettingGroup);
}

/**
 * Lets an in-flight fetch whose surfaces have settled run to completion: drains
 * every pending microtask without moving the fake clock, so no debounce fires.
 */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function accountDesc(tab: ArchivistSettingTab): string | undefined {
  const row = itemsOf(groupByHeading(tab, S.SETTINGS_SECTION_DROPBOX)).find((d) => d.name === 'Account');
  return row?.desc as string | undefined;
}

async function withUnhandledSpy(body: (onUnhandled: ReturnType<typeof vi.fn>) => Promise<void>): Promise<void> {
  const onUnhandled = vi.fn();
  process.on('unhandledRejection', onUnhandled);
  try {
    await body(onUnhandled);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

describe('ArchivistSettingTab — refresh orchestration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['open (header rendered)', true],
    ['closed (never rendered)', false],
  ])('a NoticeCenter banner change calls update() 150 ms later with the tab %s', async (_label, open) => {
    const h = makeHarness();
    stubFetch(h);
    if (open) {
      renderHeader(h.tab);
      await settle();
    }
    h.emitBanners([{ code: 'AUTH_LOST', message: 'auth lost' }]);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS - 1);
    expect(h.tab._updateCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.tab._updateCalls).toBe(1);
    const [top] = h.tab.settingItems as SettingDefinitionGroup[];
    expect(namesOf(top)).toContain('banner:AUTH_LOST');
  });

  it('coalesces a burst of 3 banner changes inside 150 ms into one update(), 150 ms after the first', () => {
    const h = makeHarness();
    h.emitBanners([{ code: 'AUTH_LOST', message: 'a' }]);
    vi.advanceTimersByTime(50);
    h.emitBanners([{ code: 'BACKUP_ERROR', message: 'b' }]);
    vi.advanceTimersByTime(50);
    h.emitBanners([{ code: 'CHAIN_RECOVERY', message: 'c' }]);
    vi.advanceTimersByTime(49);
    expect(h.tab._updateCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(h.tab._updateCalls).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('building definitions alone starts no fetch; the header render starts exactly one', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h);
    h.tab.getSettingDefinitions();
    await settle();
    expect(fetch.calls()).toBe(0);
    renderHeader(h.tab);
    await settle();
    expect(fetch.calls()).toBe(1);
  });

  it('a fetch with no change does not call update()', async () => {
    const h = makeHarness();
    stubFetch(h);
    renderHeader(h.tab);
    await settle();
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(0);
  });

  it('a fetch with a change calls update() exactly once', async () => {
    const h = makeHarness();
    const measured = measuredLive(5 * GB);
    stubFetch(h, { live: measured });
    renderHeader(h.tab);
    await settle();
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);
    expect(h.ctx.liveValues).toBe(measured);
  });

  it('skips a second fetch while one is in flight, and runs one after it settles', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h);
    const email = valueDeferred<string | null>();
    h.ctx.dropbox.getAccountEmail = () => email.promise;
    renderHeader(h.tab);
    renderHeader(h.tab);
    await settle();
    expect(fetch.calls()).toBe(1);

    email.resolve(null);
    await settle();
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(fetch.calls()).toBe(1); // the skipped header fetch leaves no follow-up
    expect(h.tab._updateCalls).toBe(0);
    renderHeader(h.tab);
    await settle();
    expect(fetch.calls()).toBe(2);
  });

  it('a refresh() during an in-flight header fetch runs one forced follow-up and resolves after it', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h);
    const email = valueDeferred<string | null>();
    h.ctx.dropbox.getAccountEmail = () => email.promise;
    renderHeader(h.tab); // header fetch reads the email before the tokens are saved
    let refreshed = false;
    const refreshing = h.tab.refresh().then(() => {
      refreshed = true;
    });
    await settle();
    expect(refreshed).toBe(false);

    h.ctx.dropbox.getAccountEmail = () => Promise.resolve('a@b.c'); // OAuth saved the tokens
    email.resolve(null);
    await settle();
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    await refreshing;

    expect(fetch.calls()).toBe(2);
    expect(h.tab._updateCalls).toBe(1);
    expect(accountDesc(h.tab)).toBe(S.OAUTH_CONNECTED_AS('a@b.c'));
  });

  // Walks a refresh() across every microtask between the in-flight fetch's last
  // surface resolving and the chain going idle. Wherever it lands — caught by
  // the follow-up loop or after the guard was cleared — it must get a fetch of
  // its own; none may land in a gap that hands it the already-finished chain.
  it.each(Array.from({ length: 16 }, (_, hops) => hops))(
    'a refresh() %i microtasks after the in-flight fetch resolved still gets its own fetch',
    async (hops) => {
      const h = makeHarness();
      const fetch = stubFetch(h);
      const email = valueDeferred<string | null>();
      h.ctx.dropbox.getAccountEmail = () => email.promise;
      renderHeader(h.tab);
      let callsAtRefresh = -1;
      const refreshing = email.promise.then(async () => {
        for (let i = 0; i < hops; i++) await Promise.resolve();
        callsAtRefresh = fetch.calls();
        await h.tab.refresh();
      });

      email.resolve(null);
      await refreshing;
      vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);

      expect(callsAtRefresh).toBe(1);
      expect(fetch.calls()).toBe(2);
      expect(h.tab._updateCalls).toBe(1);
    },
  );

  it('a refresh() during the forced follow-up is picked up by the loop: 3 fetches, every refresh() resolves after the last', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h);
    const emails = [valueDeferred<string | null>(), valueDeferred<string | null>(), valueDeferred<string | null>()];
    h.ctx.dropbox.getAccountEmail = () => emails[fetch.calls() - 1].promise;
    renderHeader(h.tab);
    const resolved: string[] = [];
    const first = h.tab.refresh().then(() => resolved.push('first'));
    await settle();

    emails[0].resolve(null);
    await settle();
    expect(fetch.calls()).toBe(2);
    const second = h.tab.refresh().then(() => resolved.push('second'));
    emails[1].resolve(null);
    await settle();
    expect(fetch.calls()).toBe(3);
    expect(resolved).toEqual([]);

    emails[2].resolve(null);
    await Promise.all([first, second]);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(fetch.calls()).toBe(3);
    expect(resolved).toEqual(['first', 'second']);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('two refresh() calls during one in-flight fetch collapse into one follow-up and both resolve after it', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h);
    const emails = [valueDeferred<string | null>(), valueDeferred<string | null>()];
    h.ctx.dropbox.getAccountEmail = () => emails[fetch.calls() - 1].promise;
    renderHeader(h.tab);
    let settled = 0;
    const both = [h.tab.refresh(), h.tab.refresh()].map((p) => p.then(() => (settled += 1)));
    await settle();

    emails[0].resolve(null);
    await settle();
    expect(fetch.calls()).toBe(2);
    expect(settled).toBe(0);

    emails[1].resolve(null);
    await Promise.all(both);
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(settled).toBe(2);
    expect(fetch.calls()).toBe(2);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('teardown during an in-flight fetch with a queued refresh() starts no follow-up, calls no update(), throws nothing', async () => {
    await withUnhandledSpy(async (onUnhandled) => {
      const h = makeHarness();
      const fetch = stubFetch(h, { live: measuredLive(7 * GB) });
      const email = valueDeferred<string | null>();
      h.ctx.dropbox.getAccountEmail = () => email.promise;
      renderHeader(h.tab);
      const refreshing = h.tab.refresh();
      await settle();

      for (const teardown of h.teardowns) teardown();
      email.resolve(null);
      await expect(refreshing).resolves.toBeUndefined();
      vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
      expect(fetch.calls()).toBe(1);
      expect(h.tab._updateCalls).toBe(0);
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    });
  });

  it('a control write that settles after teardown schedules no update()', async () => {
    const h = makeHarness();
    const save = deferred();
    h.ctx.updateSettings = () => save.promise;
    h.tab.getSettingDefinitions();
    const write = h.tab.setControlValue('notifications.toast_on_error', false);

    for (const teardown of h.teardowns) teardown();
    save.resolve();
    await write;
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(0);
  });

  it('a forced refresh whose fetch throws still calls update() once and logs the failure', async () => {
    const h = makeHarness();
    stubFetch(h);
    h.ctx.live.fetch = () => {
      throw new Error('probe gone');
    };
    await h.tab.refresh();
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
    expect(h.logger.warn).toHaveBeenCalledWith('settings_refresh_failed', { error: new Error('probe gone') });
  });

  it('a rejected fetch keeps the cached value, raises nothing, and a later fetch still runs', async () => {
    await withUnhandledSpy(async (onUnhandled) => {
      const h = makeHarness();
      h.ctx.dropboxAccountEmail = 'cached@b.c';
      const fetch = stubFetch(h);
      h.ctx.dropbox.getAccountEmail = () => Promise.reject(new Error('network down'));
      renderHeader(h.tab);
      await settle();
      expect(h.ctx.dropboxAccountEmail).toBe('cached@b.c');
      vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
      expect(h.tab._updateCalls).toBe(0);

      renderHeader(h.tab);
      await settle();
      expect(fetch.calls()).toBe(2);
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    });
  });

  it('a surface that throws synchronously is logged, raises nothing, and resets the guard (try/finally)', async () => {
    await withUnhandledSpy(async (onUnhandled) => {
      const h = makeHarness();
      const fetch = stubFetch(h);
      const healthy = h.ctx.live.fetch;
      h.ctx.live.fetch = () => {
        throw new Error('probe gone');
      };
      renderHeader(h.tab);
      await settle();
      expect(h.logger.warn).toHaveBeenCalledWith('settings_refresh_failed', { error: new Error('probe gone') });

      h.ctx.live.fetch = healthy;
      renderHeader(h.tab);
      await settle();
      expect(fetch.calls()).toBe(2);
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    });
  });

  it('plugin teardown during an in-flight fetch completes without throwing, schedules nothing, and resets the guard', async () => {
    await withUnhandledSpy(async (onUnhandled) => {
      const h = makeHarness();
      const fetch = stubFetch(h, { live: measuredLive(7 * GB) });
      const email = valueDeferred<string | null>();
      h.ctx.dropbox.getAccountEmail = () => email.promise;
      renderHeader(h.tab);
      await settle();

      for (const teardown of h.teardowns) teardown();
      email.reject(new Error('client destroyed'));
      await settle();
      vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
      expect(h.tab._updateCalls).toBe(0);

      await h.tab.refresh();
      expect(fetch.calls()).toBe(2);
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    });
  });

  it('refresh() calls update() once even when the fetch changed values', async () => {
    const h = makeHarness();
    stubFetch(h, { email: 'a@b.c' });
    await h.tab.refresh();
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('traced walkthrough — open after OAuth: 2 fetches, 1 update()', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h, { email: 'a@b.c' });
    expect(h.ctx.dropboxAccountEmail).toBeNull();

    renderHeader(h.tab); // 1: user opens tab
    await settle(); // 2: fetch resolves with a@b.c → changed
    expect(h.ctx.dropboxAccountEmail).toBe('a@b.c');
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);

    renderHeader(h.tab); // 3: update() re-renders → header render again
    await settle(); // 4: same email → no change → stop
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(fetch.calls()).toBe(2);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('registers one teardown through deps.register that unsubscribes from NoticeCenter', () => {
    const h = makeHarness();
    expect(h.subscriberCount()).toBe(1);
    expect(h.teardowns).toHaveLength(1);

    h.teardowns[0]();
    expect(h.subscriberCount()).toBe(0);
    h.emitBanners([{ code: 'AUTH_LOST', message: 'x' }]);
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(0);
  });

  // #113 — the old imperative tab re-subscribed in display(), so refresh()
  // on a hidden tab added a subscription that outlived hide().
  it('refresh() on a closed tab keeps the single NoticeCenter subscription (#113)', async () => {
    const h = makeHarness();
    stubFetch(h, { email: 'a@b.c' });
    for (let i = 0; i < 3; i++) {
      await h.tab.refresh();
      vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    }
    expect(h.subscriberCount()).toBe(1);

    const before = h.tab._updateCalls;
    h.emitBanners([{ code: 'AUTH_LOST', message: 'x' }]);
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(before + 1);
  });

  it('switches the Account row between disconnected and connected on the next build', async () => {
    const h = makeHarness();
    expect(accountDesc(h.tab)).toBe(S.OAUTH_NOT_CONNECTED);

    stubFetch(h, { email: 'a@b.c' });
    renderHeader(h.tab);
    await settle();
    expect(accountDesc(h.tab)).toBe(S.OAUTH_CONNECTED_AS('a@b.c'));

    stubFetch(h, { email: null });
    await h.tab.refresh();
    expect(accountDesc(h.tab)).toBe(S.OAUTH_NOT_CONNECTED);
  });

  it('a fetch that began before a designated toggle finished does not overwrite the toggled value', async () => {
    const h = makeHarness({ deviceDesignated: false });
    stubFetch(h);
    const designated = valueDeferred<boolean>();
    h.ctx.device.isDesignated = () => designated.promise;
    renderHeader(h.tab); // fetch reads ownership before the toggle

    await h.tab.setControlValue('ui.device_designated', true);
    designated.resolve(false); // stale read lands after the write
    await settle();

    expect(h.ctx.deviceDesignated).toBe(true);
    h.tab.getSettingDefinitions();
    expect(h.tab.getControlValue('ui.device_designated')).toBe(true);
  });

  it('a fetch that began after the designated toggle finished still applies the fetched ownership', async () => {
    const h = makeHarness({ deviceDesignated: false });
    h.tab.getSettingDefinitions();
    await h.tab.setControlValue('ui.device_designated', true);

    stubFetch(h, { designated: false }); // another device took ownership since
    renderHeader(h.tab);
    await settle();
    expect(h.ctx.deviceDesignated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Live values through the async-field fetch (spec 007 T3.1)
// ---------------------------------------------------------------------------

const PROFILE = {
  vault_bytes: GB,
  snapshots_per_day: 4,
  churn_bytes_per_day: 0,
  full_manifest_bytes: 0,
  inc_manifest_bytes: 0,
  fixed_bytes: 0,
  history_days: 7,
};

/** 10 GB cap, warn at 80 % → a STORAGE banner from 8 GB used. */
function withSmallCap(s: PluginSettings): void {
  s.retention.storage_hard_limit_gb = 10;
  s.retention.storage_warn_at_percent = 80;
}

function listingOf(totalBytes: number, measuredAt: number): StorageListingSummary {
  return {
    total_bytes: totalBytes,
    file_count: 1,
    requests: 1,
    duration_ms: 1,
    measured_at: measuredAt,
    skipped_entries: 0,
    root_bytes: 0,
    snapshots: [],
    blob_uploads: [],
  };
}

/** Control rows as [row name, control key], in render order. */
function controlRowsOf(items: SettingDefinitionGroup[]): Array<[string, string]> {
  return items.flatMap(itemsOf).flatMap((d): Array<[string, string]> => (d.control ? [[d.name, d.control.key]] : []));
}

describe('ArchivistSettingTab — live values', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('the header render calls live.fetch() once and writes the result into ctx.liveValues', async () => {
    const h = makeHarness();
    const measured = measuredLive(3 * GB, PROFILE, 1_000);
    const fetch = stubFetch(h, { live: measured });
    renderHeader(h.tab);
    await settle();
    expect(fetch.liveFetches()).toBe(1);
    expect(fetch.liveReads()).toBe(0);
    expect(h.ctx.liveValues).toBe(measured);
  });

  it.each<[string, LiveValues, LiveValues]>([
    ['state (unmeasured → disconnected)', UNMEASURED, { usage: { state: 'disconnected' }, profile: null }],
    ['state (unmeasured → measured)', UNMEASURED, measuredLive(0, null, 1_000)],
    ['bytes', measuredLive(GB, PROFILE, 1_000), measuredLive(2 * GB, PROFILE, 1_000)],
    ['measured_at', measuredLive(GB, PROFILE, 1_000), measuredLive(GB, PROFILE, 2_000)],
    ['profile identity', measuredLive(GB, PROFILE, 1_000), measuredLive(GB, { ...PROFILE }, 1_000)],
  ])('a changed %s schedules exactly one update()', async (_label, before, after) => {
    const h = makeHarness();
    h.ctx.liveValues = before;
    stubFetch(h, { live: after });
    renderHeader(h.tab);
    await settle();
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);
    expect(h.ctx.liveValues).toBe(after);
  });

  it.each<[string, LiveValues, LiveValues]>([
    ['measured, same profile object', measuredLive(GB, PROFILE, 1_000), measuredLive(GB, PROFILE, 1_000)],
    ['unmeasured', UNMEASURED, { usage: { state: 'unmeasured' }, profile: null }],
    ['disconnected', { usage: { state: 'disconnected' }, profile: null }, { usage: { state: 'disconnected' }, profile: null }],
  ])('an equal reading (%s) in a new object schedules no update()', async (_label, before, after) => {
    const h = makeHarness();
    h.ctx.liveValues = before;
    stubFetch(h, { live: after });
    renderHeader(h.tab);
    await settle();
    vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(0);
  });

  it('a rejecting live.fetch keeps the cached liveValues, schedules no update() and raises nothing', async () => {
    await withUnhandledSpy(async (onUnhandled) => {
      const h = makeHarness();
      const cached = measuredLive(GB, PROFILE, 1_000);
      h.ctx.liveValues = cached;
      stubFetch(h);
      h.ctx.live.fetch = () => Promise.reject(new Error('listing failed'));
      renderHeader(h.tab);
      await settle();
      vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);
      expect(h.ctx.liveValues).toBe(cached);
      expect(h.tab._updateCalls).toBe(0);
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    });
  });

  it('a forced refresh() while the tab is hidden reads live.current() and starts no measurement', async () => {
    const h = makeHarness();
    const latest = measuredLive(2 * GB, PROFILE, 2_000);
    const fetch = stubFetch(h, { live: latest });
    setShown(h, false);
    await h.tab.refresh();
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(fetch.liveFetches()).toBe(0);
    expect(fetch.liveReads()).toBe(1);
    expect(h.ctx.liveValues).toBe(latest);
    expect(h.tab._updateCalls).toBe(1);
  });

  it('a forced refresh() while the tab is shown calls live.fetch()', async () => {
    const h = makeHarness();
    const fetch = stubFetch(h, { live: measuredLive(2 * GB, PROFILE, 2_000) });
    setShown(h, true);
    await h.tab.refresh();
    expect(fetch.liveFetches()).toBe(1);
    expect(fetch.liveReads()).toBe(0);
  });

  it('closing the tab before the measurement lands throws nothing; the next open shows it without a new probe call', async () => {
    await withUnhandledSpy(async (onUnhandled) => {
      const h = makeHarness({ settings: withSmallCap });
      stubFetch(h);
      const listing = valueDeferred<StorageListingSummary>();
      let probeCalls = 0;
      const live = new SettingsLiveValues({
        probe: {
          measure: () => {
            probeCalls += 1;
            return listing.promise;
          },
        },
        loadVaultStats: () => Promise.resolve(null),
        getRetention: () => h.ctx.getSettings().retention,
        connected: true,
        logger: h.logger as unknown as Logger,
        now: () => 5_000,
      });
      h.ctx.liveValues = live.current();
      h.ctx.live = { fetch: () => live.refresh(), current: () => live.current() };

      renderHeader(h.tab); // open: the header fetch starts the measurement
      await settle();
      expect(probeCalls).toBe(1);

      setShown(h, false); // closed while the listing runs
      listing.resolve(listingOf(9 * GB, 5_000));
      await settle();
      vi.advanceTimersByTime(10 * UPDATE_DEBOUNCE_MS);

      setShown(h, true); // reopened: the fresh value is reused
      renderHeader(h.tab);
      await settle();
      expect(probeCalls).toBe(1);
      expect(h.ctx.liveValues.usage).toEqual({ state: 'measured', bytes: 9 * GB, measured_at: 5_000 });
      expect(namesOf(groupByHeading(h.tab, S.SETTINGS_SECTION_RETENTION))).toContain('banner:STORAGE');
      await flushRejections();
      expect(onUnhandled).not.toHaveBeenCalled();
    });
  });

  it('an update() triggered by a late measurement keeps every input row keyed as before', async () => {
    const h = makeHarness({ settings: withSmallCap });
    stubFetch(h);
    const late = valueDeferred<LiveValues>();
    h.ctx.live.fetch = () => late.promise;
    const before = groupsOf(h.tab);

    renderHeader(h.tab);
    await settle();
    late.resolve(measuredLive(9 * GB, PROFILE, 1_000)); // crosses the warning threshold
    await settle();
    vi.advanceTimersByTime(UPDATE_DEBOUNCE_MS);
    expect(h.tab._updateCalls).toBe(1);

    const after = h.tab.settingItems as SettingDefinitionGroup[];
    expect(controlRowsOf(after)).toEqual(controlRowsOf(before));
    const staticNames = (groups: SettingDefinitionGroup[]): string[] =>
      groups.flatMap(namesOf).filter((n) => n.startsWith('static:'));
    expect(staticNames(after)).toEqual(staticNames(before));
    expect(after.flatMap(namesOf)).toContain('banner:STORAGE');
  });
});

// ---------------------------------------------------------------------------
// persistentToBannerSpec (unchanged)
// ---------------------------------------------------------------------------

describe('SettingsTab — persistent-banner mapping', () => {
  it('maps a vault-mismatch banner to error severity and preserves the action', () => {
    const onClick = () => {};
    const spec = persistentToBannerSpec({
      code: 'VAULT_ID_MISMATCH',
      message: S.MISMATCH_BANNER,
      action: { label: S.MISMATCH_BANNER_RESOLVE, onClick },
    });
    expect(spec.severity).toBe('error');
    expect(spec.action).toEqual({ label: S.MISMATCH_BANNER_RESOLVE, onClick });
  });

  it('maps corrupt-remote metadata to error severity', () => {
    const spec = persistentToBannerSpec({
      code: 'VAULT_META_CORRUPT',
      message: S.REMOTE_CORRUPT_BANNER,
    });
    expect(spec.severity).toBe('error');
  });

  it('defaults unknown codes to warn severity', () => {
    const spec = persistentToBannerSpec({ code: 'CHAIN_RECOVERY', message: 'x' });
    expect(spec.severity).toBe('warn');
  });

  it('carries dismissLabel and onDismiss through unchanged', () => {
    const onDismiss = () => {};
    const spec = persistentToBannerSpec({ code: 'PREDECESSOR', message: 'm', dismissLabel: 'Hide', onDismiss });
    expect(spec).toMatchObject({ kind: 'banner', code: 'PREDECESSOR', message: 'm', dismissLabel: 'Hide', onDismiss });
  });
});
