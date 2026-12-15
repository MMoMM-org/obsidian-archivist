// BlobInventory — which content blobs a backup may reuse instead of uploading
// (spec 005, #178).
//
// A full backup used to upload every blob again, although most of them were
// already stored on Dropbox. The helpers answer the three questions the
// reuse decision is built from:
//   - referencedHashes: which hashes does the snapshot index still reference?
//     GC uses the same function, so "referenced" has one definition.
//   - listStoredBlobs:  which blobs are stored under content/, and how many
//     list requests did it cost to find out?
//   - planUploads:      which candidate hashes must be uploaded, which are reused?
//
// The BlobInventory class combines them into the reuse rule (ADR-1): a blob is
// reused only if the snapshot index references it AND the content/ listing
// contains it. Referenced-only blobs are gone and must be uploaded again;
// stored-only blobs are orphans GC may delete at any time.
//
// Cache lifecycle (ADR-2): unset at plugin load; every FULL rebuilds it, the
// first INC builds it when unset; local commits extend it; a re-check replaces
// its stored set; the owner calls invalidate() after every local retention or
// GC job. A failure to build never fails a backup: it uploads everything, as
// before spec 005 (ADR-7).
//
// References: SDD 005/Components, SDD 005/Internal API Changes,
// SDD 005/Complex Logic, ADR-1, ADR-2, ADR-4, ADR-7.

import { ArchivistError, PathError } from '../model/Errors';
import type { DropboxClient } from '../infra/DropboxClient';
import type { Logger } from '../infra/Logger';
import type { SnapshotIndex } from '../model/SnapshotIndex';
import { errCode } from '../util/errCode';
import { contentFolderPath } from '../util/paths';
import { readGcLockState } from './GCService';
import type { SnapshotIndexStore } from './SnapshotIndexStore';

/** A content blob stored under `content/<hh>/<hash>`. */
export interface StoredBlob {
  hash: string;
  path: string;
  server_modified?: string;
}

/** Blob names are lowercase sha256 hex, as `contentPath` writes them. */
export const BLOB_NAME = /^[0-9a-f]{64}$/;

/**
 * Every hash a snapshot in the index references: the full set of each FULL
 * plus the delta of each INC.
 */
export function referencedHashes(index: SnapshotIndex): Set<string> {
  const referenced = new Set<string>();
  for (const entry of index.snapshots) {
    for (const hash of entry.blob_hashes) referenced.add(hash);
  }
  return referenced;
}

/**
 * Lists the blobs stored under `contentFolder`. Bucket folders and files that
 * are not named like a blob are left out. A missing folder is an empty
 * inventory (nothing was backed up yet), unlike in GC, which treats it as an error.
 */
export async function listStoredBlobs(
  dropbox: Pick<DropboxClient, 'listFolderMeasured'>,
  contentFolder: string,
): Promise<{ blobs: StoredBlob[]; requests: number }> {
  let listing;
  try {
    listing = await dropbox.listFolderMeasured(contentFolder, { recursive: true });
  } catch (err) {
    if (err instanceof PathError && err.code === 'PATH_NOT_FOUND') return { blobs: [], requests: 1 };
    throw err;
  }

  const blobs: StoredBlob[] = [];
  for (const entry of listing.entries) {
    if (entry.tag !== 'file') continue;
    const name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
    if (!BLOB_NAME.test(name)) continue;
    const blob: StoredBlob = { hash: name, path: entry.path };
    if (entry.server_modified !== undefined) blob.server_modified = entry.server_modified;
    blobs.push(blob);
  }
  return { blobs, requests: listing.requests };
}

/** Splits the hashes a backup needs into those to upload and those already reusable. */
export function planUploads(
  candidates: ReadonlySet<string>,
  reusable: ReadonlySet<string>,
): { toUpload: Set<string>; reused: Set<string> } {
  const toUpload = new Set<string>();
  const reused = new Set<string>();
  for (const hash of candidates) {
    (reusable.has(hash) ? reused : toUpload).add(hash);
  }
  return { toUpload, reused };
}

// ---------------------------------------------------------------------------
// BlobInventory
// ---------------------------------------------------------------------------

/** Which candidate hashes a backup uploads and which it reuses. */
export interface UploadPlan {
  toUpload: Set<string>;
  reused: Set<string>;
  /** True when the inventory could not be built and every candidate is uploaded. */
  fallback: boolean;
}

/**
 * Another device holds a fresh gc_lock: its sweep may be deleting blobs this
 * backup is about to reference, so the backup must not commit now (ADR-4).
 */
export class GcInProgressError extends ArchivistError {
  constructor() {
    super('GC_IN_PROGRESS', 'Another device is cleaning up stored content; the backup will be retried', true);
  }
}

export interface BlobInventoryDeps {
  dropbox: DropboxClient;
  snapshotIndexStore: Pick<SnapshotIndexStore, 'read'>;
  vaultPrefix: string;
  logger: Logger;
  /** Epoch milliseconds. */
  now?: () => number;
}

interface InventoryCache {
  /** Index blob_hashes at build time, plus local commits. */
  referenced: Set<string>;
  /** content/ listing at build or re-check time, plus local commits. */
  stored: Set<string>;
}

export class BlobInventory {
  private readonly dropbox: DropboxClient;
  private readonly snapshotIndexStore: Pick<SnapshotIndexStore, 'read'>;
  private readonly vaultPrefix: string;
  private readonly contentFolder: string;
  private readonly logger: Logger;
  private readonly now: () => number;
  private cache: InventoryCache | null = null;

  constructor(deps: BlobInventoryDeps) {
    this.dropbox = deps.dropbox;
    this.snapshotIndexStore = deps.snapshotIndexStore;
    this.vaultPrefix = deps.vaultPrefix;
    this.contentFolder = contentFolderPath(deps.vaultPrefix);
    this.logger = deps.logger;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Splits `candidates` into uploads and reuses. A FULL always rebuilds the
   * inventory; an INC uses the cache and builds it only when unset. Never
   * throws: when the inventory cannot be built, every candidate is uploaded.
   */
  async plan(kind: 'full' | 'inc', candidates: ReadonlySet<string>): Promise<UploadPlan> {
    if (kind === 'full' || this.cache === null) {
      // A failed refresh leaves no cache behind: what an older build knew is
      // exactly what this one was asked to replace.
      this.cache = null;
      try {
        this.cache = await this.build();
      } catch (err) {
        this.logger.info('blob_inventory_unavailable', { code: errCode(err) });
        return { toUpload: new Set(candidates), reused: new Set(), fallback: true };
      }
    }
    return { ...planUploads(candidates, reusableOf(this.cache)), fallback: false };
  }

  /**
   * Pre-commit check for every hash the snapshot refers to: returns those no
   * longer stored. Throws GcInProgressError while another device holds a fresh
   * gc_lock (our own device cannot hold one here; JobQueue serialises GC and
   * backups). A lock or listing error propagates: the caller must not commit.
   */
  async recheck(hashes: ReadonlySet<string>): Promise<Set<string>> {
    const startedAt = this.now();

    const lockState = await readGcLockState(this.dropbox, this.vaultPrefix, new Date(startedAt));
    if (lockState === 'fresh') {
      this.logRecheck(hashes.size, 0, true, 0, startedAt);
      throw new GcInProgressError();
    }

    const listing = await listStoredBlobs(this.dropbox, this.contentFolder);
    const stored = hashSet(listing.blobs);
    if (this.cache !== null) this.cache.stored = stored;

    const missing = new Set<string>();
    for (const hash of hashes) {
      if (!stored.has(hash)) missing.add(hash);
    }
    this.logRecheck(hashes.size, missing.size, false, listing.requests, startedAt);
    return missing;
  }

  /**
   * Records blobs a local commit made both referenced and stored. Without a
   * cache there is nothing to extend: the next build reads them from the index.
   */
  recordCommitted(hashes: Iterable<string>): void {
    if (this.cache === null) return;
    for (const hash of hashes) {
      this.cache.referenced.add(hash);
      this.cache.stored.add(hash);
    }
  }

  /** Drops the cache; the next plan builds it again. */
  invalidate(): void {
    this.cache = null;
  }

  private async build(): Promise<InventoryCache> {
    const startedAt = this.now();

    const index = await this.snapshotIndexStore.read();
    if (index === null) {
      throw new ArchivistError('INDEX_MISSING', 'snapshot index not found', false);
    }
    const listing = await listStoredBlobs(this.dropbox, this.contentFolder);

    const cache: InventoryCache = { referenced: referencedHashes(index), stored: hashSet(listing.blobs) };
    this.logger.debug('blob_inventory_built', {
      referenced: cache.referenced.size,
      stored: cache.stored.size,
      reusable: reusableOf(cache).size,
      list_requests: listing.requests,
      ms: this.now() - startedAt,
    });
    return cache;
  }

  private logRecheck(
    checked: number,
    missing: number,
    foreignGcLock: boolean,
    listRequests: number,
    startedAt: number,
  ): void {
    this.logger.debug('blob_recheck_done', {
      checked,
      missing,
      foreign_gc_lock: foreignGcLock,
      list_requests: listRequests,
      ms: this.now() - startedAt,
    });
  }
}

function hashSet(blobs: readonly StoredBlob[]): Set<string> {
  return new Set(blobs.map((blob) => blob.hash));
}

/** ADR-1: referenced ∩ stored. */
function reusableOf(cache: InventoryCache): Set<string> {
  const reusable = new Set<string>();
  for (const hash of cache.referenced) {
    if (cache.stored.has(hash)) reusable.add(hash);
  }
  return reusable;
}
