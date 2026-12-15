// StorageProbe — stateless listing summary for spec 007 (#187).
//
// Fixtures use realistic Dropbox `path_display` values: a leading slash and
// the user's capitalization (`/My-Vault/...`), as `normalizeEntry` returns
// them. The vault prefix itself is always lower-case (`my-vault`).
//
// References: SDD 007 Internal API Changes, Application Data Models,
// Complex Logic (summarize listing), Error Handling; plan phase-1 T1.2.

import { describe, expect, it, vi } from 'vitest';
import { StorageProbe, percentOfCap } from '../../src/services/StorageProbe';
import type { ListFolderEntry, MeasuredListing } from '../../src/infra/DropboxClient';
import { AuthError, NetworkError, PathError } from '../../src/model/Errors';
import { DEFAULT_SETTINGS } from '../../src/model/Settings';
import type { RetentionSettings } from '../../src/model/Settings';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VAULT_PREFIX = 'my-vault';
const ROOT = '/My-Vault';
const NOW = new Date('2026-12-15T12:00:00Z');
const NOW_MS = NOW.getTime();
const GIB = 1024 * 1024 * 1024;

const HASH_A = 'a'.repeat(64);
const HASH_B = '0123456789abcdef'.repeat(4);

function file(path: string, size?: number, server_modified?: string): ListFolderEntry {
  const entry: ListFolderEntry = { tag: 'file', path };
  if (size !== undefined) entry.size = size;
  if (server_modified !== undefined) entry.server_modified = server_modified;
  return entry;
}

function makeDropbox(listing: MeasuredListing | Error) {
  return {
    listFolderMeasured: vi.fn(async (_path: string, _opts?: { recursive?: boolean }) => {
      if (listing instanceof Error) throw listing;
      return listing;
    }),
  };
}

function makeProbe(listing: MeasuredListing | Error, now: () => Date = () => NOW) {
  const dropbox = makeDropbox(listing);
  const probe = new StorageProbe({ dropbox, vaultPrefix: VAULT_PREFIX, now });
  return { probe, dropbox };
}

function retention(overrides: Partial<RetentionSettings>): RetentionSettings {
  return { ...DEFAULT_SETTINGS.retention, ...overrides };
}

// ---------------------------------------------------------------------------
// measure()
// ---------------------------------------------------------------------------

describe('StorageProbe.measure', () => {
  it('lists the vault root recursively and reports the request count', async () => {
    const { probe, dropbox } = makeProbe({ entries: [], requests: 3 });

    const summary = await probe.measure();

    expect(dropbox.listFolderMeasured).toHaveBeenCalledTimes(1);
    expect(dropbox.listFolderMeasured).toHaveBeenCalledWith(VAULT_PREFIX, { recursive: true });
    expect(summary.requests).toBe(3);
    expect(summary.measured_at).toBe(NOW_MS);
    expect(summary.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('sums file sizes under the vault root only and counts files', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/HEAD`, 100),
        file(`${ROOT}/snapshot_index.json`, 200),
        file(`${ROOT}/content/aa/${HASH_A}`, 300, '2026-12-14T10:00:00Z'),
        // Another vault sharing a name prefix — must not be counted.
        file('/My-Vault-2/HEAD', 5_000),
        file('/Other/HEAD', 7_000),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.total_bytes).toBe(600);
    expect(summary.file_count).toBe(3);
    expect(summary.skipped_entries).toBe(0);
  });

  it('ignores folders and deleted entries', async () => {
    const { probe } = makeProbe({
      entries: [
        { tag: 'folder', path: ROOT },
        { tag: 'folder', path: `${ROOT}/snapshots` },
        { tag: 'deleted', path: `${ROOT}/old.json` },
        file(`${ROOT}/HEAD`, 50),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.total_bytes).toBe(50);
    expect(summary.file_count).toBe(1);
    expect(summary.skipped_entries).toBe(0);
    expect(summary.root_bytes).toBe(50);
  });

  it('extracts snapshot facts from snapshots/<id>.json', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/Snapshots/2026-12-01T10-00-full.json`, 4_096, '2026-12-01T10:00:30Z'),
        file(`${ROOT}/snapshots/2026-12-02T08-15-inc.json`, 512, '2026-12-02T08:15:05Z'),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.snapshots).toEqual([
      {
        id: '2026-12-01T10-00-full',
        type: 'full',
        created_ms: Date.UTC(2026, 11, 1, 10, 0),
        manifest_bytes: 4_096,
        committed_ms: Date.parse('2026-12-01T10:00:30Z'),
      },
      {
        id: '2026-12-02T08-15-inc',
        type: 'inc',
        created_ms: Date.UTC(2026, 11, 2, 8, 15),
        manifest_bytes: 512,
        committed_ms: Date.parse('2026-12-02T08:15:05Z'),
      },
    ]);
    expect(summary.root_bytes).toBe(0);
    expect(summary.total_bytes).toBe(4_608);
  });

  it('skips and counts non-matching names under snapshots/, still counting their size', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/snapshots/notes.txt`, 10, '2026-12-01T10:00:00Z'),
        file(`${ROOT}/snapshots/2026-12-01T10-00-weird.json`, 20, '2026-12-01T10:00:00Z'),
        file(`${ROOT}/snapshots/sub/2026-12-01T10-00-full.json`, 30, '2026-12-01T10:00:00Z'),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.snapshots).toEqual([]);
    expect(summary.skipped_entries).toBe(3);
    expect(summary.root_bytes).toBe(0);
    expect(summary.total_bytes).toBe(60);
    expect(summary.file_count).toBe(3);
  });

  it('records 64-hex content/ files as blob uploads and skips other names', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/Content/aa/${HASH_A}`, 1_000, '2026-12-10T09:00:00Z'),
        file(`${ROOT}/content/01/${HASH_B}`, 2_000, '2026-12-11T09:00:00Z'),
        file(`${ROOT}/content/aa/not-a-hash`, 5),
        file(`${ROOT}/content/aa/${'g'.repeat(64)}`, 6),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.blob_uploads).toEqual([
      { bytes: 1_000, uploaded_ms: Date.parse('2026-12-10T09:00:00Z') },
      { bytes: 2_000, uploaded_ms: Date.parse('2026-12-11T09:00:00Z') },
    ]);
    expect(summary.skipped_entries).toBe(2);
    expect(summary.root_bytes).toBe(0);
    expect(summary.total_bytes).toBe(3_011);
  });

  it('adds files outside snapshots/ and content/ to root_bytes', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/HEAD`, 40),
        file(`${ROOT}/vault_meta.json`, 60),
        file(`${ROOT}/locks/gc_lock`, 7),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.root_bytes).toBe(107);
    expect(summary.total_bytes).toBe(107);
  });

  it('skips and counts files without a size (not added to totals)', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/HEAD`),
        file(`${ROOT}/content/aa/${HASH_A}`, undefined, '2026-12-10T09:00:00Z'),
        file(`${ROOT}/snapshots/2026-12-01T10-00-full.json`, undefined, '2026-12-01T10:00:00Z'),
        file(`${ROOT}/vault_meta.json`, 9),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.skipped_entries).toBe(3);
    expect(summary.total_bytes).toBe(9);
    expect(summary.file_count).toBe(1);
    expect(summary.root_bytes).toBe(9);
    expect(summary.snapshots).toEqual([]);
    expect(summary.blob_uploads).toEqual([]);
  });

  it('skips and counts snapshot and blob entries with an unparseable or missing server_modified', async () => {
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/snapshots/2026-12-01T10-00-full.json`, 100, 'not-a-date'),
        file(`${ROOT}/content/aa/${HASH_A}`, 200),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.skipped_entries).toBe(2);
    expect(summary.snapshots).toEqual([]);
    expect(summary.blob_uploads).toEqual([]);
    expect(summary.total_bytes).toBe(300);
    expect(summary.file_count).toBe(2);
  });

  it('clamps server_modified later than measured_at', async () => {
    const future = '2027-01-01T00:00:00Z';
    const { probe } = makeProbe({
      entries: [
        file(`${ROOT}/snapshots/2026-12-15T11-59-inc.json`, 100, future),
        file(`${ROOT}/content/aa/${HASH_A}`, 200, future),
      ],
      requests: 1,
    });

    const summary = await probe.measure();

    expect(summary.snapshots[0]?.committed_ms).toBe(NOW_MS);
    expect(summary.blob_uploads[0]?.uploaded_ms).toBe(NOW_MS);
  });

  it('returns an empty summary when the vault folder does not exist yet', async () => {
    const { probe } = makeProbe(new PathError('PATH_NOT_FOUND', 'Path not found', false));

    const summary = await probe.measure();

    expect(summary).toMatchObject({
      total_bytes: 0,
      file_count: 0,
      skipped_entries: 0,
      root_bytes: 0,
      snapshots: [],
      blob_uploads: [],
      measured_at: NOW_MS,
    });
  });

  it('propagates any other Dropbox error', async () => {
    const network = makeProbe(new NetworkError('NETWORK_ERROR', 'DNS failure', true));
    await expect(network.probe.measure()).rejects.toBeInstanceOf(NetworkError);

    const auth = makeProbe(new AuthError('TOKEN_REVOKED', 'revoked', false));
    await expect(auth.probe.measure()).rejects.toBeInstanceOf(AuthError);

    const conflict = makeProbe(new PathError('PATH_CONFLICT', 'conflict', false));
    await expect(conflict.probe.measure()).rejects.toBeInstanceOf(PathError);
  });

  it('summarizes 15 000 entries in under 10 ms', async () => {
    const entries: ListFolderEntry[] = [];
    for (let i = 0; i < 14_900; i++) {
      const hash = i.toString(16).padStart(64, '0');
      entries.push(file(`${ROOT}/content/${hash.slice(0, 2)}/${hash}`, 1_000, '2026-12-10T09:00:00Z'));
    }
    for (let i = 0; i < 100; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      const minute = String(i % 60).padStart(2, '0');
      entries.push(file(`${ROOT}/snapshots/2026-11-${day}T10-${minute}-inc.json`, 500, '2026-11-01T10:00:00Z'));
    }
    const { probe } = makeProbe({ entries, requests: 8 });

    // Warm up once, then take the best of a few runs to damp scheduler noise.
    await probe.measure();
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      const summary = await probe.measure();
      best = Math.min(best, performance.now() - start);
      expect(summary.file_count).toBe(15_000);
    }
    expect(best).toBeLessThan(10);
  });
});

// ---------------------------------------------------------------------------
// percentOfCap
// ---------------------------------------------------------------------------

describe('percentOfCap', () => {
  it('returns the percentage of the hard limit (GiB)', () => {
    const r = retention({ storage_hard_limit_gb: 10, storage_warn_at_percent: 80 });
    expect(percentOfCap(8 * GIB, r)).toBeCloseTo(80, 10);
    expect(percentOfCap(15 * GIB, r)).toBeCloseTo(150, 10);
    expect(percentOfCap(0, r)).toBe(0);
  });

  it('returns null when the cap is 0', () => {
    expect(percentOfCap(GIB, retention({ storage_hard_limit_gb: 0, storage_warn_at_percent: 80 }))).toBeNull();
  });

  it('returns null when the warn percentage is 0', () => {
    expect(percentOfCap(GIB, retention({ storage_hard_limit_gb: 10, storage_warn_at_percent: 0 }))).toBeNull();
  });
});
