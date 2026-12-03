// BackupService — crash-safe 7-step commit protocol for full and incremental snapshots.
//
// Step order is non-negotiable (from SDD crash-recovery matrix):
//   1. Upload new content blobs (CAS, idempotent overwrite); with a
//      BlobInventory only those not already stored, then a re-check that
//      everything the snapshot refers to is still there (spec 005)
//   2. verifyNoConflict SECOND time (ROB-001 — shrinks race window)
//   3. Upload manifest JSON to snapshots/<id>.json
//   4. Append entry to snapshot_index.json (ADR-20)
//   5. Write HEAD.json
//   6. Update LocalIndex via PluginStore.saveIndex
//   7. Advance queue cursor via PluginStore.saveQueue
//
// Design invariants:
//   - No retry/backoff here — DropboxClient owns that.
//   - Exclusions are passed in by the caller (default null for T5.3).
//   - No MaintenanceScheduler wiring — that belongs in Phase 7 scheduler integration.
//   - Parallelism capped by settings.advanced.upload_parallelism (default 2).
//   - Adaptive chunk size: 8 MB for files < 50 MB, 150 MB for files >= 50 MB (PERF-M2).

import { buildFullManifest, buildIncManifest, deriveSnapshotId } from './ManifestBuilder';
import type { BackupPhase, BackupProgressReporter } from './BackupProgress';
import type { BlobInventory, UploadPlan } from './BlobInventory';
import { checkChain, type ChainCheckResult, type ChainDamageReason } from './ChainCheck';
import type { ChangeDetector } from './ChangeDetector';
import type { SnapshotIndexStore } from './SnapshotIndexStore';
import type { SnapshotIndexEntry } from '../model/SnapshotIndex';
import type { DeviceCoordinator } from './DeviceCoordinator';
import { GC_AGE_GATE_MS } from './GCService';
import type { DropboxClient } from '../infra/DropboxClient';
import type { EventQueue as EventQueueInfra } from '../infra/EventQueue';
import type { Logger } from '../infra/Logger';
import type { PluginStore } from '../infra/PluginStore';
import type { VaultAdapter } from '../infra/VaultAdapter';
import { ConfigError, CorruptionError } from '../model/Errors';
import type { FullReason } from '../model/FullReason';
import type { LocalIndex } from '../model/Index';
import type { QueueEntry } from '../model/QueueEntry';
import type { RenameEntry, SnapshotManifest } from '../model/Manifest';
import { errCode } from '../util/errCode';
import { contentPath, headPath, snapshotPath } from '../util/paths';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SMALL_FILE_THRESHOLD_BYTES = 50 * 1024 * 1024;    // 50 MB
const SMALL_FILE_CHUNK_BYTES = 8 * 1024 * 1024;         // 8 MB
const LARGE_FILE_CHUNK_BYTES = 150 * 1024 * 1024;       // 150 MB
// Conservative default — real-world FULL backups of large vaults at
// parallelism=4 saturated Dropbox's per-app `files/upload` budget on Plus-tier
// accounts and produced sustained 429 / Retry-After cycles. 2 keeps modest
// throughput while staying inside the budget for typical accounts.
// User-configurable up to 8 via Advanced settings for higher-tier accounts.
const DEFAULT_UPLOAD_PARALLELISM = 2;

/**
 * Emit an info-level "progress: N/total blobs" line every N blob uploads
 * during a FULL. Lets the user watch progress in the dev console without
 * turning on diagnostic mode (which would log every single blob path).
 * Chosen empirically: 100 keeps the log readable for thousand-file vaults
 * while still firing several times during a long upload.
 */
const PROGRESS_LOG_EVERY = 100;

// Snapshot ids are minute-granular (#164): a same-type snapshot in the
// same minute waits for the next one. A second wait only happens when the
// clock is stuck, so give up after it rather than loop.
const MINUTE_MS = 60_000;
const MAX_ID_COLLISION_WAITS = 2;

/**
 * Local 24h HH:MM:SS for diagnostic-log lifecycle lines. Users reading the
 * dev console paste log excerpts that lose Chrome's gutter timestamps; the
 * inline time makes "Starting" / "done" pairs self-describing. Reads the
 * real wall clock — intentionally NOT the injected `this.now()` so adding
 * lifecycle log lines doesn't burn through tests' fixed timestamp arrays.
 * Logs are display-only and never feed into manifests or commits.
 */
function hhmmssNow(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function chainCheckLength(result: ChainCheckResult): number {
  switch (result.status) {
    case 'intact':
      return result.length;
    case 'too_long':
      return result.lengthAtLeast;
    case 'damaged':
      return result.walkedDepth;
  }
}

const NOOP_LOGGER: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

// ---------------------------------------------------------------------------
// Public interface
// ---------------------------------------------------------------------------

/** Injectable hasher so tests can provide a real crypto.subtle sha256 without
 *  pulling in the full Hasher module. Production code passes `sha256hex`. */
export type HasherFn = (bytes: Uint8Array) => Promise<string>;

/** The snapshot a run committed, so the manifest cache can keep its index (spec 003, ADR-4). */
export interface CommittedSnapshot {
  /** The entry appended to snapshot_index.json. */
  entry: SnapshotIndexEntry;
  manifest: SnapshotManifest;
  /** True when the append self-healed a corrupt index by rebuilding it. */
  indexRebuilt: boolean;
}

export interface BackupRunResult {
  filesWritten: number;
  /** Absent on no-change runs. */
  committed?: CommittedSnapshot;
  /** What actually ran — runIncremental may run a FULL (spec 004, ADR-4). */
  kind: 'full' | 'inc';
  /** Set when kind === 'full'. */
  fullReason: FullReason | null;
}

/** Info handed to the chain-recovery banner when the chain check finds real damage. */
export interface ChainCorruptionInfo {
  missingId: string | null;
  referrerId: string;
  walkedDepth: number;
  reason: ChainDamageReason;
}

export interface BackupServiceDeps {
  dropbox: DropboxClient;
  vault: VaultAdapter;
  hasher: HasherFn;
  deviceCoordinator: DeviceCoordinator;
  pluginStore: PluginStore;
  snapshotIndexStore: SnapshotIndexStore;
  /**
   * The live, in-memory EventQueue. Required so cursor advances after a
   * commit go through the same opQueue as enqueues — without this routing,
   * the queue file ends up correct but the in-memory state is stale, and
   * FSM.getQueueSize keeps returning phantom pending events for an entire
   * inc_interval after every successful inc.
   */
  eventQueue: EventQueueInfra;
  vaultPrefix: string;
  vaultName: string;
  /**
   * Optional ChangeDetector. When provided AND
   * settings.advanced.reconcile_scan_enabled is true, the FIRST runIncremental
   * after construction performs a full vault reconcile pass to surface offline
   * changes (mutations that happened while Obsidian was closed). Subsequent
   * runs use the live event queue only — the live queue is authoritative once
   * Obsidian is running. Tests that only exercise the queue path may omit it.
   */
  changeDetector?: ChangeDetector;
  /**
   * Optional logger for backup lifecycle events ("Starting full backup",
   * "N files written", per-path debug lines). Tests omit it to stay quiet —
   * production code always provides one.
   */
  logger?: Logger;
  /**
   * Optional progress reporter — drives the live status-bar tooltip ("Archivist
   * — uploading 432/5988"). When absent (most tests, batch CLI flows) the
   * service is a strict no-op for progress events.
   */
  progress?: BackupProgressReporter;
  /**
   * Optional callback fired when the chain check finds real damage (missing
   * manifest, cycle, INC without parent) — never for a merely long chain.
   * Triggers right before runIncremental falls back to a `chain_repair`
   * FULL. main.ts wires this to a persistent banner so users see WHY a
   * backup is suddenly running long. Tests omit it — the recovery still
   * happens silently.
   */
  onChainCorruptionDetected?: (info: ChainCorruptionInfo) => void;
  /**
   * Optional callback with the kind a run actually executes (spec 004,
   * ADR-4): runIncremental may run a FULL instead. Fired exactly once per
   * run that does work, before progress starts and before any upload, so
   * main.ts can attribute a failure to the right kind and reason. Not fired
   * by runIncremental's no-change short-circuits.
   */
  onRunKindResolved?: (kind: 'full' | 'inc', reason: FullReason | null) => void;
  /**
   * Optional session-cached snapshot index (ManifestCache). When provided,
   * the chain check lists snapshots/ once and walks parent links from the
   * index instead of downloading one manifest per link (spec 004, ADR-2).
   */
  listSnapshotEntries?: () => Promise<SnapshotIndexEntry[]>;
  /**
   * Optional self-heal hook for a corrupt snapshot_index.json. When the commit
   * step finds the index unreadable (CorruptionError SNAPSHOT_INDEX_INVALID),
   * BackupService calls this to rebuild it from the authoritative manifests on
   * Dropbox, then retries the index append once. main.ts wires this to
   * RepairService.rebuildSnapshotIndex. When absent (tests), the corruption
   * propagates as before. The index is a rebuildable cache (ADR-20), so a
   * backup should recover from a bad index rather than fail hard forever.
   */
  rebuildSnapshotIndex?: () => Promise<void>;
  /**
   * Optional vault-fingerprint guard. When provided, BackupService runs a
   * pre-write consistency check on every backup attempt and aborts on
   * 'mismatch' / 'remote-corrupt' / 'adopt-remote' (the UI handles
   * adoption — BackupService never silently claims a foreign folder).
   * On 'fresh-folder', the service writes vault_meta.json after the
   * first successful FULL so subsequent runs see 'ok'.
   */
  vaultIdentity?: VaultIdentitySubset;
  /**
   * Optional reuse inventory (spec 005). When provided, a backup uploads only
   * blobs that are not already stored and referenced, and re-checks them
   * before it commits. When absent, every blob is uploaded, as before.
   */
  blobInventory?: BlobInventory;
  /** Injectable clock for deterministic tests. Defaults to new Date().toISOString(). */
  now?: () => string;
  /** Injectable millisecond clock for the age of a run (re-check trigger). Defaults to Date.now. */
  nowMs?: () => number;
  /** Injectable wait for the snapshot-id collision guard (#164). Defaults to window.setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Narrow subset of VaultIdentity that BackupService actually exercises.
 * Keeps the dep cycle one-way: BackupService → vault-identity contract,
 * not BackupService → src/services/VaultIdentity (which would make
 * VaultIdentity tests transitively pull in BackupService's deps).
 */
export interface VaultIdentitySubset {
  checkConsistency(): Promise<
    | { kind: 'ok'; localId: string; remote: { vault_id: string; vault_name: string } }
    | { kind: 'fresh-folder'; localId: string }
    | { kind: 'adopt-remote'; remote: { vault_id: string; vault_name: string } }
    | { kind: 'mismatch'; localId: string; remote: { vault_id: string; vault_name: string } }
    | { kind: 'remote-corrupt'; localId: string; rawError: string }
  >;
  claimRemote(localVaultId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// BackupService
// ---------------------------------------------------------------------------

export class BackupService {
  private readonly dropbox: DropboxClient;
  private readonly vault: VaultAdapter;
  private readonly hasher: HasherFn;
  private readonly coordinator: DeviceCoordinator;
  private readonly pluginStore: PluginStore;
  private readonly snapshotIndexStore: SnapshotIndexStore;
  private readonly eventQueue: EventQueueInfra;
  private readonly vaultPrefix: string;
  private readonly vaultName: string;
  private readonly changeDetector: ChangeDetector | null;
  private readonly logger: Logger;
  private readonly progress: BackupProgressReporter | null;
  private readonly onChainCorruptionDetected: ((info: ChainCorruptionInfo) => void) | null;
  private readonly onRunKindResolved: ((kind: 'full' | 'inc', reason: FullReason | null) => void) | null;
  private readonly listSnapshotEntries: (() => Promise<SnapshotIndexEntry[]>) | null;
  private readonly rebuildSnapshotIndex: (() => Promise<void>) | null;
  private readonly vaultIdentity: VaultIdentitySubset | null;
  private readonly blobInventory: BlobInventory | null;
  private readonly now: () => string;
  private readonly nowMs: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  /**
   * One-shot flag for the reconcile-on-startup pass. Flips to false after the
   * first runIncremental call (regardless of outcome) so subsequent ticks
   * never re-scan the entire vault — the live event queue is authoritative
   * once Obsidian is running.
   */
  private firstIncSinceLoad = true;

  /**
   * One-shot flag for the Dropbox parent-manifest existence check. We probe
   * the manifest of the snapshot we'd attach the next INC to (the
   * last_inc_snapshot_id, or last_full if no inc yet) on the first INC of
   * the session. If it's missing, the local chain is desynced from Dropbox
   * (user nuked the folder, restored an old backup, GC ran wild, ...) and
   * stacking another INC just deepens the orphan chain. Falling back to
   * FULL re-bootstraps. Flips to true once the check passes or its repair
   * FULL commits, so steady-state INCs don't pay the extra round-trip; a
   * failed check or repair leaves it false and the next run checks again.
   *
   * Probes the *parent manifest*, not just HEAD.json — HEAD existing tells
   * us nothing about whether the manifest IT points to (or our local index
   * points to) is still on Dropbox.
   */
  private dropboxChainVerified = false;

  /**
   * Session cache for the vault-ownership check. Once we've confirmed
   * 'ok' (or moved through 'fresh-folder' + a successful claim), the
   * vault_meta on Dropbox cannot move out from under us within the
   * single-process lifetime — so subsequent backup runs return the
   * cached state without an extra `vault_meta.json` round-trip per run.
   *
   * Cleared by no public mechanism in V1 — adoption / repair currently
   * require a plugin reload, which constructs a fresh BackupService.
   * Mirrors `dropboxChainVerified` above.
   */
  private vaultOwnershipVerified: { freshFolder: boolean; localId: string | null } | null = null;

  /**
   * INCs since the FULL of the newest snapshot (spec 004, ADR-3). In memory
   * only: seeded by the once-per-session chain check, 0 after a committed
   * FULL, +1 after a committed INC; unchanged on no-change runs and on
   * failures. null = unknown (before the first check). runIncremental runs a
   * `chain_limit` FULL instead of an INC once it reaches the chain limit.
   */
  private chainLength: number | null = null;

  constructor(deps: BackupServiceDeps) {
    this.dropbox = deps.dropbox;
    this.vault = deps.vault;
    this.hasher = deps.hasher;
    this.coordinator = deps.deviceCoordinator;
    this.pluginStore = deps.pluginStore;
    this.snapshotIndexStore = deps.snapshotIndexStore;
    this.eventQueue = deps.eventQueue;
    this.vaultPrefix = deps.vaultPrefix;
    this.vaultName = deps.vaultName;
    this.changeDetector = deps.changeDetector ?? null;
    this.logger = deps.logger ?? NOOP_LOGGER;
    this.progress = deps.progress ?? null;
    this.onChainCorruptionDetected = deps.onChainCorruptionDetected ?? null;
    this.onRunKindResolved = deps.onRunKindResolved ?? null;
    this.listSnapshotEntries = deps.listSnapshotEntries ?? null;
    this.rebuildSnapshotIndex = deps.rebuildSnapshotIndex ?? null;
    this.vaultIdentity = deps.vaultIdentity ?? null;
    this.blobInventory = deps.blobInventory ?? null;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => window.setTimeout(resolve, ms)));
  }

  /**
   * createdAt for a new snapshot whose id differs from `previousId` (#164).
   * Ids are minute-granular, so a second snapshot of the same type in the
   * same minute would overwrite the first manifest under the same id, and
   * an inc would name itself as its own parent. Waits for the next minute
   * instead; the id format stays unchanged.
   */
  private async createdAtForNewSnapshot(
    type: 'full' | 'inc',
    previousId: string | null,
  ): Promise<string> {
    for (let wait = 0; ; wait++) {
      const createdAt = this.now();
      if (deriveSnapshotId(createdAt, type) !== previousId) return createdAt;
      if (wait === MAX_ID_COLLISION_WAITS) {
        throw new Error(
          `Snapshot id ${previousId} is already taken and the clock did not move past that minute`,
        );
      }
      const waitMs = MINUTE_MS - (Date.parse(createdAt) % MINUTE_MS);
      this.logger.info('snapshot_id_collision_wait', { type, wait_ms: waitMs });
      await this.sleep(waitMs);
    }
  }

  /**
   * Pre-write fingerprint check. Returns the consistency state so callers
   * (runFull, runIncremental) can react: 'ok' / 'fresh-folder' proceed,
   * everything else aborts with a clear error message that points at the
   * troubleshooting doc. When `vaultIdentity` was not injected, this is
   * a no-op (returns 'ok' with synthetic IDs) — keeps existing tests that
   * don't care about identity working unchanged.
   */
  private async assertVaultOwnership(): Promise<{ freshFolder: boolean; localId: string | null }> {
    if (!this.vaultIdentity) {
      return { freshFolder: false, localId: null };
    }
    // Session cache (H1): once we've verified ownership ('ok' or
    // post-claim), skip the per-backup vault_meta round-trip. Cleared
    // only by plugin reload — adoption / repair flows construct a
    // fresh BackupService.
    if (this.vaultOwnershipVerified) {
      return this.vaultOwnershipVerified;
    }
    const result = await this.vaultIdentity.checkConsistency();
    switch (result.kind) {
      case 'ok':
        this.vaultOwnershipVerified = { freshFolder: false, localId: result.localId };
        return this.vaultOwnershipVerified;
      case 'fresh-folder':
        // Don't cache yet — runFull will trigger claimRemote which
        // promotes us into the 'ok' state. The cache flips after the
        // claim succeeds (see runFull below).
        return { freshFolder: true, localId: result.localId };
      case 'adopt-remote':
        throw new ConfigError(
          'VAULT_ID_NEEDS_ADOPTION',
          `This Dropbox folder belongs to vault "${result.remote.vault_name}" (${result.remote.vault_id}). Reload Obsidian to re-open the Adopt dialog, or change Dropbox vault folder in Settings → Archivist → Dropbox to point at a different folder. See docs/operations/connecting-existing-backup.md.`,
          false,
        );
      case 'mismatch':
        throw new ConfigError(
          'VAULT_ID_MISMATCH',
          `Vault identity mismatch: local vault_id ${result.localId} does not match Dropbox vault_meta.vault_id ${result.remote.vault_id} (registered to "${result.remote.vault_name}"). Backup blocked to prevent cross-vault pollution. See docs/troubleshooting/dropbox-corruption.md.`,
          false,
        );
      case 'remote-corrupt':
        throw new ConfigError(
          'VAULT_META_CORRUPT',
          `Dropbox vault_meta.json failed schema validation (${result.rawError}). Backup blocked. Delete vault_meta.json on Dropbox to let the next backup recreate it, or run "Verify backup ownership" from the command palette to inspect. See docs/troubleshooting/dropbox-corruption.md.`,
          false,
        );
    }
  }

  /**
   * Internal helper: once a freshFolder claim succeeds, the next backup's
   * consistency check would return 'ok' for the same IDs — pre-fill the
   * cache so we skip the round-trip.
   */
  private markVaultOwnershipClaimed(localId: string): void {
    this.vaultOwnershipVerified = { freshFolder: false, localId };
  }

  /**
   * Execute a full vault backup following the 7-step crash-safe commit protocol.
   *
   * Throws on any error — the caller is responsible for surfacing the failure
   * to the user and scheduling recovery. Orphan blobs left by a mid-upload
   * crash are GC candidates (Phase 6).
   */
  async runFull(opts?: {
    exclusionsApplied?: string[] | null;
    reason?: FullReason;
  }): Promise<BackupRunResult> {
    const exclusionsApplied = opts?.exclusionsApplied ?? null;
    const reason = opts?.reason ?? 'scheduled';
    this.onRunKindResolved?.('full', reason);

    // FULL lifecycle debug lines (spec 004, ADR-8): counts and durations
    // only — never a path or an error message.
    const startedMs = Date.now();
    const sinceStart = (): number => Date.now() - startedMs;
    this.logger.debug('full_started', { reason, chain_length: this.chainLength });
    try {
      return await this.executeFull(exclusionsApplied, reason, sinceStart);
    } catch (err) {
      this.logger.debug('full_failed', { reason, code: errCode(err), ms: sinceStart() });
      throw err;
    }
  }

  /** The FULL itself; runFull wraps it with the kind callback and lifecycle lines. */
  private async executeFull(
    exclusionsApplied: string[] | null,
    reason: FullReason,
    sinceStart: () => number,
  ): Promise<BackupRunResult> {
    const enterPhase = (phase: BackupPhase, total: number): void => {
      this.progress?.setPhase(phase, total);
      this.logger.debug('full_phase', { phase, total, ms: sinceStart() });
    };
    const previousFullId = (await this.pluginStore.loadIndex())?.last_full_snapshot_id ?? null;
    const createdAt = await this.createdAtForNewSnapshot('full', previousFullId);
    const runStartedAtMs = this.nowMs();
    this.logger.info(`Starting full backup at ${hhmmssNow()}`);
    this.progress?.start({ kind: 'full' });

    try {
      // --- Vault-fingerprint guard (ahead of conflict check so identity
      //     issues don't burn an extra HEAD round-trip on the wrong folder) ---
      const ownership = await this.assertVaultOwnership();

      // --- Pre-upload conflict check (first of two — ROB-001) ---
      await this.coordinator.verifyNoConflict();

      const deviceId = await this.coordinator.getOrCreateDeviceId();
      const settings = await this.pluginStore.loadSettings();
      const parallelism = resolveParallelism(settings.advanced.upload_parallelism);

      // --- Read, hash, and collect all vault files in one batched pass (TOCTOU fix) ---
      const vaultFiles = this.vault.getFiles();
      enterPhase('reading', vaultFiles.length);
      const fileData = await this.readAndHashFiles(
        vaultFiles.map((f) => f.path),
        parallelism,
        (delta) => this.progress?.advance(delta),
      );
      const hashes = new Map(Array.from(fileData.entries()).map(([p, d]) => [p, d.hash]));

      // --- Step 1: Upload new content blobs (CAS, idempotent) ---
      const plan = await this.planBlobs('full', new Set(hashes.values()));
      const newBlobs = pickBlobs(fileData, plan.toUpload);
      const totalBlobs = newBlobs.size;
      enterPhase('uploading', totalBlobs);
      // Periodic progress line so the user sees the upload making headway in
      // the dev console even when individual blob writes are debug-gated.
      // Threshold + last-emitted counter keep the cadence at one log per
      // PROGRESS_LOG_EVERY blobs regardless of upload parallelism.
      let blobsUploaded = 0;
      let blobsSinceLastLog = 0;
      await this.uploadBlobs(newBlobs, parallelism, (delta) => {
        this.progress?.advance(delta);
        blobsUploaded += delta;
        blobsSinceLastLog += delta;
        if (blobsSinceLastLog >= PROGRESS_LOG_EVERY) {
          this.logger.info(
            `full backup progress: ${blobsUploaded}/${totalBlobs} blobs at ${hhmmssNow()}`,
          );
          blobsSinceLastLog = 0;
        }
      });

      // --- Build manifest ---
      const manifest = buildFullManifest({
        vaultFiles,
        hashes,
        vaultName: this.vaultName,
        vaultPrefix: this.vaultPrefix,
        deviceId,
        createdAt,
        exclusionsApplied,
      });

      // Full pre-uploaded blobs at step 1 above to preserve the crash-recovery
      // matrix semantics. `fileBytes` is still passed for interface symmetry
      // but commitSnapshot's blob-upload branch is gated on manifest.type === 'inc'.

      for (const path of Object.keys(manifest.files)) {
        this.logger.debug('wrote', { path });
      }

      // --- Steps 2-7: crash-safe commit protocol ---
      enterPhase('committing', 1);
      const committed = await this.commitSnapshot({
        manifest,
        fileBytes: fileData,
        parallelism,
        queueCursorAdvanceTo: manifest.created_at,
        reusedHashes: plan.reused,
        runStartedAtMs,
      });
      this.progress?.advance(1);
      this.chainLength = 0;
      const fileCount = Object.keys(manifest.files).length;
      this.logger.debug('full_committed', {
        snapshot_id: manifest.id,
        file_count: fileCount,
        blob_count: totalBlobs,
        reused_count: plan.reused.size,
        ms: sinceStart(),
      });

      // First successful FULL on a fresh folder claims the remote
      // vault_meta. We do this AFTER commit succeeds so a partial
      // upload doesn't leave a vault_meta pointing at half-state. If
      // the claim itself fails we log + swallow — the chain is
      // already committed and the next backup will retry the claim
      // (the consistency check is idempotent).
      if (ownership.freshFolder && ownership.localId && this.vaultIdentity) {
        try {
          await this.vaultIdentity.claimRemote(ownership.localId);
          this.markVaultOwnershipClaimed(ownership.localId);
        } catch (err) {
          // Code only: adapter errors carry the plugin-folder path (CON-1).
          this.logger.warn('vault_meta_claim_failed', { code: errCode(err) });
        }
      }

      this.logger.info(`full backup done at ${hhmmssNow()}`);
      this.logger.info(`${fileCount} files written`);
      return { filesWritten: fileCount, committed, kind: 'full', fullReason: reason };
    } finally {
      this.progress?.end();
    }
  }

  /**
   * Execute an incremental backup using queue entries since the last committed snapshot.
   *
   * Short-circuits (0 Dropbox calls) if the queue is empty.
   * Throws ConflictError if another device committed during our window (queue intact on throw).
   * Runs a FULL instead when there is nothing to chain onto (`catchup`), the
   * chain is damaged (`chain_repair`) or at the chain limit (`chain_limit`);
   * the result's `kind` / `fullReason` say what ran.
   */
  async runIncremental(opts?: { exclusionsApplied?: string[] | null }): Promise<BackupRunResult> {
    const exclusionsApplied = opts?.exclusionsApplied ?? null;

    // "Starting inc backup" is logged AFTER we've confirmed there's actual
    // work — emitting it up here would pair "Starting" with "no changes" on
    // every idle tick and read like a noisy attempt-then-fail trio.

    // One-shot reconcile decision: claim the flag synchronously so a second
    // overlapping invocation can't double-scan, but only commit to the
    // reconcile path once we've confirmed all the gating conditions below.
    const wasFirstIncSinceLoad = this.firstIncSinceLoad;
    this.firstIncSinceLoad = false;

    const settings = await this.pluginStore.loadSettings();
    const parallelism = resolveParallelism(settings.advanced.upload_parallelism);

    // Load index. If absent the vault has never been backed up — promote to a
    // `catchup` FULL so the caller (FSM tick) doesn't have to special-case
    // the bootstrap. The FULL writes the index as a side effect, so
    // subsequent INCs find a valid one. Same fallback applies if the index
    // exists but has no parent snapshot id yet (rare race: index written
    // before any commit landed). Decided before any INC progress starts.
    const index = await this.pluginStore.loadIndex();
    const parentId = index?.last_inc_snapshot_id ?? index?.last_full_snapshot_id ?? null;
    if (index === null || parentId === null) {
      return this.runFull({ ...opts, reason: 'catchup' });
    }

    // Once-per-session chain check from `last_inc_snapshot_id` (or
    // `last_full` if no inc yet) back to its FULL. Real damage (a missing
    // manifest, a cycle, an INC without parent) means the new inc would
    // inherit a broken parent link, so re-bootstrap with a `chain_repair`
    // FULL. Length alone is never damage: an intact chain seeds chainLength,
    // and the chain-limit promotion below bounds it (spec 004, ADR-1/2/3).
    // The check stays pending until it passes or a repair FULL commits: a
    // listing error or a failed repair makes the next run check again rather
    // than append an INC to the damaged chain.
    if (!this.dropboxChainVerified) {
      const result = await this.checkChainOnce(parentId);
      if (result.status === 'damaged') {
        this.logger.warn('dropbox_chain_broken_falling_back_to_full', {
          missing_id: result.missingId,
          referrer_id: result.referrerId,
          walked_depth: result.walkedDepth,
          reason: result.reason,
          local_last_full: index.last_full_snapshot_id,
          local_last_inc: index.last_inc_snapshot_id,
        });
        this.onChainCorruptionDetected?.({
          missingId: result.missingId,
          referrerId: result.referrerId,
          walkedDepth: result.walkedDepth,
          reason: result.reason,
        });
        const repaired = await this.runFull({ ...opts, reason: 'chain_repair' });
        this.dropboxChainVerified = true;
        return repaired;
      }
      this.dropboxChainVerified = true;
      this.chainLength = chainCheckLength(result);
    }

    // Snapshot queue at call time; new events enqueued during the run stay untouched
    const queue = await this.pluginStore.loadQueue();

    // Reconcile pass: bridges the offline window by scanning the entire vault
    // against the persisted index for paths that changed/were deleted while
    // Obsidian was closed. Live event queue is reliable WHILE Obsidian runs,
    // so we only do this once per plugin load (firstIncSinceLoad), gated on
    // the user setting (default true). Renames continue to come from the
    // queue — the reconcile pass reports paths only.
    const reconcileDetector =
      wasFirstIncSinceLoad && settings.advanced.reconcile_scan_enabled
        ? this.changeDetector
        : null;

    let changesPaths: string[];
    let deleted: string[];
    let renames: RenameEntry[];

    if (reconcileDetector !== null) {
      const buckets = bucketQueueEntries(queue.entries);
      renames = buckets.renames;
      const renameSourcePaths = new Set(renames.map((r) => r.from));
      const renameTargetPaths = new Set(renames.map((r) => r.to));

      const merged = await reconcileDetector.getChangedPaths(
        index,
        settings.advanced.exclusion_globs,
        { reconcile: true },
      );

      const onDisk = new Set(this.vault.getFiles().map((f) => f.path));
      const changeSet = new Set<string>();
      const deleteSet = new Set<string>(buckets.deleted);
      for (const p of merged) {
        // Skip rename source/target paths — already represented by the renames
        // bucket; counting them as create/delete would corrupt the manifest.
        if (renameSourcePaths.has(p) || renameTargetPaths.has(p)) continue;
        if (onDisk.has(p)) changeSet.add(p);
        else deleteSet.add(p);
      }
      changesPaths = [...changeSet];
      deleted = [...deleteSet];

      // Empty-after-reconcile short-circuit: nothing changed on disk OR in queue.
      if (changesPaths.length === 0 && deleted.length === 0 && renames.length === 0) {
        this.logger.info('Inc backup: no changes');
        return { filesWritten: 0, kind: 'inc', fullReason: null };
      }
    } else {
      // Empty-queue short-circuit: BEFORE verifyNoConflict (idle tick — no Dropbox calls)
      if (queue.entries.length === 0) {
        this.logger.info('Inc backup: no changes');
        return { filesWritten: 0, kind: 'inc', fullReason: null };
      }
      const buckets = bucketQueueEntries(queue.entries);
      changesPaths = buckets.changesPaths;
      deleted = buckets.deleted;
      renames = buckets.renames;
    }

    // Chain-limit promotion: after the "nothing to back up" short-circuits
    // (an empty queue never starts a FULL, including a manual "Back up
    // now"), before progress.start so runFull owns progress alone. The
    // limit comes from this run's settings, so a lowered limit applies on
    // the next run. A failed FULL leaves chainLength unchanged → the next
    // run is a FULL again.
    const limit = settings.schedule.chain_limit_incs;
    if (this.chainLength !== null && this.chainLength >= limit) {
      this.logger.debug('chain_limit_reached', { chain_length: this.chainLength, limit });
      return this.runFull({ ...opts, reason: 'chain_limit' });
    }

    // We have actual work — announce the start. (Late on purpose: a no-op
    // tick stays silent except for the single "Inc backup: no changes" line.)
    this.onRunKindResolved?.('inc', null);
    const runStartedAtMs = this.nowMs();
    this.logger.info(`Starting inc backup at ${hhmmssNow()}`);
    this.progress?.start({ kind: 'inc' });

    try {
      // --- Vault-fingerprint guard (mirror of runFull). Inc never claims
      //     a fresh folder — the first ever upload is always a Full — so
      //     we throw away the freshFolder flag here. ---
      await this.assertVaultOwnership();

      // --- Pre-upload conflict check (first of two — ROB-001) ---
      await this.coordinator.verifyNoConflict();

      const deviceId = await this.coordinator.getOrCreateDeviceId();
      const createdAt = await this.createdAtForNewSnapshot('inc', index.last_inc_snapshot_id);

      // --- Read + hash changed files (only those that still exist on disk) ---
      // M8: O(1) Set lookup. The previous `getFiles().some((f) => f.path === p)`
      // was O(n) per path × m queue paths = O(n*m), e.g. 50k * 1k = 50M
      // string compares on the main thread before any async I/O.
      const vaultPathSet = new Set(this.vault.getFiles().map((f) => f.path));
      const existingPaths = changesPaths.filter((p) => vaultPathSet.has(p));
      this.progress?.setPhase('reading', existingPaths.length);
      const fileData = await this.readAndHashFiles(
        existingPaths,
        parallelism,
        (delta) => this.progress?.advance(delta),
      );

      // --- Filter: skip files whose hash is unchanged vs index ---
      const changes = buildChanges(fileData, changesPaths, index);

      // No-op inc short-circuit: queue had events but after hashing every
      // file's content matched the index — nothing actually changed. This
      // happens with formatters / linters / "save on focus loss" plugins
      // that rewrite a file with identical content. Advance the queue
      // cursor so we don't re-evaluate the same no-op events on every
      // tick, then skip the commit chain entirely (no manifest, no HEAD
      // bump, no Dropbox round-trip).
      if (changes.length === 0 && deleted.length === 0 && renames.length === 0) {
        const maxObservedAt = queue.entries.reduce(
          (max, e) => (e.observed_at > max ? e.observed_at : max),
          queue.entries[0]?.observed_at ?? this.now(),
        );
        await this.eventQueue.commitWindow(maxObservedAt);
        this.logger.info('Inc backup: no actual changes');
        return { filesWritten: 0, kind: 'inc', fullReason: null };
      }

      // --- Build Inc manifest ---
      const vaultFiles = this.vault.getFiles();
      const incChanges = changes.map((path) => {
        const data = fileData.get(path)!;
        const vf = vaultFiles.find((f) => f.path === path);
        return { path, hash: data.hash, size: vf?.size ?? data.bytes.length, mtime: vf?.mtime ?? 0 };
      });

      const manifest = buildIncManifest({
        parentId,
        changes: incChanges,
        deleted,
        renames,
        vaultName: this.vaultName,
        vaultPrefix: this.vaultPrefix,
        deviceId,
        createdAt,
        exclusionsApplied,
      });

      // Max observed_at across all consumed queue entries. Empty queue is only
      // reachable via the reconcile path (offline changes only, no live events) —
      // fall back to manifest.created_at so the cursor still advances past any
      // events that arrive between the scan and the cursor write (those will
      // have observed_at > createdAt and survive the filter).
      const maxObservedAt =
        queue.entries.length === 0
          ? createdAt
          : queue.entries.reduce(
              (max, e) => (e.observed_at > max ? e.observed_at : max),
              queue.entries[0].observed_at,
            );

      for (const path of Object.keys(manifest.files)) {
        this.logger.debug('wrote', { path });
      }

      // --- Steps 2-7: crash-safe commit protocol ---
      // Inc snapshots upload blobs INSIDE commitSnapshot (vs Full which
      // pre-uploads). The candidates are the hashes of the changed files
      // only (spec 005, ADR-5): a queued file whose content did not change
      // is already stored. The uploading total is what the plan uploads;
      // commitSnapshot advances per batch via the callback.
      const plan = await this.planBlobs('inc', new Set(uniqueHashes(manifest)));
      this.progress?.setPhase('uploading', plan.toUpload.size);
      const committed = await this.commitSnapshot({
        manifest,
        fileBytes: fileData,
        parallelism,
        queueCursorAdvanceTo: maxObservedAt,
        reusedHashes: plan.reused,
        runStartedAtMs,
        onUploadBatchDone: (delta) => this.progress?.advance(delta),
      });
      this.progress?.setPhase('committing', 1);
      this.progress?.advance(1);
      if (this.chainLength !== null) this.chainLength += 1;

      const fileCount = Object.keys(manifest.files).length;
      this.logger.info(`inc backup done at ${hhmmssNow()}`);
      this.logger.info(`${fileCount} files written`);
      return { filesWritten: fileCount, committed, kind: 'inc', fullReason: null };
    } finally {
      this.progress?.end();
    }
  }

  // ---------------------------------------------------------------------------
  // Shared commit protocol (steps 2-7)
  // ---------------------------------------------------------------------------

  /**
   * Shared 6-sub-step commit protocol used by both runFull and runIncremental.
   *
   * Caller is responsible for step 1 (blob upload) before calling this.
   * This method handles:
   *   1b. Re-check that every blob of the snapshot is still stored (spec 005)
   *   2. Second verifyNoConflict (ROB-001 double-check)
   *   3. Upload manifest JSON
   *   4. Append to snapshot_index
   *   5. Write HEAD
   *   6. Update LocalIndex
   *   7. Advance queue cursor to queueCursorAdvanceTo
   *
   * Returns the committed entry and manifest for the manifest cache.
   */
  private async commitSnapshot(args: {
    manifest: SnapshotManifest;
    fileBytes: Map<string, { hash: string; bytes: Uint8Array }>;
    parallelism: number;
    queueCursorAdvanceTo: string;
    /** Hashes of the snapshot that were not uploaded because they are already stored. */
    reusedHashes: ReadonlySet<string>;
    /** When the run started, on the `nowMs` clock. */
    runStartedAtMs: number;
    /** Optional per-batch progress callback for the inc upload step. */
    onUploadBatchDone?: (delta: number) => void;
  }): Promise<CommittedSnapshot> {
    const { manifest, fileBytes, parallelism, queueCursorAdvanceTo, onUploadBatchDone } = args;
    const { reusedHashes, runStartedAtMs } = args;
    const snapshotHashes = uniqueHashes(manifest);

    // --- Step 1: Upload new content blobs ---
    // runFull pre-uploads blobs before calling commitSnapshot (so a crash between blob upload
    // and the 2nd verifyNoConflict leaves orphan blobs for GC, matching the crash-recovery matrix).
    // runIncremental delegates blob upload here so the full protocol is centralized.
    if (manifest.type === 'inc') {
      const toUpload = new Set(snapshotHashes.filter((hash) => !reusedHashes.has(hash)));
      await this.uploadBlobs(pickBlobs(fileBytes, toUpload), parallelism, onUploadBatchDone);
    }

    // --- Step 1b: Re-check (spec 005, ADR-4) ---
    // A reused blob may have been deleted since the plan, and a blob uploaded
    // longer ago than GC's age gate is no longer protected by it. Upload what
    // is missing; the re-check throws while another device is sweeping, and
    // then nothing is committed. A short run that reused nothing needs none.
    const needsRecheck =
      reusedHashes.size > 0 || this.nowMs() - runStartedAtMs >= GC_AGE_GATE_MS;
    if (this.blobInventory !== null && needsRecheck) {
      const missing = await this.blobInventory.recheck(new Set(snapshotHashes));
      if (missing.size > 0) await this.uploadBlobs(pickBlobs(fileBytes, missing), parallelism);
    }

    // --- Step 2: Second conflict check BEFORE manifest write (ROB-001) ---
    await this.coordinator.verifyNoConflict();

    // --- Step 3: Upload manifest ---
    await this.dropbox.uploadJson(snapshotPath(manifest), manifest);

    // --- Step 4: Append to snapshot_index ---
    const entry: SnapshotIndexEntry = {
      id: manifest.id,
      type: manifest.type,
      parent_id: manifest.parent_id,
      created_at: manifest.created_at,
      device_id: manifest.device_id,
      blob_hashes: snapshotHashes,
    };
    const indexRebuilt = await this.appendToIndexWithSelfHeal(entry);
    this.blobInventory?.recordCommitted(entry.blob_hashes);

    // --- Step 5: Write HEAD ---
    const committedAt = this.now();
    await this.dropbox.uploadJson(headPath(this.vaultPrefix), {
      schema_version: '1.0',
      snapshot_id: manifest.id,
      snapshot_type: manifest.type,
      device_id: manifest.device_id,
      committed_at: committedAt,
    });

    // --- Step 6: Update LocalIndex ---
    await this.saveLocalIndex(manifest, committedAt);

    // --- Step 7: Advance queue cursor (in-memory + disk via EventQueue) ---
    await this.eventQueue.commitWindow(queueCursorAdvanceTo);
    return { entry, manifest, indexRebuilt };
  }

  /**
   * Append an entry to the snapshot index, self-healing a corrupt index.
   *
   * The index is a rebuildable cache (ADR-20). If the existing index is
   * unreadable (truncated / unterminated JSON → CorruptionError
   * SNAPSHOT_INDEX_INVALID), a plain append fails forever because every
   * attempt re-reads the same bad bytes. When a rebuild hook is wired, we
   * rebuild the index from the authoritative manifests on Dropbox and retry
   * the append once. Without the hook (tests) the corruption propagates.
   * Resolves true when the index was rebuilt.
   */
  private async appendToIndexWithSelfHeal(entry: SnapshotIndexEntry): Promise<boolean> {
    try {
      await this.snapshotIndexStore.append(entry);
      return false;
    } catch (err) {
      const isIndexCorrupt =
        err instanceof CorruptionError && err.code === 'SNAPSHOT_INDEX_INVALID';
      if (!isIndexCorrupt || this.rebuildSnapshotIndex === null) {
        throw err;
      }
      // debug, not warn: the index is a rebuildable cache and we recover it
      // in-line, so this is a diagnostic breadcrumb rather than an alert.
      this.logger.debug('snapshot_index_corrupt_rebuilding', {
        error: err.message,
        snapshot_id: entry.id,
      });
      await this.rebuildSnapshotIndex();
      // The rebuild scans every manifest on Dropbox — including the one this
      // commit just uploaded in Step 3 — so the current entry may already be
      // captured. Only append when the rebuild didn't include it, to avoid a
      // duplicate index row.
      const rebuilt = await this.snapshotIndexStore.read();
      const alreadyPresent = rebuilt?.snapshots.some((s) => s.id === entry.id) ?? false;
      if (!alreadyPresent) {
        await this.snapshotIndexStore.append(entry);
      }
      this.logger.info('snapshot_index_rebuilt_after_corruption', { snapshot_id: entry.id });
      return true;
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Run ChainCheck from `startId` and log `chain_check_done`. `length` is
   * the INC count for intact chains, the loop-guard floor for too_long, and
   * the INCs walked before the damaged link otherwise. Listing / download
   * errors propagate; the caller retries the check on the next INC.
   */
  private async checkChainOnce(startId: string): Promise<ChainCheckResult> {
    const started = Date.now();
    const { result, stats } = await checkChain(
      {
        dropbox: this.dropbox,
        vaultPrefix: this.vaultPrefix,
        ...(this.listSnapshotEntries ? { listSnapshotEntries: this.listSnapshotEntries } : {}),
      },
      startId,
    );
    this.logger.debug('chain_check_done', {
      start_id: startId,
      status: result.status,
      length: chainCheckLength(result),
      list_calls: stats.list_calls,
      manifest_downloads: stats.manifest_downloads,
      ms: Date.now() - started,
    });
    return result;
  }

  /**
   * Read each file exactly once and compute its hash in the same step.
   * This eliminates the TOCTOU window where hashing and uploading used separate
   * readBytes calls — if a file changes between reads, the manifest hash and the
   * uploaded blob would have diverged, corrupting the CAS entry.
   * Batched by parallelism to bound I/O concurrency (fixes EMFILE risk on large vaults).
   */
  private async readAndHashFiles(
    paths: string[],
    parallelism: number,
    onBatchDone?: (delta: number) => void,
  ): Promise<Map<string, { hash: string; bytes: Uint8Array }>> {
    const map = new Map<string, { hash: string; bytes: Uint8Array }>();
    for (let i = 0; i < paths.length; i += parallelism) {
      const batch = paths.slice(i, i + parallelism);
      const results = await Promise.all(batch.map(async (p) => {
        const bytes = await this.vault.readBytes(p);
        const hash = await this.hasher(bytes);
        return { path: p, bytes, hash };
      }));
      for (const r of results) map.set(r.path, { hash: r.hash, bytes: r.bytes });
      onBatchDone?.(batch.length);
    }
    return map;
  }

  /**
   * Splits the hashes a snapshot needs into uploads and reuses (spec 005).
   * Without an inventory every candidate is uploaded: CAS overwrite is
   * idempotent, so no pre-check is needed.
   */
  private async planBlobs(kind: 'full' | 'inc', candidates: ReadonlySet<string>): Promise<UploadPlan> {
    const plan = this.blobInventory
      ? await this.blobInventory.plan(kind, candidates)
      : { toUpload: new Set(candidates), reused: new Set<string>(), fallback: false };
    this.logger.debug('backup_blobs_planned', {
      kind,
      planned: candidates.size,
      reused: plan.reused.size,
      upload: plan.toUpload.size,
    });
    return plan;
  }

  private async uploadBlobs(
    blobs: Map<string, Uint8Array>,
    parallelism: number,
    onBatchDone?: (delta: number) => void,
  ): Promise<void> {
    const entries = Array.from(blobs.entries());
    for (let i = 0; i < entries.length; i += parallelism) {
      const batch = entries.slice(i, i + parallelism);
      await Promise.all(
        batch.map(([hash, bytes]) => this.uploadBlob(hash, bytes)),
      );
      onBatchDone?.(batch.length);
    }
  }

  private async uploadBlob(hash: string, bytes: Uint8Array): Promise<void> {
    const path = contentPath(this.vaultPrefix, hash);
    const chunkBytes = bytes.length < SMALL_FILE_THRESHOLD_BYTES
      ? SMALL_FILE_CHUNK_BYTES
      : LARGE_FILE_CHUNK_BYTES;
    await this.dropbox.uploadLarge(path, bytes, { mode: 'overwrite', chunkBytes });
  }

  private async saveLocalIndex(manifest: SnapshotManifest, committedAt: string): Promise<void> {
    const existing = await this.pluginStore.loadIndex();

    if (manifest.type === 'full') {
      const updated: LocalIndex = {
        schema_version: '1.0',
        last_full_snapshot_id: manifest.id,
        last_full_commit_at: committedAt,
        last_inc_snapshot_id: null,
        last_inc_commit_at: null,
        last_retention_at: existing?.last_retention_at ?? null,
        index_missing_recovery_required: false,
        files: { ...manifest.files },
      };
      await this.pluginStore.saveIndex(updated);
      return;
    }

    // Inc: apply renames, deletes, and file-content changes to the existing index.
    const base = existing ?? {
      schema_version: '1.0' as const,
      last_full_snapshot_id: null,
      last_full_commit_at: null,
      last_inc_snapshot_id: null,
      last_inc_commit_at: null,
      last_retention_at: null,
      index_missing_recovery_required: false,
      files: {},
    };

    const files = { ...base.files };

    // Apply renames: remove old path, carry entry to new path (if not already in manifest.files)
    for (const rename of manifest.renames) {
      const oldEntry = files[rename.from];
      delete files[rename.from];
      if (oldEntry && !manifest.files[rename.to]) {
        files[rename.to] = oldEntry;
      }
    }

    // Apply deletes
    for (const deletedPath of manifest.deleted) {
      delete files[deletedPath];
    }

    // Overlay changed files from Inc manifest
    for (const [path, entry] of Object.entries(manifest.files)) {
      files[path] = entry;
    }

    const updated: LocalIndex = {
      ...base,
      last_inc_snapshot_id: manifest.id,
      last_inc_commit_at: committedAt,
      index_missing_recovery_required: false,
      files,
    };
    await this.pluginStore.saveIndex(updated);
  }

  // advanceQueueCursor was removed — its callers now use this.eventQueue.commitWindow,
  // which serializes through the EventQueue's opQueue and keeps the in-memory state
  // in sync with the on-disk write. The old direct-to-pluginStore write left the
  // EventQueue's state.entries stale, which made FSM.getQueueSize report phantom
  // pending events for an entire inc_interval after every successful inc.
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

function resolveParallelism(raw: number | undefined): number {
  const DEFAULT = DEFAULT_UPLOAD_PARALLELISM;
  if (raw === undefined || !Number.isFinite(raw) || raw < 1) return DEFAULT;
  return Math.floor(raw);
}

/**
 * CAS dedup: the bytes of each wanted hash, taken from the already-read file
 * data (no second readBytes call), one entry per hash. Every wanted hash must
 * have been read this run: a snapshot must not refer to a blob that can
 * neither be reused nor uploaded.
 */
function pickBlobs(
  fileData: Map<string, { hash: string; bytes: Uint8Array }>,
  wanted: ReadonlySet<string>,
): Map<string, Uint8Array> {
  const blobs = new Map<string, Uint8Array>();
  for (const { hash, bytes } of fileData.values()) {
    if (wanted.has(hash)) blobs.set(hash, bytes);
  }
  if (blobs.size !== wanted.size) {
    throw new CorruptionError('BLOB_BYTES_MISSING', 'A blob of this snapshot was not read in this run', false);
  }
  return blobs;
}

function uniqueHashes(manifest: SnapshotManifest): string[] {
  const seen = new Set<string>();
  for (const entry of Object.values(manifest.files)) {
    seen.add(entry.hash);
  }
  return Array.from(seen);
}

/**
 * Bucket queue entries into changesPaths, deleted, and renames.
 *
 * Rules:
 * - create/modify → changesPaths (re-hash these paths)
 * - rename → add the new path (to) to changesPaths; record rename entry
 * - delete → deleted list; removes any prior create/modify for the same path in this run
 * - delete overrides prior create/modify for the same path
 */
function bucketQueueEntries(entries: QueueEntry[]): {
  changesPaths: string[];
  deleted: string[];
  renames: RenameEntry[];
} {
  const changesSet = new Set<string>();
  const deletedSet = new Set<string>();
  const renamesMap = new Map<string, string>(); // from → to

  for (const entry of entries) {
    if (entry.type === 'create' || entry.type === 'modify') {
      deletedSet.delete(entry.path); // later create/modify supersedes earlier delete
      changesSet.add(entry.path);
    } else if (entry.type === 'delete') {
      changesSet.delete(entry.path);
      deletedSet.add(entry.path);
      // If this path was a rename target, the rename is superseded.
      // The 'from' side must also be recorded as deleted.
      for (const [from, to] of renamesMap) {
        if (to === entry.path) {
          renamesMap.delete(from);
          deletedSet.add(from);
        }
      }
    } else if (entry.type === 'rename' && entry.prev_path !== null) {
      renamesMap.set(entry.prev_path, entry.path);
      // Add the rename target to changes (its content may have changed)
      if (!deletedSet.has(entry.path)) {
        changesSet.add(entry.path);
      }
    }
  }

  const renames: RenameEntry[] = Array.from(renamesMap.entries()).map(
    ([from, to]) => ({ from, to }),
  );

  return {
    changesPaths: Array.from(changesSet),
    deleted: Array.from(deletedSet),
    renames,
  };
}

/**
 * Filter hashed files to those whose content actually changed vs the local index.
 * For rename targets: include only if hash changed (pure rename → renames[] only, not files[]).
 */
function buildChanges(
  hashMap: Map<string, { hash: string; bytes: Uint8Array }>,
  changesPaths: string[],
  index: LocalIndex,
): string[] {
  const changed: string[] = [];
  for (const path of changesPaths) {
    const hashed = hashMap.get(path);
    if (!hashed) continue; // file was deleted before we got to read it
    const { hash } = hashed;
    if (hash === index.files[path]?.hash) continue; // unchanged content (spurious or pure rename)
    changed.push(path);
  }
  return changed;
}
