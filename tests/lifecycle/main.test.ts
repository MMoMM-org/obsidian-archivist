import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { App, WorkspaceLeaf } from '../fixtures/obsidian-mock';
// 'obsidian' is aliased to tests/fixtures/obsidian-mock.ts in vitest.config.ts
// so src/main.ts receives the mock when imported here.
import ArchivistPlugin, { BACKUP_BROWSER_VIEW_TYPE, LazyDropboxProxy } from '../../src/main';
import { S } from '../../src/ui/strings';
import type { DropboxClient } from '../../src/infra/DropboxClient';
import { FILE_VERSIONS_VIEW_TYPE } from '../../src/ui/FileVersionsView';
import { OAuthConnectFlow } from '../../src/ui/OAuthConnectFlow';
import { JobQueue, JobQueueClosedError, type JobKind } from '../../src/services/JobQueue';
import { BlobInventory, GcInProgressError } from '../../src/services/BlobInventory';
import { GCService, GC_AGE_GATE_MS, type GCResult } from '../../src/services/GCService';
import { RetentionService, type RetentionResult } from '../../src/services/RetentionService';
import { RepairService } from '../../src/services/RepairService';
import { MaintenanceScheduler } from '../../src/services/MaintenanceScheduler';
import type { BackupRunResult } from '../../src/services/BackupService';
import { StorageProbe } from '../../src/services/StorageProbe';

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

  // Spec 005, ADR-3: backup, retention, GC and the manual clean-up commands
  // exclude each other through one FIFO queue that only main.ts knows about.
  describe('job queue wiring (spec 005)', () => {
    const okRun: BackupRunResult = { filesWritten: 0, kind: 'inc', fullReason: null };
    const retentionDone: RetentionResult = { ran: true, pruned_ids: [], failed_deletes: [], state: 'no_op_all_kept' };
    const swept: GCResult = { state: 'swept', deleted: [], kept_count: 0, skipped_age_gate: 0 };

    type TestLogger = Record<'debug' | 'info' | 'warn' | 'error', (...args: unknown[]) => void>;

    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    /**
     * Records, in order, when each queued job starts and ends, plus whatever
     * the test pushes itself. A job's `start`/`end` pair brackets everything
     * main.ts runs inside that job.
     */
    function traceQueue(): { order: string[]; kinds: JobKind[] } {
      const order: string[] = [];
      const kinds: JobKind[] = [];
      const realRun = JobQueue.prototype.run;
      vi.spyOn(JobQueue.prototype, 'run').mockImplementation(function (this: JobQueue, kind, job) {
        kinds.push(kind);
        return realRun.call(this, kind, async (signal: AbortSignal) => {
          order.push(`${kind}:start`);
          try {
            return await job(signal);
          } finally {
            order.push(`${kind}:end`);
          }
        }) as never;
      });
      vi.spyOn(BlobInventory.prototype, 'invalidate').mockImplementation(() => { order.push('invalidate'); });
      return { order, kinds };
    }

    async function loadWired() {
      await plugin.onload();
      const service = plugin._backupService;
      const fsm = plugin._fsm;
      const notices = plugin._noticeCenter;
      if (service === null || fsm === null || notices === null) throw new Error('onload did not wire the backup run');
      // The toasts need Obsidian's createFragment, which the mock does not have.
      const showSuccess = vi.spyOn(notices, 'showSuccess').mockImplementation(() => {});
      const showError = vi.spyOn(notices, 'showError').mockImplementation(() => {});
      const logger = (plugin as unknown as { logger: TestLogger }).logger;
      const scheduler = (plugin as unknown as { maintenanceScheduler: MaintenanceScheduler }).maintenanceScheduler;
      return { service, fsm, notices, showSuccess, showError, logger, scheduler };
    }

    /** Retention as RetentionService does it after pruning: it triggers GC and does not wait for it. */
    function retentionTriggersGc(order: string[], times = 1) {
      return vi.spyOn(RetentionService.prototype, 'runIfDue').mockImplementation(async function (this: RetentionService) {
        order.push('runIfDue');
        const trigger = (this as unknown as { triggerGcSweep: () => void }).triggerGcSweep;
        for (let i = 0; i < times; i += 1) trigger();
        return retentionDone;
      });
    }

    it('runs the backup inside a backup job; retention and GC follow as their own jobs, in order', async () => {
      const { order, kinds } = traceQueue();
      const { service, fsm, showSuccess } = await loadWired();
      vi.spyOn(service, 'runIncremental').mockImplementation(async () => {
        order.push('runIncremental');
        return okRun;
      });
      const realSchedule = MaintenanceScheduler.prototype.scheduleRetentionIfDue;
      vi.spyOn(MaintenanceScheduler.prototype, 'scheduleRetentionIfDue').mockImplementation(function (this: MaintenanceScheduler) {
        order.push('scheduleRetentionIfDue');
        return realSchedule.call(this);
      });
      const runIfDue = retentionTriggersGc(order);
      const sweep = vi.spyOn(GCService.prototype, 'sweep').mockImplementation(async () => {
        order.push('sweep');
        return swept;
      });

      expect(fsm.triggerBackupNow('inc')).toBe('started');
      await vi.waitFor(() => expect(order).toContain('gc:end'));

      expect(kinds).toEqual(['backup', 'retention', 'gc']);
      expect(order).toEqual([
        'backup:start', 'runIncremental', 'backup:end',
        // Outside the backup job: retention is enqueued only once it settled.
        'scheduleRetentionIfDue',
        'retention:start', 'runIfDue', 'invalidate', 'retention:end',
        // The retention job settled while its GC was still queued (no deadlock).
        'gc:start', 'sweep', 'invalidate', 'gc:end',
      ]);
      expect(showSuccess).toHaveBeenCalledOnce();
      expect(fsm.getState()).toBe('READY');
      // Both clean-up jobs get the job's abort signal.
      expect(runIfDue.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
      expect(sweep.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
    });

    it('invalidates the inventory when the retention job fails', async () => {
      const { order } = traceQueue();
      const { scheduler } = await loadWired();
      vi.spyOn(RetentionService.prototype, 'runIfDue').mockRejectedValue(new Error('listing failed'));

      await scheduler.scheduleRetentionIfDue();
      await vi.waitFor(() => expect(order).toContain('retention:end'));

      expect(order).toEqual(['retention:start', 'invalidate', 'retention:end']);
    });

    it('invalidates the inventory when the GC job fails, and logs the failure', async () => {
      const { order } = traceQueue();
      const { scheduler, logger } = await loadWired();
      const warn = vi.spyOn(logger, 'warn');
      retentionTriggersGc(order);
      vi.spyOn(GCService.prototype, 'sweep').mockRejectedValue(new Error('delete failed'));

      await scheduler.scheduleRetentionIfDue();
      await vi.waitFor(() => expect(order).toContain('gc:end'));

      expect(order.slice(-3)).toEqual(['gc:start', 'invalidate', 'gc:end']);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('gc_sweep_failed', expect.anything()));
    });

    it('a backup dropped by the closed queue books no failure and calls no FSM method', async () => {
      const { service, fsm, notices, showSuccess, showError, logger } = await loadWired();
      vi.spyOn(JobQueue.prototype, 'run').mockRejectedValue(new JobQueueClosedError());
      const runIncremental = vi.spyOn(service, 'runIncremental');
      const schedule = vi.spyOn(MaintenanceScheduler.prototype, 'scheduleRetentionIfDue');
      const fsmCalls = [
        vi.spyOn(fsm, 'onBackupSuccess'),
        vi.spyOn(fsm, 'onBackupFailure'),
        vi.spyOn(fsm, 'onBackupBlocked'),
        vi.spyOn(fsm, 'setAuthLost'),
      ];
      const error = vi.spyOn(logger, 'error');
      const warn = vi.spyOn(logger, 'warn');
      const debug = vi.spyOn(logger, 'debug');

      expect(fsm.triggerBackupNow('inc')).toBe('started');
      await vi.waitFor(() => {
        expect(debug).toHaveBeenCalledWith('backup_dropped_queue_closed', { code: 'JOB_QUEUE_CLOSED' });
      });

      for (const call of fsmCalls) expect(call).not.toHaveBeenCalled();
      expect(runIncremental).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(showError).not.toHaveBeenCalled();
      expect(showSuccess).not.toHaveBeenCalled();
      expect(notices.getPersistentBanners()).toEqual([]);
    });

    it('a backup refused with GC_IN_PROGRESS is retried quietly: info log with the code, no banner, no toast', async () => {
      const { service, fsm, notices, showError, logger } = await loadWired();
      vi.spyOn(service, 'runIncremental').mockRejectedValue(new GcInProgressError());
      const onBackupFailure = vi.spyOn(fsm, 'onBackupFailure');
      const info = vi.spyOn(logger, 'info');
      const error = vi.spyOn(logger, 'error');
      const debug = vi.spyOn(logger, 'debug');

      expect(fsm.triggerBackupNow('inc')).toBe('started');
      await vi.waitFor(() => expect(onBackupFailure).toHaveBeenCalledOnce());

      // ERROR is the state the FSM retries from on its next due tick.
      expect(fsm.getState()).toBe('ERROR');
      expect(info).toHaveBeenCalledWith('backup_deferred', { code: 'GC_IN_PROGRESS', kind: 'inc', reason: null });
      expect(error).not.toHaveBeenCalled();
      expect(debug).not.toHaveBeenCalledWith('backup_failed_detail', expect.anything());
      expect(showError).not.toHaveBeenCalled();
      expect(notices.getPersistentBanners()).toEqual([]);
    });

    it('onunload closes the queue: the running GC sees its signal aborted and the queued GC never runs', async () => {
      const { order } = traceQueue();
      const { scheduler, logger } = await loadWired();
      const warn = vi.spyOn(logger, 'warn');
      const close = vi.spyOn(JobQueue.prototype, 'close');
      retentionTriggersGc(order, 2);
      let finishSweep!: () => void;
      const sweepGate = new Promise<void>((res) => { finishSweep = res; });
      const sweep = vi.spyOn(GCService.prototype, 'sweep').mockImplementation(async () => {
        await sweepGate;
        return { ...swept, state: 'aborted' };
      });

      await scheduler.scheduleRetentionIfDue();
      await vi.waitFor(() => expect(sweep).toHaveBeenCalledOnce());
      const signal = sweep.mock.calls[0][0];
      expect(signal?.aborted).toBe(false);

      plugin.onunload();

      expect(close).toHaveBeenCalledOnce();
      expect(signal?.aborted).toBe(true);

      finishSweep();
      await vi.waitFor(() => expect(order).toContain('gc:end'));
      await vi.advanceTimersByTimeAsync(0);

      expect(sweep).toHaveBeenCalledOnce();
      expect(order.filter((e) => e === 'gc:start')).toHaveLength(1);
      // The dropped GC is not a failure.
      expect(warn).not.toHaveBeenCalledWith('gc_sweep_failed', expect.anything());
    });

    it('BackupService receives a BlobInventory scoped to its vault prefix', async () => {
      await plugin.onload();
      const service = plugin._backupService as unknown as { blobInventory: unknown; vaultPrefix: string };

      expect(service.blobInventory).toBeInstanceOf(BlobInventory);
      expect((service.blobInventory as { vaultPrefix: string }).vaultPrefix).toBe(service.vaultPrefix);
    });

    it('GCService keeps the default age gate that BackupService relies on (no maxClockSkewMinutes)', async () => {
      const { order } = traceQueue();
      const { scheduler } = await loadWired();
      retentionTriggersGc(order);
      const sweep = vi.spyOn(GCService.prototype, 'sweep').mockResolvedValue(swept);

      await scheduler.scheduleRetentionIfDue();
      await vi.waitFor(() => expect(sweep).toHaveBeenCalledOnce());

      const gcService = sweep.mock.contexts[0] as unknown as { maxClockSkewMinutes: number };
      expect(gcService.maxClockSkewMinutes * 60_000).toBe(GC_AGE_GATE_MS);
    });

    describe('manual commands', () => {
      async function loadWithCommands() {
        // Commands toast through the real notify, which builds a fragment.
        vi.stubGlobal('createFragment', () => ({ createDiv: () => ({}) }));
        const addCommand = vi.spyOn(plugin, 'addCommand');
        const trace = traceQueue();
        await loadWired();
        const invoke = (id: string): void => {
          const command = addCommand.mock.calls.map((c) => c[0]).find((c) => c.id === id);
          if (command?.callback === undefined) throw new Error(`command ${id} not registered`);
          void command.callback();
        };
        return { ...trace, invoke };
      }

      it('"GC orphan content" runs as a gc_manual job and invalidates the inventory inside it', async () => {
        const { order, kinds, invoke } = await loadWithCommands();
        const sweep = vi.spyOn(GCService.prototype, 'sweep').mockResolvedValue(swept);

        invoke('archivist-gc-orphan-content');
        await vi.waitFor(() => expect(order).toContain('gc_manual:end'));

        expect(kinds).toEqual(['gc_manual']);
        expect(order).toEqual(['gc_manual:start', 'invalidate', 'gc_manual:end']);
        expect(sweep.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
      });

      it('"Run retention now" runs as a retention_manual job and invalidates the inventory inside it', async () => {
        const { order, kinds, invoke } = await loadWithCommands();
        const runNow = vi.spyOn(RetentionService.prototype, 'runNow').mockResolvedValue(retentionDone);

        invoke('archivist-retention-run-now');
        await vi.waitFor(() => expect(order).toContain('retention_manual:end'));

        expect(kinds).toEqual(['retention_manual']);
        expect(order).toEqual(['retention_manual:start', 'invalidate', 'retention_manual:end']);
        expect(runNow.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
      });

      it('"Repair backup index" runs as a repair job', async () => {
        const { order, kinds, invoke } = await loadWithCommands();
        const rebuild = vi.spyOn(RepairService.prototype, 'rebuildSnapshotIndex')
          .mockResolvedValue({ kept: [], phantomsRemoved: [], invalidManifests: [] });

        invoke('archivist-repair-backup-index');
        await vi.waitFor(() => expect(order).toContain('repair:end'));

        expect(kinds).toEqual(['repair']);
        expect(order).toEqual(['repair:start', 'repair:end']);
        expect(rebuild).toHaveBeenCalledOnce();
      });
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

  describe('archivist-oauth callback and the manifest cache (ADR-9, #209)', () => {
    const SECRET_ID = 'archivist-dropbox-tokens';
    // Every account here shares one email: only the account id tells them apart.
    const SHARED_EMAIL = 'me@example.com';
    const storedTokens = (accountId: string | undefined) => JSON.stringify({
      schema_version: 1,
      access_token: 'old-access',
      refresh_token: 'old-refresh',
      access_token_expires_at: '2026-01-01T00:00:00.000Z',
      dropbox_account_email: SHARED_EMAIL,
      ...(accountId === undefined ? {} : { dropbox_account_id: accountId }),
    });

    async function reauthenticateAs(newAccountId: string) {
      await plugin.onload();
      const cache = plugin._manifestCache;
      if (cache === null) throw new Error('onload did not wire the manifest cache');
      const clearAll = vi.spyOn(cache, 'clearAll').mockResolvedValue({ failed: 0 });
      vi.spyOn(OAuthConnectFlow.prototype, 'handleCallback').mockImplementation(async () => {
        // The real callback overwrites the stored tokens before the check runs.
        app.secretStorage.setSecret(SECRET_ID, storedTokens(newAccountId));
        return {
          access_token: 'new',
          refresh_token: 'new-r',
          access_token_expires_at: '2027-01-01T00:00:00.000Z',
          dropbox_account_email: '',
          dropbox_account_id: newAccountId,
        };
      });
      vi.spyOn(OAuthConnectFlow.prototype, 'fetchAccountEmail').mockResolvedValue(SHARED_EMAIL);
      // The open settings tab re-measures after a (re)connect (spec 007); keep Dropbox out of it.
      vi.spyOn(StorageProbe.prototype, 'measure').mockRejectedValue(new Error('offline'));
      await plugin._protocolHandlers.get('archivist-oauth')?.({ action: 'archivist-oauth', code: 'c', state: 's' });
      return clearAll;
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('clears the cache for a different account with the same email', async () => {
      app.secretStorage.setSecret(SECRET_ID, storedTokens('dbid:old'));
      const clearAll = await reauthenticateAs('dbid:new');
      expect(clearAll).toHaveBeenCalledOnce();
    });

    it('keeps the cache when the same account re-authenticates', async () => {
      app.secretStorage.setSecret(SECRET_ID, storedTokens('dbid:old'));
      const clearAll = await reauthenticateAs('dbid:old');
      expect(clearAll).not.toHaveBeenCalled();
    });

    it('clears the cache when the stored tokens predate account ids', async () => {
      app.secretStorage.setSecret(SECRET_ID, storedTokens(undefined));
      const clearAll = await reauthenticateAs('dbid:old');
      expect(clearAll).toHaveBeenCalledOnce();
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
