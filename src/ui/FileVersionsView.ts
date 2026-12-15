// FileVersionsView — per-file version browser as a 3-column ItemView.
//
// Sister surface to BackupBrowserView. Where the Backup Browser pivots on
// snapshots and lists files within them, this view pivots on a single file
// and lists every snapshot that holds a version of it.
//
// Layout: [File info] | [Versions list] | [Preview + Restore]
//
// Stale-async pattern (mirrors BackupBrowserView Fix 1 + Fix 3):
//   - `_closed` flag flips true on onClose; every continuation bails
//     before touching DOM after a close.
//   - Each selection takes a generation token BEFORE every await; a newer
//     selection, a note switch or a close bumps it, so a late fetch bails.
//     Snapshot ids alone collide: one snapshot often holds both notes.
//
// Versions stream in through HistoryLoader (spec 003): rows are only ever
// appended, so selection, focus and scroll survive each batch. A manifest
// that fails is counted and named in a partial note, never fatal.

import { ItemView, MarkdownRenderChild, type WorkspaceLeaf, type App } from 'obsidian';
import type { SnapshotTier } from '../model/SnapshotIndex';
import type { TierLookup } from '../services/retention/evaluator';
import type { HistoryLoader } from '../services/HistoryLoader';
import type { VersionEntry } from '../services/RestoreService';
import { ChainError } from '../model/Errors';
import {
  renderPreview,
  type PreviewContainerEl,
  type PreviewAdvisoryNoticeCenter,
} from './PreviewPane';
import { ConfirmRestoreModal } from './ConfirmRestoreModal';
import { computeMissingDirs } from './FileHistoryModal';
import { formatBytes } from '../util/format';
import { mapRestoreErrorToToast } from './restoreErrorToast';
import { S } from './strings';
import { formatSnapshotTimestamp } from './format';
import { renderLoading, type ScheduleFn } from './loadingState';
import { RowSelection } from './rowSelection';
import { createHistoryProgress, type HistoryProgress } from './historyProgress';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * View-type constant. **Frozen** — Obsidian persists this string in
 * `workspace.json` the first time a user opens the view; renaming it will
 * silently drop the saved leaf on next load. Any rename requires an
 * `onload` migration that converts stale leaf states.
 */
export const FILE_VERSIONS_VIEW_TYPE = 'archivist-file-versions';

export interface FileVersionsViewState {
  path: string;
}

export interface FileVersionsRestoreServiceSubset {
  fetchContent(snapshotId: string, path: string): Promise<Uint8Array>;
}

export interface FileVersionsRestoreOpsSubset {
  restoreInPlace(path: string, snapshotId: string): Promise<unknown>;
  restoreAsCopy(path: string, snapshotId: string): Promise<unknown>;
}

export interface FileVersionsViewDeps {
  restoreService: FileVersionsRestoreServiceSubset;
  /** The plugin-wide loader shared with Show history; streams the versions (#134). */
  historyLoader: Pick<HistoryLoader, 'load'>;
  restoreOperations: FileVersionsRestoreOpsSubset;
  noticeCenter: PreviewAdvisoryNoticeCenter;
  /** Returns true when the given vault-relative path exists in the live vault. */
  vaultHasPath: (path: string) => boolean;
  /** Toast surface for restore success / error messages. */
  notify?: (message: string) => void;
  /** Timer for the slow-load hint (#140). Without it the hint is skipped. */
  schedule?: ScheduleFn;
  /** Inject app for tests; ItemView sets it from the leaf in production. */
  app?: App;
  /** Tier label lookup for the version rows; omitted → no tier tags (#99). */
  tiersFor?: TierLookup;
}

// ---------------------------------------------------------------------------
// Pure helpers — exported for tests
// ---------------------------------------------------------------------------

/**
 * Tier label for a snapshot row. Mirrors the labels used in BackupBrowserView
 * so the two views read the same to the user.
 */
export function fvTierLabel(tier: SnapshotTier | null | undefined): string | null {
  if (tier === 'daily') return S.BROWSER_TIER_DAILY;
  if (tier === 'monthly') return S.BROWSER_TIER_MONTHLY;
  if (tier === 'never_prune') return S.BROWSER_TIER_NEVER_PRUNE;
  return null;
}

// ---------------------------------------------------------------------------
// FileVersionsView
// ---------------------------------------------------------------------------

export class FileVersionsView extends ItemView {
  private readonly deps: FileVersionsViewDeps;

  private currentPath: string | null = null;
  private versions: VersionEntry[] = [];
  /** snapshot_id → tier (from deps.tiersFor) for tier-tag rendering. */
  private tierByID: ReadonlyMap<string, SnapshotTier> = new Map();
  /** Bumped by every selection, note switch and close; stale previews bail on it. */
  private selectGen = 0;
  /** aria-selected on the version rows, keyed by snapshot id (#137). */
  private readonly rowSelection = new RowSelection();
  /**
   * The Component scoping the currently-rendered preview. We unload it
   * before rendering a new preview so each render does not leak a
   * MarkdownRenderChild — `previewColEl.empty()` removes DOM nodes but the
   * View still holds Component refs in its child list otherwise.
   */
  private _activeRenderChild: MarkdownRenderChild | null = null;
  /** The running history load and its progress throttle; replaced per path. */
  private loadAbort: AbortController | null = null;
  private progress: HistoryProgress | null = null;

  // Column shells
  private fileColEl!: HTMLElement;
  private snapshotsListEl!: HTMLElement;
  /** Progress line and partial note: a live region outside the listbox. */
  private statusEl!: HTMLElement;
  private previewColEl!: HTMLElement;

  private _closed = false;

  constructor(leaf: WorkspaceLeaf, deps: FileVersionsViewDeps) {
    super(leaf);
    this.deps = deps;
    if (deps.app) this.app = deps.app;
  }

  getViewType(): string {
    return FILE_VERSIONS_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.currentPath
      ? `${S.FILE_VERSIONS_TAB_TITLE} — ${basename(this.currentPath)}`
      : S.FILE_VERSIONS_TAB_TITLE;
  }

  getIcon(): string {
    return 'history';
  }

  async setState(state: FileVersionsViewState, _result: unknown): Promise<void> {
    if (state && typeof state.path === 'string' && state.path !== this.currentPath) {
      this.currentPath = state.path;
      // Re-render and reload versions for the new path. Safe to call before
      // onOpen runs; _renderShell guards against missing DOM.
      if (this.fileColEl) {
        await this._renderForCurrentPath();
      }
    }
  }

  getState(): Record<string, unknown> {
    return { path: this.currentPath ?? '' };
  }

  async onOpen(): Promise<void> {
    this._closed = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('archivist-fv');

    const columns = contentEl.createDiv({ cls: 'archivist-fv-columns' });

    this.fileColEl = columns.createDiv({ cls: 'archivist-fv-file' });
    this.fileColEl.createEl('h3', { text: S.FILE_VERSIONS_COL_FILE });

    const snapshotsCol = columns.createDiv({ cls: 'archivist-fv-snapshots' });
    snapshotsCol.createEl('h3', {
      text: S.FILE_VERSIONS_COL_SNAPSHOTS,
      attr: { id: 'archivist-fv-snapshots-label' },
    });
    this.statusEl = snapshotsCol.createDiv({
      cls: 'archivist-fv-progress',
      attr: { role: 'status', 'aria-live': 'polite' },
    });
    this.snapshotsListEl = snapshotsCol.createDiv({
      cls: 'archivist-fv-snapshots-list',
      attr: {
        tabindex: '0',
        role: 'listbox',
        'aria-labelledby': 'archivist-fv-snapshots-label',
      },
    });
    // Roving-tabindex bridge: when the user tabs INTO the listbox container
    // and presses Arrow keys, focus the first (or last on ArrowUp) row.
    // Without this, the user lands on the container with no path to the
    // rows themselves — keyboard-trap.
    this.snapshotsListEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const rows = Array.from(
        this.snapshotsListEl.querySelectorAll<HTMLElement>('.archivist-fv-snapshot-row'),
      );
      if (rows.length === 0) return;
      // If focus is already on a row inside the list, let the row's own
      // handler take over.
      if (rows.includes(activeDocument.activeElement as HTMLElement)) return;
      e.preventDefault();
      const target = e.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1];
      target.focus();
    });

    this.previewColEl = columns.createDiv({
      cls: 'archivist-fv-preview',
      attr: { tabindex: '0' },
    });
    // Note: per-version timestamp is rendered as a `role=status` element
    // below this static heading, NOT as a replacement for the heading.
    // Heading-nav users (NVDA/JAWS H key) keep a stable structural anchor;
    // the live region announces each selection without overloading the
    // heading semantics.
    this.previewColEl.createEl('h3', { text: S.FILE_VERSIONS_COL_PREVIEW });

    if (this.currentPath) {
      await this._renderForCurrentPath();
    }
  }

  onClose(): Promise<void> {
    this._closed = true;
    this.selectGen++;
    this.loadAbort?.abort();
    this.progress?.stop();
    this._unloadActiveRenderChild();
    this.contentEl.empty();
    return Promise.resolve();
  }

  // -------------------------------------------------------------------------
  // Rendering — pieces the columns from current state
  // -------------------------------------------------------------------------

  private async _renderForCurrentPath(): Promise<void> {
    const path = this.currentPath;
    if (!path) return;
    this._renderFileInfo(path);
    const signal = this._startLoad();
    const progress = this.progress;
    try {
      const result = await this.deps.historyLoader.load(path, {
        onSnapshots: (snapshots) => {
          this.tierByID = this.deps.tiersFor?.(snapshots) ?? new Map();
        },
        onVersions: (batch) => this._appendVersions(batch),
        onProgress: (checked, total) => progress?.update(checked, total),
      }, signal);
      if (!result.aborted && !signal.aborted) this._finishLoad(result.failed);
    } catch (err) {
      // Only an index failure rejects; per-manifest failures are counted.
      if (signal.aborted) return;
      this._endLoading();
      this._renderSnapshotsError(err);
    }
  }

  /** Abort the previous load and reset the list to its loading state. */
  private _startLoad(): AbortSignal {
    this.loadAbort?.abort();
    this.progress?.stop();
    this.loadAbort = new AbortController();
    this.versions = [];
    this.selectGen++;
    this.rowSelection.clearRows();
    this.rowSelection.select(null);
    this.snapshotsListEl.empty();
    this._unloadActiveRenderChild();
    this._renderPreviewEmpty();
    this.snapshotsListEl.setAttribute('aria-busy', 'true');
    this.statusEl.empty();
    // Shown until the index total is known; the first count replaces it.
    renderLoading(this.statusEl, S.FILE_VERSIONS_LOADING, this.deps.schedule);
    this.progress = createHistoryProgress((checked, total) => {
      this.statusEl.empty();
      this.statusEl.createEl('p', { text: S.FILE_VERSIONS_PROGRESS(checked, total), cls: 'archivist-loading' });
    });
    return this.loadAbort.signal;
  }

  /** Add delivered versions below the existing rows; auto-select the very first one once. */
  private _appendVersions(batch: VersionEntry[]): void {
    const isFirst = this.versions.length === 0;
    const listHadFocus = this.snapshotsListEl.contains(activeDocument.activeElement);
    const rows = batch.map((entry) => this._renderVersionRow(entry));
    this.versions.push(...batch);
    if (!isFirst) return;
    void this._selectVersion(batch[0]);
    // Never pull focus from elsewhere; only follow it when the user is already in the list.
    if (listHadFocus) rows[0].focus();
  }

  /** Loading finished: drop the progress line, then show the partial note or empty state. */
  private _finishLoad(failed: number): void {
    this._endLoading();
    if (failed > 0) {
      this.statusEl.createEl('p', { text: S.FILE_VERSIONS_PARTIAL(failed), cls: 'archivist-loading' });
    }
    if (this.versions.length > 0) return;
    this.snapshotsListEl.createEl('p', { text: S.FILE_VERSIONS_EMPTY, cls: 'archivist-loading' });
    this._renderPreviewEmpty();
  }

  private _endLoading(): void {
    this.progress?.stop();
    this.progress = null;
    this.snapshotsListEl.setAttribute('aria-busy', 'false');
    this.statusEl.empty();
  }

  private _renderFileInfo(path: string): void {
    // Keep the header h3 (col title), append/replace info block underneath.
    this.fileColEl.empty();
    this.fileColEl.createEl('h3', { text: S.FILE_VERSIONS_COL_FILE });
    const slash = path.lastIndexOf('/');
    const base = slash >= 0 ? path.slice(slash + 1) : path;
    this.fileColEl.createEl('p', { text: base, cls: 'archivist-fv-file-basename' });
    if (slash >= 0) {
      this.fileColEl.createEl('p', { text: path, cls: 'archivist-fv-file-path' });
    }
    const live = this.deps.vaultHasPath(path) ? S.FILE_VERSIONS_LIVE_LABEL : S.FILE_VERSIONS_LIVE_MISSING;
    this.fileColEl.createEl('p', { text: live, cls: 'archivist-fv-file-live' });
  }

  private _renderVersionRow(entry: VersionEntry): HTMLElement {
    const row = this.snapshotsListEl.createDiv({ cls: 'archivist-fv-snapshot-row' });
    row.setAttribute('tabindex', '-1');
    row.setAttribute('role', 'option');
    this.rowSelection.addRow(entry.snapshot_id, row);

    // The visible parts double as the row's aria-label (#135): screen
    // readers do not reliably read a role="option" subtree, so the
    // renamed-from note could otherwise go unannounced.
    const ts = formatSnapshotTimestamp(new Date(entry.created_at));
    const size = formatBytes(entry.size);
    const labelParts = [ts, size];
    row.createSpan({
      text: `${ts} · ${size}`,
      cls: 'archivist-fv-snapshot-meta',
    });
    const tier = fvTierLabel(this.tierByID.get(entry.snapshot_id) ?? null);
    if (tier) {
      row.createSpan({ text: tier, cls: 'archivist-fv-snapshot-tier' });
      labelParts.push(tier);
    }
    if (entry.priorPath && entry.renamedAt) {
      const renamed = S.FILE_HISTORY_RENAMED_FROM(entry.priorPath, entry.renamedAt.slice(0, 10));
      row.createSpan({ text: renamed, cls: 'archivist-fv-snapshot-renamed' });
      labelParts.push(renamed);
    }
    row.setAttribute('aria-label', labelParts.join(', '));

    row.addEventListener('click', () => {
      void this._selectVersion(entry);
    });
    row.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // Swallow the arrow even at either end of the list, so the browser
        // does not scroll the column instead of moving the selection.
        e.preventDefault();
        this._moveSelection(entry, e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void this._selectVersion(entry);
      }
    });
    return row;
  }

  /** The neighbour is looked up at key time, so rows appended later are reachable. */
  private _moveSelection(from: VersionEntry, step: 1 | -1): void {
    const next = this.versions.indexOf(from) + step;
    const rows = this.snapshotsListEl.querySelectorAll<HTMLElement>('.archivist-fv-snapshot-row');
    if (next < 0 || next >= rows.length) return;
    rows[next].focus();
    void this._selectVersion(this.versions[next]);
  }

  // -------------------------------------------------------------------------
  // Selection + preview
  // -------------------------------------------------------------------------

  private async _selectVersion(entry: VersionEntry): Promise<void> {
    const gen = ++this.selectGen;
    // Only the previous and the new row change; rebuilding the list would
    // also detach the row that arrow-key navigation just focused.
    this.rowSelection.select(entry.snapshot_id);

    this.previewColEl.empty();
    this.previewColEl.createEl('h3', { text: S.FILE_VERSIONS_COL_PREVIEW });
    this.previewColEl.createEl('p', {
      text: formatSnapshotTimestamp(new Date(entry.created_at)),
      cls: 'archivist-fv-preview-timestamp',
      attr: { role: 'status', 'aria-live': 'polite' },
    });
    renderLoading(this.previewColEl, S.BROWSER_LOADING_PREVIEW, this.deps.schedule);

    let bytes: Uint8Array;
    try {
      bytes = await this.deps.restoreService.fetchContent(entry.snapshot_id, entry.path);
    } catch (err) {
      if (!this._isStale(gen)) this._renderPreviewError(err);
      return;
    }
    if (this._isStale(gen)) return;

    this.previewColEl.empty();
    this.previewColEl.createEl('h3', { text: S.FILE_VERSIONS_COL_PREVIEW });
    this.previewColEl.createEl('p', {
      text: formatSnapshotTimestamp(new Date(entry.created_at)),
      cls: 'archivist-fv-preview-timestamp',
      attr: { role: 'status', 'aria-live': 'polite' },
    });

    // Unload the previous renderChild before adding a new one. previewColEl.
    // empty() above clears the DOM but does not detach Component children
    // from the view; without this unload, every selection click leaks a
    // MarkdownRenderChild for the lifetime of the view.
    this._unloadActiveRenderChild();
    const previewContent = this.previewColEl.createDiv({ cls: 'archivist-preview-content' });
    const renderChild = new MarkdownRenderChild(previewContent);
    this.addChild(renderChild);
    this._activeRenderChild = renderChild;
    try {
      await renderPreview(
        this.app,
        previewContent as unknown as PreviewContainerEl,
        bytes,
        entry.path,
        renderChild,
      );
    } catch (err) {
      this._releaseRenderChild(renderChild);
      if (!this._isStale(gen)) this._renderPreviewError(err);
      return;
    }
    if (this._isStale(gen)) return this._releaseRenderChild(renderChild);
    this._renderPreviewActions(entry);
  }

  private _isStale(gen: number): boolean {
    return this._closed || gen !== this.selectGen;
  }

  /** A newer preview may own the slot by now; only unload the child if it is still current. */
  private _releaseRenderChild(child: MarkdownRenderChild): void {
    if (this._activeRenderChild === child) this._unloadActiveRenderChild();
  }

  private _unloadActiveRenderChild(): void {
    if (this._activeRenderChild) {
      this._activeRenderChild.unload();
      this._activeRenderChild = null;
    }
  }

  private _renderPreviewActions(entry: VersionEntry): void {
    const actions = this.previewColEl.createDiv({ cls: 'archivist-fv-preview-actions' });
    const targetPath = entry.currentPath;
    const targetBasename = basename(targetPath);
    const ts = formatSnapshotTimestamp(new Date(entry.created_at));
    const inPlaceBtn = actions.createEl('button', { text: S.BROWSER_RESTORE_IN_PLACE });
    inPlaceBtn.setAttribute(
      'aria-label',
      `Restore ${targetBasename} in place from snapshot ${ts}`,
    );
    const asCopyBtn = actions.createEl('button', { text: S.BROWSER_RESTORE_TO_LOCATION });
    asCopyBtn.setAttribute(
      'aria-label',
      `Restore ${targetBasename} to a new location from snapshot ${ts}`,
    );

    inPlaceBtn.addEventListener('click', () => {
      const missingDirs = computeMissingDirs(targetPath, this.deps.vaultHasPath);
      new ConfirmRestoreModal(this.app, {
        filePath: targetPath,
        timestamp: ts,
        size: formatBytes(entry.size),
        missingDirs,
        onConfirm: () => {
          void this.deps.restoreOperations
            .restoreInPlace(targetPath, entry.snapshot_id)
            .then(() => this.deps.notify?.(S.TOAST_RESTORE_DONE))
            .catch((err: unknown) => {
              this.deps.notify?.(mapRestoreErrorToToast(err));
            });
        },
        onCancel: () => {},
      }).open();
    });

    asCopyBtn.addEventListener('click', () => {
      // Symmetric with in-place: confirm before any write so a misclick
      // (or an AT-tab-and-Enter) cannot create a sibling file silently.
      // The body explains that this branch creates a copy, not an
      // overwrite, which is materially different from the in-place
      // confirm — pass via customBody so the modal title stays neutral.
      new ConfirmRestoreModal(this.app, {
        filePath: targetPath,
        timestamp: ts,
        size: formatBytes(entry.size),
        missingDirs: [],
        customBody: S.CONFIRM_RESTORE_AS_COPY_BODY(targetPath, ts),
        onConfirm: () => {
          void this.deps.restoreOperations
            .restoreAsCopy(targetPath, entry.snapshot_id)
            .then(() => this.deps.notify?.(S.TOAST_RESTORE_DONE))
            .catch((err: unknown) => {
              this.deps.notify?.(mapRestoreErrorToToast(err));
            });
        },
        onCancel: () => {},
      }).open();
    });
  }

  private _renderPreviewEmpty(): void {
    this.previewColEl.empty();
    this.previewColEl.createEl('h3', { text: S.FILE_VERSIONS_COL_PREVIEW });
    this.previewColEl.createEl('p', {
      text: S.FILE_VERSIONS_NO_SELECTION,
      cls: 'archivist-loading',
    });
  }

  private _renderPreviewError(err: unknown): void {
    this.previewColEl.empty();
    if (err instanceof ChainError && err.code === 'CHAIN_BROKEN') {
      this.previewColEl.createEl('p', {
        text: S.BROWSER_ERROR_CHAIN_BROKEN,
        cls: 'archivist-error',
      });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    this.previewColEl.createEl('p', { text: msg, cls: 'archivist-error' });
  }

  private _renderSnapshotsError(err: unknown): void {
    this.snapshotsListEl.empty();
    if (err instanceof ChainError && err.code === 'CHAIN_BROKEN') {
      this.snapshotsListEl.createEl('p', {
        text: S.BROWSER_ERROR_CHAIN_BROKEN,
        cls: 'archivist-error',
      });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    this.snapshotsListEl.createEl('p', { text: msg, cls: 'archivist-error' });
  }
}

function basename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}
