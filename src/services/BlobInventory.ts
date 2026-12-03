// BlobInventory — which content blobs a backup may reuse instead of uploading
// (spec 005, #178).
//
// A full backup used to upload every blob again, although most of them were
// already stored on Dropbox. These helpers answer the three questions the
// reuse decision is built from:
//   - referencedHashes: which hashes does the snapshot index still reference?
//     GC uses the same function, so "referenced" has one definition.
//   - listStoredBlobs:  which blobs are stored under content/, and how many
//     list requests did it cost to find out?
//   - planUploads:      which candidate hashes must be uploaded, which are reused?
//
// References: SDD 005/Components, SDD 005/Internal API Changes.

import { PathError } from '../model/Errors';
import type { DropboxClient } from '../infra/DropboxClient';
import type { SnapshotIndex } from '../model/SnapshotIndex';

/** A content blob stored under `content/<hh>/<hash>`. */
export interface StoredBlob {
  hash: string;
  path: string;
  server_modified?: string;
}

/** Blob names are lowercase sha256 hex, as `contentPath` writes them. */
const BLOB_NAME = /^[0-9a-f]{64}$/;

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
