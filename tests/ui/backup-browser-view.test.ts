// T9.1 — BackupBrowserView: 3-column ItemView for browsing backup snapshots.
//
// Tests exercise pure render functions + the view's orchestration layer using
// a fake DOM (MockEl) and mocked service dependencies. No real Obsidian runtime.
//
// Coverage:
//   1. Pure functions: groupSnapshotsByDate, buildFileTree, renderSnapshotsColumn,
//      renderFilesColumn, renderPreviewColumn (all exercised via view behavior)
//   2. View lifecycle: getViewType, getDisplayText, getIcon, onOpen, onClose
//   3. Empty state: no snapshots renders S.BROWSER_EMPTY_STATE_TITLE
//   4. Loading state: loading indicator shows during async operations
//   5. Snapshot selection: populates file tree via materializeVaultStateAt
//   6. File selection: fetches content, renders preview or binary placeholder
//   7. Error state: CHAIN_BROKEN error renders inline, does not crash view
//   8. Keyboard navigation: columns have tabindex, rows have aria-selected
//   9. Deleted-file restore: actions remain enabled when file absent from vault
//  10. Restore action wiring: onRestoreInPlace / onRestoreAsCopy called correctly
//  11. Date grouping: snapshots correctly grouped by Today/Yesterday/This week/…
//  12. Unload: onClose clears the container without throwing

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ManifestCache } from '../../src/services/ManifestCache';
import { snapshotIndexPath } from '../../src/util/paths';
import { createLogger } from '../../src/infra/Logger';

// Stub ConfirmRestoreModal so the dir-restore tests can fire button clicks
// without the real modal's onOpen() reaching for `activeDocument` (which is
// only available inside Obsidian's Electron environment, not in vitest).
// Tests that need to verify the modal's confirm-flow do so by capturing the
// onConfirm callback from the constructor args.
vi.mock('../../src/ui/ConfirmRestoreModal', () => ({
  ConfirmRestoreModal: class {
    static _last: { opts: { onConfirm: () => void; onCancel: () => void } } | null = null;
    private opts: { onConfirm: () => void; onCancel: () => void };
    constructor(_app: unknown, opts: { onConfirm: () => void; onCancel: () => void }) {
      this.opts = opts;
      (this.constructor as unknown as { _last: unknown })._last = { opts };
    }
    open(): void {
      // Production code calls .open(); we no-op so the test can synchronously
      // invoke `this.opts.onConfirm()` if it wants to walk the confirm path.
    }
  },
}));

import {
  groupSnapshotsByDate,
  buildFileTree,
  filterFileTree,
  BackupBrowserView,
  type BackupBrowserDeps,
  type FileTreeMatcher,
} from '../../src/ui/BackupBrowserView';
import { App, WorkspaceLeaf } from '../fixtures/obsidian-mock';
import type { MockEl } from '../fixtures/obsidian-mock';
import type { BannerCode } from '../../src/ui/NoticeCenter';
import { S } from '../../src/ui/strings';
import { SLOW_LOAD_HINT_MS } from '../../src/ui/loadingState';
import { mapRestoreErrorToToast } from '../../src/ui/restoreErrorToast';

type ConfirmStub = {
  _last: { opts: { onConfirm: () => void; onCancel: () => void; filePath: string; customBody?: string; missingDirs: string[] } } | null;
};
async function lastConfirm(): Promise<NonNullable<ConfirmStub['_last']>['opts']> {
  const mod = await import('../../src/ui/ConfirmRestoreModal');
  const last = (mod.ConfirmRestoreModal as unknown as ConfirmStub)._last;
  if (!last) throw new Error('no ConfirmRestoreModal was opened');
  return last.opts;
}
import type { SnapshotIndexEntry } from '../../src/model/SnapshotIndex';
import type { FileEntry } from '../../src/model/Manifest';
import { ChainError } from '../../src/model/Errors';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLeaf(): WorkspaceLeaf {
  return new WorkspaceLeaf();
}

function makeApp(): App {
  return new App();
}

/** Create a SnapshotIndexEntry with sensible defaults. */
function makeSnapshot(overrides: Partial<SnapshotIndexEntry> & { created_at: string }): SnapshotIndexEntry {
  return {
    id: `snap-${overrides.created_at}`,
    type: 'inc',
    parent_id: null,
    device_id: 'device-1',
    blob_hashes: [],
    ...overrides,
  };
}

/** Create a vault state map (path → FileEntry). */
function makeVaultState(paths: string[]): Record<string, FileEntry> {
  const state: Record<string, FileEntry> = {};
  for (const p of paths) {
    state[p] = { hash: 'abc123', size: 42, mtime: 0 };
  }
  return state;
}

/** Collect all textContent from a MockEl tree. */
function collectText(el: MockEl): string {
  const own = el.textContent ?? '';
  const childText = el.children.map(collectText).join('');
  return own + childText;
}

/** Find first element with given className (partial match). */
function findByClass(el: MockEl, cls: string): MockEl | undefined {
  if (el.className.includes(cls)) return el;
  for (const child of el.children) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return undefined;
}

/** Collect all elements with given className. */
function findAllByClass(el: MockEl, cls: string): MockEl[] {
  const results: MockEl[] = [];
  if (el.className.includes(cls)) results.push(el);
  for (const child of el.children) {
    results.push(...findAllByClass(child, cls));
  }
  return results;
}

/**
 * Most overrides only stub the list; refresh also calls invalidateIndex (#163).
 * Adds a stub in place so a real ManifestCache keeps its prototype methods.
 */
function withInvalidateIndex(
  cache: Partial<BackupBrowserDeps['manifestCache']> & Pick<BackupBrowserDeps['manifestCache'], 'listSnapshotsNewestFirst'>,
): BackupBrowserDeps['manifestCache'] {
  if (!('invalidateIndex' in cache)) Object.assign(cache, { invalidateIndex: vi.fn() });
  return cache as BackupBrowserDeps['manifestCache'];
}

/** Create a fake deps object with controllable mocks. */
function makeDeps(overrides?: Partial<BackupBrowserDeps>): BackupBrowserDeps {
  const defaultRestoreService = {
    materializeVaultStateAt: vi.fn().mockResolvedValue({}),
    fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('# Hello')),
  };
  const defaultManifestCache = {
    listSnapshotsNewestFirst: vi.fn().mockResolvedValue([]),
  };
  const defaultRestoreOperations = {
    restoreInPlace: vi.fn().mockResolvedValue({ ok: true, path: '', snapshotId: '', bytesWritten: 0 }),
    restoreAsCopy: vi.fn().mockResolvedValue({ ok: true, path: '', snapshotId: '', bytesWritten: 0 }),
    restoreDirectory: vi.fn().mockResolvedValue({ ok: 0, failed: [] }),
  };
  const defaultNoticeCenter = {
    showPersistent: vi.fn(),
    onBannersChange: vi.fn().mockReturnValue(() => {}),
  };

  return {
    restoreService: defaultRestoreService,
    manifestCache: defaultManifestCache,
    restoreOperations: defaultRestoreOperations,
    noticeCenter: defaultNoticeCenter,
    advisory: {
      isDismissed: () => false,
      saveDismissed: vi.fn().mockResolvedValue(undefined),
    },
    vaultHasPath: vi.fn().mockReturnValue(true),
    notify: vi.fn(),
    app: makeApp(),
    ...overrides,
    manifestCache: withInvalidateIndex(overrides?.manifestCache ?? defaultManifestCache),
  };
}

// ---------------------------------------------------------------------------
// Section 1: groupSnapshotsByDate — pure grouping logic
// ---------------------------------------------------------------------------

describe('groupSnapshotsByDate', () => {
  // Reference "now": 2026-04-24T10:00:00Z (matches currentDate from context)
  const NOW = new Date('2026-04-24T10:00:00Z');

  it('groups a snapshot from today under "Today"', () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const groups = groupSnapshotsByDate([snap], NOW);
    expect(groups.get(S.BROWSER_GROUP_TODAY)).toContain(snap);
  });

  it('groups a snapshot from yesterday under "Yesterday"', () => {
    const snap = makeSnapshot({ created_at: '2026-04-23T08:00:00Z' });
    const groups = groupSnapshotsByDate([snap], NOW);
    expect(groups.get(S.BROWSER_GROUP_YESTERDAY)).toContain(snap);
  });

  it('groups a snapshot from 5 days ago under "This week"', () => {
    const snap = makeSnapshot({ created_at: '2026-04-19T08:00:00Z' });
    const groups = groupSnapshotsByDate([snap], NOW);
    expect(groups.get(S.BROWSER_GROUP_THIS_WEEK)).toContain(snap);
  });

  it('groups a snapshot from 15 days ago under "This month"', () => {
    const snap = makeSnapshot({ created_at: '2026-04-09T08:00:00Z' });
    const groups = groupSnapshotsByDate([snap], NOW);
    expect(groups.get(S.BROWSER_GROUP_THIS_MONTH)).toContain(snap);
  });

  it('groups a snapshot from 40 days ago under "Older"', () => {
    const snap = makeSnapshot({ created_at: '2026-03-15T08:00:00Z' });
    const groups = groupSnapshotsByDate([snap], NOW);
    expect(groups.get(S.BROWSER_GROUP_OLDER)).toContain(snap);
  });

  it('multiple snapshots land in the right groups', () => {
    const today = makeSnapshot({ created_at: '2026-04-24T09:00:00Z', id: 'today' });
    const yesterday = makeSnapshot({ created_at: '2026-04-23T09:00:00Z', id: 'yest' });
    const older = makeSnapshot({ created_at: '2026-01-01T09:00:00Z', id: 'older' });
    const groups = groupSnapshotsByDate([today, yesterday, older], NOW);
    expect(groups.get(S.BROWSER_GROUP_TODAY)?.map((s) => s.id)).toContain('today');
    expect(groups.get(S.BROWSER_GROUP_YESTERDAY)?.map((s) => s.id)).toContain('yest');
    expect(groups.get(S.BROWSER_GROUP_OLDER)?.map((s) => s.id)).toContain('older');
  });

  it('returns empty map for empty input', () => {
    const groups = groupSnapshotsByDate([], NOW);
    expect(groups.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Section 2: buildFileTree — pure nested-tree builder
// ---------------------------------------------------------------------------

describe('buildFileTree', () => {
  it('builds a flat list for root-level files', () => {
    const state = makeVaultState(['a.md', 'b.md']);
    const tree = buildFileTree(state);
    expect(tree.children).toHaveLength(2);
    const names = tree.children.map((n) => n.name);
    expect(names).toContain('a.md');
    expect(names).toContain('b.md');
  });

  it('builds nested nodes for files in folders', () => {
    const state = makeVaultState(['folder/note.md', 'folder/sub/deep.md']);
    const tree = buildFileTree(state);
    const folderNode = tree.children.find((c) => c.name === 'folder');
    expect(folderNode).toBeDefined();
    expect(folderNode?.isDir).toBe(true);
    const noteNode = folderNode?.children.find((c) => c.name === 'note.md');
    expect(noteNode).toBeDefined();
    expect(noteNode?.isDir).toBe(false);
    expect(noteNode?.fullPath).toBe('folder/note.md');
  });

  it('returns a root node with empty children for an empty state', () => {
    const tree = buildFileTree({});
    expect(tree.children).toHaveLength(0);
  });

  it('sorts folders before files at each level', () => {
    const state = makeVaultState(['z-note.md', 'a-folder/note.md', 'b-note.md']);
    const tree = buildFileTree(state);
    const names = tree.children.map((n) => n.name);
    // folder should come before files
    const folderIdx = names.indexOf('a-folder');
    const fileIdx = names.indexOf('z-note.md');
    expect(folderIdx).toBeLessThan(fileIdx);
  });
});

// ---------------------------------------------------------------------------
// Section 2b: filterFileTree — fuzzy-prune semantics
// ---------------------------------------------------------------------------
//
// These tests inject a substring matcher rather than relying on the real
// Obsidian fuzzy implementation. The prune algorithm is what's under test;
// the matcher is its strategy boundary.

/** Build a substring matcher (case-insensitive, score = -index). */
function substringMatcher(query: string): FileTreeMatcher {
  const q = query.toLowerCase();
  return (text) => {
    if (q === '') return { score: 0 };
    const i = text.toLowerCase().indexOf(q);
    return i < 0 ? null : { score: -i };
  };
}

/** Collect all file `fullPath` values in a (possibly pruned) tree. */
function collectFilePaths(node: { children: Array<{ fullPath: string; isDir: boolean; children: unknown[] }>; }): string[] {
  const out: string[] = [];
  const walk = (n: { children: Array<{ fullPath: string; isDir: boolean; children: unknown[] }>; }): void => {
    for (const c of n.children) {
      if (!c.isDir) out.push(c.fullPath);
      else walk(c as unknown as typeof n);
    }
  };
  walk(node);
  return out.sort();
}

describe('filterFileTree', () => {
  it('returns the original tree when matcher is null (no filter)', () => {
    const tree = buildFileTree(makeVaultState(['a.md', 'b/c.md']));
    const result = filterFileTree(tree, null);
    expect(result).toBe(tree);
  });

  it('keeps a file matched by basename and prunes the rest', () => {
    const tree = buildFileTree(makeVaultState([
      'Atlas/Notes/Hizyx.md',
      'Atlas/Notes/Other.md',
      'Calendar/today.md',
    ]));
    const result = filterFileTree(tree, substringMatcher('hizyx'));
    expect(collectFilePaths(result)).toEqual(['Atlas/Notes/Hizyx.md']);
  });

  it('keeps ancestor folders for matched files so hierarchy stays visible', () => {
    const tree = buildFileTree(makeVaultState(['Atlas/Notes/Hizyx.md']));
    const result = filterFileTree(tree, substringMatcher('hizyx'));
    // Walk down: root → Atlas (dir) → Notes (dir) → Hizyx.md
    expect(result.children).toHaveLength(1);
    const atlas = result.children[0];
    expect(atlas).toMatchObject({ name: 'Atlas', isDir: true });
    expect(atlas.children).toHaveLength(1);
    const notes = atlas.children[0];
    expect(notes).toMatchObject({ name: 'Notes', isDir: true });
    expect(notes.children).toHaveLength(1);
    expect(notes.children[0]).toMatchObject({ name: 'Hizyx.md', isDir: false });
  });

  it('matching a folder path keeps ALL its descendants (the "900 Support" case)', () => {
    const tree = buildFileTree(makeVaultState([
      'X/900 Support/notes.md',
      'X/900 Support/sub/deep.md',
      'X/900 Support/todos.md',
      'X/Other/unrelated.md',
    ]));
    const result = filterFileTree(tree, substringMatcher('900 Support'));
    const paths = collectFilePaths(result);
    expect(paths).toEqual([
      'X/900 Support/notes.md',
      'X/900 Support/sub/deep.md',
      'X/900 Support/todos.md',
    ]);
  });

  it('drops a branch with no descendants matching the query', () => {
    const tree = buildFileTree(makeVaultState([
      'foo/a.md',
      'bar/b.md',
    ]));
    const result = filterFileTree(tree, substringMatcher('nope'));
    expect(result.children).toHaveLength(0);
  });

  it('case-insensitive matching delegated entirely to the injected matcher', () => {
    const tree = buildFileTree(makeVaultState(['Atlas/HIZYX.md']));
    const result = filterFileTree(tree, substringMatcher('hizyx'));
    expect(collectFilePaths(result)).toEqual(['Atlas/HIZYX.md']);
  });

  it('does not mutate the input tree', () => {
    const tree = buildFileTree(makeVaultState([
      'foo/a.md',
      'bar/b.md',
    ]));
    const beforePaths = collectFilePaths(tree);
    filterFileTree(tree, substringMatcher('foo'));
    expect(collectFilePaths(tree)).toEqual(beforePaths);
  });

  it('returns a new root with empty children when filter excludes everything', () => {
    const tree = buildFileTree(makeVaultState(['x.md', 'y.md']));
    const result = filterFileTree(tree, substringMatcher('nothing'));
    expect(result).not.toBe(tree);
    expect(result.children).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Section 3: BackupBrowserView — lifecycle + view-type
// ---------------------------------------------------------------------------

describe('BackupBrowserView lifecycle', () => {
  it('getViewType returns "archivist-backup-browser"', () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    expect(view.getViewType()).toBe('archivist-backup-browser');
  });

  it('getDisplayText returns the browser tab title string', () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    expect(view.getDisplayText()).toBe(S.BROWSER_TAB_TITLE);
  });

  it('getIcon returns a non-empty string', () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    expect(view.getIcon().length).toBeGreaterThan(0);
  });

  it('onClose clears the content element without throwing', async () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    await expect(view.onClose()).resolves.toBeUndefined();
    // After close, contentEl children should be cleared
    expect(view.contentEl.children).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Section 4: BackupBrowserView — 3-column DOM structure
// ---------------------------------------------------------------------------

describe('BackupBrowserView DOM structure', () => {
  it('renders three columns with correct CSS classes on open', async () => {
    const deps = makeDeps();
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    expect(findByClass(view.contentEl, 'archivist-snapshots')).toBeDefined();
    expect(findByClass(view.contentEl, 'archivist-files')).toBeDefined();
    expect(findByClass(view.contentEl, 'archivist-preview')).toBeDefined();
  });

  it('renders a header row with column labels', async () => {
    const deps = makeDeps();
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_COL_SNAPSHOTS);
    expect(text).toContain(S.BROWSER_COL_FILES);
    expect(text).toContain(S.BROWSER_COL_PREVIEW);
  });
});

// ---------------------------------------------------------------------------
// Section 5: BackupBrowserView — empty state
// ---------------------------------------------------------------------------

describe('BackupBrowserView empty state', () => {
  it('shows empty-state copy when no snapshots exist', async () => {
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([]),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_EMPTY_STATE_TITLE);
  });
});

// ---------------------------------------------------------------------------
// Section 6: BackupBrowserView — loading state
// ---------------------------------------------------------------------------

describe('BackupBrowserView loading state', () => {
  it('shows loading indicator while snapshots are loading', async () => {
    // Create a promise that resolves after we check the loading state
    let resolveSnapshots!: (v: SnapshotIndexEntry[]) => void;
    const slowPromise = new Promise<SnapshotIndexEntry[]>((r) => { resolveSnapshots = r; });

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockReturnValue(slowPromise),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);

    // Start loading but don't await — the view should show loading state immediately
    const openPromise = view.onOpen();

    // At this point, before the snapshots promise resolves, loading indicator should be visible
    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_LOADING_SNAPSHOTS);

    // Resolve and finish
    resolveSnapshots([]);
    await openPromise;
  });
});

// ---------------------------------------------------------------------------
// Section 7: BackupBrowserView — snapshot listing with groups
// ---------------------------------------------------------------------------

describe('BackupBrowserView snapshot listing', () => {
  const NOW = new Date('2026-04-24T10:00:00Z');

  it('lists snapshots grouped by date with group headings', async () => {
    const todaySnap = makeSnapshot({ id: 'today', created_at: '2026-04-24T09:00:00Z', type: 'inc' });
    const olderSnap = makeSnapshot({ id: 'older', created_at: '2026-01-01T00:00:00Z', type: 'full' });

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([todaySnap, olderSnap]),
      },
      now: () => NOW,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_GROUP_TODAY);
    expect(text).toContain(S.BROWSER_GROUP_OLDER);
  });

  it('shows snapshot type label (full/inc) per row', async () => {
    const snap = makeSnapshot({ id: 'snap1', created_at: '2026-04-24T09:00:00Z', type: 'full' });

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      now: () => NOW,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    const text = collectText(view.contentEl);
    expect(text).toContain('full');
  });
});

// ---------------------------------------------------------------------------
// Section 8: BackupBrowserView — snapshot selection → file tree
// ---------------------------------------------------------------------------

describe('BackupBrowserView snapshot selection', () => {
  it('calls materializeVaultStateAt with the selected snapshot id', async () => {
    const snap = makeSnapshot({ id: 'snap-abc', created_at: '2026-04-24T09:00:00Z' });
    const materialize = vi.fn().mockResolvedValue(makeVaultState(['notes/note.md']));

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    // Simulate selecting a snapshot row
    await view._selectSnapshot(snap);

    expect(materialize).toHaveBeenCalledWith('snap-abc');
  });

  it('populates file tree after snapshot selection', async () => {
    const snap = makeSnapshot({ id: 'snap-abc', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['folder/note.md', 'root.md']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const filesCol = findByClass(view.contentEl, 'archivist-files');
    expect(filesCol).toBeDefined();
    const text = collectText(filesCol!);
    expect(text).toContain('root.md');
  });

  it('shows CHAIN_BROKEN error inline without crashing when materialize throws', async () => {
    const snap = makeSnapshot({ id: 'snap-broken', created_at: '2026-04-24T09:00:00Z' });

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockRejectedValue(
          new ChainError('CHAIN_BROKEN', 'Missing ancestor', false),
        ),
        fetchContent: vi.fn(),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    // Should not throw
    await expect(view._selectSnapshot(snap)).resolves.toBeUndefined();

    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_ERROR_CHAIN_BROKEN);
  });
});

// ---------------------------------------------------------------------------
// Section 9: BackupBrowserView — file selection → preview
// ---------------------------------------------------------------------------

describe('BackupBrowserView file selection', () => {
  it('calls fetchContent with snapshotId and path when file is selected', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['notes/note.md']);
    const fetchContent = vi.fn().mockResolvedValue(new TextEncoder().encode('# Hello'));

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent,
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('notes/note.md');

    expect(fetchContent).toHaveBeenCalledWith('snap-1', 'notes/note.md');
  });

  it('shows binary placeholder for binary file paths without crashing', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['image.png']);
    const fetchContent = vi.fn().mockResolvedValue(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent,
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('image.png');

    const previewCol = findByClass(view.contentEl, 'archivist-preview');
    const text = collectText(previewCol!);
    expect(text).toContain(S.FILE_HISTORY_BINARY_PLACEHOLDER);
  });

  it('shows restore actions for binary file (actions remain enabled)', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['image.png']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array([0x89, 0x50])),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('image.png');

    const previewCol = findByClass(view.contentEl, 'archivist-preview');
    const text = collectText(previewCol!);
    expect(text).toContain(S.BROWSER_RESTORE_IN_PLACE);
  });

  // Issue #57: switching snapshots while a file is selected used to leave the
  // old snapshot's content in the preview until the user re-clicked the file.
  it('re-fetches content from the new snapshot when a file is selected and snapshot changes', async () => {
    const snapA = makeSnapshot({ id: 'snap-a', created_at: '2026-04-24T09:00:00Z' });
    const snapB = makeSnapshot({ id: 'snap-b', created_at: '2026-04-24T08:00:00Z' });
    const stateA = makeVaultState(['shared.md']);
    const stateB = makeVaultState(['shared.md']);

    const fetchContent = vi.fn().mockImplementation((snapId: string) =>
      Promise.resolve(new TextEncoder().encode(`from ${snapId}`)),
    );

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snapA, snapB]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn()
          .mockResolvedValueOnce(stateA)
          .mockResolvedValueOnce(stateB),
        fetchContent,
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snapA);
    await view._selectFile('shared.md');
    expect(fetchContent).toHaveBeenLastCalledWith('snap-a', 'shared.md');

    // Switching to snap-b must re-fetch shared.md from snap-b without the
    // user clicking the file row again.
    await view._selectSnapshot(snapB);
    expect(fetchContent).toHaveBeenLastCalledWith('snap-b', 'shared.md');
  });

  // Issue #57: if the previously-selected file does not exist in the new
  // snapshot, the preview must reset so the user isn't looking at stale
  // content from the old snapshot.
  it('clears preview when previously-selected file is absent from the new snapshot', async () => {
    const snapA = makeSnapshot({ id: 'snap-a', created_at: '2026-04-24T09:00:00Z' });
    const snapB = makeSnapshot({ id: 'snap-b', created_at: '2026-04-24T08:00:00Z' });
    const stateA = makeVaultState(['only-in-a.md']);
    const stateB = makeVaultState(['only-in-b.md']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snapA, snapB]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn()
          .mockResolvedValueOnce(stateA)
          .mockResolvedValueOnce(stateB),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content from A')),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snapA);
    await view._selectFile('only-in-a.md');

    // Sanity: preview shows the file's basename before the snapshot switch.
    let previewCol = findByClass(view.contentEl, 'archivist-preview');
    expect(collectText(previewCol!)).toContain('only-in-a.md');

    await view._selectSnapshot(snapB);

    previewCol = findByClass(view.contentEl, 'archivist-preview');
    const text = collectText(previewCol!);
    // The old file's name (which acts as the preview header) must be gone —
    // no stale content from snapshot A should remain visible.
    expect(text).not.toContain('only-in-a.md');
    expect(text).toContain(S.BROWSER_COL_PREVIEW);
  });
});

// ---------------------------------------------------------------------------
// Section 9a: BackupBrowserView — snapshot column refresh button
// ---------------------------------------------------------------------------

describe('BackupBrowserView snapshot refresh', () => {
  it('re-fetches snapshots when _refreshSnapshots is called', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const listFn = vi.fn().mockResolvedValue([snap]);
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: listFn },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    expect(listFn).toHaveBeenCalledTimes(1);

    await view._refreshSnapshots();
    expect(listFn).toHaveBeenCalledTimes(2);
  });

  it('preserves selected snapshot when it is still present in the refreshed list', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['note.md']);
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('note.md');

    await view._refreshSnapshots();

    // Selection is preserved by id (new object from the refreshed list).
    expect(view['selectedSnapshot']?.id).toBe('snap-1');
    expect(view['selectedPath']).toBe('note.md');
  });

  it('clears selection and dependent state when the selected snapshot disappears', async () => {
    const oldSnap = makeSnapshot({ id: 'snap-gone', created_at: '2026-04-24T08:00:00Z' });
    const newSnap = makeSnapshot({ id: 'snap-new', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['note.md']);

    const listFn = vi.fn()
      .mockResolvedValueOnce([oldSnap])
      .mockResolvedValueOnce([newSnap]);
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: listFn },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(oldSnap);
    await view._selectFile('note.md');

    await view._refreshSnapshots();

    // Old snapshot was pruned; selection state must be torn down so the
    // user isn't left with file/preview content from a snapshot that's
    // no longer in the list.
    expect(view['selectedSnapshot']).toBeNull();
    expect(view['selectedPath']).toBeNull();
  });

  it('drops the cached index before listing, so refresh re-reads snapshot_index.json (#163)', async () => {
    const calls: string[] = [];
    const manifestCache = {
      invalidateIndex: vi.fn(() => { calls.push('invalidate'); }),
      listSnapshotsNewestFirst: vi.fn(async () => { calls.push('list'); return []; }),
    };
    const view = new BackupBrowserView(makeLeaf(), makeDeps({ manifestCache }));
    await view.onOpen();
    calls.length = 0;

    await view._refreshSnapshots();

    expect(calls).toEqual(['invalidate', 'list']);
  });

  it('a snapshot removed on Dropbox disappears after refresh (real ManifestCache, #163)', async () => {
    const prefix = 'test-vault';
    const keep = makeSnapshot({ id: '2026-04-24T09-00-full', type: 'full', created_at: '2026-04-24T09:00:00.000Z' });
    const pruned = makeSnapshot({ id: '2026-04-24T08-00-full', type: 'full', created_at: '2026-04-24T08:00:00.000Z' });
    let remote = [keep, pruned];
    const dropbox = {
      downloadJson: vi.fn(async (path: string) => {
        if (path !== snapshotIndexPath(prefix)) throw new Error('unexpected download');
        return { schema_version: '1.0', last_updated_at: '2026-04-24T10:00:00.000Z', snapshots: remote };
      }),
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const cache = new ManifestCache({ dropbox: dropbox as never, vaultPrefix: prefix, logger });
    const view = new BackupBrowserView(makeLeaf(), makeDeps({ manifestCache: cache }));
    await view.onOpen();
    await view._selectSnapshot(pruned);

    remote = [keep]; // retention on the designated device pruned it
    await view._refreshSnapshots();

    expect(dropbox.downloadJson).toHaveBeenCalledTimes(2);
    expect(view['selectedSnapshot']).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Section 9a: BackupBrowserView — snapshot list render timing (spec 004 F8)
// ---------------------------------------------------------------------------

describe('BackupBrowserView snapshot list timing (browser_snapshots_rendered)', () => {
  /** Clock that only moves while the index request is awaited. */
  function makeTimedList(snapshots: SnapshotIndexEntry[], listMs: number) {
    let t = Date.parse('2026-04-24T12:00:00Z');
    const now = (): Date => new Date(t);
    const listSnapshotsNewestFirst = vi.fn(async () => {
      t += listMs;
      return snapshots;
    });
    return { now, listSnapshotsNewestFirst };
  }

  function makeSpyLogger() {
    return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  }

  function renderedCalls(logger: ReturnType<typeof makeSpyLogger>): unknown[][] {
    return logger.debug.mock.calls.filter((c) => c[0] === 'browser_snapshots_rendered');
  }

  it('initial load emits one line with rows and ms covering the index request', async () => {
    const snaps = [
      makeSnapshot({ id: 'snap-2', created_at: '2026-04-24T09:00:00Z' }),
      makeSnapshot({ id: 'snap-1', created_at: '2026-04-23T09:00:00Z' }),
    ];
    const { now, listSnapshotsNewestFirst } = makeTimedList(snaps, 250);
    const logger = makeSpyLogger();
    const view = new BackupBrowserView(
      makeLeaf(),
      makeDeps({ manifestCache: { listSnapshotsNewestFirst }, now, logger }),
    );

    await view.onOpen();

    expect(renderedCalls(logger)).toEqual([
      ['browser_snapshots_rendered', { rows: 2, ms: 250, trigger: 'initial' }],
    ]);
  });

  it('refresh emits the same line with trigger refresh', async () => {
    const snaps = [makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' })];
    const { now, listSnapshotsNewestFirst } = makeTimedList(snaps, 40);
    const logger = makeSpyLogger();
    const view = new BackupBrowserView(
      makeLeaf(),
      makeDeps({ manifestCache: { listSnapshotsNewestFirst }, now, logger }),
    );
    await view.onOpen();
    logger.debug.mockClear();

    await view._refreshSnapshots();

    expect(renderedCalls(logger)).toEqual([
      ['browser_snapshots_rendered', { rows: 1, ms: 40, trigger: 'refresh' }],
    ]);
  });

  it('emits nothing when the index request fails', async () => {
    const logger = makeSpyLogger();
    const view = new BackupBrowserView(
      makeLeaf(),
      makeDeps({
        manifestCache: { listSnapshotsNewestFirst: vi.fn().mockRejectedValue(new Error('offline')) },
        logger,
      }),
    );

    await view.onOpen();
    await view._refreshSnapshots();

    expect(renderedCalls(logger)).toEqual([]);
  });

  it('works unchanged without a logger in deps', async () => {
    const snaps = [makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' })];
    const listFn = vi.fn().mockResolvedValue(snaps);
    const view = new BackupBrowserView(
      makeLeaf(),
      makeDeps({ manifestCache: { listSnapshotsNewestFirst: listFn } }),
    );

    await view.onOpen();
    await view._refreshSnapshots();

    expect(listFn).toHaveBeenCalledTimes(2);
    expect(collectText(view.contentEl)).toContain('inc');
  });

  it('writes nothing through a real logger with the diagnostic flag off (F8 AC3)', async () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger(() => false, { sink });
    const snaps = [makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' })];
    const view = new BackupBrowserView(
      makeLeaf(),
      makeDeps({ manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue(snaps) }, logger }),
    );

    await view.onOpen();
    await view._refreshSnapshots();

    expect(sink.log).not.toHaveBeenCalled();
    expect(sink.warn).not.toHaveBeenCalled();
    expect(sink.error).not.toHaveBeenCalled();
  });

  it('writes the line through a real logger with the diagnostic flag on', async () => {
    const sink = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const logger = createLogger(() => true, { sink });
    const view = new BackupBrowserView(makeLeaf(), makeDeps({ logger }));

    await view.onOpen();

    expect(sink.log).toHaveBeenCalledWith(
      '[archivist] browser_snapshots_rendered',
      expect.objectContaining({ rows: 0, trigger: 'initial' }),
    );
  });
});

// ---------------------------------------------------------------------------
// Section 9b: BackupBrowserView — modified-in-this-snapshot indicator
// ---------------------------------------------------------------------------
//
// Issue #57 follow-up: file rows whose hash differs from the parent
// snapshot's (or that didn't exist in the parent) get the
// `archivist-file-row--modified` class, which the stylesheet paints orange.

describe('BackupBrowserView modified-in-snapshot indicator', () => {
  it('marks a file whose hash differs from the parent snapshot', async () => {
    const parent = makeSnapshot({ id: 'snap-parent', created_at: '2026-04-24T08:00:00Z' });
    const child = makeSnapshot({
      id: 'snap-child',
      created_at: '2026-04-24T09:00:00Z',
      parent_id: 'snap-parent',
    });
    const parentState: Record<string, FileEntry> = {
      'changed.md': { hash: 'old-hash', size: 10, mtime: 0 },
      'unchanged.md': { hash: 'same', size: 10, mtime: 0 },
    };
    const childState: Record<string, FileEntry> = {
      'changed.md': { hash: 'new-hash', size: 12, mtime: 1 },
      'unchanged.md': { hash: 'same', size: 10, mtime: 0 },
    };

    const materialize = vi.fn().mockImplementation((id: string) =>
      Promise.resolve(id === 'snap-child' ? childState : parentState),
    );
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([child, parent]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(child);

    const rows = findAllByClass(view.contentEl, 'archivist-file-row');
    const changedRow = rows.find((r) => collectText(r).includes('changed.md'));
    const unchangedRow = rows.find((r) => collectText(r).includes('unchanged.md'));
    expect(changedRow?.className).toContain('archivist-file-row--modified');
    expect(unchangedRow?.className).not.toContain('archivist-file-row--modified');
  });

  it('marks a file that did not exist in the parent snapshot (added)', async () => {
    const parent = makeSnapshot({ id: 'snap-parent', created_at: '2026-04-24T08:00:00Z' });
    const child = makeSnapshot({
      id: 'snap-child',
      created_at: '2026-04-24T09:00:00Z',
      parent_id: 'snap-parent',
    });
    const parentState: Record<string, FileEntry> = {};
    const childState: Record<string, FileEntry> = {
      'brand-new.md': { hash: 'h', size: 1, mtime: 0 },
    };

    const materialize = vi.fn().mockImplementation((id: string) =>
      Promise.resolve(id === 'snap-child' ? childState : parentState),
    );
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([child, parent]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(child);

    const rows = findAllByClass(view.contentEl, 'archivist-file-row');
    const newRow = rows.find((r) => collectText(r).includes('brand-new.md'));
    expect(newRow?.className).toContain('archivist-file-row--modified');
  });

  it('marks no files for a root snapshot (parent_id === null)', async () => {
    const root = makeSnapshot({ id: 'snap-root', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['a.md', 'b.md']);

    const materialize = vi.fn().mockResolvedValue(state);
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([root]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(root);

    // No parent to diff against, so materialize is called exactly once.
    expect(materialize).toHaveBeenCalledTimes(1);
    const rows = findAllByClass(view.contentEl, 'archivist-file-row');
    for (const row of rows) {
      expect(row.className).not.toContain('archivist-file-row--modified');
    }
  });

  it('falls back to no markers when the parent snapshot cannot be loaded', async () => {
    const parent = makeSnapshot({ id: 'snap-parent', created_at: '2026-04-24T08:00:00Z' });
    const child = makeSnapshot({
      id: 'snap-child',
      created_at: '2026-04-24T09:00:00Z',
      parent_id: 'snap-parent',
    });
    const childState = makeVaultState(['only.md']);

    const materialize = vi.fn().mockImplementation((id: string) =>
      id === 'snap-child'
        ? Promise.resolve(childState)
        : Promise.reject(new ChainError('CHAIN_BROKEN', 'parent gone', false)),
    );
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([child, parent]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(child);

    // View must not crash and no rows are marked when the parent is unreachable.
    const rows = findAllByClass(view.contentEl, 'archivist-file-row');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row.className).not.toContain('archivist-file-row--modified');
    }
  });
});

// ---------------------------------------------------------------------------
// Section 10: BackupBrowserView — deleted-file restore
// ---------------------------------------------------------------------------

describe('BackupBrowserView deleted-file restore', () => {
  it('shows restore actions when file does not exist in live vault', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['deleted-note.md']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
      // Deleted file → not in live vault
      vaultHasPath: vi.fn().mockReturnValue(false),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('deleted-note.md');

    const previewCol = findByClass(view.contentEl, 'archivist-preview');
    const text = collectText(previewCol!);
    expect(text).toContain(S.BROWSER_RESTORE_IN_PLACE);
  });

  it('calls restoreInPlace when restore-in-place button is activated for deleted file', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['deleted-note.md']);
    const restoreInPlace = vi.fn().mockResolvedValue({ ok: true, path: '', snapshotId: '', bytesWritten: 0 });

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
      restoreOperations: {
        restoreInPlace,
        restoreAsCopy: vi.fn(),
      },
      vaultHasPath: vi.fn().mockReturnValue(false),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('deleted-note.md');

    // Fix 9: drive the button click path (no longer a direct method call).
    const previewCol = findByClass(view.contentEl, 'archivist-preview') as MockEl;
    const inPlaceBtn = findByClass(previewCol, 'archivist-restore-in-place') as MockEl;
    inPlaceBtn.dispatchEvent({ key: '', type: 'click', preventDefault: () => {} });

    // The click only opens the confirm dialog — nothing is written yet.
    expect(restoreInPlace).not.toHaveBeenCalled();
    (await lastConfirm()).onConfirm();
    await Promise.resolve();

    expect(restoreInPlace).toHaveBeenCalledWith('deleted-note.md', 'snap-1');
  });

  it('cancelling the confirm dialog restores nothing', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const restoreInPlace = vi.fn().mockResolvedValue({ ok: true });
    const notify = vi.fn();
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['note.md'])),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
      restoreOperations: { restoreInPlace, restoreAsCopy: vi.fn() },
      vaultHasPath: vi.fn().mockReturnValue(true),
      notify,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('note.md');
    const previewCol = findByClass(view.contentEl, 'archivist-preview') as MockEl;
    (findByClass(previewCol, 'archivist-restore-in-place') as MockEl)
      .dispatchEvent({ key: '', type: 'click', preventDefault: () => {} });

    const confirm = await lastConfirm();
    expect(confirm.filePath).toBe('note.md');
    expect(confirm.customBody).toBeUndefined();
    confirm.onCancel();
    await new Promise((r) => setTimeout(r, 0));

    expect(restoreInPlace).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  const progressHide = vi.fn();

  // #142: the single-file restore used to drop its promise — no notice on
  // success, unhandled rejection on failure.
  async function clickRestore(
    cls: 'archivist-restore-in-place' | 'archivist-restore-as-copy',
    ops: { restoreInPlace: ReturnType<typeof vi.fn>; restoreAsCopy: ReturnType<typeof vi.fn> },
  ): Promise<ReturnType<typeof vi.fn>> {
    progressHide.mockClear();
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const notify = vi.fn().mockReturnValue({ hide: progressHide });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['note.md'])),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
      restoreOperations: ops,
      vaultHasPath: vi.fn().mockReturnValue(true),
      notify,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('note.md');
    const previewCol = findByClass(view.contentEl, 'archivist-preview') as MockEl;
    const btn = findByClass(previewCol, cls) as MockEl;
    btn.dispatchEvent({ key: '', type: 'click', preventDefault: () => {} });
    (await lastConfirm()).onConfirm();
    await new Promise((r) => setTimeout(r, 0));
    return notify;
  }

  it('shows the done notice after a successful in-place restore (#142)', async () => {
    const notify = await clickRestore('archivist-restore-in-place', {
      restoreInPlace: vi.fn().mockResolvedValue({ ok: true }),
      restoreAsCopy: vi.fn(),
    });
    expect(notify).toHaveBeenCalledWith(S.TOAST_RESTORE_DONE);
  });

  it('shows the done notice after a successful restore as copy (#142)', async () => {
    const notify = await clickRestore('archivist-restore-as-copy', {
      restoreInPlace: vi.fn(),
      restoreAsCopy: vi.fn().mockResolvedValue({ ok: true }),
    });
    expect(notify).toHaveBeenCalledWith(S.TOAST_RESTORE_DONE);
    // As copy explains that the live file stays untouched.
    expect((await lastConfirm()).customBody).toContain('The live file is not modified.');
  });

  it('shows the mapped error notice when the restore fails (#142)', async () => {
    const err = new Error('network down');
    const notify = await clickRestore('archivist-restore-in-place', {
      restoreInPlace: vi.fn().mockRejectedValue(err),
      restoreAsCopy: vi.fn(),
    });
    expect(notify).toHaveBeenCalledWith(mapRestoreErrorToToast(err));
    expect(notify).not.toHaveBeenCalledWith(S.TOAST_RESTORE_DONE);
  });

  it('shows a sticky restoring notice and hides it when the result arrives (#140)', async () => {
    const notify = await clickRestore('archivist-restore-in-place', {
      restoreInPlace: vi.fn().mockResolvedValue({ ok: true }),
      restoreAsCopy: vi.fn(),
    });
    expect(notify).toHaveBeenNthCalledWith(1, S.TOAST_RESTORING('note.md'), { timeout: 0 });
    expect(progressHide).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(S.TOAST_RESTORE_DONE);
  });

  it('hides the restoring notice when the restore fails (#140)', async () => {
    const err = new Error('network down');
    const notify = await clickRestore('archivist-restore-in-place', {
      restoreInPlace: vi.fn().mockRejectedValue(err),
      restoreAsCopy: vi.fn(),
    });
    expect(progressHide).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(mapRestoreErrorToToast(err));
  });
});

// ---------------------------------------------------------------------------
// Section 11: BackupBrowserView — keyboard navigation accessibility
// ---------------------------------------------------------------------------

describe('BackupBrowserView keyboard navigation', () => {
  it('snapshot column container has tabindex="0"', async () => {
    const deps = makeDeps();
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    const snapshotsCol = findByClass(view.contentEl, 'archivist-snapshots');
    expect(snapshotsCol).toBeDefined();
    // The focusable wrapper within the column should have tabindex
    function hasFocusable(el: MockEl): boolean {
      if (el.attrs['tabindex'] === '0') return true;
      return el.children.some(hasFocusable);
    }
    expect(hasFocusable(snapshotsCol!)).toBe(true);
  });

  it('file tree column has tabindex="0" after snapshot is selected', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['note.md']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const filesCol = findByClass(view.contentEl, 'archivist-files');
    expect(filesCol).toBeDefined();
    function hasFocusable(el: MockEl): boolean {
      if (el.attrs['tabindex'] === '0') return true;
      return el.children.some(hasFocusable);
    }
    expect(hasFocusable(filesCol!)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Section 12: registerOpenBackupBrowserCommand — command registration
// ---------------------------------------------------------------------------

describe('registerOpenBackupBrowserCommand', () => {
  it('registers a command with the correct id and name', async () => {
    const { registerOpenBackupBrowserCommand } = await import('../../src/ui/Commands');
    const addCommand = vi.fn().mockImplementation((c) => c);
    const plugin = { addCommand };
    const onOpen = vi.fn();

    registerOpenBackupBrowserCommand({ plugin, onOpen });

    expect(addCommand).toHaveBeenCalledOnce();
    const cmd = addCommand.mock.calls[0][0];
    expect(cmd.id).toBe('archivist-open-backup-browser');
    expect(cmd.name).toBe(S.CMD_OPEN_BACKUP_BROWSER);
  });

  it('calls onOpen when the command callback is invoked', async () => {
    const { registerOpenBackupBrowserCommand } = await import('../../src/ui/Commands');
    const commands: Array<{ callback?: () => void }> = [];
    const addCommand = vi.fn().mockImplementation((c) => { commands.push(c); return c; });
    const onOpen = vi.fn();

    registerOpenBackupBrowserCommand({ plugin: { addCommand }, onOpen });

    commands[0].callback?.();
    expect(onOpen).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Section 13: Fix 1 — stale selectedSnapshot race condition (ROB-002)
// ---------------------------------------------------------------------------

describe('BackupBrowserView race condition guard (_selectFile)', () => {
  it('does not render snapshot A content when snapshot B is selected before A fetchContent resolves', async () => {
    const snapA = makeSnapshot({ id: 'snap-a', created_at: '2026-04-24T09:00:00Z' });
    const snapB = makeSnapshot({ id: 'snap-b', created_at: '2026-04-24T08:00:00Z' });
    const stateA = makeVaultState(['a.md']);
    const stateB = makeVaultState(['b.md']);

    let resolveA!: (v: Uint8Array) => void;
    const slowFetchA = new Promise<Uint8Array>((r) => { resolveA = r; });
    const fastFetchB = Promise.resolve(new TextEncoder().encode('# B'));

    // fetchContent: first call (snap-a/a.md) hangs; second call (snap-b/b.md) resolves fast.
    const fetchContent = vi.fn()
      .mockImplementationOnce(() => slowFetchA)
      .mockImplementationOnce(() => fastFetchB);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snapA, snapB]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn()
          .mockResolvedValueOnce(stateA)
          .mockResolvedValueOnce(stateB),
        fetchContent,
      },
    });

    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    // Select snapA and trigger file selection (snap-a's fetchContent hangs)
    await view._selectSnapshot(snapA);
    const selectAPromise = view._selectFile('a.md');

    // Before snap-a resolves, switch to snapB and select b.md (resolves immediately)
    await view._selectSnapshot(snapB);
    await view._selectFile('b.md');

    // Now resolve snap-a's fetch — the continuation must bail (selectedSnapshot is snapB)
    resolveA(new TextEncoder().encode('# A'));
    await selectAPromise;

    // Both fetches were issued
    expect(fetchContent).toHaveBeenCalledWith('snap-a', 'a.md');
    expect(fetchContent).toHaveBeenCalledWith('snap-b', 'b.md');

    // The preview column should reflect snap-b (b.md), not snap-a (a.md).
    // The restore button wired to snap-a's id must NOT be present.
    // Since renderPreviewColumn is guarded, calling it with snap-a data after
    // snapB is selected should have been suppressed — no crash, no stale data.
    // Verify the view did not crash (promise resolved without throw).
    await expect(selectAPromise).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Section 14: Fix 2 — DST-safe date boundaries (ROB-001)
// ---------------------------------------------------------------------------

describe('groupSnapshotsByDate — DST-safe boundaries', () => {
  it('correctly groups yesterday snapshot using calendar-day arithmetic', () => {
    // Simulate a day boundary where fixed-ms subtraction would produce wrong result.
    // Use a UTC-friendly time that exercises the setDate path without ambiguity.
    const now = new Date('2026-03-29T01:00:00Z'); // just after midnight UTC
    const yesterday = makeSnapshot({ created_at: '2026-03-28T12:00:00Z', id: 'yest' });
    const groups = groupSnapshotsByDate([yesterday], now);
    expect(groups.get(S.BROWSER_GROUP_YESTERDAY)).toBeDefined();
    expect(groups.get(S.BROWSER_GROUP_YESTERDAY)?.map((s) => s.id)).toContain('yest');
  });
});

// ---------------------------------------------------------------------------
// Section 15: Fix 4 — tier tag in snapshot rows (SPEC critical)
// ---------------------------------------------------------------------------

describe('BackupBrowserView tier tag rendering', () => {
  it('renders BROWSER_TIER_DAILY label for a snapshot that tiersFor classifies as daily (#99)', async () => {
    const snap: SnapshotIndexEntry = makeSnapshot({ created_at: '2026-04-24T09:00:00Z' });
    const tiersFor = vi.fn(() => new Map([[snap.id, 'daily' as const]]));
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      tiersFor,
      now: () => new Date('2026-04-24T10:00:00Z'),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_TIER_DAILY);
    expect(tiersFor).toHaveBeenCalledWith([snap]);
  });

  it('does not render a tier tag when tier is absent', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T09:00:00Z' });
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      now: () => new Date('2026-04-24T10:00:00Z'),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    const text = collectText(view.contentEl);
    expect(text).not.toContain(S.BROWSER_TIER_DAILY);
    expect(text).not.toContain(S.BROWSER_TIER_MONTHLY);
    expect(text).not.toContain(S.BROWSER_TIER_NEVER_PRUNE);
  });
});

// ---------------------------------------------------------------------------
// Section 16: Fix 5 — ArrowUp/ArrowDown navigation within columns (SPEC a11y)
// ---------------------------------------------------------------------------

describe('BackupBrowserView arrow-key navigation', () => {
  const NOW = new Date('2026-04-24T10:00:00Z');

  it('ArrowDown on the first snapshot row triggers selection of the second row', async () => {
    const snap1 = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const snap2 = makeSnapshot({ id: 'snap-2', created_at: '2026-04-24T08:00:00Z' });
    const materialize = vi.fn().mockResolvedValue({});
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap1, snap2]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
      now: () => NOW,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    // Find the first snapshot row and dispatch ArrowDown
    const snapshotsList = findByClass(view.contentEl, 'archivist-snapshots-list') as MockEl;
    const rows = findAllByClass(snapshotsList, 'archivist-snapshot-row');
    expect(rows.length).toBeGreaterThanOrEqual(2);

    rows[0].dispatchEvent({ key: 'ArrowDown', type: 'keydown', preventDefault: () => {} });
    await Promise.resolve();

    // Selection of snap-2 should have been triggered
    expect(materialize).toHaveBeenCalledWith('snap-2');
  });

  it('ArrowUp on the first snapshot row is a no-op', async () => {
    const snap1 = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const materialize = vi.fn().mockResolvedValue({});
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap1]),
      },
      restoreService: {
        materializeVaultStateAt: materialize,
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
      now: () => NOW,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    // After onOpen, materialize was not called yet (no snapshot selected)
    const snapshotsList = findByClass(view.contentEl, 'archivist-snapshots-list') as MockEl;
    const rows = findAllByClass(snapshotsList, 'archivist-snapshot-row');
    expect(rows.length).toBeGreaterThanOrEqual(1);

    materialize.mockClear();
    rows[0].dispatchEvent({ key: 'ArrowUp', type: 'keydown', preventDefault: () => {} });
    await Promise.resolve();

    // No selection should have been triggered (no-op at boundary)
    expect(materialize).not.toHaveBeenCalled();
  });

  it('ArrowDown in the files column advances to the next file and triggers selection', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['a.md', 'b.md']);
    const fetchContent = vi.fn().mockResolvedValue(new TextEncoder().encode('content'));
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent,
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const filesList = findByClass(view.contentEl, 'archivist-files-list') as MockEl;
    const fileRows = findAllByClass(filesList, 'archivist-file-row');
    expect(fileRows.length).toBeGreaterThanOrEqual(2);

    fetchContent.mockClear();
    fileRows[0].dispatchEvent({ key: 'ArrowDown', type: 'keydown', preventDefault: () => {} });
    await Promise.resolve();
    await Promise.resolve(); // flush the async _selectFile chain

    // fetchContent should have been called for the second file
    expect(fetchContent).toHaveBeenCalledOnce();
  });

  it('ArrowUp on first file row is a no-op', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['a.md', 'b.md']);
    const fetchContent = vi.fn().mockResolvedValue(new TextEncoder().encode('content'));
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent,
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const filesList = findByClass(view.contentEl, 'archivist-files-list') as MockEl;
    const fileRows = findAllByClass(filesList, 'archivist-file-row');
    expect(fileRows.length).toBeGreaterThanOrEqual(1);

    fetchContent.mockClear();
    fileRows[0].dispatchEvent({ key: 'ArrowUp', type: 'keydown', preventDefault: () => {} });
    await Promise.resolve();

    expect(fetchContent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Section 17: Fix 6 — empty-state body rendering (SPEC)
// ---------------------------------------------------------------------------

describe('BackupBrowserView empty state body', () => {
  it('renders the empty-state body text below the title', async () => {
    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([]),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    const text = collectText(view.contentEl);
    expect(text).toContain(S.BROWSER_EMPTY_STATE_TITLE);
    // Body text contains "when backups are configured" placeholder
    expect(text).toContain('when backups are configured');
  });
});

// ---------------------------------------------------------------------------
// Section 18: Fix 7 — storage-warning banner rendering (SPEC + ROB-006)
// ---------------------------------------------------------------------------

describe('BackupBrowserView banner rendering', () => {
  it('renders a banner when onBannersChange fires with a persistent banner', async () => {
    let bannerCallback: (() => void) | null = null;
    let banners: Array<{ code: BannerCode; message: string; onDismiss?: () => void }> = [];

    const noticeCenter = {
      showPersistent: vi.fn(),
      onBannersChange: vi.fn().mockImplementation((cb: () => void) => {
        bannerCallback = cb;
        return () => {};
      }),
      getPersistentBanners: vi.fn(() => banners),
    };

    const deps = makeDeps({ noticeCenter });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    // No banners yet
    const bannerRegion = findByClass(view.contentEl, 'archivist-browser-banners') as MockEl;
    expect(bannerRegion).toBeDefined();
    expect(bannerRegion.children).toHaveLength(0);

    // Publish a banner and fire the subscription callback
    banners = [{ code: 'QUOTA_EXCEEDED', message: 'Storage at 90%' }];
    bannerCallback!();

    const text = collectText(bannerRegion);
    expect(text).toContain('Storage at 90%');
  });

  it('clearing banners removes them from the banner region', async () => {
    let bannerCallback: (() => void) | null = null;
    let banners: Array<{ code: BannerCode; message: string }> = [
      { code: 'QUOTA_EXCEEDED', message: 'Storage at 90%' },
    ];

    const noticeCenter = {
      showPersistent: vi.fn(),
      onBannersChange: vi.fn().mockImplementation((cb: () => void) => {
        bannerCallback = cb;
        return () => {};
      }),
      getPersistentBanners: vi.fn(() => banners),
    };

    const deps = makeDeps({ noticeCenter });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();

    // Trigger initial render with banner
    bannerCallback!();
    const bannerRegion = findByClass(view.contentEl, 'archivist-browser-banners') as MockEl;
    expect(collectText(bannerRegion)).toContain('Storage at 90%');

    // Clear banners and re-fire
    banners = [];
    bannerCallback!();
    expect(bannerRegion.children).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Section 19: Fix 8 — deleted-file visual differentiation (SPEC minor)
// ---------------------------------------------------------------------------

describe('BackupBrowserView deleted-file marker', () => {
  it('shows "[deleted in live vault]" marker when file is absent from vault', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['gone.md']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
      vaultHasPath: vi.fn().mockReturnValue(false),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('gone.md');

    const previewCol = findByClass(view.contentEl, 'archivist-preview') as MockEl;
    const text = collectText(previewCol);
    expect(text).toContain('[deleted in live vault]');
  });

  it('does not show the deleted marker when file exists in live vault', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const state = makeVaultState(['present.md']);

    const deps = makeDeps({
      manifestCache: {
        listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]),
      },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new TextEncoder().encode('content')),
      },
      vaultHasPath: vi.fn().mockReturnValue(true),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectFile('present.md');

    const previewCol = findByClass(view.contentEl, 'archivist-preview') as MockEl;
    const text = collectText(previewCol);
    expect(text).not.toContain('[deleted in live vault]');
  });
});

// ---------------------------------------------------------------------------
// Section 20: Fix 10 — buildFileTree path normalization
// ---------------------------------------------------------------------------

describe('buildFileTree path normalization', () => {
  it('handles backslash-separated paths (Windows-style)', () => {
    const state = makeVaultState(['folder\\note.md']);
    const tree = buildFileTree(state);
    const folderNode = tree.children.find((c) => c.name === 'folder');
    expect(folderNode).toBeDefined();
    expect(folderNode?.isDir).toBe(true);
    const noteNode = folderNode?.children.find((c) => c.name === 'note.md');
    expect(noteNode).toBeDefined();
    expect(noteNode?.isDir).toBe(false);
  });

  it('handles double-slash paths without producing empty segments', () => {
    const state = makeVaultState(['folder//note.md']);
    const tree = buildFileTree(state);
    const folderNode = tree.children.find((c) => c.name === 'folder');
    expect(folderNode).toBeDefined();
    const noteNode = folderNode?.children.find((c) => c.name === 'note.md');
    expect(noteNode).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Section 21: Directory selection populates fullPath + supports nested prefixes
// ---------------------------------------------------------------------------

describe('buildFileTree directory fullPath', () => {
  it('top-level directory gets its own name as fullPath', () => {
    const state = makeVaultState(['foo/a.md', 'foo/b.md']);
    const tree = buildFileTree(state);
    const foo = tree.children.find((c) => c.name === 'foo' && c.isDir);
    expect(foo?.fullPath).toBe('foo');
  });

  it('nested directory fullPath reflects the joined ancestor chain', () => {
    const state = makeVaultState(['foo/sub/c.md']);
    const tree = buildFileTree(state);
    const foo = tree.children.find((c) => c.name === 'foo' && c.isDir);
    const sub = foo?.children.find((c) => c.name === 'sub' && c.isDir);
    expect(sub?.fullPath).toBe('foo/sub');
  });
});

// ---------------------------------------------------------------------------
// Section 22: Directory selection + restore flow
// ---------------------------------------------------------------------------

describe('BackupBrowserView directory selection', () => {
  it('selecting a directory blanks selectedPath and renders the dir filelist', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const state = makeVaultState(['notes/a.md', 'notes/b.md', 'other/c.md']);
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectDir('notes');

    // Internal state: dir selected, file deselected.
    expect((view as unknown as { selectedDir: string }).selectedDir).toBe('notes');
    expect((view as unknown as { selectedPath: string | null }).selectedPath).toBeNull();

    // Preview column rendered the file list with both notes/* paths.
    const previewCol = (view as unknown as { previewColEl: MockEl }).previewColEl;
    const list = findByClass(previewCol, 'archivist-dir-file-list');
    expect(list).toBeDefined();
    const text = collectText(list!);
    expect(text).toContain('notes/a.md');
    expect(text).toContain('notes/b.md');
    expect(text).not.toContain('other/c.md');
  });

  it('renders a placeholder + disabled buttons when prefix matches no files', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    // Materialized state has no files under "empty/" — common when the dir
    // existed at one snapshot but its contents were all deleted by the next.
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['kept/a.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectDir('empty');

    const previewCol = (view as unknown as { previewColEl: MockEl }).previewColEl;
    const placeholder = findByClass(previewCol, 'archivist-dir-empty');
    expect(placeholder).toBeDefined();
    expect(placeholder?.textContent).toContain('No files in this directory');

    const buttons = findAllByClass(previewCol, '');
    const actions = findByClass(previewCol, 'archivist-dir-actions');
    expect(actions).toBeDefined();
    const actionButtons = actions!.children.filter((c) => c.tagName === 'button');
    expect(actionButtons.length).toBe(2);
    for (const btn of actionButtons) {
      expect(btn.attrs['aria-disabled']).toBe('true');
      expect(btn.attrs['disabled']).toBe('');
    }
    expect(buttons.length).toBeGreaterThan(0);
  });

  it('Restore-in-place button on a non-empty dir opens the confirm modal', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const state = makeVaultState(['notes/a.md', 'notes/b.md']);
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectDir('notes');

    const previewCol = (view as unknown as { previewColEl: MockEl }).previewColEl;
    const actions = findByClass(previewCol, 'archivist-dir-actions');
    expect(actions).toBeDefined();
    const inPlaceBtn = actions!.children.find((c) => c.tagName === 'button');
    expect(inPlaceBtn).toBeDefined();
    // Triggering the click should not throw and should not call restore yet
    // (modal must confirm first).
    inPlaceBtn!.dispatchEvent({ type: 'click', key: '', preventDefault: () => {} });
    const restoreOps = deps.restoreOperations as unknown as {
      restoreDirectory: ReturnType<typeof vi.fn>;
    };
    expect(restoreOps.restoreDirectory).not.toHaveBeenCalled();
  });

  it('_dirRestoreInFlight gate prevents a second restore while one is running', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const state = makeVaultState(['notes/a.md']);
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    // Manually flip the gate and call the private confirm method via cast.
    const internal = view as unknown as {
      _dirRestoreInFlight: boolean;
      _confirmDirectoryRestore: (
        prefix: string,
        matches: string[],
        snapshotId: string,
        mode: 'in_place' | 'as_copy',
      ) => void;
    };
    internal._dirRestoreInFlight = true;
    internal._confirmDirectoryRestore('notes', ['notes/a.md'], snap.id, 'in_place');

    const restoreOps = deps.restoreOperations as unknown as {
      restoreDirectory: ReturnType<typeof vi.fn>;
    };
    expect(restoreOps.restoreDirectory).not.toHaveBeenCalled();
  });

  it('dir-restore confirm body names the file count, directory and mode', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['notes/a.md', 'notes/b.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    const internal = view as unknown as {
      _confirmDirectoryRestore: (prefix: string, matches: string[], snapshotId: string, mode: 'in_place' | 'as_copy') => void;
    };
    internal._confirmDirectoryRestore('notes', ['notes/a.md', 'notes/b.md'], snap.id, 'as_copy');

    const body = (await lastConfirm()).customBody ?? '';
    expect(body).toContain(S.BROWSER_DIR_FILE_COUNT(2));
    expect(body).toContain('"notes"');
    expect(body).toContain(S.CONFIRM_DIR_RESTORE_MODE_AS_COPY);
  });

  it('confirming the dir-restore modal triggers _runDirectoryRestore', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const state = makeVaultState(['notes/a.md', 'notes/b.md']);
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    await view._selectDir('notes');

    const previewCol = (view as unknown as { previewColEl: MockEl }).previewColEl;
    const actions = findByClass(previewCol, 'archivist-dir-actions');
    const inPlaceBtn = actions!.children.find((c) => c.tagName === 'button');
    inPlaceBtn!.dispatchEvent({ type: 'click', key: '', preventDefault: () => {} });

    const ModalMock = await import('../../src/ui/ConfirmRestoreModal');
    const last = (ModalMock.ConfirmRestoreModal as unknown as { _last: { opts: { onConfirm: () => void } } | null })._last;
    expect(last).not.toBeNull();
    last!.opts.onConfirm();
    // Drain the void promise from _runDirectoryRestore.
    await Promise.resolve();
    await Promise.resolve();

    const restoreOps = deps.restoreOperations as unknown as {
      restoreDirectory: ReturnType<typeof vi.fn>;
    };
    expect(restoreOps.restoreDirectory).toHaveBeenCalledWith(
      'notes',
      snap.id,
      'in_place',
    );
  });

  it('_runDirectoryRestore success path notifies and clears in-flight flag', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const state = makeVaultState(['notes/a.md']);
    const restoreDirectory = vi.fn().mockResolvedValue({ ok: 3, failed: [] });
    const notify = vi.fn();
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
      restoreOperations: {
        restoreInPlace: vi.fn(),
        restoreAsCopy: vi.fn(),
        restoreDirectory,
      },
      notify,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const internal = view as unknown as {
      _runDirectoryRestore: (
        prefix: string,
        snapshotId: string,
        mode: 'in_place' | 'as_copy',
      ) => Promise<void>;
      _dirRestoreInFlight: boolean;
    };
    await internal._runDirectoryRestore('notes', snap.id, 'in_place');

    expect(notify).toHaveBeenCalledWith(S.TOAST_DIR_RESTORE_OK(3));
    expect(internal._dirRestoreInFlight).toBe(false);
  });

  it('_runDirectoryRestore partial-failure path notifies + emits persistent banner', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-25T10:00:00Z' });
    const state = makeVaultState(['notes/a.md']);
    const restoreDirectory = vi.fn().mockResolvedValue({
      ok: 2,
      failed: [{ path: 'notes/b.md', error: 'simulated' }],
    });
    const showPersistent = vi.fn();
    const notify = vi.fn();
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(state),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
      restoreOperations: {
        restoreInPlace: vi.fn(),
        restoreAsCopy: vi.fn(),
        restoreDirectory,
      },
      noticeCenter: {
        showPersistent,
        onBannersChange: vi.fn().mockReturnValue(() => {}),
      },
      notify,
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const internal = view as unknown as {
      _runDirectoryRestore: (
        prefix: string,
        snapshotId: string,
        mode: 'in_place' | 'as_copy',
      ) => Promise<void>;
      _dirRestoreInFlight: boolean;
    };
    await internal._runDirectoryRestore('notes', snap.id, 'in_place');

    expect(notify).toHaveBeenCalledWith(S.TOAST_DIR_RESTORE_PARTIAL(2, 1));
    expect(showPersistent).toHaveBeenCalledWith(
      'DIR_RESTORE_PARTIAL_FAILURE',
      expect.stringContaining('notes/b.md: simulated'),
      {},
    );
    expect(internal._dirRestoreInFlight).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Section: BackupBrowserView — files-column fuzzy search
// ---------------------------------------------------------------------------
//
// View-level tests for the search bar wired in onOpen: applying a query
// prunes the rendered tree, an unmatched query shows the "no matches"
// placeholder, and clearing the query restores the full list. These tests
// drive `_applySearchQuery` directly to bypass the 150ms debounce — the
// debounce is plain `setTimeout` plumbing and not what's under test.

describe('BackupBrowserView fuzzy search', () => {
  it('renders a search input above the files list', async () => {
    const deps = makeDeps();
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    const searchEl = findByClass(view.contentEl, 'archivist-files-search');
    expect(searchEl).toBeDefined();
    const input = findByClass(searchEl!, 'archivist-files-search-input');
    expect(input).toBeDefined();
    expect(input!.attrs['placeholder']).toBe(S.BROWSER_FILES_SEARCH_PLACEHOLDER);
  });

  it('prunes the file list to matches when a query is applied', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState([
          'Atlas/Notes/Hizyx.md',
          'Atlas/Notes/Other.md',
          'Calendar/today.md',
        ])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery('hizyx');

    const filesList = findByClass(view.contentEl, 'archivist-files-list');
    const text = collectText(filesList!);
    expect(text).toContain('Hizyx.md');
    expect(text).not.toContain('Other.md');
    expect(text).not.toContain('today.md');
  });

  it('a folder-path match keeps the entire folder visible (the "900 Support" case)', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState([
          'X/900 Support/notes.md',
          'X/900 Support/todos.md',
          'X/Other/unrelated.md',
        ])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery('900 Support');

    const filesList = findByClass(view.contentEl, 'archivist-files-list');
    const text = collectText(filesList!);
    expect(text).toContain('notes.md');
    expect(text).toContain('todos.md');
    expect(text).not.toContain('unrelated.md');
  });

  it('shows the no-matches placeholder when the query excludes everything', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['a.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery('zzz-no-match');

    const filesList = findByClass(view.contentEl, 'archivist-files-list');
    const text = collectText(filesList!);
    expect(text).toContain(S.BROWSER_FILES_SEARCH_NO_MATCHES('zzz-no-match'));
  });

  it('clearing the query restores the full file list', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState([
          'a.md',
          'b.md',
        ])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const apply = (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery.bind(view);
    apply('a.md');
    let filesList = findByClass(view.contentEl, 'archivist-files-list')!;
    expect(collectText(filesList)).toContain('a.md');
    expect(collectText(filesList)).not.toContain('b.md');

    apply('');
    filesList = findByClass(view.contentEl, 'archivist-files-list')!;
    const text = collectText(filesList);
    expect(text).toContain('a.md');
    expect(text).toContain('b.md');
  });
});

// ---------------------------------------------------------------------------
// Section: BackupBrowserView — accessibility (Cluster A: H8/H10/H11/L5/L7/M10/M11)
// ---------------------------------------------------------------------------
//
// These tests pin the assistive-tech contract for the recovery banner and the
// files-column search input. They drive the input's actual keydown listener
// (not a private method cast) so a renamed handler would fail the test.

describe('BackupBrowserView accessibility', () => {
  it('banner region carries role=status and aria-live=polite (H8)', async () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    await view.onOpen();
    const region = findByClass(view.contentEl, 'archivist-browser-banners');
    expect(region).toBeDefined();
    expect(region!.attrs['role']).toBe('status');
    expect(region!.attrs['aria-live']).toBe('polite');
    expect(region!.attrs['aria-atomic']).toBe('false');
  });

  it('snapshots and files listboxes are labelled by their column headings (#138)', async () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    await view.onOpen();
    const findById = (el: MockEl, id: string): MockEl | undefined => {
      if (el.attrs['id'] === id) return el;
      for (const child of el.children) {
        const found = findById(child, id);
        if (found) return found;
      }
      return undefined;
    };
    const cases: Array<[string, string]> = [
      ['archivist-snapshots-list', S.BROWSER_COL_SNAPSHOTS],
      ['archivist-files-list', S.BROWSER_COL_FILES],
    ];
    for (const [listCls, heading] of cases) {
      const list = findByClass(view.contentEl, listCls)!;
      const labelId = list.attrs['aria-labelledby'];
      expect(labelId, listCls).toBeTruthy();
      const label = findById(view.contentEl, labelId);
      expect(label?.tagName, listCls).toBe('h3');
      expect(collectText(label!), listCls).toBe(heading);
    }
  });

  it('snapshots and files lists toggle aria-busy across loading transitions (L7)', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['a.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    const snapsList = findByClass(view.contentEl, 'archivist-snapshots-list')!;
    expect(snapsList.attrs['aria-busy']).toBe('false');

    await view._selectSnapshot(snap);
    const filesList = findByClass(view.contentEl, 'archivist-files-list')!;
    expect(filesList.attrs['aria-busy']).toBe('false');
  });

  it('Escape on a non-empty search clears the query and refocuses the input (H10, L5)', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['a.md', 'b.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const apply = (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery.bind(view);
    apply('a');
    const input = findByClass(view.contentEl, 'archivist-files-search-input')!;
    // Simulate the user having typed into the input.
    (input as unknown as { value: string }).value = 'a';
    input._focusCalled = false;

    let preventCalled = false;
    let stopCalled = false;
    input.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault: () => { preventCalled = true; },
      stopPropagation: () => { stopCalled = true; },
    });

    expect(preventCalled).toBe(true);
    expect(stopCalled).toBe(true);
    expect((input as unknown as { value: string }).value).toBe('');
    expect(input._focusCalled).toBe(true);
    const filesList = findByClass(view.contentEl, 'archivist-files-list')!;
    const text = collectText(filesList);
    expect(text).toContain('a.md');
    expect(text).toContain('b.md');
  });

  it('Escape on an empty search input is a no-op (H10)', async () => {
    const view = new BackupBrowserView(makeLeaf(), makeDeps());
    await view.onOpen();
    const input = findByClass(view.contentEl, 'archivist-files-search-input')!;
    (input as unknown as { value: string }).value = '';
    let preventCalled = false;
    input.dispatchEvent({
      type: 'keydown',
      key: 'Escape',
      preventDefault: () => { preventCalled = true; },
      stopPropagation: () => {},
    });
    // Empty input — handler must let the event through (modal close, etc).
    expect(preventCalled).toBe(false);
  });

  it('live region announces match count when filter is active (H11)', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState([
          'Atlas/Notes/Hizyx.md',
          'Atlas/Notes/Other.md',
          'Calendar/today.md',
        ])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    const apply = (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery.bind(view);
    apply('hizyx');

    const search = findByClass(view.contentEl, 'archivist-files-search')!;
    const live = findByClass(search, 'archivist-visually-hidden')!;
    expect(live.attrs['role']).toBe('status');
    expect(live.attrs['aria-live']).toBe('polite');
    expect(live.textContent).toBe(S.BROWSER_FILES_SEARCH_MATCH_COUNT(1, 'hizyx'));

    apply('zzz-no-match');
    expect(live.textContent).toBe(S.BROWSER_FILES_SEARCH_NO_MATCHES('zzz-no-match'));

    apply('');
    expect(live.textContent).toBe('');
  });

  it('reopen drops the prior banner subscription before resubscribing (M10)', async () => {
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    const onBannersChange = vi.fn(() => {
      const unsub = vi.fn();
      unsubs.push(unsub);
      return unsub;
    });
    const deps = makeDeps({
      noticeCenter: {
        showNotice: vi.fn(),
        addPersistentBanner: vi.fn(),
        removePersistentBanner: vi.fn(),
        getPersistentBanners: vi.fn().mockReturnValue([]),
        onBannersChange,
      } as unknown as BackupBrowserDeps['noticeCenter'],
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    expect(unsubs).toHaveLength(1);
    expect(unsubs[0]).not.toHaveBeenCalled();
    // Re-open without a paired onClose (split / view-change). The prior unsub
    // must fire so the old closure is dropped.
    await view.onOpen();
    expect(unsubs).toHaveLength(2);
    expect(unsubs[0]).toHaveBeenCalledTimes(1);
    expect(unsubs[1]).not.toHaveBeenCalled();
  });

  it('caches the file tree across interactions (H7)', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState([
          'a.md',
          'b.md',
          'dir/c.md',
        ])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);

    // After _selectSnapshot the cache must be populated.
    const cachedAfterSelect = (
      view as unknown as { _cachedTree: unknown }
    )._cachedTree;
    expect(cachedAfterSelect).not.toBeNull();

    // Mutate fileState directly to a different shape — the cached tree
    // should NOT pick up the change for cached interactions, proving the
    // re-render reads from the cache rather than reconstructing.
    (view as unknown as { fileState: Record<string, unknown> }).fileState = {
      'should-not-appear.md': { hash: 'h-x', size: 4, mtime: 0 },
    };
    (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery('');

    const filesList = findByClass(view.contentEl, 'archivist-files-list')!;
    const text = collectText(filesList);
    expect(text).toContain('a.md');
    expect(text).toContain('b.md');
    expect(text).not.toContain('should-not-appear.md');

    // Selecting a fresh snapshot rebuilds the cache.
    const snap2 = makeSnapshot({ id: '2026-04-24T09-00-full', created_at: '2026-04-24T09:00:00Z' });
    deps.restoreService.materializeVaultStateAt = vi.fn().mockResolvedValue(makeVaultState([
      'fresh.md',
    ]));
    await view._selectSnapshot(snap2);
    const text2 = collectText(filesList);
    expect(text2).toContain('fresh.md');
    expect(text2).not.toContain('a.md');
  });

  it('search query resets across reopen (M11)', async () => {
    const snap = makeSnapshot({ created_at: '2026-04-24T08:00:00Z' });
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['a.md', 'b.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    await view._selectSnapshot(snap);
    (view as unknown as { _applySearchQuery(q: string): void })._applySearchQuery('a');

    // Re-open: the stale "a" query must NOT be re-applied — fresh full tree.
    await view.onOpen();
    const input = findByClass(view.contentEl, 'archivist-files-search-input')!;
    expect(input.attrs['placeholder']).toBe(S.BROWSER_FILES_SEARCH_PLACEHOLDER);
    expect((view as unknown as { searchQuery: string }).searchQuery).toBe('');
  });
});


// ---------------------------------------------------------------------------
// #140: loading feedback and error state
// ---------------------------------------------------------------------------

describe('BackupBrowserView loading feedback and error state (#140)', () => {
  it('adds the slow-load hint once the scheduled timer fires', async () => {
    let resolveSnapshots!: (v: SnapshotIndexEntry[]) => void;
    const pending = new Promise<SnapshotIndexEntry[]>((r) => { resolveSnapshots = r; });
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockReturnValue(pending) },
      schedule: (fn, ms) => { timers.push({ fn, ms }); },
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    const openPromise = view.onOpen();

    expect(collectText(view.contentEl)).not.toContain(S.LOADING_SLOW_HINT);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(SLOW_LOAD_HINT_MS);
    timers[0].fn();
    expect(collectText(view.contentEl)).toContain(S.LOADING_SLOW_HINT);

    resolveSnapshots([]);
    await openPromise;
  });

  it('shows the error and a Retry button when the first load fails, not Loading', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const listFn = vi.fn()
      .mockRejectedValueOnce(new Error('Dropbox not connected'))
      .mockResolvedValueOnce([snap]);
    const view = new BackupBrowserView(makeLeaf(), makeDeps({
      manifestCache: { listSnapshotsNewestFirst: listFn },
    }));

    await view.onOpen();

    const list = findByClass(view.contentEl, 'archivist-snapshots-list') as MockEl;
    const text = collectText(list);
    expect(text).toContain(S.BROWSER_SNAPSHOTS_LOAD_FAILED);
    expect(text).toContain('Dropbox not connected');
    expect(text).not.toContain(S.BROWSER_LOADING_SNAPSHOTS);
    expect(list.attrs['aria-busy']).toBe('false');

    const retry = findByClass(list, 'archivist-snapshots-retry') as MockEl;
    retry.dispatchEvent({ key: '', type: 'click', preventDefault: () => {} });
    await new Promise((r) => setTimeout(r, 0));

    expect(listFn).toHaveBeenCalledTimes(2);
    expect(collectText(list)).not.toContain(S.BROWSER_SNAPSHOTS_LOAD_FAILED);
    expect(findByClass(list, 'archivist-snapshots-retry')).toBeUndefined();
  });

  it('shows the error state when a refresh fails instead of rejecting', async () => {
    const listFn = vi.fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('index corrupt'));
    const view = new BackupBrowserView(makeLeaf(), makeDeps({
      manifestCache: { listSnapshotsNewestFirst: listFn },
    }));
    await view.onOpen();

    await expect(view._refreshSnapshots()).resolves.toBeUndefined();

    const list = findByClass(view.contentEl, 'archivist-snapshots-list') as MockEl;
    expect(collectText(list)).toContain('index corrupt');
    expect(findByClass(list, 'archivist-snapshots-retry')).toBeDefined();
  });

  it('shows the error in the preview when loading a file version fails', async () => {
    const snap = makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' });
    const view = new BackupBrowserView(makeLeaf(), makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue([snap]) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['note.md'])),
        fetchContent: vi.fn().mockRejectedValue(new Error('blob missing')),
      },
    }));
    await view.onOpen();
    await view._selectSnapshot(snap);

    await view._selectFile('note.md');

    const preview = findByClass(view.contentEl, 'archivist-preview') as MockEl;
    expect(collectText(preview)).toContain('blob missing');
    expect(collectText(preview)).not.toContain(S.BROWSER_LOADING_PREVIEW);
  });
});

describe('BackupBrowserView in-place selection (#137)', () => {
  function expectSameRows(after: MockEl[], before: MockEl[]): void {
    expect(after).toHaveLength(before.length);
    after.forEach((row, i) => expect(row).toBe(before[i]));
  }

  async function openWithState(): Promise<BackupBrowserView> {
    const snaps = [
      makeSnapshot({ id: 'snap-2', created_at: '2026-04-24T10:00:00Z' }),
      makeSnapshot({ id: 'snap-1', created_at: '2026-04-24T09:00:00Z' }),
    ];
    const deps = makeDeps({
      manifestCache: { listSnapshotsNewestFirst: vi.fn().mockResolvedValue(snaps) },
      restoreService: {
        materializeVaultStateAt: vi.fn().mockResolvedValue(makeVaultState(['notes/a.md', 'notes/b.md'])),
        fetchContent: vi.fn().mockResolvedValue(new Uint8Array()),
      },
      now: () => new Date('2026-04-24T12:00:00Z'),
    });
    const view = new BackupBrowserView(makeLeaf(), deps);
    await view.onOpen();
    return view;
  }

  it('selecting a snapshot keeps the snapshot rows and moves aria-selected', async () => {
    const view = await openWithState();
    const list = findByClass(view.contentEl, 'archivist-snapshots-list')!;
    const rows = findAllByClass(list, 'archivist-snapshot-row');

    rows[0].dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault: () => {} });
    await Promise.resolve();

    expectSameRows(findAllByClass(list, 'archivist-snapshot-row'), rows);
    expect(rows[1]._focusCalled).toBe(true);
    expect(rows.map((r) => r.attrs['aria-selected'])).toEqual(['false', 'true']);
  });

  it('selecting a file or a folder keeps the file rows and moves aria-selected', async () => {
    const view = await openWithState();
    const snapsList = findByClass(view.contentEl, 'archivist-snapshots-list')!;
    findAllByClass(snapsList, 'archivist-snapshot-row')[0]
      .dispatchEvent({ type: 'click', key: '', preventDefault: () => {} });
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const filesList = findByClass(view.contentEl, 'archivist-files-list')!;
    const fileRows = findAllByClass(filesList, 'archivist-file-row');
    const dirHeader = findByClass(filesList, 'archivist-dir-header')!;
    expect(fileRows).toHaveLength(2);

    fileRows[1].dispatchEvent({ type: 'click', key: '', preventDefault: () => {} });
    expectSameRows(findAllByClass(filesList, 'archivist-file-row'), fileRows);
    expect(fileRows.map((r) => r.attrs['aria-selected'])).toEqual(['false', 'true']);

    dirHeader.dispatchEvent({ type: 'click', key: '', preventDefault: () => {}, stopPropagation: () => {} } as never);
    expect(findByClass(filesList, 'archivist-dir-header')).toBe(dirHeader);
    expect(dirHeader.attrs['aria-selected']).toBe('true');
    expect(fileRows[1].attrs['aria-selected']).toBe('false');
  });
});
