// ManifestReconciler — background disk sweep against a fresh index (spec 003,
// SDD Complex Logic). The store is a hand-rolled fake: listIds/remove only,
// with a deferred to hold listIds where a test needs to interleave.

import { describe, expect, it, vi } from 'vitest';
import { evictUnlisted } from '../../src/services/ManifestReconciler';
import type { Logger, LogPayload } from '../../src/infra/Logger';

const A = '2026-04-20T03-00-full';
const B = '2026-04-20T03-15-inc';
const C = '2026-04-21T03-00-inc';

function makeLogger(): Logger & { calls: Array<{ message: string; payload?: LogPayload }> } {
  const calls: Array<{ message: string; payload?: LogPayload }> = [];
  const at = () => (message: string, payload?: LogPayload) => { calls.push({ message, payload }); };
  return { calls, info: at(), warn: at(), error: at(), debug: at() };
}

function makeStore(onDisk: string[]) {
  return {
    listIds: vi.fn(async () => [...onDisk]),
    remove: vi.fn(async (_id: string) => undefined),
  };
}

describe('evictUnlisted', () => {
  it('removes ids the index does not list and logs the count only', async () => {
    const store = makeStore([A, B, C]);
    const logger = makeLogger();

    await evictUnlisted({ store, logger }, new Set([A]), () => true);

    expect(store.remove.mock.calls.map(([id]) => id)).toEqual([B, C]);
    expect(logger.calls).toEqual([{ message: 'manifest_cache_evicted', payload: { count: 2, reason: 'not_in_index' } }]);
  });

  it('logs nothing when every disk id is listed', async () => {
    const store = makeStore([A]);
    const logger = makeLogger();

    await evictUnlisted({ store, logger }, new Set([A, B]), () => true);

    expect(store.remove).not.toHaveBeenCalled();
    expect(logger.calls).toEqual([]);
  });

  it('skips the sweep for an empty index', async () => {
    const store = makeStore([A]);

    await evictUnlisted({ store, logger: makeLogger() }, new Set(), () => true);

    expect(store.listIds).not.toHaveBeenCalled();
  });

  it('stops when the generation moved while listing', async () => {
    const store = makeStore([A, B]);
    let current = true;
    store.listIds.mockImplementationOnce(async () => {
      current = false; // an invalidate or clear lands while the folder is listed
      return [A, B];
    });

    await evictUnlisted({ store, logger: makeLogger() }, new Set([A]), () => current);

    expect(store.remove).not.toHaveBeenCalled();
  });

  it('checks membership against the live set, so an id appended meanwhile is kept', async () => {
    const store = makeStore([A, B]);
    const live = new Set([A]);
    store.listIds.mockImplementationOnce(async () => {
      live.add(B); // applyCommittedSnapshot appended B to the loaded index
      return [A, B];
    });

    await evictUnlisted({ store, logger: makeLogger() }, live, () => true);

    expect(store.remove).not.toHaveBeenCalled();
  });

  it.each([
    ['listIds', (s: ReturnType<typeof makeStore>, e: Error) => s.listIds.mockRejectedValueOnce(e)],
    ['remove', (s: ReturnType<typeof makeStore>, e: Error) => s.remove.mockRejectedValueOnce(e)],
  ])('a rejecting %s resolves and logs the code only', async (_op, fail) => {
    const store = makeStore([A, B]);
    const logger = makeLogger();
    fail(store, Object.assign(new Error('EIO /abs/plugin/manifest-cache'), { code: 'EIO' }));

    await expect(evictUnlisted({ store, logger }, new Set([A]), () => true)).resolves.toBeUndefined();

    expect(logger.calls).toEqual([{ message: 'manifest_cache_reconcile_failed', payload: { code: 'EIO' } }]);
  });
});
