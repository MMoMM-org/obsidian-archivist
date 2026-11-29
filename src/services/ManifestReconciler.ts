// ManifestReconciler — the background half of "reconcile with a freshly loaded
// index" (spec 003, SDD Complex Logic, ADR-4).
//
// Why it exists: existence of a snapshot always comes from the index, so a disk
// copy whose id the index no longer lists (pruned here or on another device) is
// dead weight and, for privacy, should not linger. ManifestCache drops such ids
// from memory synchronously and hands the disk sweep to this function, which it
// runs in the background and tracks for whenIdle().
//
// Rules:
// - An empty index skips the sweep: a truncated or rebuilding index must not
//   wipe the cache.
// - A sweep overtaken by a newer cache generation (invalidate, clear, identity
//   reset) stops before removing anything.
// - Membership is checked against the live id set at removal time, so an id a
//   local commit appended meanwhile is kept.
// - It never rejects: failures are logged as `manifest_cache_reconcile_failed
//   {code}`; evictions as `manifest_cache_evicted {count, reason}`, never ids.

import type { Logger } from '../infra/Logger';
import type { ManifestDiskStore } from '../infra/ManifestDiskStore';
import { errCode } from '../util/errCode';

export interface ReconcileDeps {
  store: Pick<ManifestDiskStore, 'listIds' | 'remove'>;
  logger: Logger;
}

export interface LiveIds {
  readonly size: number;
  has(id: string): boolean;
}

export async function evictUnlisted(deps: ReconcileDeps, live: LiveIds, isCurrent: () => boolean): Promise<void> {
  if (live.size === 0) return;
  try {
    const onDisk = await deps.store.listIds();
    if (!isCurrent()) return;
    const stale = onDisk.filter((id) => !live.has(id));
    await Promise.all(stale.map((id) => deps.store.remove(id)));
    if (stale.length > 0) deps.logger.debug('manifest_cache_evicted', { count: stale.length, reason: 'not_in_index' });
  } catch (err) {
    deps.logger.debug('manifest_cache_reconcile_failed', { code: errCode(err) });
  }
}
