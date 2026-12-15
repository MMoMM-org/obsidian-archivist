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
import { S } from '../ui/strings';
import { errCode } from '../util/errCode';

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

/** Drops the index; a throw here is swallowed so it cannot mask the caller's outcome. */
function invalidateQuietly(cache: BackupCacheSink): void {
  try {
    cache.invalidateIndex();
  } catch {
    // Nothing left to degrade to: the next history load re-reads Dropbox.
  }
}

/**
 * Applies a committed run to the cache. The snapshot is already on Dropbox,
 * so a cache error only drops the index and is logged by code: it never
 * turns a committed backup into a failed one.
 */
function applyRunToCache(cache: BackupCacheSink, result: BackupRunResult, logger: Pick<Logger, 'debug'>): void {
  const committed = result.committed;
  try {
    if (committed?.indexRebuilt) cache.invalidateIndex();
    else if (committed) cache.applyCommittedSnapshot(committed.entry, committed.manifest);
  } catch (err) {
    invalidateQuietly(cache);
    logger.debug('manifest_cache_commit_failed', { code: errCode(err) });
  }
}

/**
 * Run a backup and keep the cache in step (Runtime View "Backup commits on
 * this device"): a commit is appended, a self-healed index is dropped, a
 * no-change run touches nothing. A failed run drops the index because the
 * cache cannot tell whether the entry reached snapshot_index.json; the
 * original run error is always the one rethrown.
 */
export async function runBackupWithCache(
  cache: BackupCacheSink,
  run: () => Promise<BackupRunResult>,
  logger: Pick<Logger, 'debug'>,
): Promise<BackupRunResult> {
  let result: BackupRunResult;
  try {
    result = await run();
  } catch (err) {
    invalidateQuietly(cache);
    throw err;
  }
  applyRunToCache(cache, result, logger);
  return result;
}

/** Shows a user-facing message (main.ts wraps it in an Obsidian Notice). */
export type NotifyUser = (message: string) => void;

type CacheClearer = Pick<ManifestCache, 'clearAll'>;

function partialClearNotice(failed: number): string | null {
  return failed > 0 ? S.MANIFEST_CACHE_CLEAR_PARTIAL : null;
}

/**
 * Disconnect (ADR-9): clear the tokens first, then the local copies, so a
 * failing cache clear never leaves the account connected. A partial clear is
 * shown like one from the settings button (SDD Error Handling); a full clear
 * stays silent. Resolves with the number of files that could not be removed
 * (clearAll logs the code).
 */
export async function disconnectWithCacheClear(
  clearTokens: () => Promise<void>,
  cache: CacheClearer,
  notify: NotifyUser,
): Promise<{ failed: number }> {
  await clearTokens();
  const result = await cache.clearAll();
  const partial = partialClearNotice(result.failed);
  if (partial !== null) notify(partial);
  return result;
}

/** Settings → Advanced → Clear (PRD F6.3, F6.6): clear and always report the outcome. */
export async function clearCacheWithNotice(cache: CacheClearer, notify: NotifyUser): Promise<void> {
  const { failed } = await cache.clearAll();
  notify(partialClearNotice(failed) ?? S.MANIFEST_CACHE_CLEARED);
}

/**
 * The Dropbox `account_id` before and after a re-authentication; undefined or
 * '' when unknown. Never the email: one email can belong to several accounts
 * (#209).
 */
export interface AccountSwitch {
  previousAccountId: string | undefined;
  nextAccountId: string | undefined;
}

/** Only two known, equal ids prove the same account; anything else may be a switch. */
function isSameAccount({ previousAccountId, nextAccountId }: AccountSwitch): boolean {
  return !!previousAccountId && previousAccountId === nextAccountId;
}

/**
 * Re-authentication (ADR-9, phase 3 validation): the old account's manifests
 * hold its deleted-note names, so a switch to a different account clears the
 * cache. Only a confirmed same account keeps it; an unknown id on either side
 * (first connect, tokens saved before #209) clears it, which costs one rebuild.
 * Never throws, so it cannot break the OAuth completion; a failure is logged
 * by code only (never the account id). Resolves true when a clear ran.
 */
export async function clearCacheOnAccountChange(
  accounts: AccountSwitch,
  cache: CacheClearer,
  notify: NotifyUser,
  logger: Pick<Logger, 'debug'>,
): Promise<boolean> {
  if (isSameAccount(accounts)) return false;
  try {
    const partial = partialClearNotice((await cache.clearAll()).failed);
    if (partial !== null) notify(partial);
    return true;
  } catch (err) {
    logger.debug('manifest_cache_account_switch_clear_failed', { code: errCode(err) });
    return false;
  }
}
