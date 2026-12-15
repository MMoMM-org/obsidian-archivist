// Lifecycle wiring of SettingsLiveValues in main.ts (spec 007 T4.1).
//
// Why it exists: the service only shows real values if main.ts builds it from
// the stored tokens, pre-populates the settings context before the tab exists,
// and invalidates it at the three lifecycle points (committed backup, OAuth
// callback, disconnect) before asking the tab to refresh. A refresh while the
// settings tab is hidden must never list Dropbox (PRD AC-F1.6).
//
// References: PRD AC-F1.3, AC-F1.4, AC-F1.6, AC-F1.9; SDD 007 Integration
// Points and Implementation Gotchas (pre-population, TDZ).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { App } from '../fixtures/obsidian-mock';
import ArchivistPlugin from '../../src/main';
import { PluginStore } from '../../src/infra/PluginStore';
import { OAuthConnectFlow } from '../../src/ui/OAuthConnectFlow';
import { StorageProbe } from '../../src/services/StorageProbe';
import { SettingsLiveValues } from '../../src/services/SettingsLiveValues';
import { MaintenanceScheduler } from '../../src/services/MaintenanceScheduler';
import { ArchivistSettingTab } from '../../src/ui/SettingsTab';
import type { BackupRunResult } from '../../src/services/BackupService';
import type { SettingsContext } from '../../src/ui/settings/context';

const SECRET_ID = 'archivist-dropbox-tokens';
const STORED_TOKENS = JSON.stringify({
  schema_version: 1,
  access_token: 'access',
  refresh_token: 'refresh',
  access_token_expires_at: '2027-01-01T00:00:00.000Z',
  dropbox_account_email: 'me@example.com',
});

type Wired = {
  liveValues: SettingsLiveValues | null;
  settingsTab: { deps: { context: SettingsContext }; containerEl: { _shown: boolean } } | null;
  logger: { error: (...args: unknown[]) => void };
};

describe('SettingsLiveValues wiring in main.ts (spec 007 T4.1)', () => {
  let app: App;
  let plugin: ArchivistPlugin;
  const wired = (): Wired => plugin as unknown as Wired;

  function context(): SettingsContext {
    const tab = wired().settingsTab;
    if (tab === null) throw new Error('onload did not build the settings tab');
    return tab.deps.context;
  }

  function usageState(): string | undefined {
    return wired().liveValues?.current().usage.state;
  }

  /** Records invalidations and tab refreshes in call order. */
  function traceInvalidateThenRefresh(): string[] {
    const order: string[] = [];
    const realInvalidate = SettingsLiveValues.prototype.invalidate;
    vi.spyOn(SettingsLiveValues.prototype, 'invalidate').mockImplementation(function (this: SettingsLiveValues, reason) {
      order.push(`invalidate:${reason}`);
      realInvalidate.call(this, reason);
    });
    const realRefresh = ArchivistSettingTab.prototype.refresh;
    vi.spyOn(ArchivistSettingTab.prototype, 'refresh').mockImplementation(function (this: ArchivistSettingTab) {
      order.push('refresh');
      return realRefresh.call(this);
    });
    return order;
  }

  function stubOAuthCallback(): void {
    vi.spyOn(OAuthConnectFlow.prototype, 'handleCallback').mockResolvedValue({
      access_token: 'new', refresh_token: 'new-r', access_token_expires_at: '2027-01-01T00:00:00.000Z', dropbox_account_email: '',
    } as never);
    vi.spyOn(OAuthConnectFlow.prototype, 'fetchAccountEmail').mockResolvedValue('me@example.com');
  }

  beforeEach(() => {
    vi.useFakeTimers();
    app = new App();
    plugin = new ArchivistPlugin(app as never, { id: 'archivist', name: 'Archivist', version: '0.1.0' } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('onload', () => {
    it('with stored tokens: usage is unmeasured and the tab context was pre-populated with it', async () => {
      app.secretStorage.setSecret(SECRET_ID, STORED_TOKENS);
      const measure = vi.spyOn(StorageProbe.prototype, 'measure');

      await plugin.onload();

      expect(usageState()).toBe('unmeasured');
      expect(context().liveValues).toEqual({ usage: { state: 'unmeasured' }, profile: null });
      // Loading the plugin never lists Dropbox; only an open settings tab does.
      expect(measure).not.toHaveBeenCalled();
    });

    it('without tokens: usage is disconnected', async () => {
      await plugin.onload();

      expect(usageState()).toBe('disconnected');
      expect(context().liveValues.usage).toEqual({ state: 'disconnected' });
    });

    it('wires live.fetch, live.current and the real estimator to the service', async () => {
      app.secretStorage.setSecret(SECRET_ID, STORED_TOKENS);
      await plugin.onload();
      const ctx = context();

      expect(ctx.live.current()).toEqual(wired().liveValues?.current());
      const estimate = ctx.estimateRetention(
        { vault_bytes: 1_000_000, snapshots_per_day: 24, churn_bytes_per_day: 10_000, full_manifest_bytes: 1_000, inc_manifest_bytes: 100, fixed_bytes: 0, history_days: 7 },
        ctx.getSettings(),
      );
      expect(estimate.snapshots).toBeGreaterThan(0);
    });
  });

  describe('committed backup', () => {
    const okRun: BackupRunResult = { filesWritten: 0, kind: 'inc', fullReason: null };

    async function runOneBackup(tabShown: boolean) {
      app.secretStorage.setSecret(SECRET_ID, STORED_TOKENS);
      await plugin.onload();
      const service = plugin._backupService;
      const fsm = plugin._fsm;
      const notices = plugin._noticeCenter;
      if (service === null || fsm === null || notices === null) throw new Error('onload did not wire the backup run');
      vi.spyOn(notices, 'showSuccess').mockImplementation(() => {});
      vi.spyOn(service, 'runIncremental').mockResolvedValue(okRun);
      vi.spyOn(MaintenanceScheduler.prototype, 'scheduleRetentionIfDue').mockResolvedValue(undefined as never);
      const tab = wired().settingsTab;
      if (tab === null) throw new Error('onload did not build the settings tab');
      tab.containerEl._shown = tabShown;
      const measure = vi.spyOn(StorageProbe.prototype, 'measure').mockRejectedValue(new Error('offline'));
      const order = traceInvalidateThenRefresh();

      expect(fsm.triggerBackupNow('inc')).toBe('started');
      await vi.waitFor(() => expect(order).toContain('refresh'));
      await vi.waitFor(() => expect(fsm.getState()).toBe('READY'));
      return { order, measure };
    }

    it('invalidates with backup_succeeded, then refreshes the settings tab', async () => {
      const { order } = await runOneBackup(true);

      expect(order.slice(0, 2)).toEqual(['invalidate:backup_succeeded', 'refresh']);
    });

    it('with the settings tab shown, the refresh measures', async () => {
      const { measure } = await runOneBackup(true);

      await vi.waitFor(() => expect(measure).toHaveBeenCalledOnce());
    });

    it('with the settings tab hidden, nothing is measured', async () => {
      const { measure } = await runOneBackup(false);
      await vi.runOnlyPendingTimersAsync();

      expect(measure).not.toHaveBeenCalled();
    });
  });

  describe('disconnect', () => {
    it('invalidates with disconnected before the refresh, and lists nothing', async () => {
      app.secretStorage.setSecret(SECRET_ID, STORED_TOKENS);
      await plugin.onload();
      const cache = plugin._manifestCache;
      if (cache === null) throw new Error('onload did not wire the manifest cache');
      vi.spyOn(cache, 'clearAll').mockResolvedValue({ failed: 0 });
      const measure = vi.spyOn(StorageProbe.prototype, 'measure');
      const order = traceInvalidateThenRefresh();

      await context().dropbox.disconnect();

      expect(order).toEqual(['invalidate:disconnected', 'refresh']);
      expect(usageState()).toBe('disconnected');
      expect(context().liveValues.usage).toEqual({ state: 'disconnected' });
      expect(measure).not.toHaveBeenCalled();
    });
  });

  describe('OAuth callback', () => {
    it('after the tab exists: invalidates with connected before the refresh', async () => {
      await plugin.onload();
      stubOAuthCallback();
      vi.spyOn(StorageProbe.prototype, 'measure').mockRejectedValue(new Error('offline'));
      const order = traceInvalidateThenRefresh();

      await plugin._protocolHandlers.get('archivist-oauth')?.({ action: 'archivist-oauth', code: 'c', state: 's' });

      expect(order.slice(0, 2)).toEqual(['invalidate:connected', 'refresh']);
      expect(usageState()).not.toBe('disconnected');
    });

    it('before the service exists (step 15 not reached): no error, and onload still finishes', async () => {
      stubOAuthCallback();
      // Hold onload in step 10 (its second settings read) until the callback,
      // registered in step 2, has run; step 15 builds the service later.
      let held = false;
      let release: () => void = () => {};
      const realLoadSettings = PluginStore.prototype.loadSettings;
      let reads = 0;
      vi.spyOn(PluginStore.prototype, 'loadSettings').mockImplementation(async function (this: PluginStore) {
        reads += 1;
        if (reads === 2) {
          held = true;
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return realLoadSettings.call(this);
      });
      const loading = plugin.onload();
      await vi.waitFor(() => expect(held).toBe(true));
      const errorLog = vi.spyOn(wired().logger, 'error');

      await plugin._protocolHandlers.get('archivist-oauth')?.({ action: 'archivist-oauth', code: 'c', state: 's' });
      expect(wired().liveValues).toBeNull();
      release();
      await loading;

      expect(errorLog).not.toHaveBeenCalledWith('oauth_callback_failed', expect.anything());
      // The callback saved tokens, so the service starts connected.
      expect(usageState()).toBe('unmeasured');
    });
  });

  it('onunload disposes the service', async () => {
    await plugin.onload();
    const dispose = vi.spyOn(SettingsLiveValues.prototype, 'dispose');

    plugin.onunload();

    expect(dispose).toHaveBeenCalledOnce();
  });
});
