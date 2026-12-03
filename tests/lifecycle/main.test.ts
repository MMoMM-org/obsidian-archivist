import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { App, WorkspaceLeaf } from '../fixtures/obsidian-mock';
// 'obsidian' is aliased to tests/fixtures/obsidian-mock.ts in vitest.config.ts
// so src/main.ts receives the mock when imported here.
import ArchivistPlugin, { BACKUP_BROWSER_VIEW_TYPE, LazyDropboxProxy } from '../../src/main';
import { S } from '../../src/ui/strings';
import type { DropboxClient } from '../../src/infra/DropboxClient';
import { FILE_VERSIONS_VIEW_TYPE } from '../../src/ui/FileVersionsView';
import { OAuthConnectFlow } from '../../src/ui/OAuthConnectFlow';

describe('ArchivistPlugin lifecycle', () => {
  let app: App;
  let manifest: { id: string; name: string; version: string };
  let plugin: ArchivistPlugin;

  beforeEach(() => {
    vi.useFakeTimers();
    app = new App();
    manifest = { id: 'archivist', name: 'Archivist', version: '0.1.0' };
    plugin = new ArchivistPlugin(app as any, manifest as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('onload registers ribbon icon via registerX', async () => {
    const spy = vi.spyOn(plugin, 'addRibbonIcon');
    await plugin.onload();
    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0][0]).toBeTypeOf('string');   // icon name
    expect(spy.mock.calls[0][1]).toMatch(/archivist/i);  // tooltip
  });

  it('onload registers the backup-now command', async () => {
    const spy = vi.spyOn(plugin, 'addCommand');
    await plugin.onload();
    expect(spy).toHaveBeenCalled();
    const ids = spy.mock.calls.map((c) => c[0].id);
    expect(ids).toContain('archivist-backup-now');
  });

  it('onload wires workspace event via registerEvent (not raw .on)', async () => {
    const regSpy = vi.spyOn(plugin, 'registerEvent');
    await plugin.onload();
    expect(regSpy).toHaveBeenCalled();  // some event was wired through registerEvent
  });

  it('onunload leaves zero pending timers', async () => {
    await plugin.onload();
    await plugin.onunload();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('onunload leaves zero lingering workspace listeners', async () => {
    await plugin.onload();
    await plugin.onunload();

    // Forward-guard: any workspace.on(...) listener added in the future MUST
    // be wrapped in registerEvent so Plugin.onunload releases it. Currently
    // we use workspace.onLayoutReady (a one-shot — no persistent listener)
    // and route all vault subscriptions through VaultAdapter, so the
    // workspace listener pool stays empty by design. If this assertion ever
    // fails, someone added a workspace.on without registerEvent.
    const totalAfter = [...app.workspace._listeners.values()]
      .reduce((n, s) => n + s.size, 0);
    expect(totalAfter).toBe(0);
  });

  it('the File versions view gets the plugin-wide HistoryLoader (spec 003 T3.1)', async () => {
    const register = vi.spyOn(plugin, 'registerView');
    await plugin.onload();

    const creator = register.mock.calls.find(([type]) => type === FILE_VERSIONS_VIEW_TYPE)?.[1] as
      | ((leaf: WorkspaceLeaf) => { deps: { historyLoader?: unknown } })
      | undefined;
    const view = creator?.(new WorkspaceLeaf());

    expect(plugin._historyLoader).not.toBeNull();
    expect(view?.deps.historyLoader).toBe(plugin._historyLoader);
  });

  describe('BackupService wiring (spec 004)', () => {
    /** The constructor deps are private; the wiring is only observable through them. */
    type WiredDeps = {
      listSnapshotEntries: (() => Promise<unknown[]>) | null;
      onChainCorruptionDetected: ((info: unknown) => void) | null;
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('wires listSnapshotEntries lazily to the ManifestCache built after BackupService', async () => {
      await plugin.onload();
      const cache = plugin._manifestCache;
      if (cache === null) throw new Error('onload did not wire the manifest cache');
      const entries = [{ id: '2026-04-24T10-00-full' }];
      const list = vi.spyOn(cache, 'listSnapshotsNewestFirst').mockResolvedValue(entries as never);

      const deps = plugin._backupService as unknown as WiredDeps;

      await expect(deps.listSnapshotEntries?.()).resolves.toBe(entries);
      expect(list).toHaveBeenCalledOnce();
    });

    it('onChainCorruptionDetected still shows the CHAIN_RECOVERY banner', async () => {
      await plugin.onload();
      const deps = plugin._backupService as unknown as WiredDeps;

      deps.onChainCorruptionDetected?.({
        missingId: null, referrerId: 'x', walkedDepth: 0, reason: 'missing_manifest',
      });

      const codes = plugin._noticeCenter?.getPersistentBanners().map((b) => b.code);
      expect(codes).toContain('CHAIN_RECOVERY');
    });

    it('onRunKindResolved reaches the run-kind tracker so a failed chain_repair FULL is recorded as full', async () => {
      await plugin.onload();
      const service = plugin._backupService;
      const fsm = plugin._fsm;
      if (service === null || fsm === null) throw new Error('onload did not wire the backup run');
      const resolved = service as unknown as {
        onRunKindResolved: ((kind: 'full' | 'inc', reason: string | null) => void) | null;
      };
      // An INC that BackupService turned into a chain_repair FULL, which then fails.
      vi.spyOn(service, 'runIncremental').mockImplementation(async () => {
        resolved.onRunKindResolved?.('full', 'chain_repair');
        throw new Error('network down');
      });
      const logger = (plugin as unknown as { logger: { error: (...args: unknown[]) => void } }).logger;
      const error = vi.spyOn(logger, 'error');
      // The error toast is the handler's last notice; the mock has no Obsidian createFragment.
      const toast = vi.spyOn(plugin._noticeCenter as NonNullable<typeof plugin._noticeCenter>, 'showError')
        .mockImplementation(() => {});

      expect(fsm.triggerBackupNow('inc')).toBe('started');
      await vi.waitFor(() => expect(toast).toHaveBeenCalled());

      expect(error).toHaveBeenCalledWith(
        'backup_failed',
        expect.objectContaining({ kind: 'full', reason: 'chain_repair' }),
      );
      const banner = plugin._noticeCenter?.getPersistentBanners().find((b) => b.code === 'BACKUP_ERROR');
      expect(banner?.message).toBe(S.BACKUP_ERROR_BANNER('full', 'network down'));
    });
  });

  it('registered BackupBrowserView receives plugin.logger', async () => {
    const register = vi.spyOn(plugin, 'registerView');
    await plugin.onload();

    const creator = register.mock.calls.find(([type]) => type === BACKUP_BROWSER_VIEW_TYPE)?.[1] as
      | ((leaf: WorkspaceLeaf) => unknown)
      | undefined;
    const view = creator?.(new WorkspaceLeaf()) as { deps: { logger?: unknown } } | undefined;

    const logger = (plugin as unknown as { logger: unknown }).logger;
    expect(view?.deps.logger).toBeDefined();
    expect(view?.deps.logger).toBe(logger);
  });

  describe('archivist-oauth callback and the manifest cache (ADR-9)', () => {
    const SECRET_ID = 'archivist-dropbox-tokens';
    const storedTokens = (email: string) => JSON.stringify({
      schema_version: 1,
      access_token: 'old-access',
      refresh_token: 'old-refresh',
      access_token_expires_at: '2026-01-01T00:00:00.000Z',
      dropbox_account_email: email,
    });

    async function reauthenticateAs(newEmail: string) {
      await plugin.onload();
      const cache = plugin._manifestCache;
      if (cache === null) throw new Error('onload did not wire the manifest cache');
      const clearAll = vi.spyOn(cache, 'clearAll').mockResolvedValue({ failed: 0 });
      vi.spyOn(OAuthConnectFlow.prototype, 'handleCallback').mockImplementation(async () => {
        // The real callback overwrites the stored tokens with an empty email.
        app.secretStorage.setSecret(SECRET_ID, storedTokens(''));
        return { access_token: 'new', refresh_token: 'new-r', access_token_expires_at: '2027-01-01T00:00:00.000Z', dropbox_account_email: '' };
      });
      vi.spyOn(OAuthConnectFlow.prototype, 'fetchAccountEmail').mockResolvedValue(newEmail);
      await plugin._protocolHandlers.get('archivist-oauth')?.({ action: 'archivist-oauth', code: 'c', state: 's' });
      return clearAll;
    }

    beforeEach(() => {
      app.secretStorage.setSecret(SECRET_ID, storedTokens('old@example.com'));
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('clears the cache when the new tokens belong to a different account', async () => {
      const clearAll = await reauthenticateAs('new@example.com');
      expect(clearAll).toHaveBeenCalledOnce();
    });

    it('keeps the cache when the same account re-authenticates', async () => {
      const clearAll = await reauthenticateAs('OLD@example.com');
      expect(clearAll).not.toHaveBeenCalled();
    });
  });

  it('loadSettings returns empty object when data.json is absent', async () => {
    vi.spyOn(plugin, 'loadData').mockResolvedValue(null);
    const settings = await plugin.loadSettings();
    expect(settings).toEqual({});
  });
});

// The proxy is cast `as unknown as DropboxClient`, so a missing forwarder
// passes typecheck and every fake but throws "not a function" in production.
describe('LazyDropboxProxy', () => {
  it('forwards downloadJsonMeasured to the real client', async () => {
    const measured = { value: { a: 1 }, bytes: 7, downloadMs: 3, parseMs: 1 };
    const downloadJsonMeasured = vi.fn(async () => measured);
    const proxy = new LazyDropboxProxy();
    proxy.set({ downloadJsonMeasured } as unknown as DropboxClient);

    await expect(proxy.downloadJsonMeasured('/x.json', { corruptionCode: 'C' })).resolves.toBe(measured);
    expect(downloadJsonMeasured).toHaveBeenCalledWith('/x.json', { corruptionCode: 'C' });
  });

  it('forwards listFolderMeasured to the real client', async () => {
    const measured = { entries: [{ tag: 'file' as const, path: '/c/aa/x' }], requests: 2 };
    const listFolderMeasured = vi.fn(async () => measured);
    const proxy = new LazyDropboxProxy();
    proxy.set({ listFolderMeasured } as unknown as DropboxClient);

    await expect(proxy.listFolderMeasured('/c', { recursive: true })).resolves.toBe(measured);
    expect(listFolderMeasured).toHaveBeenCalledWith('/c', { recursive: true });
  });
});
