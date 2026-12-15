// StorageProbe — one stateless measurement of this vault's folder on Dropbox.
//
// Why it exists: a single recursive listing of the vault folder answers both
// "how much does the backup use?" and "what does the backup history look
// like?" (snapshot times/types, manifest sizes, blob upload times), so the
// settings tab never needs an extra request or a snapshot-index download
// (spec 007 ADR-1). The probe holds no state — caching, single flight,
// invalidation and logging live in SettingsLiveValues (ADR-3).
//
// Consumers: SettingsLiveValues (spec 007). RibbonIcon does not consume it
// (#204). `percentOfCap` is the shared warning-threshold arithmetic for the
// storage banner and the measurement log.
//
// No logger: malformed entries are counted in `skipped_entries`, never
// logged, so no vault path leaves this module.
//
// References: SDD 007 Internal API Changes, Application Data Models,
// Complex Logic (summarize listing), Error Handling.

import type { DropboxClient, ListFolderEntry } from '../infra/DropboxClient';
import { PathError } from '../model/Errors';
import type { RetentionSettings } from '../model/Settings';
import { SNAPSHOT_ID_RE, vaultRoot } from '../util/paths';
import { epochMsFromSnapshotId } from '../util/time';
import { BLOB_NAME } from './BlobInventory';

export interface SnapshotFact {
  id: string;
  type: 'full' | 'inc';
  created_ms: number;
  manifest_bytes: number;
  committed_ms: number;
}

export interface BlobUpload {
  bytes: number;
  uploaded_ms: number;
}

export interface StorageListingSummary {
  /** Σ size of all file entries under the vault folder. */
  total_bytes: number;
  file_count: number;
  /** List pages of the successful attempt. */
  requests: number;
  duration_ms: number;
  /** Epoch ms. */
  measured_at: number;
  /** Files without a usable size / server_modified, or non-matching names under snapshots/ or content/. */
  skipped_entries: number;
  /** Σ size of files outside snapshots/ and content/ (HEAD, snapshot_index, vault_meta, …). */
  root_bytes: number;
  snapshots: SnapshotFact[];
  blob_uploads: BlobUpload[];
}

const BYTES_PER_GIB = 1024 * 1024 * 1024;
const MANIFEST_SUFFIX = '.json';

/**
 * Percent of the storage hard limit that `bytes` uses; `null` when the cap or
 * the warning percentage is 0 (unreachable from the UI, guards a hand-edited
 * data.json).
 */
export function percentOfCap(bytes: number, retention: RetentionSettings): number | null {
  const { storage_hard_limit_gb, storage_warn_at_percent } = retention;
  if (storage_hard_limit_gb === 0 || storage_warn_at_percent === 0) return null;
  return (bytes / (storage_hard_limit_gb * BYTES_PER_GIB)) * 100;
}

export class StorageProbe {
  private readonly dropbox: Pick<DropboxClient, 'listFolderMeasured'>;
  private readonly vaultPrefix: string;
  private readonly now: () => Date;

  constructor(deps: {
    dropbox: Pick<DropboxClient, 'listFolderMeasured'>;
    vaultPrefix: string;
    now?: () => Date;
  }) {
    this.dropbox = deps.dropbox;
    this.vaultPrefix = deps.vaultPrefix;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Lists the vault folder and summarizes it. A vault folder that does not
   * exist yet (connected, never backed up) measures as empty; any other
   * Dropbox failure propagates for the caller to classify.
   */
  async measure(): Promise<StorageListingSummary> {
    const startedMs = this.now().getTime();
    let entries: ListFolderEntry[] = [];
    let requests = 0;
    try {
      const listing = await this.dropbox.listFolderMeasured(vaultRoot(this.vaultPrefix), { recursive: true });
      entries = listing.entries;
      requests = listing.requests;
    } catch (err) {
      if (!(err instanceof PathError && err.code === 'PATH_NOT_FOUND')) throw err;
    }
    const measuredAt = this.now().getTime();
    const summary = summarize(entries, this.vaultPrefix.toLowerCase(), measuredAt);
    summary.requests = requests;
    summary.duration_ms = Math.max(0, measuredAt - startedMs);
    return summary;
  }
}

/** Steps 0–5 of the SDD "summarize listing" algorithm. */
function summarize(entries: ListFolderEntry[], root: string, measuredAt: number): StorageListingSummary {
  const summary: StorageListingSummary = {
    total_bytes: 0,
    file_count: 0,
    requests: 0,
    duration_ms: 0,
    measured_at: measuredAt,
    skipped_entries: 0,
    root_bytes: 0,
    snapshots: [],
    blob_uploads: [],
  };

  for (const entry of entries) {
    if (entry.tag !== 'file') continue;
    // path_display carries a leading '/' and the user's capitalization.
    // Folder names are compared lower-cased; file names keep their case
    // (snapshot ids contain an upper-case 'T').
    const segments = entry.path.replace(/^\/+/, '').split('/');
    if (segments.length < 2 || segments[0].toLowerCase() !== root) continue;

    const size = entry.size;
    if (typeof size !== 'number' || !Number.isFinite(size)) {
      summary.skipped_entries++;
      continue;
    }
    summary.total_bytes += size;
    summary.file_count++;

    const area = segments.length > 2 ? segments[1].toLowerCase() : '';
    const name = segments[segments.length - 1];

    if (area === 'snapshots') {
      const id = name.endsWith(MANIFEST_SUFFIX) ? name.slice(0, -MANIFEST_SUFFIX.length) : '';
      const match = segments.length === 3 ? SNAPSHOT_ID_RE.exec(id) : null;
      const createdMs = match ? epochMsFromSnapshotId(id) : null;
      const committedMs = serverModifiedMs(entry, measuredAt);
      if (!match || createdMs === null || committedMs === null) {
        summary.skipped_entries++;
        continue;
      }
      summary.snapshots.push({
        id,
        type: match[1] as 'full' | 'inc',
        created_ms: createdMs,
        manifest_bytes: size,
        committed_ms: committedMs,
      });
    } else if (area === 'content') {
      const uploadedMs = serverModifiedMs(entry, measuredAt);
      if (!BLOB_NAME.test(name) || uploadedMs === null) {
        summary.skipped_entries++;
        continue;
      }
      summary.blob_uploads.push({ bytes: size, uploaded_ms: uploadedMs });
    } else {
      summary.root_bytes += size;
    }
  }

  return summary;
}

/** server_modified as epoch ms, clamped to `measuredAt`; null when missing or unparseable. */
function serverModifiedMs(entry: ListFolderEntry, measuredAt: number): number | null {
  if (entry.server_modified === undefined) return null;
  const ms = Date.parse(entry.server_modified);
  return Number.isNaN(ms) ? null : Math.min(ms, measuredAt);
}
