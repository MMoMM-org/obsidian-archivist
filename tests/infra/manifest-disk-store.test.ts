// ManifestDiskStore (spec 003, T1.2): the per-device manifest-cache folder.
// Runs against the shared FakeDataAdapter so the Obsidian adapter semantics
// (no implicit mkdir, ENOENT on missing files, absolute paths in errors) are
// the same ones the fake's contract tests pin.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger, LogPayload } from '../../src/infra/Logger';
import { ManifestDiskStore, type CacheIdentity } from '../../src/infra/ManifestDiskStore';
import { FakeDataAdapter, type FakeAdapterOp } from '../fixtures/fake-data-adapter';

const PLUGIN_DIR = '.obsidian/plugins/archivist';
const DIR = `${PLUGIN_DIR}/manifest-cache`;
const META = `${DIR}/meta.json`;
const DATA_JSON = `${PLUGIN_DIR}/data.json`;
const ID_A = '2026-11-29T02-00-full';
const ID_B = '2026-11-29T02-15-inc';
const ID_C = '2026-11-29T02-30-inc';
const IDENTITY: CacheIdentity = { vaultPrefix: 'vault-abc', vaultId: 'vid-1' };
const MB = 1024 * 1024;
const ALL_OPS: FakeAdapterOp[] = ['read', 'write', 'remove', 'list', 'stat', 'mkdir', 'rmdir', 'exists'];

interface LogCall { level: keyof Logger; message: string; payload?: LogPayload }
type RecordingLogger = Logger & { calls: LogCall[] };

function makeLogger(): RecordingLogger {
  const calls: LogCall[] = [];
  const at = (level: keyof Logger) => (message: string, payload?: LogPayload) => {
    calls.push({ level, message, payload });
  };
  return { calls, info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') };
}

function setup(basePath = '/fake/vault') {
  const adapter = new FakeDataAdapter({ basePath, now: () => 1_000 });
  const logger = makeLogger();
  const store = new ManifestDiskStore({ adapter, dir: DIR, logger });
  return { adapter, logger, store };
}

function manifestPath(id: string): string {
  return `${DIR}/${id}.json`;
}

function stamp(identity: CacheIdentity, schema = 1): string {
  return JSON.stringify({ schema, vault_prefix: identity.vaultPrefix, vault_id: identity.vaultId });
}

async function folderFiles(adapter: FakeDataAdapter): Promise<string[]> {
  return (await adapter.list(DIR)).files.sort();
}

function spyAll(adapter: FakeDataAdapter) {
  return ALL_OPS.map((op) => vi.spyOn(adapter, op));
}

function mutationLog(adapter: FakeDataAdapter): string[] {
  const log: string[] = [];
  for (const op of ['write', 'remove'] as const) {
    const original = adapter[op].bind(adapter) as (p: string, d?: string) => Promise<void>;
    vi.spyOn(adapter, op).mockImplementation((p: string, d?: string) => {
      log.push(`${op} ${p}`);
      return original(p, d);
    });
  }
  return log;
}

function logged(logger: RecordingLogger, message: string): LogPayload[] {
  return logger.calls.filter((c) => c.message === message).map((c) => c.payload ?? {});
}

// The store uses window.setTimeout (popout-safe timers); the node test env has
// no window, so point it at globalThis as tests/fixtures/obsidian-mock.ts does.
// Fake timers then patch the same object.
beforeEach(() => {
  vi.stubGlobal('window', globalThis);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ManifestDiskStore — identity', () => {
  it('creates the folder and meta.json on an empty folder and reports reset', async () => {
    const { adapter, store } = setup();
    await expect(store.ensureIdentity(IDENTITY)).resolves.toBe('reset');
    expect(adapter.peekFile(META)).toBe(stamp(IDENTITY));
  });

  it('keeps a matching stamp and writes nothing', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp(IDENTITY));
    adapter.seedFile(manifestPath(ID_A), '{}');
    const write = vi.spyOn(adapter, 'write');
    const remove = vi.spyOn(adapter, 'remove');
    await expect(store.ensureIdentity(IDENTITY)).resolves.toBe('kept');
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(adapter.peekFile(manifestPath(ID_A))).toBe('{}');
  });

  it.each([
    ['another vault_prefix', stamp({ vaultPrefix: 'other', vaultId: 'vid-1' })],
    ['another vault_id', stamp({ vaultPrefix: 'vault-abc', vaultId: 'vid-2' })],
    ['a null vault_id', stamp({ vaultPrefix: 'vault-abc', vaultId: null })],
    ['a corrupt meta.json', '{not json'],
    ['an old schema', stamp(IDENTITY, 0)],
    ['a non-object meta.json', 'null'],
    ['a missing meta.json', undefined],
  ])('resets on %s', async (_label, meta) => {
    const { adapter, logger, store } = setup();
    adapter.seedFolder(DIR);
    if (meta !== undefined) adapter.seedFile(META, meta);
    adapter.seedFile(manifestPath(ID_A), '{"a":1}');
    adapter.seedFile(manifestPath(ID_B), '{"b":1}');
    await expect(store.ensureIdentity(IDENTITY)).resolves.toBe('reset');
    expect(await folderFiles(adapter)).toEqual([META]);
    expect(adapter.peekFile(META)).toBe(stamp(IDENTITY));
    expect(logged(logger, 'manifest_cache_identity_reset')).toEqual([{}]);
  });

  it('accepts a null vault_id when the identity has none', async () => {
    const { adapter, store } = setup();
    const noId: CacheIdentity = { vaultPrefix: 'vault-abc', vaultId: null };
    adapter.seedFile(META, stamp(noId));
    await expect(store.ensureIdentity(noId)).resolves.toBe('kept');
  });

  it('throws when the folder cannot be created', async () => {
    const { adapter, store } = setup();
    adapter.injectFault('mkdir', { code: 'EACCES' });
    await expect(store.ensureIdentity(IDENTITY)).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('throws without stamping when a removal during reset fails', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp({ vaultPrefix: 'other', vaultId: null }));
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.injectFault('remove', { code: 'EPERM', path: manifestPath(ID_A) });
    await expect(store.ensureIdentity(IDENTITY)).rejects.toThrow();
    expect(adapter.peekFile(META)).not.toBe(stamp(IDENTITY));
  });

  it('throws when the stamp cannot be written', async () => {
    const { adapter, store } = setup();
    adapter.injectFault('write', { code: 'ENOSPC', path: META });
    await expect(store.ensureIdentity(IDENTITY)).rejects.toMatchObject({ code: 'ENOSPC' });
  });
});

describe('ManifestDiskStore — read and write', () => {
  it('round-trips the exact text', async () => {
    const { store } = setup();
    const json = '{"id":"2026-11-29T02-00-full","files":{"Notizen/Über.md":"x"}}';
    await store.write(ID_A, json);
    await expect(store.read(ID_A)).resolves.toBe(json);
  });

  it('recreates a missing folder on write', async () => {
    const { adapter, store } = setup();
    await store.write(ID_A, '{}');
    expect(adapter.peekFile(manifestPath(ID_A))).toBe('{}');
  });

  it('returns null for a missing id', async () => {
    const { adapter, store } = setup();
    adapter.seedFolder(DIR);
    await expect(store.read(ID_A)).resolves.toBeNull();
  });

  it('returns null when the adapter throws', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.injectFault('read', { code: 'EIO' });
    await expect(store.read(ID_A)).resolves.toBeNull();
  });

  it('returns null when the path is not a regular file', async () => {
    const { adapter, store } = setup();
    adapter.seedFolder(manifestPath(ID_A));
    await expect(store.read(ID_A)).resolves.toBeNull();
  });

  it('returns null for a file over 32 MB without reading it', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    vi.spyOn(adapter, 'stat').mockResolvedValue({ type: 'file', size: 32 * MB + 1, ctime: 0, mtime: 0 });
    const read = vi.spyOn(adapter, 'read');
    await expect(store.read(ID_A)).resolves.toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('reads a file of exactly 32 MB', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    vi.spyOn(adapter, 'stat').mockResolvedValue({ type: 'file', size: 32 * MB, ctime: 0, mtime: 0 });
    await expect(store.read(ID_A)).resolves.toBe('{}');
  });

  it('returns null when the read takes 3 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    const hold = adapter.hold('read');
    const pending = store.read(ID_A);
    await hold.reached;
    vi.advanceTimersByTime(3_000);
    await expect(pending).resolves.toBeNull();
    hold.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns the text when the read finishes just before 3 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    const hold = adapter.hold('read');
    const pending = store.read(ID_A);
    await hold.reached;
    vi.advanceTimersByTime(2_999);
    hold.release();
    await expect(pending).resolves.toBe('{}');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('ManifestDiskStore — id validation (ADR-8)', () => {
  const badIds = ['../data', '../../x', 'a/b', 'a\\b', '%2e%2e', `${ID_A}\0`, '', `${ID_A}.json`, ` ${ID_A}`, `${ID_A}\n`];
  const calls: Array<[string, (s: ManifestDiskStore, id: string) => Promise<unknown>]> = [
    ['read', (s, id) => s.read(id)],
    ['write', (s, id) => s.write(id, '{"evil":true}')],
    ['remove', (s, id) => s.remove(id)],
  ];

  for (const [method, call] of calls) {
    it.each(badIds)(`${method} never touches the adapter for %j`, async (id) => {
      const { adapter, store } = setup();
      adapter.seedFile(DATA_JSON, '{"settings":1}');
      adapter.seedFolder(DIR);
      const spies = spyAll(adapter);
      const result = await call(store, id);
      if (method === 'read') expect(result).toBeNull();
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(adapter.peekFile(DATA_JSON)).toBe('{"settings":1}');
    });
  }
});

describe('ManifestDiskStore — queue', () => {
  it('runs write, remove and clear in call order', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp(IDENTITY));
    adapter.seedFile(manifestPath(ID_B), '{}');
    const log = mutationLog(adapter);
    await Promise.all([store.write(ID_A, '{}'), store.remove(ID_B), store.clear(IDENTITY)]);
    expect(log).toEqual([
      `write ${manifestPath(ID_A)}`,
      `remove ${manifestPath(ID_B)}`,
      `remove ${manifestPath(ID_A)}`,
      `remove ${META}`,
      `write ${META}`,
    ]);
  });

  it('logs a failing write by id and code, resolves, and keeps the queue moving', async () => {
    const { adapter, logger, store } = setup();
    adapter.injectFault('write', { code: 'ENOSPC', path: manifestPath(ID_A) });
    await expect(store.write(ID_A, '{}')).resolves.toBeUndefined();
    await store.write(ID_B, '{"b":1}');
    expect(adapter.peekFile(manifestPath(ID_B))).toBe('{"b":1}');
    expect(logged(logger, 'manifest_cache_write_failed')).toEqual([{ id: ID_A, code: 'ENOSPC' }]);
  });

  it('logs a failing folder creation as a write failure', async () => {
    const { adapter, logger, store } = setup();
    adapter.injectFault('mkdir', { code: 'EACCES' });
    await expect(store.write(ID_A, '{}')).resolves.toBeUndefined();
    expect(logged(logger, 'manifest_cache_write_failed')).toEqual([{ id: ID_A, code: 'EACCES' }]);
  });

  it('deletes writes queued before clear, and persists writes queued after it', async () => {
    const { adapter, store } = setup();
    adapter.seedFolder(DIR);
    const hold = adapter.hold('write');
    const writeA = store.write(ID_A, '{"a":1}');
    await hold.reached;
    const writeB = store.write(ID_B, '{"b":1}');
    const cleared = store.clear(IDENTITY);
    hold.release();
    await Promise.all([writeA, writeB]);
    await expect(cleared).resolves.toEqual({ failed: 0 });
    expect(await folderFiles(adapter)).toEqual([META]);
    await store.write(ID_C, '{"c":1}');
    expect(adapter.peekFile(manifestPath(ID_C))).toBe('{"c":1}');
  });

  it('rejects only the failing ensureIdentity caller and runs the work queued around it', async () => {
    const onUnhandled = vi.fn();
    process.on('unhandledRejection', onUnhandled);
    try {
      const { adapter, store } = setup();
      adapter.seedFile(META, stamp({ vaultPrefix: 'other', vaultId: null }));
      adapter.injectFault('list', { code: 'EACCES' });
      const log = mutationLog(adapter);
      const before = store.write(ID_A, '{"a":1}');
      const failing = store.ensureIdentity(IDENTITY);
      const after = store.write(ID_B, '{"b":1}');
      const cleared = store.clear(IDENTITY);

      await expect(before).resolves.toBeUndefined();
      await expect(failing).rejects.toMatchObject({ code: 'EACCES' });
      await expect(after).resolves.toBeUndefined();
      await expect(cleared).resolves.toEqual({ failed: 0 });

      expect(log.slice(0, 2)).toEqual([`write ${manifestPath(ID_A)}`, `write ${manifestPath(ID_B)}`]);
      expect(log.slice(-2)).toEqual([`remove ${META}`, `write ${META}`]);
      expect(await folderFiles(adapter)).toEqual([META]);
      expect(adapter.peekFile(META)).toBe(stamp(IDENTITY));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onUnhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('ManifestDiskStore — listing and removal', () => {
  it('lists only <snapshot-id>.json basenames', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp(IDENTITY));
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.seedFile(manifestPath(ID_B), '{}');
    for (const name of ['.DS_Store', 'notes.txt', 'foo.json', `${ID_A}.json.tmp`, `${ID_A}.JSON`]) {
      adapter.seedFile(`${DIR}/${name}`, 'x');
    }
    adapter.seedFolder(manifestPath(ID_C));
    expect((await store.listIds()).sort()).toEqual([ID_A, ID_B]);
  });

  it('returns [] for a missing folder', async () => {
    const { store } = setup();
    await expect(store.listIds()).resolves.toEqual([]);
  });

  it('rejects on any other list error', async () => {
    const { adapter, store } = setup();
    adapter.seedFolder(DIR);
    adapter.injectFault('list', { code: 'EACCES' });
    await expect(store.listIds()).rejects.toMatchObject({ code: 'EACCES' });
  });

  it('removes a file', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    await store.remove(ID_A);
    expect(adapter.peekFile(manifestPath(ID_A))).toBeUndefined();
  });

  it('treats removing a missing file as success, without logging', async () => {
    const { adapter, logger, store } = setup();
    adapter.seedFolder(DIR);
    await expect(store.remove(ID_A)).resolves.toBeUndefined();
    expect(logger.calls).toEqual([]);
  });

  it('logs other removal errors by code and does not throw', async () => {
    const { adapter, logger, store } = setup();
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.injectFault('remove', { code: 'EACCES' });
    await expect(store.remove(ID_A)).resolves.toBeUndefined();
    expect(logged(logger, 'manifest_cache_remove_failed')).toEqual([{ id: ID_A, code: 'EACCES' }]);
  });
});

describe('ManifestDiskStore — clear', () => {
  it('removes manifests and foreign files first, meta.json last, then stamps', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp({ vaultPrefix: 'old', vaultId: null }));
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.seedFile(`${DIR}/.DS_Store`, 'x');
    adapter.seedFile(manifestPath(ID_B), '{}');
    const log = mutationLog(adapter);
    await expect(store.clear(IDENTITY)).resolves.toEqual({ failed: 0 });
    expect(log.slice(-2)).toEqual([`remove ${META}`, `write ${META}`]);
    expect(log).toHaveLength(5);
    expect(await folderFiles(adapter)).toEqual([META]);
    expect(adapter.peekFile(META)).toBe(stamp(IDENTITY));
  });

  it('creates the folder and stamp when the folder is missing', async () => {
    const { adapter, store } = setup();
    await expect(store.clear(IDENTITY)).resolves.toEqual({ failed: 0 });
    expect(adapter.peekFile(META)).toBe(stamp(IDENTITY));
  });

  it('reports how many removals failed and still leaves a stamped folder', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp(IDENTITY));
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.seedFile(manifestPath(ID_B), '{}');
    adapter.seedFile(manifestPath(ID_C), '{}');
    adapter.injectFault('remove', { code: 'EACCES', path: manifestPath(ID_A) });
    adapter.injectFault('remove', { code: 'EPERM', path: manifestPath(ID_C) });
    await expect(store.clear(IDENTITY)).resolves.toEqual({ failed: 2 });
    expect(await folderFiles(adapter)).toEqual([manifestPath(ID_A), manifestPath(ID_C), META].sort());
    expect(adapter.peekFile(META)).toBe(stamp(IDENTITY));
  });

  it('counts a failed listing or stamp as a failure instead of throwing', async () => {
    const { adapter, store } = setup();
    adapter.seedFolder(DIR);
    adapter.injectFault('list', { code: 'EIO' });
    adapter.injectFault('write', { code: 'ENOSPC', path: META });
    await expect(store.clear(IDENTITY)).resolves.toEqual({ failed: 2 });
  });
});

describe('ManifestDiskStore — stats', () => {
  it('sums count and UTF-8 bytes of manifest files only', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(META, stamp(IDENTITY));
    adapter.seedFile(`${DIR}/.DS_Store`, 'xxxxxxxx');
    adapter.seedFile(manifestPath(ID_A), 'abc');
    adapter.seedFile(manifestPath(ID_B), 'ü');
    await expect(store.stats()).resolves.toEqual({ count: 2, bytes: 5 });
  });

  it('skips a file whose stat throws', async () => {
    const { adapter, store } = setup();
    adapter.seedFile(manifestPath(ID_A), 'abc');
    adapter.seedFile(manifestPath(ID_B), 'ü');
    adapter.injectFault('stat', { code: 'EIO', path: manifestPath(ID_B) });
    await expect(store.stats()).resolves.toEqual({ count: 1, bytes: 3 });
  });

  it('returns zeros for a missing folder', async () => {
    const { store } = setup();
    await expect(store.stats()).resolves.toEqual({ count: 0, bytes: 0 });
  });
});

describe('ManifestDiskStore — privacy', () => {
  const SENTINEL_BASE = '/SECRET/vault/Notes/diary.md';

  function collectStrings(value: unknown, out: string[], seen = new Set<unknown>()): string[] {
    if (typeof value === 'string') out.push(value);
    if (typeof value !== 'object' || value === null || seen.has(value)) return out;
    seen.add(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      collectStrings((value as Record<string, unknown>)[key], out, seen);
    }
    return out;
  }

  it('never passes error messages or paths to the logger', async () => {
    const { adapter, logger, store } = setup(SENTINEL_BASE);
    adapter.seedFile(META, stamp({ vaultPrefix: 'old', vaultId: null }));
    adapter.seedFile(manifestPath(ID_A), '{}');
    adapter.seedFile(manifestPath(ID_B), '{}');
    for (const op of ['read', 'write', 'remove', 'stat'] as const) {
      adapter.injectFault(op, { code: 'EACCES', once: false });
    }
    await store.read(ID_A);
    await store.write(ID_C, '{}');
    await store.remove(ID_A);
    await store.clear(IDENTITY);
    await store.stats();
    await store.ensureIdentity(IDENTITY).catch(() => undefined);
    adapter.injectFault('list', { code: 'EIO', once: false });
    await store.listIds().catch(() => undefined);
    await store.clear(IDENTITY);

    expect(logger.calls.length).toBeGreaterThan(0);
    const strings = collectStrings(logger.calls, []);
    expect(strings.some((s) => s.includes('SECRET') || s.includes('diary'))).toBe(false);
    for (const call of logger.calls) {
      for (const [key, value] of Object.entries(call.payload ?? {})) {
        expect(['id', 'code', 'failed']).toContain(key);
        expect(value).not.toBeInstanceOf(Error);
      }
    }
  });
});
