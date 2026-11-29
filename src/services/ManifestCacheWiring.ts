// ManifestCacheWiring — how plugin events reach the manifest cache (spec 003,
// ADR-4, ADR-9).
//
// Why it exists: main.ts's onload is not unit-testable, yet the order of
// these calls decides whether the cache stays correct (a committed snapshot
// appended, a failed run invalidated, a disconnect cleared). main.ts and the
// integration harness share these helpers so the wiring is tested once.

import type { Plugin } from 'obsidian';
import type { Logger } from '../infra/Logger';
import { ManifestDiskStore } from '../infra/ManifestDiskStore';
import { resolvePluginDir } from '../infra/PluginStore';
import type { BackupRunResult } from './BackupService';
import type { ManifestCache } from './ManifestCache';
import type { DiskPersistence } from './ManifestDiskTier';

/** Sub-folder of the plugin folder that holds the per-device manifest copies. */
export const MANIFEST_CACHE_FOLDER = 'manifest-cache';

export interface ManifestPersistenceDeps {
  /** Only the folder and adapter are used: the cache never touches data.json (saveData). */
  plugin: Pick<Plugin, 'app' | 'manifest'>;
  vaultPrefix: string;
  /** Read on every identity check, so an adopted or regenerated id is seen. */
  loadVaultId: () => Promise<string | null>;
  logger: Logger;
}

/** The disk tier in `<pluginDir>/manifest-cache/`, stamped with prefix + current vault id. */
export function createManifestPersistence(deps: ManifestPersistenceDeps): DiskPersistence {
  const store = new ManifestDiskStore({
    adapter: deps.plugin.app.vault.adapter,
    dir: `${resolvePluginDir(deps.plugin)}/${MANIFEST_CACHE_FOLDER}`,
    logger: deps.logger,
  });
  return {
    store,
    getIdentity: async () => ({ vaultPrefix: deps.vaultPrefix, vaultId: await deps.loadVaultId() }),
  };
}

export type BackupCacheSink = Pick<ManifestCache, 'applyCommittedSnapshot' | 'invalidateIndex'>;

/**
 * Run a backup and keep the cache in step (Runtime View "Backup commits on
 * this device"): a commit is appended, a self-healed index is dropped, a
 * no-change run touches nothing. A failed run drops the index because the
 * cache cannot tell whether the entry reached snapshot_index.json.
 */
export async function runBackupWithCache(
  cache: BackupCacheSink,
  run: () => Promise<BackupRunResult>,
): Promise<BackupRunResult> {
  let result: BackupRunResult;
  try {
    result = await run();
  } catch (err) {
    cache.invalidateIndex();
    throw err;
  }
  const committed = result.committed;
  if (committed?.indexRebuilt) cache.invalidateIndex();
  else if (committed) cache.applyCommittedSnapshot(committed.entry, committed.manifest);
  return result;
}

/**
 * Disconnect (ADR-9): clear the tokens first, then the local copies, so a
 * failing cache clear never leaves the account connected. Resolves with the
 * number of files that could not be removed (clearAll logs the code).
 */
export async function disconnectWithCacheClear(
  clearTokens: () => Promise<void>,
  cache: Pick<ManifestCache, 'clearAll'>,
): Promise<{ failed: number }> {
  await clearTokens();
  return cache.clearAll();
}
