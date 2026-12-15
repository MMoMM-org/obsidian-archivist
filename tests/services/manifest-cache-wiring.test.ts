// ManifestCacheWiring — how plugin events reach the manifest cache (spec 003 T3.1).
//
// main.ts and the integration harness both go through these helpers, so the
// storage location, the post-backup calls and the disconnect order are pinned
// here without booting the plugin.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MANIFEST_CACHE_FOLDER,
  clearCacheOnAccountChange,
  clearCacheWithNotice,
  createManifestPersistence,
  disconnectWithCacheClear,
  runBackupWithCache,
} from '../../src/services/ManifestCacheWiring';
import { S } from '../../src/ui/strings';
import { ManifestCache, type DropboxReader } from '../../src/services/ManifestCache';
import type { BackupRunResult, CommittedSnapshot } from '../../src/services/BackupService';
import type { SnapshotManifest } from '../../src/model/Manifest';
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import { createLogger } from '../../src/infra/Logger';
import { FakeDataAdapter } from '../fixtures/fake-data-adapter';

const PREFIX = 'test-vault';
const PLUGIN_DIR = '.obsidian/plugins/archivist';
const CACHE_DIR = `${PLUGIN_DIR}/manifest-cache`;
const ID = '2026-04-20T03-00-full';

function committedSnapshot(indexRebuilt = false): CommittedSnapshot {
  const manifest: SnapshotManifest = {
    schema_version: '1.0',
    id: ID,
    type: 'full',
    parent_id: null,
    device_id: 'd0',
    created_at: '2026-04-20T03:00:00.000Z',
    vault_name: 'v',
    vault_prefix: PREFIX,
    files: { 'a.md': { hash: 'h-a', size: 1, mtime: 0 } },
    deleted: [],
    renames: [],
    exclusions_applied: null,
  };
  const entry: SnapshotIndexEntry = {
    id: ID,
    type: 'full',
    parent_id: null,
    created_at: manifest.created_at,
    device_id: 'd0',
    blob_hashes: ['h-a'],
  };
  return { entry, manifest, indexRebuilt };
}

function makeSink() {
  return { applyCommittedSnapshot: vi.fn(), invalidateIndex: vi.fn() };
}

function makeLogger() {
  return { debug: vi.fn() };
}

function cacheError(): Error {
  return Object.assign(new Error('EACCES: /abs/plugin/manifest-cache/meta.json'), { code: 'EACCES' });
}

beforeEach(() => {
  vi.stubGlobal('window', globalThis); // ManifestDiskStore's read deadline uses window.setTimeout
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('runBackupWithCache', () => {
  it('applies a committed snapshot instead of dropping the index', async () => {
    const cache = makeSink();
    const committed = committedSnapshot();

    const result = await runBackupWithCache(cache, async () => ({ filesWritten: 1, committed, kind: 'inc', fullReason: null }), makeLogger());

    expect(result.committed).toBe(committed);
    expect(cache.applyCommittedSnapshot).toHaveBeenCalledWith(committed.entry, committed.manifest);
    expect(cache.invalidateIndex).not.toHaveBeenCalled();
  });

  it('invalidates the index when the commit rebuilt it', async () => {
    const cache = makeSink();

    await runBackupWithCache(cache, async () => ({ filesWritten: 1, committed: committedSnapshot(true), kind: 'inc', fullReason: null }), makeLogger());

    expect(cache.invalidateIndex).toHaveBeenCalledTimes(1);
    expect(cache.applyCommittedSnapshot).not.toHaveBeenCalled();
  });

  it('touches nothing on a no-change run', async () => {
    const cache = makeSink();

    await runBackupWithCache(cache, async (): Promise<BackupRunResult> => ({ filesWritten: 0, kind: 'inc', fullReason: null }), makeLogger());

    expect(cache.applyCommittedSnapshot).not.toHaveBeenCalled();
    expect(cache.invalidateIndex).not.toHaveBeenCalled();
  });

  it('invalidates the index and rethrows when the run fails (the append may have landed)', async () => {
    const cache = makeSink();
    const boom = new Error('HEAD upload failed');

    await expect(runBackupWithCache(cache, async () => { throw boom; }, makeLogger())).rejects.toBe(boom);

    expect(cache.invalidateIndex).toHaveBeenCalledTimes(1);
    expect(cache.applyCommittedSnapshot).not.toHaveBeenCalled();
  });

  it('returns the committed result unchanged when applying it to the cache throws', async () => {
    const cache = makeSink();
    cache.applyCommittedSnapshot.mockImplementation(() => { throw cacheError(); });
    const logger = makeLogger();
    const run: BackupRunResult = { filesWritten: 1, committed: committedSnapshot(), kind: 'inc', fullReason: null };

    const result = await runBackupWithCache(cache, async () => run, logger);

    expect(result).toBe(run);
    expect(cache.invalidateIndex).toHaveBeenCalledTimes(1);
    expect(logger.debug).toHaveBeenCalledExactlyOnceWith('manifest_cache_commit_failed', { code: 'EACCES' });
  });

  it('still returns the committed result when invalidating after a cache error also throws', async () => {
    const cache = makeSink();
    cache.applyCommittedSnapshot.mockImplementation(() => { throw cacheError(); });
    cache.invalidateIndex.mockImplementation(() => { throw new Error('second failure'); });
    const run: BackupRunResult = { filesWritten: 1, committed: committedSnapshot(), kind: 'inc', fullReason: null };

    await expect(runBackupWithCache(cache, async () => run, makeLogger())).resolves.toBe(run);
  });

  it('rethrows the original run error when invalidating the index also throws', async () => {
    const cache = makeSink();
    cache.invalidateIndex.mockImplementation(() => { throw new Error('invalidate failed'); });
    const boom = new Error('HEAD upload failed');

    await expect(runBackupWithCache(cache, async () => { throw boom; }, makeLogger())).rejects.toBe(boom);
  });
});

describe('disconnectWithCacheClear', () => {
  it('clears the cache only after the tokens are cleared', async () => {
    const order: string[] = [];
    const cache = { clearAll: vi.fn(async () => { order.push('cache'); return { failed: 0 }; }) };

    const result = await disconnectWithCacheClear(async () => { order.push('tokens'); }, cache, vi.fn());

    expect(order).toEqual(['tokens', 'cache']);
    expect(result).toEqual({ failed: 0 });
  });

  it('keeps the cache when clearing the tokens fails', async () => {
    const cache = { clearAll: vi.fn(async () => ({ failed: 0 })) };
    const notify = vi.fn();

    await expect(disconnectWithCacheClear(async () => { throw new Error('EPERM'); }, cache, notify)).rejects.toThrow('EPERM');

    expect(cache.clearAll).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports a partial clear and shows the partial notice (PRD F6.7)', async () => {
    const cache = { clearAll: vi.fn(async () => ({ failed: 2 })) };
    const notify = vi.fn();

    expect(await disconnectWithCacheClear(async () => undefined, cache, notify)).toEqual({ failed: 2 });
    expect(notify).toHaveBeenCalledExactlyOnceWith(S.MANIFEST_CACHE_CLEAR_PARTIAL);
  });

  it('shows no notice when the cache clear succeeds', async () => {
    const cache = { clearAll: vi.fn(async () => ({ failed: 0 })) };
    const notify = vi.fn();

    await disconnectWithCacheClear(async () => undefined, cache, notify);

    expect(notify).not.toHaveBeenCalled();
  });
});

describe('clearCacheOnAccountChange', () => {
  function makeClearer(failed = 0) {
    return { clearAll: vi.fn(async () => ({ failed })) };
  }

  it('clears the cache when the new tokens belong to a different account', async () => {
    const cache = makeClearer();
    const notify = vi.fn();

    const cleared = await clearCacheOnAccountChange(
      { previousAccountId: 'dbid:old', nextAccountId: 'dbid:new' }, cache, notify, makeLogger(),
    );

    expect(cleared).toBe(true);
    expect(cache.clearAll).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });

  it('keeps the cache when both tokens carry the same account id', async () => {
    const cache = makeClearer();

    const cleared = await clearCacheOnAccountChange(
      { previousAccountId: 'dbid:same', nextAccountId: 'dbid:same' }, cache, vi.fn(), makeLogger(),
    );

    expect(cleared).toBe(false);
    expect(cache.clearAll).not.toHaveBeenCalled();
  });

  it.each([
    ['no stored account id (first connect, or tokens from before #209)', undefined, 'dbid:new'],
    ['an empty stored account id', '', 'dbid:new'],
    ['a token response without an account id', 'dbid:old', undefined],
  ])('clears the cache with %s, since the account cannot be confirmed', async (_label, previousAccountId, nextAccountId) => {
    const cache = makeClearer();

    expect(await clearCacheOnAccountChange({ previousAccountId, nextAccountId }, cache, vi.fn(), makeLogger())).toBe(true);
    expect(cache.clearAll).toHaveBeenCalledOnce();
  });

  it('shows the partial notice when files remain, like disconnect', async () => {
    const notify = vi.fn();

    await clearCacheOnAccountChange(
      { previousAccountId: 'dbid:old', nextAccountId: 'dbid:new' }, makeClearer(2), notify, makeLogger(),
    );

    expect(notify).toHaveBeenCalledExactlyOnceWith(S.MANIFEST_CACHE_CLEAR_PARTIAL);
  });

  it('swallows a throwing clear and logs only the error code', async () => {
    const cache = { clearAll: vi.fn(async () => { throw cacheError(); }) };
    const notify = vi.fn();
    const logger = makeLogger();

    const cleared = await clearCacheOnAccountChange(
      { previousAccountId: 'dbid:old', nextAccountId: 'dbid:new' }, cache, notify, logger,
    );

    expect(cleared).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledExactlyOnceWith('manifest_cache_account_switch_clear_failed', { code: 'EACCES' });
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain('dbid:');
  });
});

describe('clearCacheWithNotice', () => {
  it('clears the cache and confirms it (PRD F6.3)', async () => {
    const cache = { clearAll: vi.fn(async () => ({ failed: 0 })) };
    const notify = vi.fn();

    await clearCacheWithNotice(cache, notify);

    expect(cache.clearAll).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledExactlyOnceWith(S.MANIFEST_CACHE_CLEARED);
  });

  it('shows the partial notice when files remain (PRD F6.6)', async () => {
    const cache = { clearAll: vi.fn(async () => ({ failed: 3 })) };
    const notify = vi.fn();

    await clearCacheWithNotice(cache, notify);

    expect(notify).toHaveBeenCalledExactlyOnceWith(S.MANIFEST_CACHE_CLEAR_PARTIAL);
  });

  it('the partial notice names the cache folder', () => {
    expect(S.MANIFEST_CACHE_CLEAR_PARTIAL).toContain(MANIFEST_CACHE_FOLDER);
  });

  it('the partial notice claims no file count, since a failed listing reports an unknown count as 1', () => {
    expect(S.MANIFEST_CACHE_CLEAR_PARTIAL).not.toMatch(/\d/);
  });
});

describe('createManifestPersistence', () => {
  function makePlugin(adapter: FakeDataAdapter, dir?: string) {
    return {
      manifest: { id: 'archivist', ...(dir ? { dir } : {}) },
      app: { vault: { adapter, configDir: '.obsidian' } },
      saveData: vi.fn(async () => undefined),
      loadData: vi.fn(async () => null),
    };
  }

  function makeReader(): DropboxReader {
    const { entry, manifest } = committedSnapshot();
    const downloadJson = async (path: string): Promise<unknown> =>
      path.endsWith('snapshot_index.json')
        ? { schema_version: '1.0', last_updated_at: 'x', snapshots: [entry] }
        : structuredClone(manifest);
    return { downloadJson: downloadJson as DropboxReader['downloadJson'] };
  }

  it('writes only under <pluginDir>/manifest-cache/ and never calls saveData', async () => {
    const adapter = new FakeDataAdapter();
    const writes = vi.spyOn(adapter, 'write');
    const folders = vi.spyOn(adapter, 'mkdir');
    const plugin = makePlugin(adapter);
    const logger = createLogger(() => false);
    const persistence = createManifestPersistence({ plugin, vaultPrefix: PREFIX, loadVaultId: async () => 'vid-1', logger });
    const cache = new ManifestCache({ dropbox: makeReader(), vaultPrefix: PREFIX, logger, persistence });
    const { entry, manifest } = committedSnapshot();

    cache.applyCommittedSnapshot(entry, manifest);
    await cache.loadManifest(ID);
    await cache.whenIdle();

    const written = writes.mock.calls.map(([p]) => p);
    expect(written).toEqual(expect.arrayContaining([`${CACHE_DIR}/meta.json`, `${CACHE_DIR}/${ID}.json`]));
    expect(written.every((p) => p.startsWith(`${CACHE_DIR}/`))).toBe(true);
    expect(folders.mock.calls.every(([p]) => p === CACHE_DIR)).toBe(true);
    expect(plugin.saveData).not.toHaveBeenCalled();
  });

  it('stamps the folder with the vault prefix and the current vault id', async () => {
    const adapter = new FakeDataAdapter();
    let vaultId: string | null = 'vid-1';
    const persistence = createManifestPersistence({
      plugin: makePlugin(adapter, '.obsidian/plugins/custom'),
      vaultPrefix: PREFIX,
      loadVaultId: async () => vaultId,
      logger: createLogger(() => false),
    });

    expect(await persistence.getIdentity()).toEqual({ vaultPrefix: PREFIX, vaultId: 'vid-1' });
    vaultId = 'vid-2'; // adoption: read fresh on every identity check
    expect(await persistence.getIdentity()).toEqual({ vaultPrefix: PREFIX, vaultId: 'vid-2' });
    await persistence.store.ensureIdentity(await persistence.getIdentity());
    expect(adapter.peekFile('.obsidian/plugins/custom/manifest-cache/meta.json')).toBeDefined();
  });
});
