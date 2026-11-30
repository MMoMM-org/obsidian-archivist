/**
 * Shared in-memory fake of Obsidian's DataAdapter (spec 003, T1.1).
 *
 * Why it exists: ManifestDiskStore and the persistent manifest cache sit on
 * `app.vault.adapter`. The lean adapter stub in obsidian-mock.ts swallows
 * writes and never fails, so it cannot show how the store behaves against the
 * real filesystem semantics (missing parent folders, foreign files, partial
 * writes, permission errors). This fake pins those semantics in one place;
 * its contract tests live in fake-data-adapter.test.ts.
 *
 * Semantics (source: SDD "Implementation Gotchas" + obsidian.d.ts), checked
 * by a console probe against Obsidian's desktop adapter on 2026-11-30
 * (T1.1 step 3). Items marked "not probed" are still assumptions:
 * - list(dir): `{files, folders}` of direct children, as full vault-relative
 *   paths; foreign files (`.DS_Store`) are listed like any other. Missing dir
 *   → ENOENT; a file → ENOTDIR.
 * - write(p): creates or overwrites. NO implicit mkdir: a missing parent
 *   folder → ENOENT. Onto a folder → EISDIR.
 * - read(p) / remove(p): missing → ENOENT; a folder → EISDIR.
 * - stat(p): `null` for a missing path; `{type: 'folder', ...}` for a folder;
 *   `{type: 'file', size (UTF-8 bytes), ctime, mtime}` for a file.
 *   The real adapter reports a folder's on-disk size (e.g. 96); the fake
 *   reports 0. No caller reads a folder's size.
 * - mkdir(p): creates missing ancestors, no error when the folder exists;
 *   EEXIST when a file occupies the path.
 * - rmdir(p, false) on a non-empty folder → `ERR_FS_EISDIR` with name
 *   `SystemError` (Node's fs.rm), not ENOTEMPTY. rmdir(p, true) removes the
 *   subtree. Missing → ENOENT. Not probed: a file → ENOTDIR, and an empty
 *   folder without `recursive` (the fake removes it; fs.rm may reject it).
 *   Production code does not call rmdir.
 * - Errors are Node-style (`code`, `errno`, `syscall`, `path`). Not probed
 *   (the probe printed codes only): `.path` and `.message` carry the ABSOLUTE
 *   path (`basePath` + vault path), which is why callers log reason codes,
 *   never messages.
 *
 * Test hooks: `hold(op)` parks calls on a deferred until released;
 * `injectFault(op, ...)` makes calls throw (optionally leaving a truncated
 * file, as ENOSPC does); `seed*` / `peekFile` set up and inspect state
 * without going through hooks.
 */

import type { DataAdapter, ListedFiles, Stat } from 'obsidian';

export type FakeAdapterOp =
  | 'read' | 'write' | 'remove' | 'list' | 'stat' | 'mkdir' | 'rmdir' | 'exists';

export type FakeFsErrorCode =
  | 'ENOENT' | 'ENOTDIR' | 'EISDIR' | 'EEXIST'
  | 'ENOSPC' | 'EACCES' | 'EPERM' | 'EIO' | 'ERR_FS_EISDIR';

export interface FakeFsError extends Error {
  code: FakeFsErrorCode;
  errno: number;
  syscall: string;
  path: string;
}

export interface FakeFault {
  code: FakeFsErrorCode;
  /** Vault-relative path to match; any path when omitted. */
  path?: string;
  /** Default true: the fault fires on the first matching call only. */
  once?: boolean;
  /** write only: leave the first N characters behind before throwing. */
  truncateTo?: number;
}

export interface FakeHold {
  /** Resolves with the vault path of the first call parked on this hold. */
  readonly reached: Promise<string>;
  /** Lets every parked call proceed and removes the hold. */
  release(): void;
}

export interface FakeDataAdapterOptions {
  basePath?: string;
  now?: () => number;
}

type StoreSubset = Pick<
  DataAdapter,
  'read' | 'write' | 'remove' | 'list' | 'stat' | 'mkdir' | 'rmdir' | 'exists'
>;

interface FileEntry { content: string; ctime: number; mtime: number }
interface ActiveHold { gate: Promise<void>; onReach: (path: string) => void }

const ERRNO: Record<FakeFsErrorCode, [number, string]> = {
  ENOENT: [-2, 'no such file or directory'],
  ENOTDIR: [-20, 'not a directory'],
  EISDIR: [-21, 'illegal operation on a directory'],
  EEXIST: [-17, 'file already exists'],
  ENOSPC: [-28, 'no space left on device'],
  EACCES: [-13, 'permission denied'],
  EPERM: [-1, 'operation not permitted'],
  EIO: [-5, 'i/o error'],
  ERR_FS_EISDIR: [-21, 'Path is a directory'],
};

const SYSCALL: Record<FakeAdapterOp, string> = {
  read: 'open', write: 'open', remove: 'unlink', list: 'scandir',
  stat: 'stat', mkdir: 'mkdir', rmdir: 'rmdir', exists: 'access',
};

const ROOT = '';

function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? ROOT : path.slice(0, slash);
}

function isDirectChild(path: string, dir: string): boolean {
  return path !== ROOT && parentOf(path) === dir;
}

function isWithin(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

export class FakeDataAdapter implements StoreSubset {
  private readonly files = new Map<string, FileEntry>();
  private readonly folders = new Set<string>([ROOT]);
  private readonly holds = new Map<FakeAdapterOp, ActiveHold>();
  private faults: Array<{ op: FakeAdapterOp; fault: FakeFault }> = [];
  private readonly basePath: string;
  private readonly now: () => number;

  constructor(options: FakeDataAdapterOptions = {}) {
    this.basePath = options.basePath ?? '/fake/vault';
    this.now = options.now ?? (() => Date.now());
  }

  // ---- DataAdapter surface ---------------------------------------------------

  async exists(normalizedPath: string, _sensitive?: boolean): Promise<boolean> {
    await this.enter('exists', normalizedPath);
    return this.files.has(normalizedPath) || this.folders.has(normalizedPath);
  }

  async stat(normalizedPath: string): Promise<Stat | null> {
    await this.enter('stat', normalizedPath);
    const file = this.files.get(normalizedPath);
    if (file) {
      const size = new TextEncoder().encode(file.content).byteLength;
      return { type: 'file', size, ctime: file.ctime, mtime: file.mtime };
    }
    if (!this.folders.has(normalizedPath)) return null;
    return { type: 'folder', size: 0, ctime: 0, mtime: 0 };
  }

  async list(normalizedPath: string): Promise<ListedFiles> {
    await this.enter('list', normalizedPath);
    this.assertFolder('list', normalizedPath);
    return {
      files: [...this.files.keys()].filter((p) => isDirectChild(p, normalizedPath)),
      folders: [...this.folders].filter((p) => isDirectChild(p, normalizedPath)),
    };
  }

  async read(normalizedPath: string): Promise<string> {
    await this.enter('read', normalizedPath);
    return this.requireFile('read', normalizedPath).content;
  }

  async write(normalizedPath: string, data: string): Promise<void> {
    await this.enter('write', normalizedPath, data);
    this.assertWritable(normalizedPath);
    this.putFile(normalizedPath, data);
  }

  async remove(normalizedPath: string): Promise<void> {
    await this.enter('remove', normalizedPath);
    this.requireFile('remove', normalizedPath);
    this.files.delete(normalizedPath);
  }

  async mkdir(normalizedPath: string): Promise<void> {
    await this.enter('mkdir', normalizedPath);
    if (this.files.has(normalizedPath)) throw this.error('EEXIST', 'mkdir', normalizedPath);
    this.addFolderChain(normalizedPath);
  }

  async rmdir(normalizedPath: string, recursive: boolean): Promise<void> {
    await this.enter('rmdir', normalizedPath);
    this.assertFolder('rmdir', normalizedPath);
    if (!recursive && this.hasChildren(normalizedPath)) {
      throw this.error('ERR_FS_EISDIR', 'rm', normalizedPath);
    }
    this.deleteSubtree(normalizedPath);
  }

  // ---- Test hooks ------------------------------------------------------------

  /** Park every call of `op` (before its effect) until `release()`. */
  hold(op: FakeAdapterOp): FakeHold {
    let release!: () => void;
    let onReach!: (path: string) => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<string>((resolve) => { onReach = resolve; });
    this.holds.set(op, { gate, onReach });
    return {
      reached,
      release: () => {
        if (this.holds.get(op)?.gate === gate) this.holds.delete(op);
        release();
      },
    };
  }

  /** Make matching calls of `op` throw a Node-style error with an absolute path. */
  injectFault(op: FakeAdapterOp, fault: FakeFault): void {
    this.faults.push({ op, fault });
  }

  /** Create a file and its ancestor folders, bypassing hooks. */
  seedFile(path: string, content: string): void {
    this.addFolderChain(parentOf(path));
    this.putFile(path, content);
  }

  /** Create a folder and its ancestors, bypassing hooks. */
  seedFolder(path: string): void {
    this.addFolderChain(path);
  }

  /** Current content of a file, or undefined; bypasses hooks. */
  peekFile(path: string): string | undefined {
    return this.files.get(path)?.content;
  }

  // ---- Internals -------------------------------------------------------------

  /** Every operation passes here first: hold gate, then fault injection. */
  private async enter(op: FakeAdapterOp, path: string, data?: string): Promise<void> {
    const hold = this.holds.get(op);
    if (hold) {
      hold.onReach(path);
      await hold.gate;
    }
    const fault = this.takeFault(op, path);
    if (!fault) return;
    if (op === 'write' && fault.truncateTo !== undefined && data !== undefined) {
      this.putFile(path, data.slice(0, fault.truncateTo));
    }
    throw this.error(fault.code, SYSCALL[op], path);
  }

  private takeFault(op: FakeAdapterOp, path: string): FakeFault | undefined {
    const index = this.faults.findIndex(
      (f) => f.op === op && (f.fault.path === undefined || f.fault.path === path),
    );
    if (index === -1) return undefined;
    const { fault } = this.faults[index];
    if (fault.once !== false) this.faults.splice(index, 1);
    return fault;
  }

  private requireFile(op: 'read' | 'remove', path: string): FileEntry {
    const file = this.files.get(path);
    if (file) return file;
    const code = this.folders.has(path) ? 'EISDIR' : 'ENOENT';
    throw this.error(code, SYSCALL[op], path);
  }

  private assertFolder(op: 'list' | 'rmdir', path: string): void {
    if (this.folders.has(path)) return;
    const code = this.files.has(path) ? 'ENOTDIR' : 'ENOENT';
    throw this.error(code, SYSCALL[op], path);
  }

  private assertWritable(path: string): void {
    if (this.folders.has(path)) throw this.error('EISDIR', 'open', path);
    if (!this.folders.has(parentOf(path))) throw this.error('ENOENT', 'open', path);
  }

  private putFile(path: string, content: string): void {
    const ctime = this.files.get(path)?.ctime ?? this.now();
    this.files.set(path, { content, ctime, mtime: this.now() });
  }

  private addFolderChain(path: string): void {
    for (let p = path; p !== ROOT && !this.folders.has(p); p = parentOf(p)) {
      this.folders.add(p);
    }
  }

  private hasChildren(dir: string): boolean {
    const all = [...this.files.keys(), ...this.folders];
    return all.some((p) => isDirectChild(p, dir));
  }

  private deleteSubtree(dir: string): void {
    for (const p of [...this.files.keys()]) if (isWithin(p, dir)) this.files.delete(p);
    for (const p of [...this.folders]) if (isWithin(p, dir)) this.folders.delete(p);
  }

  private error(code: FakeFsErrorCode, syscall: string, path: string): FakeFsError {
    const absolute = path === ROOT ? this.basePath : `${this.basePath}/${path}`;
    const [errno, text] = ERRNO[code];
    const err = new Error(`${code}: ${text}, ${syscall} '${absolute}'`) as FakeFsError;
    // Node raises ERR_FS_* codes as SystemError, plain errno codes as Error.
    if (code.startsWith('ERR_FS_')) err.name = 'SystemError';
    return Object.assign(err, { code, errno, syscall, path: absolute });
  }
}
