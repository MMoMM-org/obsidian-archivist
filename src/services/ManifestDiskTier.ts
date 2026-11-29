// ManifestDiskTier — ManifestCache's view of the per-device disk folder
// (spec 003, ADR-2, ADR-4). It owns the disk-side lifecycle, so the cache keeps
// only the tier order, validation and the generation:
//
// - Identity: every fresh index load runs one check (`check()`), joining one
//   still running; disk reads wait for the latest one (`ready()`). A stamp
//   mismatch clears the folder and calls `onReset`, so the cache drops copies
//   of the other identity. Only callers that awaited the resetting check see
//   'reset'; once it settled, `ready()` reports 'kept' (ADR-10). A failing
//   check turns the tier off for the session (`manifest_cache_disabled {code}`).
// - Background work (writes, removals, reconciliation) is fire-and-forget but
//   tracked, so `whenIdle()` can await it in tests and diagnostics.
// - Clear and stats never reject; failures come back as counts and codes.

import type { Logger } from '../infra/Logger';
import type { CacheIdentity, ManifestDiskStore } from '../infra/ManifestDiskStore';
import { errCode } from '../util/errCode';
import { evictUnlisted, type LiveIds } from './ManifestReconciler';

export interface DiskPersistence {
  store: ManifestDiskStore;
  /** vault_prefix + current vault_id */
  getIdentity: () => Promise<CacheIdentity>;
}

/** 'off' = no disk tier: none configured, or disabled this session. */
export type IdentityOutcome = 'kept' | 'reset' | 'off';

const settle = (): void => undefined;

export class ManifestDiskTier {
  /** The latest identity check ('kept' once a reset settled). Null until the next index load or disk read starts one. */
  private identity: Promise<IdentityOutcome> | null = null;
  /** The check still running; it started under the current cache generation (any drop forgets it). */
  private running: Promise<IdentityOutcome> | null = null;
  private disabled = false;
  private readonly background = new Set<Promise<void>>();

  constructor(
    private readonly persistence: DiskPersistence | undefined,
    private readonly logger: Logger,
    private readonly onReset: () => void,
  ) {}

  /** The store, or null when none is configured or the tier was disabled. */
  get store(): ManifestDiskStore | null {
    return this.disabled ? null : (this.persistence?.store ?? null);
  }

  /** Start an identity check (one per fresh index load), or join the one still running. Never rejects. */
  check(): Promise<IdentityOutcome> {
    const check = this.running ?? this.startCheck();
    this.identity = check;
    return check;
  }

  /** The latest identity check, or a new one when none ran since `forgetIdentity()`. */
  ready(): Promise<IdentityOutcome> {
    return this.identity ?? this.check();
  }

  /** After an index drop: the next disk use re-checks identity (adoption may have changed it). */
  forgetIdentity(): void {
    this.identity = null;
    this.running = null;
  }

  write(id: string, json: string): void {
    const store = this.store;
    if (store) this.track(store.write(id, json));
  }

  /** Write once the identity check settled, so a first stamp cannot delete it; skipped unless `keep(outcome)`. */
  writeChecked(id: string, json: string, keep: (outcome: 'kept' | 'reset') => boolean): void {
    if (!this.store) return;
    this.track(this.ready().then((outcome) => (outcome !== 'off' && keep(outcome) ? this.store?.write(id, json) : undefined)));
  }

  remove(id: string): void {
    const store = this.store;
    if (store) this.track(store.remove(id));
  }

  /** Background sweep of disk ids that `live` does not list; stops once `isCurrent` turns false. */
  reconcile(live: LiveIds, isCurrent: () => boolean): void {
    const store = this.store;
    if (store) this.track(evictUnlisted({ store, logger: this.logger }, live, isCurrent));
  }

  async whenIdle(): Promise<void> {
    while (this.background.size > 0) await Promise.all(this.background);
  }

  /** Clears the folder through the store queue. `failed` is 1 when the clear itself failed. */
  async clear(): Promise<{ failed: number; code?: string }> {
    const persistence = this.persistence;
    if (!persistence) return { failed: 0 };
    try {
      return await persistence.store.clear(await persistence.getIdentity());
    } catch (err) {
      return { failed: 1, code: errCode(err) }; // how many files remain is unknown
    }
  }

  /** Count and bytes of the disk copies; null without a tier or when the folder cannot be read. */
  async stats(): Promise<{ count: number; bytes: number } | null> {
    const store = this.store;
    if (!store) return null;
    try {
      return await store.stats();
    } catch {
      return null;
    }
  }

  private startCheck(): Promise<IdentityOutcome> {
    const persistence = this.persistence;
    if (!persistence || this.disabled) return Promise.resolve('off');
    const check: Promise<IdentityOutcome> = this.runCheck(persistence).then((outcome) => this.settleCheck(check, outcome));
    this.running = check;
    return check;
  }

  private async runCheck(persistence: DiskPersistence): Promise<IdentityOutcome> {
    try {
      return await persistence.store.ensureIdentity(await persistence.getIdentity());
    } catch (err) {
      this.disabled = true;
      this.logger.debug('manifest_cache_disabled', { code: errCode(err) });
      return 'off';
    }
  }

  /**
   * Runs before any caller of `check` resumes. A reset is reported only to those callers: a later
   * `ready()` gets 'kept', so a pinned load cannot take a later clear or invalidation for its own reset.
   */
  private settleCheck(check: Promise<IdentityOutcome>, outcome: IdentityOutcome): IdentityOutcome {
    if (this.running === check) this.running = null; // before onReset: a load under the bumped generation checks anew
    if (outcome !== 'reset') return outcome;
    if (this.identity === check) this.identity = Promise.resolve('kept');
    this.onReset();
    return outcome;
  }

  private track(work: Promise<unknown>): void {
    const settled = work.then(settle, settle);
    this.background.add(settled);
    void settled.then(() => this.background.delete(settled));
  }
}
