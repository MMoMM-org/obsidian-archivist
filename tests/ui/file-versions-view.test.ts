// FileVersionsView — per-file 3-column ItemView for version browsing.
//
// Coverage:
//   - setState(path) streams the versions through the real HistoryLoader and
//     appends rows as batches arrive (spec 003 T3.2): rows never rebuild,
//     selection / focus / scroll stay, arrow keys reach appended rows.
//   - The progress line, aria-busy, and the empty / partial / error states.
//   - Abort on path switch or close: late events change nothing.
//   - Stale-async bailout: a newer selection, a note switch or a close
//     makes the in-flight preview bail, even for the same snapshot id.
//   - A note switch drops the old preview and its Restore buttons.
//   - Restore-in-place button instantiates ConfirmRestoreModal with the
//     correct path / timestamp / size / missingDirs payload.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/ui/ConfirmRestoreModal', () => ({
  ConfirmRestoreModal: class {
    static _last: { opts: Record<string, unknown> } | null = null;
    private opts: Record<string, unknown>;
    constructor(_app: unknown, opts: Record<string, unknown>) {
      this.opts = opts;
      (this.constructor as unknown as { _last: unknown })._last = { opts };
    }
    open(): void {}
  },
}));

vi.mock('../../src/ui/PreviewPane', () => ({
  renderPreview: vi.fn().mockResolvedValue(undefined),
  maybeShowPreviewAdvisory: vi.fn(),
}));

import {
  FileVersionsView,
  fvTierLabel,
  type FileVersionsViewDeps,
} from '../../src/ui/FileVersionsView';
import { App, WorkspaceLeaf } from '../fixtures/obsidian-mock';
import type { MockEl } from '../fixtures/obsidian-mock';
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import type { RenameEntry, SnapshotManifest } from '../../src/model/Manifest';
import type { Logger } from '../../src/infra/Logger';
import type { ManifestSource } from '../../src/services/ManifestCache';
import { HistoryLoader, type HistorySource } from '../../src/services/HistoryLoader';
import type { RowSelection } from '../../src/ui/rowSelection';
import { ChainError } from '../../src/model/Errors';
import { formatBytes } from '../../src/ui/FileHistoryModal';
import { S } from '../../src/ui/strings';
import { formatSnapshotTimestamp } from '../../src/ui/format';
import * as ModalMock from '../../src/ui/ConfirmRestoreModal';
import * as PreviewPaneMock from '../../src/ui/PreviewPane';

const PATH = 'notes/a.md';
const T1 = '2026-04-26T10:00:00Z';
const T2 = '2026-04-25T10:00:00Z';
const T3 = '2026-04-24T10:00:00Z';
const T4 = '2026-04-23T10:00:00Z';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeSnapshot(id: string, created: string): SnapshotIndexEntry {
  return {
    id,
    type: 'inc',
    parent_id: null,
    device_id: 'd0',
    blob_hashes: [],
    created_at: created,
  };
}

function makeManifest(
  id: string,
  created: string,
  opts: { files?: SnapshotManifest['files']; renames?: RenameEntry[] } = {},
): SnapshotManifest {
  return {
    schema_version: '1.0',
    id,
    type: 'full',
    parent_id: null,
    device_id: 'd0',
    created_at: created,
    vault_name: 'v',
    vault_prefix: 'vp',
    files: opts.files ?? { [PATH]: { hash: 'h', size: 100, mtime: 1 } },
    deleted: [],
    renames: opts.renames ?? [],
    exclusions_applied: null,
  };
}

/** The manifest the index entry describes, holding PATH. */
function manifestOf(snapshot: SnapshotIndexEntry): SnapshotManifest {
  return makeManifest(snapshot.id, snapshot.created_at);
}

function findByClass(el: MockEl, cls: string): MockEl | undefined {
  if (el.className.includes(cls)) return el;
  for (const child of el.children) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return undefined;
}

function findAllByClass(el: MockEl, cls: string): MockEl[] {
  const acc: MockEl[] = [];
  if (el.className.includes(cls)) acc.push(el);
  for (const child of el.children) acc.push(...findAllByClass(child, cls));
  return acc;
}

const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function loaderOver(source: HistorySource): HistoryLoader {
  return new HistoryLoader({ source, logger: silentLogger, now: () => 0, yieldToHost: () => Promise.resolve() });
}

/**
 * A HistoryLoader whose source answers at once. Each manifest defaults to
 * the one its index entry describes; `loadManifest` overrides that per id.
 */
function history(
  snapshots: SnapshotIndexEntry[] | (() => Promise<SnapshotIndexEntry[]>),
  loadManifest?: (id: string) => Promise<SnapshotManifest>,
): HistoryLoader {
  const listSnapshotsNewestFirst =
    typeof snapshots === 'function' ? snapshots : (): Promise<SnapshotIndexEntry[]> => Promise.resolve(snapshots);
  return loaderOver({
    listSnapshotsNewestFirst,
    async loadManifestWithSource(id, entry) {
      const manifest = loadManifest ? await loadManifest(id) : manifestOf(entry ?? makeSnapshot(id, T1));
      return { manifest, source: 'disk' };
    },
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (err: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** HistorySource whose index and manifests resolve only when the test says so. */
class DeferredSource implements HistorySource {
  readonly indexLoads: Array<Deferred<SnapshotIndexEntry[]>> = [];
  private readonly manifests = new Map<string, Deferred<SnapshotManifest>>();
  loadCalls = 0;

  listSnapshotsNewestFirst(): Promise<SnapshotIndexEntry[]> {
    const d = deferred<SnapshotIndexEntry[]>();
    this.indexLoads.push(d);
    return d.promise;
  }

  loadManifestWithSource(id: string): Promise<{ manifest: SnapshotManifest; source: ManifestSource }> {
    this.loadCalls++;
    return this.manifest(id).promise.then((manifest) => ({ manifest, source: 'dropbox' }));
  }

  manifest(id: string): Deferred<SnapshotManifest> {
    let d = this.manifests.get(id);
    if (!d) {
      d = deferred<SnapshotManifest>();
      this.manifests.set(id, d);
    }
    return d;
  }

  /** Resolve each snapshot's manifest with the one its entry describes. */
  deliver(...snapshots: SnapshotIndexEntry[]): void {
    for (const s of snapshots) this.manifest(s.id).resolve(manifestOf(s));
  }
}

/** Let every queued microtask (and chained continuation) run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function makeDeps(overrides?: Partial<FileVersionsViewDeps>): FileVersionsViewDeps {
  return {
    restoreService: {
      fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
    },
    historyLoader: history([]),
    restoreOperations: {
      restoreInPlace: vi.fn().mockResolvedValue({}),
      restoreAsCopy: vi.fn().mockResolvedValue({}),
    },
    noticeCenter: {
      showPersistent: vi.fn(),
    },
    vaultHasPath: vi.fn().mockReturnValue(true),
    notify: vi.fn(),
    app: new App(),
    ...overrides,
  };
}

interface Harness {
  view: FileVersionsView;
  contentEl: MockEl;
  list: MockEl;
  status: MockEl;
  rowSelection: RowSelection;
  rows(): MockEl[];
}

/** Open the view on `path` without waiting for the load, then drain microtasks. */
async function openView(deps: FileVersionsViewDeps, path = PATH): Promise<Harness> {
  const view = new FileVersionsView(new WorkspaceLeaf(), deps);
  await view.onOpen();
  void view.setState({ path }, undefined);
  await flush();
  const internal = view as unknown as { contentEl: MockEl; rowSelection: RowSelection };
  const list = findByClass(internal.contentEl, 'archivist-fv-snapshots-list');
  const status = findByClass(internal.contentEl, 'archivist-fv-progress');
  if (!list || !status) throw new Error('view shell not rendered');
  return {
    view,
    contentEl: internal.contentEl,
    list,
    status,
    rowSelection: internal.rowSelection,
    rows: () => findAllByClass(list, 'archivist-fv-snapshot-row'),
  };
}

function textOf(el: MockEl): string {
  return el.children.map((c) => c.textContent).join(' ');
}

function key(row: MockEl, k: string, preventDefault: () => void = () => {}): void {
  row.dispatchEvent({ type: 'keydown', key: k, preventDefault });
}

function click(el: MockEl): void {
  el.dispatchEvent({ type: 'click', key: '', preventDefault: () => {} });
}

/** Stand-in for Obsidian's `activeDocument`; tests point activeElement where focus is. */
const fakeDocument: { activeElement: unknown } = { activeElement: null };

beforeEach(() => {
  fakeDocument.activeElement = null;
  vi.stubGlobal('activeDocument', fakeDocument);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('fvTierLabel', () => {
  it('maps daily / monthly / never_prune', () => {
    expect(fvTierLabel('daily')).toContain('daily');
    expect(fvTierLabel('monthly')).toContain('monthly');
    expect(fvTierLabel('never_prune')).toContain('never-prune');
  });
  it('returns null for null / undefined', () => {
    expect(fvTierLabel(null)).toBeNull();
    expect(fvTierLabel(undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// onOpen + setState — happy path
// ---------------------------------------------------------------------------

describe('FileVersionsView render flow', () => {
  it('renders shell on onOpen and loads versions when path is set', async () => {
    const h = await openView(makeDeps({ historyLoader: history([makeSnapshot('m1', T1)]) }));

    expect(findByClass(h.contentEl, 'archivist-fv-file')).toBeDefined();
    expect(findByClass(h.contentEl, 'archivist-fv-preview')).toBeDefined();
    expect(h.rows()).toHaveLength(1);
  });

  it('renders the tier tag that tiersFor reports for the version snapshot (#99)', async () => {
    const h = await openView(makeDeps({
      historyLoader: history([makeSnapshot('m1', T1)]),
      tiersFor: () => new Map([['m1', 'monthly' as const]]),
    }));

    const tag = findByClass(h.contentEl, 'archivist-fv-snapshot-tier');
    expect(tag?.textContent).toBe(fvTierLabel('monthly'));
  });

  it('labels a version row with timestamp, size, tier and renamed-from note (#135)', async () => {
    // m1 renamed notes/old.md → PATH; the older m2 holds the note under its old name.
    const m1 = makeManifest('m1', T1, { renames: [{ from: 'notes/old.md', to: PATH }] });
    const m2 = makeManifest('m2', T2, { files: { 'notes/old.md': { hash: 'h', size: 100, mtime: 1 } } });
    const h = await openView(makeDeps({
      historyLoader: history(
        [makeSnapshot('m1', T1), makeSnapshot('m2', T2)],
        (id) => Promise.resolve(id === 'm1' ? m1 : m2),
      ),
      tiersFor: () => new Map([['m2', 'monthly' as const]]),
    }));

    expect(h.rows()[1].attrs['aria-label']).toBe([
      formatSnapshotTimestamp(new Date(T2)),
      formatBytes(100),
      fvTierLabel('monthly'),
      S.FILE_HISTORY_RENAMED_FROM('notes/old.md', T1.slice(0, 10)),
    ].join(', '));
  });

  it('labels a plain version row with timestamp and size only (#135)', async () => {
    const h = await openView(makeDeps({ historyLoader: history([makeSnapshot('m1', T1)]) }));

    expect(h.rows()[0].attrs['aria-label']).toBe(
      `${formatSnapshotTimestamp(new Date(T1))}, ${formatBytes(100)}`,
    );
  });

  it('renders no tier tag when tiersFor is not wired', async () => {
    const h = await openView(makeDeps({ historyLoader: history([makeSnapshot('m1', T1)]) }));

    expect(findByClass(h.contentEl, 'archivist-fv-snapshot-tier')).toBeUndefined();
  });

  it('skips a manifest that fails to load and renders surviving versions with a partial note', async () => {
    const ok = makeSnapshot('m-ok', T1);
    const h = await openView(makeDeps({
      historyLoader: history(
        [ok, makeSnapshot('m-bad', T2)],
        (id) => (id === 'm-bad' ? Promise.reject(new Error('chain busted')) : Promise.resolve(manifestOf(ok))),
      ),
    }));

    expect(h.rows()).toHaveLength(1);
    expect(textOf(h.status)).toBe(S.FILE_VERSIONS_PARTIAL(1));
  });

  it('renders empty placeholder when no snapshot holds the file', async () => {
    const h = await openView(makeDeps({
      historyLoader: history([makeSnapshot('m1', T1)], () => Promise.resolve(makeManifest('m1', T1, { files: {} }))),
    }));

    const placeholder = h.list.children.find((c) => c.tagName === 'p');
    expect(placeholder?.textContent).toContain('No backed-up versions');
    expect(textOf(h.status)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Progressive load (spec 003 T3.2)
// ---------------------------------------------------------------------------

describe('FileVersionsView progressive load', () => {
  const snaps = [makeSnapshot('m1', T1), makeSnapshot('m2', T2), makeSnapshot('m3', T3), makeSnapshot('m4', T4)];

  /** Open on a DeferredSource and deliver m1+m2 as the first batch. */
  async function firstBatch(deps: Partial<FileVersionsViewDeps> = {}): Promise<{ h: Harness; source: DeferredSource }> {
    const source = new DeferredSource();
    const h = await openView(makeDeps({ historyLoader: loaderOver(source), ...deps }));
    source.indexLoads[0].resolve(snaps);
    await flush();
    source.deliver(snaps[0], snaps[1]);
    await flush();
    return { h, source };
  }

  describe('append only', () => {
    it('grows the rows and keeps the earlier row elements', async () => {
      const { h, source } = await firstBatch();
      const before = h.rows();
      expect(before).toHaveLength(2);

      source.deliver(snaps[2], snaps[3]);
      await flush();

      const after = h.rows();
      expect(after).toHaveLength(4);
      before.forEach((row, i) => expect(after[i]).toBe(row));
    });

    it('never empties the list or clears the tracked rows after the first batch', async () => {
      const { h, source } = await firstBatch();
      const empty = vi.spyOn(h.list, 'empty');
      const clearRows = vi.spyOn(h.rowSelection, 'clearRows');

      source.deliver(snaps[2], snaps[3]);
      await flush();

      expect(empty).not.toHaveBeenCalled();
      expect(clearRows).not.toHaveBeenCalled();
    });

    it('keeps the user selection and never writes scrollTop', async () => {
      const { h, source } = await firstBatch();
      click(h.rows()[1]);
      await flush();

      source.deliver(snaps[2], snaps[3]);
      await flush();

      expect(h.rows().map((r) => r.attrs['aria-selected'])).toEqual(['false', 'true', 'false', 'false']);
      expect(h.rowSelection.selected).toBe('m2');
      expect(h.list._scrollTopWrites).toEqual([]);
    });
  });

  describe('auto-select', () => {
    it('selects the first version once and never moves on later batches', async () => {
      const fetchContent = vi.fn().mockResolvedValue(new Uint8Array());
      const { h, source } = await firstBatch({ restoreService: { fetchContent } });
      expect(h.rowSelection.selected).toBe('m1');

      source.deliver(snaps[2], snaps[3]);
      await flush();

      expect(h.rowSelection.selected).toBe('m1');
      expect(fetchContent).toHaveBeenCalledTimes(1);
      expect(fetchContent).toHaveBeenCalledWith('m1', PATH);
    });

    it('does not focus a row when the list did not have focus', async () => {
      const { h, source } = await firstBatch();
      source.deliver(snaps[2], snaps[3]);
      await flush();

      expect(h.rows().some((r) => r._focusCalled)).toBe(false);
    });

    it('focuses the auto-selected row when the list already had focus', async () => {
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      fakeDocument.activeElement = h.list;
      source.indexLoads[0].resolve(snaps);
      await flush();
      source.deliver(...snaps);
      await flush();

      expect(h.rows().map((r) => r._focusCalled)).toEqual([true, false, false, false]);
    });
  });

  describe('arrow keys', () => {
    it('moves from the last batch-1 row to the first appended row and back', async () => {
      const { h, source } = await firstBatch();
      const [, lastOfFirst] = h.rows();

      source.deliver(snaps[2], snaps[3]);
      await flush();
      const firstAppended = h.rows()[2];

      key(lastOfFirst, 'ArrowDown');
      expect(firstAppended._focusCalled).toBe(true);
      expect(h.rowSelection.selected).toBe('m3');

      key(firstAppended, 'ArrowUp');
      expect(lastOfFirst._focusCalled).toBe(true);
      expect(h.rowSelection.selected).toBe('m2');
    });
  });

  it('labels a renamed version that arrives in a later batch', async () => {
    // m2 (batch 1) renamed old.md → PATH, so m3 (batch 2) holds the note under its old name.
    const source = new DeferredSource();
    const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
    source.indexLoads[0].resolve(snaps.slice(0, 3));
    await flush();
    source.deliver(snaps[0]);
    source.manifest('m2').resolve(makeManifest('m2', T2, { renames: [{ from: 'notes/old.md', to: PATH }] }));
    await flush();
    expect(h.rows()).toHaveLength(2);

    source.manifest('m3').resolve(
      makeManifest('m3', T3, { files: { 'notes/old.md': { hash: 'h', size: 100, mtime: 1 } } }),
    );
    await flush();

    const note = findByClass(h.rows()[2], 'archivist-fv-snapshot-renamed');
    expect(note?.textContent).toBe(S.FILE_HISTORY_RENAMED_FROM('notes/old.md', T2.slice(0, 10)));
  });

  describe('progress line', () => {
    it('is a polite status outside the listbox, and the list is busy while loading', async () => {
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));

      expect(h.status.attrs.role).toBe('status');
      expect(h.status.attrs['aria-live']).toBe('polite');
      expect(h.list.contains(h.status)).toBe(false);
      expect(h.list.attrs['aria-busy']).toBe('true');
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_LOADING);

      source.indexLoads[0].resolve(snaps);
      await flush();
      source.deliver(...snaps);
      await flush();

      expect(h.list.attrs['aria-busy']).toBe('false');
    });

    it('writes the first count at once, then at most once per second', async () => {
      vi.useFakeTimers();
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      source.indexLoads[0].resolve(snaps);
      await flush();

      source.deliver(snaps[0]);
      await flush();
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_PROGRESS(1, 4));

      source.deliver(snaps[1]);
      await flush();
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_PROGRESS(1, 4));

      vi.advanceTimersByTime(1000);
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_PROGRESS(2, 4));
      await h.view.onClose();
    });

    it('is removed on completion and the trailing timer is cleared', async () => {
      vi.useFakeTimers();
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      source.indexLoads[0].resolve(snaps);
      await flush();
      source.deliver(snaps[0]);
      await flush();

      source.deliver(snaps[1], snaps[2], snaps[3]);
      await flush();

      expect(h.status.children).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops on close: the trailing timer is cleared and nothing writes to the detached line', async () => {
      vi.useFakeTimers();
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      source.indexLoads[0].resolve(snaps);
      await flush();
      source.deliver(snaps[0]);
      await flush();
      source.deliver(snaps[1]);
      await flush();

      await h.view.onClose();
      await flush();
      vi.advanceTimersByTime(5000);

      expect(vi.getTimerCount()).toBe(0);
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_PROGRESS(1, 4));
    });
  });

  describe('final states', () => {
    it('shows "No versions" only after the load finished with zero versions', async () => {
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      const empty = (): MockEl[] => h.list.children.filter((c) => c.textContent === S.FILE_VERSIONS_EMPTY);
      source.indexLoads[0].resolve([snaps[0], snaps[1]]);
      await flush();
      source.manifest('m1').resolve(makeManifest('m1', T1, { files: {} }));
      await flush();
      expect(empty()).toHaveLength(0);

      source.manifest('m2').resolve(makeManifest('m2', T2, { files: {} }));
      await flush();

      expect(empty()).toHaveLength(1);
    });

    it('shows the partial note next to the versions when manifests failed', async () => {
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      source.indexLoads[0].resolve(snaps);
      await flush();
      source.deliver(snaps[0], snaps[1]);
      source.manifest('m3').reject(new Error('boom'));
      source.manifest('m4').reject(new Error('boom'));
      await flush();

      expect(h.rows()).toHaveLength(2);
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_PARTIAL(2));
    });

    it('renders BROWSER_ERROR_CHAIN_BROKEN when the index load throws ChainError', async () => {
      const h = await openView(makeDeps({
        historyLoader: history(() => Promise.reject(new ChainError('CHAIN_BROKEN', 'broken', false))),
      }));

      const errEl = findByClass(h.list, 'archivist-error');
      expect(errEl?.textContent).toContain('chain has a missing ancestor');
      expect(h.list.attrs['aria-busy']).toBe('false');
      expect(textOf(h.status)).toBe('');
    });

    it('renders the error message when the index load fails otherwise', async () => {
      const h = await openView(makeDeps({
        historyLoader: history(() => Promise.reject(new Error('index unreachable'))),
      }));

      expect(findByClass(h.list, 'archivist-error')?.textContent).toBe('index unreachable');
    });
  });

  describe('abort', () => {
    it('a path switch aborts the old load and its late events change nothing', async () => {
      const source = new DeferredSource();
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      source.indexLoads[0].resolve([snaps[0]]);
      await flush();

      void h.view.setState({ path: 'notes/b.md' }, undefined);
      await flush();
      source.deliver(snaps[0]);
      await flush();
      expect(h.rows()).toHaveLength(0);
      expect(textOf(h.status)).toBe(S.FILE_VERSIONS_LOADING);

      source.indexLoads[1].resolve([snaps[0]]);
      await flush();

      expect(h.rows()).toHaveLength(0);
      expect(h.list.children.filter((c) => c.textContent === S.FILE_VERSIONS_EMPTY)).toHaveLength(1);
    });

    it('closing the view aborts the load: no new loads start and nothing renders', async () => {
      const source = new DeferredSource();
      const many = Array.from({ length: 10 }, (_, i) => makeSnapshot(`s${i}`, `2026-04-${10 + i}T10:00:00Z`));
      const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
      source.indexLoads[0].resolve(many);
      await flush();
      expect(source.loadCalls).toBe(8);

      await h.view.onClose();
      source.deliver(...many);
      await flush();

      expect(source.loadCalls).toBe(8);
      expect(h.contentEl.children).toHaveLength(0);
      expect(h.rows()).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------
// Restore-button → ConfirmRestoreModal
// ---------------------------------------------------------------------------

describe('FileVersionsView restore button', () => {
  it('clicking Restore-in-place opens ConfirmRestoreModal with correct payload', async () => {
    const h = await openView(makeDeps({ historyLoader: history([makeSnapshot('m1', T1)]) }));

    const previewCol = findByClass(h.contentEl, 'archivist-fv-preview')!;
    const actions = findByClass(previewCol, 'archivist-fv-preview-actions');
    expect(actions).toBeDefined();
    const buttons = actions!.children.filter((c) => c.tagName === 'button');
    expect(buttons.length).toBe(2);

    click(buttons[0]);

    const ModalCtor = ModalMock.ConfirmRestoreModal as unknown as { _last: { opts: { filePath: string; size: string } } | null };
    expect(ModalCtor._last).not.toBeNull();
    expect(ModalCtor._last!.opts.filePath).toBe(PATH);
    expect(ModalCtor._last!.opts.size).toMatch(/B|KB|MB/);
  });
});

// ---------------------------------------------------------------------------
// Stale-async bailout
// ---------------------------------------------------------------------------

describe('FileVersionsView stale-async bailout', () => {
  it('does not render preview after _closed flips true mid-fetch', async () => {
    const fetchGate = deferred<Uint8Array>();
    const h = await openView(makeDeps({
      historyLoader: history([makeSnapshot('m1', T1)]),
      restoreService: { fetchContent: vi.fn().mockReturnValue(fetchGate.promise) },
    }));

    // Close the view BEFORE the fetch resolves.
    await h.view.onClose();
    fetchGate.resolve(new Uint8Array());
    await flush();

    // contentEl was emptied in onClose; the resolved fetch must NOT have
    // re-populated the preview column.
    expect(h.contentEl.children.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Note switch — the old note's preview never reaches the new note's view
// ---------------------------------------------------------------------------

describe('FileVersionsView note switch', () => {
  const PATH_B = 'notes/b.md';
  const shared = makeSnapshot('m1', T1);
  /** One snapshot holding both notes: its id is the newest version of each. */
  const bothNotes = (): Promise<SnapshotManifest> => Promise.resolve(makeManifest('m1', T1, {
    files: { [PATH]: { hash: 'ha', size: 100, mtime: 1 }, [PATH_B]: { hash: 'hb', size: 200, mtime: 1 } },
  }));

  function previewOf(h: Harness): MockEl {
    return findByClass(h.contentEl, 'archivist-fv-preview')!;
  }

  function restoreLabels(h: Harness): string[] {
    return findAllByClass(previewOf(h), 'archivist-fv-preview-actions')
      .flatMap((actions) => actions.children.map((b) => String(b.attrs['aria-label'])));
  }

  /** Open PATH on a DeferredSource and let its one version load and render. */
  async function loadedOnA(): Promise<{ h: Harness; source: DeferredSource }> {
    const source = new DeferredSource();
    const h = await openView(makeDeps({ historyLoader: loaderOver(source) }));
    source.indexLoads[0].resolve([shared]);
    await flush();
    source.deliver(shared);
    await flush();
    expect(restoreLabels(h)).toHaveLength(2);
    return { h, source };
  }

  it('a late fetch for the same snapshot id on the old note renders nothing', async () => {
    const fetches: Array<{ path: string; gate: Deferred<Uint8Array> }> = [];
    const fetchContent = vi.fn((_id: string, path: string) => {
      const gate = deferred<Uint8Array>();
      fetches.push({ path, gate });
      return gate.promise;
    });
    const renderPreview = vi.mocked(PreviewPaneMock.renderPreview);
    renderPreview.mockClear();
    const h = await openView(makeDeps({ historyLoader: history([shared], bothNotes), restoreService: { fetchContent } }));
    expect(fetches.map((f) => f.path)).toEqual([PATH]);

    void h.view.setState({ path: PATH_B }, undefined);
    await flush();
    expect(fetches.map((f) => f.path)).toEqual([PATH, PATH_B]);
    fetches[1].gate.resolve(new Uint8Array([2]));
    await flush();
    fetches[0].gate.resolve(new Uint8Array([1]));
    await flush();

    expect(renderPreview.mock.calls.map((call) => call[3])).toEqual([PATH_B]);
    const labels = restoreLabels(h);
    expect(labels).toHaveLength(2);
    labels.forEach((label) => expect(label).toContain('b.md'));
    labels.forEach((label) => expect(label).not.toContain('a.md'));
  });

  it('a stale render finishing late does not unload the new note preview', async () => {
    const renderPreview = vi.mocked(PreviewPaneMock.renderPreview);
    const firstRender = deferred<undefined>();
    renderPreview.mockReturnValueOnce(firstRender.promise);
    const h = await openView(makeDeps({ historyLoader: history([shared], bothNotes) }));

    void h.view.setState({ path: PATH_B }, undefined);
    await flush();
    const active = (h.view as unknown as { _activeRenderChild: { _unloaded: boolean } | null })._activeRenderChild;
    firstRender.resolve(undefined);
    await flush();

    expect(active).not.toBeNull();
    expect(active?._unloaded).toBe(false);
  });

  it('a switch while the new index loads drops the old preview and its Restore buttons', async () => {
    const { h } = await loadedOnA();

    void h.view.setState({ path: PATH_B }, undefined);
    await flush();

    expect(findByClass(previewOf(h), 'archivist-fv-preview-actions')).toBeUndefined();
    expect(textOf(previewOf(h))).toContain(S.FILE_VERSIONS_NO_SELECTION);
  });

  it('an index error on the new note leaves no Restore buttons in the preview', async () => {
    const { h, source } = await loadedOnA();

    void h.view.setState({ path: PATH_B }, undefined);
    await flush();
    source.indexLoads[1].reject(new Error('index unreachable'));
    await flush();

    expect(findByClass(h.list, 'archivist-error')?.textContent).toBe('index unreachable');
    expect(findAllByClass(previewOf(h), 'archivist-fv-preview-actions')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// fetchContent rejection in _selectVersion
// ---------------------------------------------------------------------------

describe('FileVersionsView fetchContent error handling', () => {
  it('renders BROWSER_ERROR_CHAIN_BROKEN in preview when fetchContent throws ChainError', async () => {
    const h = await openView(makeDeps({
      historyLoader: history([makeSnapshot('m1', T1)]),
      restoreService: { fetchContent: vi.fn().mockRejectedValue(new ChainError('CHAIN_BROKEN', 'broken', false)) },
    }));

    const previewCol = findByClass(h.contentEl, 'archivist-fv-preview')!;
    const errEl = findByClass(previewCol, 'archivist-error');
    expect(errEl).toBeDefined();
    expect(errEl!.textContent).toContain('chain has a missing ancestor');
  });

  it('renders generic error in preview when fetchContent throws non-ChainError', async () => {
    const h = await openView(makeDeps({
      historyLoader: history([makeSnapshot('m1', T1)]),
      restoreService: { fetchContent: vi.fn().mockRejectedValue(new Error('disk on fire')) },
    }));

    const previewCol = findByClass(h.contentEl, 'archivist-fv-preview')!;
    const errEl = findByClass(previewCol, 'archivist-error');
    expect(errEl).toBeDefined();
    expect(errEl!.textContent).toContain('disk on fire');
  });
});

// ---------------------------------------------------------------------------
// Explicit non-newest version-row click — _selectVersion swap
// ---------------------------------------------------------------------------

describe('FileVersionsView version-row click', () => {
  const twoSnaps = [makeSnapshot('m1', T1), makeSnapshot('m2', T2)];

  it('clicking a non-newest row triggers fetchContent for that version', async () => {
    const fetchContent = vi.fn().mockResolvedValue(new Uint8Array());
    const h = await openView(makeDeps({ historyLoader: history(twoSnaps), restoreService: { fetchContent } }));
    const rows = h.rows();
    expect(rows.length).toBe(2);

    fetchContent.mockClear();
    click(rows[1]);
    await flush();

    expect(fetchContent).toHaveBeenLastCalledWith('m2', PATH);
    expect(rows[1].attrs['aria-selected']).toBe('true');
    expect(rows[0].attrs['aria-selected']).toBe('false');
  });

  it('updates the selection in place instead of rebuilding the rows (#137)', async () => {
    const h = await openView(makeDeps({ historyLoader: history(twoSnaps) }));
    const rows = h.rows();

    click(rows[1]);
    key(rows[1], 'ArrowUp');

    // Same row elements, still attached — ArrowUp focused one of them.
    const after = h.rows();
    expect(after).toHaveLength(rows.length);
    after.forEach((row, i) => expect(row).toBe(rows[i]));
    expect(rows[0]._focusCalled).toBe(true);
    expect(rows.map((r) => r.attrs['aria-selected'])).toEqual(['true', 'false']);
  });
});

describe('FileVersionsView arrow-key navigation', () => {
  async function openWithTwoVersions(): Promise<MockEl[]> {
    const h = await openView(makeDeps({
      historyLoader: history([makeSnapshot('m2', T1), makeSnapshot('m1', T2)]),
    }));
    return h.rows();
  }

  it('swallows ArrowDown on the last row so the list does not scroll (#138)', async () => {
    const rows = await openWithTwoVersions();
    expect(rows).toHaveLength(2);
    const preventDefault = vi.fn();
    key(rows[1], 'ArrowDown', preventDefault);
    expect(preventDefault).toHaveBeenCalled();
  });

  it('swallows ArrowUp on the first row so the list does not scroll (#138)', async () => {
    const rows = await openWithTwoVersions();
    const preventDefault = vi.fn();
    key(rows[0], 'ArrowUp', preventDefault);
    expect(preventDefault).toHaveBeenCalled();
  });

  it('leaves other keys alone', async () => {
    const rows = await openWithTwoVersions();
    const preventDefault = vi.fn();
    key(rows[0], 'Tab', preventDefault);
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
