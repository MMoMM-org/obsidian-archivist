// GCService — orphan blob sweep with gc_lock, ROB-012 ordering, and age-gate.
//
// Algorithm (T6.4):
//   1. List the vault root; if gc_lock is present, read it; if valid and
//      fresh → abort (skipped_locked).
//   2. Write gc_lock.
//   3. (ROB-012) Read snapshot_index FIRST → build referenced-hash set.
//      If index unreadable → abort defensively (skipped_no_index); remove lock.
//   4. List content/ SECOND → iterate file entries.
//      - Age gate: skip blobs within maxClockSkewMinutes of started_at.
//      - Unreferenced → delete; referenced → keep.
//   5. Remove gc_lock.
//
// Abort (spec 005 ADR-10): sweep(signal) checks the signal before each delete
// so a sweep running at plugin unload stops instead of deleting alongside the
// next plugin instance. The lock is still removed; leftover orphans are picked
// up by the next sweep.
//
// References: SDD/ADR-5, SDD/ADR-20, SDD/Risks/ROB-012, ROB-014.

import { CorruptionError, PathError } from '../model/Errors';
import type { DropboxClient, ListFolderEntry } from '../infra/DropboxClient';
import type { Logger } from '../infra/Logger';
import type { SnapshotIndexStore } from './SnapshotIndexStore';
import { referencedHashes } from './BlobInventory';
import { gcLockPath, contentFolderPath, vaultRoot } from '../util/paths';

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export type GCResultState = 'skipped_locked' | 'skipped_no_index' | 'swept' | 'aborted';

export type GcLockState = 'none' | 'fresh' | 'stale';

export interface GCResult {
  state: GCResultState;
  deleted: string[];
  kept_count: number;
  skipped_age_gate: number;
  blocking_lock?: { started_at: string; device_id?: string; age_ms: number };
}

export interface GCServiceDeps {
  dropbox: DropboxClient;
  snapshotIndexStore: SnapshotIndexStore;
  logger: Logger;
  vaultPrefix: string;
  /**
   * Identifier recorded in the GC lock file's `device_id` field for
   * diagnostics ("which device left this stale lock?"). Accept either a
   * string or a getter — production wires the getter so the lock carries
   * the real DeviceCoordinator UUID even when GCService is constructed
   * before the device id has been resolved (Obsidian plugin lifecycle:
   * services are wired synchronously in `onload`, but `loadData()` reads
   * are async). Tests pass a fixed string.
   */
  deviceId: string | (() => string | Promise<string>);
  now?: () => Date;
  maxClockSkewMinutes?: number;
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface GcLock {
  schema_version: '1.0';
  started_at: string;
  device_id?: string;
}

function isGcLock(v: unknown): v is GcLock {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return o.schema_version === '1.0' && typeof o.started_at === 'string';
}

const DEFAULT_MAX_CLOCK_SKEW_MINUTES = 5;

/**
 * GC's default age gate: a sweep never deletes a blob modified this recently.
 * A backup older than this can no longer rely on the gate to protect what it
 * uploaded, so it re-checks its blobs before committing (spec 005, ADR-4).
 * Must not exceed the age gate of any GCService instance: it is derived from
 * the default `maxClockSkewMinutes`, so a smaller configured skew would make
 * the re-check trigger unsafe.
 */
export const GC_AGE_GATE_MS = DEFAULT_MAX_CLOCK_SKEW_MINUTES * 60 * 1000;

type GcLockInspection =
  | { state: 'none'; invalid?: string }
  | { state: 'fresh' | 'stale'; started_at: string; device_id?: string; age_ms: number };

/**
 * Presence check via list_folder on the vault root (#62). Probing with
 * files/download answers the normal no-lock case with a 409
 * path/not_found, which the browser logs to DevTools as an error after
 * every backup and retention run. list_folder answers 200 either way.
 * Dropbox paths are case-insensitive and path_display carries a leading
 * slash, so both are normalised before comparing.
 */
async function lockIsListed(dropbox: DropboxClient, vaultPrefix: string): Promise<boolean> {
  let entries: ListFolderEntry[];
  try {
    entries = await dropbox.listFolder(vaultRoot(vaultPrefix));
  } catch (err) {
    if (err instanceof PathError && err.code === 'PATH_NOT_FOUND') return false;
    throw err;
  }
  const want = gcLockPath(vaultPrefix).toLowerCase();
  return entries.some(
    (e) => e.tag === 'file' && e.path.replace(/^\//, '').toLowerCase() === want,
  );
}

/**
 * The one staleness rule for gc_lock: a lock no older than
 * 60 + maxClockSkewMinutes minutes is fresh. A missing, vanished or invalid
 * lock counts as none, because a sweep proceeds past it.
 */
async function inspectGcLock(
  dropbox: DropboxClient,
  vaultPrefix: string,
  now: Date,
  maxClockSkewMinutes: number,
): Promise<GcLockInspection> {
  if (!(await lockIsListed(dropbox, vaultPrefix))) return { state: 'none' };

  let raw: unknown;
  try {
    raw = await dropbox.downloadJson(gcLockPath(vaultPrefix));
  } catch (err) {
    if (err instanceof PathError && err.code === 'PATH_NOT_FOUND') return { state: 'none' };
    throw err;
  }

  if (!isGcLock(raw)) return { state: 'none', invalid: 'lock failed schema validation' };

  const startedAtMs = Date.parse(raw.started_at);
  if (!Number.isFinite(startedAtMs)) {
    return { state: 'none', invalid: 'started_at is not a valid date' };
  }

  const thresholdMs = (60 + maxClockSkewMinutes) * 60 * 1000;
  const ageMs = now.getTime() - startedAtMs;
  return {
    state: ageMs <= thresholdMs ? 'fresh' : 'stale',
    started_at: raw.started_at,
    device_id: raw.device_id,
    age_ms: ageMs,
  };
}

/**
 * Read-only view of gc_lock for callers outside GC (spec 005: a backup must
 * not reuse blobs while a sweep may be deleting them). Uses the staleness rule
 * of `GCService.sweep` with its default clock skew: fresh means a sweep would
 * be skipped as locked.
 */
export async function readGcLockState(
  dropbox: DropboxClient,
  vaultPrefix: string,
  now: Date,
): Promise<GcLockState> {
  return (await inspectGcLock(dropbox, vaultPrefix, now, DEFAULT_MAX_CLOCK_SKEW_MINUTES)).state;
}

// ---------------------------------------------------------------------------
// GCService
// ---------------------------------------------------------------------------

export class GCService {
  private readonly dropbox: DropboxClient;
  private readonly snapshotIndexStore: SnapshotIndexStore;
  private readonly logger: Logger;
  private readonly vaultPrefix: string;
  private readonly lockPath: string;
  private readonly contentFolder: string;
  private readonly resolveDeviceId: () => string | Promise<string>;
  private readonly now: () => Date;
  private readonly maxClockSkewMinutes: number;

  constructor(deps: GCServiceDeps) {
    this.dropbox = deps.dropbox;
    this.snapshotIndexStore = deps.snapshotIndexStore;
    this.logger = deps.logger;
    this.vaultPrefix = deps.vaultPrefix;
    this.lockPath = gcLockPath(deps.vaultPrefix);
    this.contentFolder = contentFolderPath(deps.vaultPrefix);
    this.resolveDeviceId =
      typeof deps.deviceId === 'function' ? deps.deviceId : () => deps.deviceId as string;
    this.now = deps.now ?? (() => new Date());
    this.maxClockSkewMinutes = deps.maxClockSkewMinutes ?? DEFAULT_MAX_CLOCK_SKEW_MINUTES;
  }

  async sweep(signal?: AbortSignal): Promise<GCResult> {
    if (signal?.aborted) {
      return { state: 'aborted', deleted: [], kept_count: 0, skipped_age_gate: 0 };
    }

    const now = this.now();

    const lockCheck = await this.checkExistingLock(now);
    if (lockCheck !== 'proceed') return lockCheck;

    const deviceId = await this.resolveDeviceId();
    const lock: GcLock = {
      schema_version: '1.0',
      started_at: now.toISOString(),
      device_id: deviceId,
    };
    await this.dropbox.uploadJson(this.lockPath, lock);

    try {
      return await this.runSweep(now, signal);
    } finally {
      await this.removeLock();
    }
  }

  // ---------------------------------------------------------------------------
  // Lock handling
  // ---------------------------------------------------------------------------

  private async checkExistingLock(now: Date): Promise<GCResult | 'proceed'> {
    const lock = await inspectGcLock(this.dropbox, this.vaultPrefix, now, this.maxClockSkewMinutes);

    if (lock.state === 'none') {
      if (lock.invalid !== undefined) this.logger.warn('gc_lock_invalid', { error: lock.invalid });
      return 'proceed';
    }

    if (lock.state === 'fresh') {
      return {
        state: 'skipped_locked',
        deleted: [],
        kept_count: 0,
        skipped_age_gate: 0,
        blocking_lock: { started_at: lock.started_at, device_id: lock.device_id, age_ms: lock.age_ms },
      };
    }

    this.logger.info('gc_lock_stale', { started_at: lock.started_at, age_ms: lock.age_ms });
    return 'proceed';
  }

  // ---------------------------------------------------------------------------
  // Core sweep (called after lock is written)
  // ---------------------------------------------------------------------------

  private async runSweep(now: Date, signal?: AbortSignal): Promise<GCResult> {
    // Step A (ROB-012): read index FIRST
    const referenced = await this.buildReferencedSet();
    if (referenced === null) {
      this.logger.warn('gc_aborted_no_index', {});
      return { state: 'skipped_no_index', deleted: [], kept_count: 0, skipped_age_gate: 0 };
    }

    // Step B (ROB-012): list content SECOND
    const entries = await this.dropbox.listFolder(this.contentFolder, { recursive: true });

    const startedAtMs = now.getTime();
    const ageGateMs = this.maxClockSkewMinutes * 60 * 1000;

    const deleted: string[] = [];
    let kept_count = 0;
    let skipped_age_gate = 0;

    for (const entry of entries) {
      if (entry.tag !== 'file') continue;

      const hash = entry.path.slice(entry.path.lastIndexOf('/') + 1);

      if (entry.server_modified !== undefined) {
        const modifiedMs = Date.parse(entry.server_modified);
        if (Number.isFinite(modifiedMs) && Math.abs(modifiedMs - startedAtMs) <= ageGateMs) {
          skipped_age_gate++;
          continue;
        }
      }

      if (referenced.has(hash)) {
        kept_count++;
        continue;
      }

      if (signal?.aborted) {
        this.logger.info('gc_aborted', { deleted_count: deleted.length });
        return { state: 'aborted', deleted, kept_count, skipped_age_gate };
      }

      try {
        await this.dropbox.deleteV2(entry.path);
        deleted.push(entry.path);
      } catch (err) {
        this.logger.warn('gc_delete_failed', {
          error: err,
        });
      }
    }

    return { state: 'swept', deleted, kept_count, skipped_age_gate };
  }

  private async buildReferencedSet(): Promise<Set<string> | null> {
    let index;
    try {
      index = await this.snapshotIndexStore.read();
    } catch (err) {
      if (err instanceof CorruptionError) return null;
      throw err;
    }
    if (index === null) return null;

    return referencedHashes(index);
  }

  private async removeLock(): Promise<void> {
    try {
      await this.dropbox.deleteV2(this.lockPath);
    } catch (err) {
      this.logger.warn('gc_lock_remove_failed', {
        error: err,
      });
    }
  }
}
