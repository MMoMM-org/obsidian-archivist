// Contract tests for the shared fake DataAdapter (spec 003, T1.1).
// ManifestDiskStore and its callers are tested against this fake, so the fake
// itself must pin the Obsidian DataAdapter semantics the store relies on:
// list shape, no implicit mkdir on write, null stat for missing paths,
// non-recursive rmdir refusal, and Node-style errors carrying absolute paths.

import { describe, expect, it } from 'vitest';
import type { DataAdapter } from 'obsidian';
import { FakeDataAdapter, type FakeFsError } from './fake-data-adapter';

const BASE = '/fake/vault';
const DIR = '.obsidian/plugins/obsidian-archivist/manifest-cache';

type StoreAdapter = Pick<
  DataAdapter,
  'read' | 'write' | 'remove' | 'list' | 'stat' | 'mkdir' | 'rmdir' | 'exists'
>;

function makeAdapter(): FakeDataAdapter {
  return new FakeDataAdapter({ basePath: BASE, now: () => 1_000 });
}

async function caught(promise: Promise<unknown>): Promise<FakeFsError> {
  try {
    await promise;
  } catch (err) {
    return err as FakeFsError;
  }
  throw new Error('expected the promise to reject');
}

describe('FakeDataAdapter — type surface', () => {
  it('is assignable to the DataAdapter subset ManifestDiskStore uses', () => {
    const adapter: StoreAdapter = makeAdapter();
    expect(typeof adapter.list).toBe('function');
  });
});

describe('FakeDataAdapter — list', () => {
  it('returns full vault-relative paths of direct children, foreign files included', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');
    adapter.seedFile(`${DIR}/.DS_Store`, 'x');
    adapter.seedFile(`${DIR}/nested/deep.json`, '{}');

    const listed = await adapter.list(DIR);

    expect([...listed.files].sort()).toEqual([`${DIR}/.DS_Store`, `${DIR}/a.json`]);
    expect(listed.folders).toEqual([`${DIR}/nested`]);
  });

  it('returns empty arrays for an empty folder', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    expect(await adapter.list(DIR)).toEqual({ files: [], folders: [] });
  });

  it('throws ENOENT with the absolute path for a missing folder', async () => {
    const err = await caught(makeAdapter().list(DIR));

    expect(err.code).toBe('ENOENT');
    expect(err.path).toBe(`${BASE}/${DIR}`);
    expect(err.message).toContain(`${BASE}/${DIR}`);
  });

  it('throws ENOTDIR when the path is a file', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');

    expect((await caught(adapter.list(`${DIR}/a.json`))).code).toBe('ENOTDIR');
  });
});

describe('FakeDataAdapter — write and read', () => {
  it('round-trips content and overwrites an existing file', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    await adapter.write(`${DIR}/a.json`, 'one');
    await adapter.write(`${DIR}/a.json`, 'two');

    expect(await adapter.read(`${DIR}/a.json`)).toBe('two');
  });

  it('throws ENOENT when the parent folder is missing and creates nothing', async () => {
    const adapter = makeAdapter();

    const err = await caught(adapter.write(`${DIR}/a.json`, '{}'));

    expect(err.code).toBe('ENOENT');
    expect(err.path).toBe(`${BASE}/${DIR}/a.json`);
    expect(await adapter.exists(DIR)).toBe(false);
  });

  it('throws EISDIR when writing onto a folder', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    expect((await caught(adapter.write(DIR, 'x'))).code).toBe('EISDIR');
  });

  it('throws ENOENT when reading a missing file', async () => {
    const err = await caught(makeAdapter().read(`${DIR}/a.json`));

    expect(err.code).toBe('ENOENT');
    expect(err.message).toContain(`${BASE}/${DIR}/a.json`);
  });

  it('throws EISDIR when reading a folder', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    expect((await caught(adapter.read(DIR))).code).toBe('EISDIR');
  });
});

describe('FakeDataAdapter — remove', () => {
  it('deletes an existing file', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');

    await adapter.remove(`${DIR}/a.json`);

    expect(await adapter.exists(`${DIR}/a.json`)).toBe(false);
    expect(await adapter.exists(DIR)).toBe(true);
  });

  it('throws ENOENT for a missing file', async () => {
    expect((await caught(makeAdapter().remove(`${DIR}/a.json`))).code).toBe('ENOENT');
  });

  it('refuses to remove a folder', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    expect((await caught(adapter.remove(DIR))).code).toBe('EISDIR');
    expect(await adapter.exists(DIR)).toBe(true);
  });
});

describe('FakeDataAdapter — stat and exists', () => {
  it('returns null for a missing path', async () => {
    expect(await makeAdapter().stat(`${DIR}/a.json`)).toBeNull();
  });

  it('returns type folder for a folder', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    expect(await adapter.stat(DIR)).toMatchObject({ type: 'folder' });
  });

  it('returns type, byte size and times for a file', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, 'äb');

    expect(await adapter.stat(`${DIR}/a.json`)).toEqual({
      type: 'file',
      size: 3,
      ctime: 1_000,
      mtime: 1_000,
    });
  });

  it('exists is true for files and folders, false for missing paths', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');

    expect(await adapter.exists(`${DIR}/a.json`)).toBe(true);
    expect(await adapter.exists(DIR)).toBe(true);
    expect(await adapter.exists(`${DIR}/b.json`)).toBe(false);
  });
});

describe('FakeDataAdapter — mkdir and rmdir', () => {
  it('mkdir creates missing ancestors and tolerates an existing folder', async () => {
    const adapter = makeAdapter();

    await adapter.mkdir(DIR);
    await adapter.mkdir(DIR);

    expect(await adapter.stat(DIR)).toMatchObject({ type: 'folder' });
    expect(await adapter.stat('.obsidian/plugins')).toMatchObject({ type: 'folder' });
  });

  it('mkdir throws EEXIST when a file occupies the path', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(DIR, 'x');

    expect((await caught(adapter.mkdir(DIR))).code).toBe('EEXIST');
  });

  it('rmdir(p, false) removes an empty folder', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);

    await adapter.rmdir(DIR, false);

    expect(await adapter.exists(DIR)).toBe(false);
  });

  it('rmdir(p, false) throws ERR_FS_EISDIR (SystemError) on a non-empty folder and keeps its content', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');

    const err = await caught(adapter.rmdir(DIR, false));

    expect(err.code).toBe('ERR_FS_EISDIR');
    expect(err.name).toBe('SystemError');
    expect(err.path).toBe(`${BASE}/${DIR}`);
    expect(await adapter.read(`${DIR}/a.json`)).toBe('{}');
  });

  it('rmdir(p, true) removes the folder and everything below it', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');
    adapter.seedFile(`${DIR}/nested/b.json`, '{}');
    adapter.seedFile('.obsidian/plugins/obsidian-archivist/data.json', '{}');

    await adapter.rmdir(DIR, true);

    expect(await adapter.exists(DIR)).toBe(false);
    expect(await adapter.exists(`${DIR}/nested/b.json`)).toBe(false);
    expect(await adapter.exists('.obsidian/plugins/obsidian-archivist/data.json')).toBe(true);
  });

  it('rmdir throws ENOENT for a missing folder and ENOTDIR for a file', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');

    expect((await caught(adapter.rmdir(`${DIR}/x`, true))).code).toBe('ENOENT');
    expect((await caught(adapter.rmdir(`${DIR}/a.json`, true))).code).toBe('ENOTDIR');
  });
});

describe('FakeDataAdapter — hold hook', () => {
  it.each(['read', 'write', 'list', 'remove'] as const)(
    'holds %s until released, without applying its effect early',
    async (op) => {
      const adapter = makeAdapter();
      adapter.seedFile(`${DIR}/a.json`, 'old');
      const hold = adapter.hold(op);
      let settled = false;

      const pending = runOp(adapter, op).then(() => {
        settled = true;
      });
      expect(await hold.reached).toBe(op === 'list' ? DIR : `${DIR}/a.json`);
      await Promise.resolve();

      expect(settled).toBe(false);
      expect(adapter.peekFile(`${DIR}/a.json`)).toBe('old');
      hold.release();
      await pending;
      expect(settled).toBe(true);
    },
  );

  it('affects only the held operation', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, 'old');
    const hold = adapter.hold('write');

    expect(await adapter.read(`${DIR}/a.json`)).toBe('old');
    hold.release();
  });

  it('releases every call blocked on the hold and lets later calls pass', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);
    const hold = adapter.hold('write');

    const first = adapter.write(`${DIR}/a.json`, 'a');
    const second = adapter.write(`${DIR}/b.json`, 'b');
    await hold.reached;
    hold.release();
    await Promise.all([first, second]);
    await adapter.write(`${DIR}/c.json`, 'c');

    expect((await adapter.list(DIR)).files).toHaveLength(3);
  });
});

describe('FakeDataAdapter — fault injection', () => {
  it('ENOSPC on write leaves a truncated file behind', async () => {
    const adapter = makeAdapter();
    adapter.seedFolder(DIR);
    adapter.injectFault('write', { code: 'ENOSPC', truncateTo: 4 });

    const err = await caught(adapter.write(`${DIR}/a.json`, '{"id":"x"}'));

    expect(err.code).toBe('ENOSPC');
    expect(err.message).toContain(`${BASE}/${DIR}/a.json`);
    expect(adapter.peekFile(`${DIR}/a.json`)).toBe('{"id');
  });

  it('EACCES carries the absolute path in message and path', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');
    adapter.injectFault('read', { code: 'EACCES' });

    const err = await caught(adapter.read(`${DIR}/a.json`));

    expect(err.code).toBe('EACCES');
    expect(err.path).toBe(`${BASE}/${DIR}/a.json`);
    expect(err.message).toContain(`${BASE}/${DIR}/a.json`);
  });

  it('fires once by default, then the operation succeeds again', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, '{}');
    adapter.injectFault('remove', { code: 'EPERM' });

    expect((await caught(adapter.remove(`${DIR}/a.json`))).code).toBe('EPERM');
    await adapter.remove(`${DIR}/a.json`);

    expect(await adapter.exists(`${DIR}/a.json`)).toBe(false);
  });

  it('matches only the given path and can persist across calls', async () => {
    const adapter = makeAdapter();
    adapter.seedFile(`${DIR}/a.json`, 'a');
    adapter.seedFile(`${DIR}/b.json`, 'b');
    adapter.injectFault('read', { code: 'EACCES', path: `${DIR}/b.json`, once: false });

    expect(await adapter.read(`${DIR}/a.json`)).toBe('a');
    expect((await caught(adapter.read(`${DIR}/b.json`))).code).toBe('EACCES');
    expect((await caught(adapter.read(`${DIR}/b.json`))).code).toBe('EACCES');
  });
});

function runOp(
  adapter: FakeDataAdapter,
  op: 'read' | 'write' | 'list' | 'remove',
): Promise<unknown> {
  const file = `${DIR}/a.json`;
  if (op === 'read') return adapter.read(file);
  if (op === 'write') return adapter.write(file, 'new');
  if (op === 'list') return adapter.list(DIR);
  return adapter.remove(file);
}
