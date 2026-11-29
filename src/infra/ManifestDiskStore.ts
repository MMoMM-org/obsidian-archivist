// ManifestDiskStore — the per-device manifest-cache folder (spec 003, ADR-1/2).
//
// Why it exists: snapshot manifests are immutable per id, so a copy kept in
// `<pluginDir>/manifest-cache/` lets "Restore…" skip re-downloading them after
// a restart. This module owns only the file I/O; the cache policy (which ids,
// validation against the index, memory tier) lives in ManifestCache.
//
// Layout: one `<snapshot-id>.json` per manifest plus `meta.json`, an identity
// stamp `{schema, vault_prefix, vault_id}` that keeps copies from another
// Dropbox vault from ever being mixed in (ADR-2). The folder is written with
// adapter.write, so Obsidian Sync does not carry it to other devices.
//
// Guarantees:
// - Every id is checked against SNAPSHOT_ID_RE before it becomes a path; a
//   crafted `parent_id` like `../data` is treated as absent (ADR-8).
// - write / remove / clear / ensureIdentity share one serialized queue with
//   its own chain, so they never delay PluginStore's index/queue writes.
// - Write failures are logged by code and never thrown: the cache degrades
//   to Dropbox. Reads degrade to a miss (null).
// - Logs carry ids and reason codes only: adapter errors embed the absolute
//   plugin-folder path in `.message` and `.path`.

import type { DataAdapter } from 'obsidian';
import type { Logger } from './Logger';
import { ArchivistError } from '../model/Errors';
import { errCode } from '../util/errCode';
import { SNAPSHOT_ID_RE } from '../util/paths';

export interface CacheIdentity {
  vaultPrefix: string;
  vaultId: string | null;
}

export interface ManifestDiskStoreDeps {
  adapter: Pick<DataAdapter, 'read' | 'write' | 'remove' | 'list' | 'stat' | 'mkdir' | 'rmdir' | 'exists'>;
  /** `${pluginDir}/manifest-cache` */
  dir: string;
  logger: Logger;
}

const META_FILE = 'meta.json';
const META_SCHEMA = 1;
const MANIFEST_SUFFIX = '.json';
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const READ_TIMEOUT_MS = 3_000;

function isSnapshotId(id: unknown): id is string {
  return typeof id === 'string' && SNAPSHOT_ID_RE.test(id);
}

/** The snapshot id a listed path stands for, or null for meta.json and foreign files. */
function manifestIdOf(path: string): string | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (!name.endsWith(MANIFEST_SUFFIX)) return null;
  const id = name.slice(0, -MANIFEST_SUFFIX.length);
  return isSnapshotId(id) ? id : null;
}

function isNotFound(err: unknown): boolean {
  return errCode(err) === 'ENOENT';
}

function stampFor(identity: CacheIdentity): string {
  return JSON.stringify({ schema: META_SCHEMA, vault_prefix: identity.vaultPrefix, vault_id: identity.vaultId });
}

function stampMatches(raw: string, identity: CacheIdentity): boolean {
  let meta: unknown;
  try {
    meta = JSON.parse(raw);
  } catch {
    return false;
  }
  if (typeof meta !== 'object' || meta === null) return false;
  const m = meta as Record<string, unknown>;
  return m.schema === META_SCHEMA && m.vault_prefix === identity.vaultPrefix && m.vault_id === identity.vaultId;
}

/** Resolves to null once `ms` pass before `work` settles. A late rejection stays handled. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: number | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = window.setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    window.clearTimeout(timer);
  }
}

const settle = (): void => undefined;

export class ManifestDiskStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ManifestDiskStoreDeps) {}

  /** Compare meta.json with `identity`; on mismatch or missing/corrupt meta: clear folder, write new meta. Idempotent per identity.
   *  Throws if the folder cannot be fully cleared or the stamp cannot be written (the cache then disables its disk tier). */
  ensureIdentity(identity: CacheIdentity): Promise<'kept' | 'reset'> {
    return this.enqueue(() => this.applyIdentity(identity));
  }

  /** Raw text of <id>.json, or null when absent, unreadable, not a regular file, larger than 32 MB,
   *  or not read within 3 s. */
  async read(id: string): Promise<string | null> {
    if (!isSnapshotId(id)) return null;
    try {
      return await withDeadline(this.readGuarded(this.pathOf(id)), READ_TIMEOUT_MS);
    } catch {
      return null;
    }
  }

  /** Write compact JSON through the shared queue. Creates the folder if missing.
   *  Failures are logged by code, never thrown. */
  write(id: string, json: string): Promise<void> {
    if (!isSnapshotId(id)) return Promise.resolve();
    return this.enqueue(() => this.writeLogged(id, json));
  }

  /** Queued like write. A missing file is not an error; other failures are logged by code. */
  remove(id: string): Promise<void> {
    if (!isSnapshotId(id)) return Promise.resolve();
    return this.enqueue(() => this.removeLogged(id));
  }

  /** Snapshot ids present on disk. A missing folder is empty; other list errors reject. */
  async listIds(): Promise<string[]> {
    const ids: string[] = [];
    for (const path of await this.listFiles()) {
      const id = manifestIdOf(path);
      if (id !== null) ids.push(id);
    }
    return ids;
  }

  /** Queued. Delete every file in the folder (manifests first, meta.json last), keep the folder and write a fresh
   *  meta.json for `identity`. Returns how many files could not be removed. */
  clear(identity: CacheIdentity): Promise<{ failed: number }> {
    return this.enqueue(() => this.clearFolder(identity));
  }

  /** Count and total bytes of manifest files (stat per file; diagnostics only). */
  async stats(): Promise<{ count: number; bytes: number }> {
    let count = 0;
    let bytes = 0;
    for (const id of await this.listIds()) {
      const stat = await this.deps.adapter.stat(this.pathOf(id)).catch(() => null);
      if (stat?.type !== 'file') continue;
      count += 1;
      bytes += stat.size;
    }
    return { count, bytes };
  }

  // ---- Internals -------------------------------------------------------------

  /** Chain advances on a neutralized copy so one failure never blocks later work. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task);
    this.queue = next.then(settle, settle);
    return next;
  }

  private pathOf(id: string): string {
    return `${this.deps.dir}/${id}${MANIFEST_SUFFIX}`;
  }

  private get metaPath(): string {
    return `${this.deps.dir}/${META_FILE}`;
  }

  private async ensureFolder(): Promise<void> {
    const { adapter, dir } = this.deps;
    if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
  }

  private async listFiles(): Promise<string[]> {
    const { adapter, dir } = this.deps;
    if (!(await adapter.exists(dir))) return [];
    return (await adapter.list(dir)).files;
  }

  private async readGuarded(path: string): Promise<string | null> {
    const stat = await this.deps.adapter.stat(path);
    if (stat?.type !== 'file' || stat.size > MAX_MANIFEST_BYTES) return null;
    return this.deps.adapter.read(path);
  }

  private async writeLogged(id: string, json: string): Promise<void> {
    try {
      await this.ensureFolder();
      await this.deps.adapter.write(this.pathOf(id), json);
    } catch (err) {
      this.deps.logger.debug('manifest_cache_write_failed', { id, code: errCode(err) });
    }
  }

  private async removeLogged(id: string): Promise<void> {
    try {
      await this.deps.adapter.remove(this.pathOf(id));
    } catch (err) {
      if (isNotFound(err)) return;
      this.deps.logger.debug('manifest_cache_remove_failed', { id, code: errCode(err) });
    }
  }

  private async applyIdentity(identity: CacheIdentity): Promise<'kept' | 'reset'> {
    await this.ensureFolder();
    if (await this.hasStamp(identity)) return 'kept';
    const failed = await this.removeAllFiles();
    if (failed > 0) {
      throw new ArchivistError(
        'MANIFEST_CACHE_CLEAR_INCOMPLETE',
        `${failed} file(s) in the manifest cache could not be removed`,
        true,
      );
    }
    await this.deps.adapter.write(this.metaPath, stampFor(identity));
    this.deps.logger.debug('manifest_cache_identity_reset', {});
    return 'reset';
  }

  private async hasStamp(identity: CacheIdentity): Promise<boolean> {
    try {
      return stampMatches(await this.deps.adapter.read(this.metaPath), identity);
    } catch {
      return false;
    }
  }

  /** Removes every listed file, meta.json last. Returns the number left behind; list errors reject. */
  private async removeAllFiles(): Promise<number> {
    const files = await this.listFiles();
    const meta = this.metaPath;
    const ordered = [...files.filter((p) => p !== meta), ...files.filter((p) => p === meta)];
    let failed = 0;
    for (const path of ordered) {
      if (!(await this.tryRemove(path))) failed += 1;
    }
    return failed;
  }

  private async tryRemove(path: string): Promise<boolean> {
    try {
      await this.deps.adapter.remove(path);
      return true;
    } catch (err) {
      return isNotFound(err);
    }
  }

  private async clearFolder(identity: CacheIdentity): Promise<{ failed: number }> {
    let failed: number;
    try {
      await this.ensureFolder();
      failed = await this.removeAllFiles();
    } catch {
      failed = 1; // folder not listable: how many files remain is unknown
    }
    try {
      await this.deps.adapter.write(this.metaPath, stampFor(identity));
    } catch {
      failed += 1; // no stamp: the next ensureIdentity resets the folder again
    }
    return { failed };
  }
}
