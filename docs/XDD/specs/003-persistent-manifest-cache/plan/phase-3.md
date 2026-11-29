---
title: "Phase 3: UI and wiring"
status: completed
version: "1.0"
phase: 3
---

# Phase 3: UI and wiring

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Integration Points]`
- `[ref: SDD/User Interface & UX]` (states, progress line, arrow keys, clear button wireframe)
- `[ref: SDD/Runtime View — Primary Flow, Show history, Clear, Backup commits on this device]`
- `[ref: SDD/Implementation Gotchas]` `[ref: SDD/Technical Debt]`
- `src/main.ts`:
  - l.441-528 wiring;
  - l.660-720 backup run;
  - l.1048 and l.1464 adoption;
  - l.1145-1188 show history;
  - l.1209-1253 diagnostics;
  - l.1260-1305 settings context;
  - l.1287-1291 disconnect.
- `src/services/BackupService.ts` (runFull l.342, runIncremental l.454, commitSnapshot l.745-773), `src/services/VaultIdentity.ts`
- `src/ui/FileVersionsView.ts`, `src/ui/rowSelection.ts`, `src/ui/loadingState.ts`, `src/services/BackupProgress.ts` (throttle shape, l.47-57)
- `src/ui/settings/sections/Advanced.ts`, `src/ui/settings/sections/Dropbox.ts` (actionRow + confirm pattern), `src/ui/settings/context.ts`
- `src/ui/DiagnosticsModal.ts`, `src/ui/strings.ts`, `tests/fixtures/obsidian-mock.ts` (MockEl)

**Key Decisions**:
- ADR-4: after a local commit the cache gets `applyCommittedSnapshot`. Retention, repair and vault id changes call `invalidateIndex()`.
- ADR-5/7: the view renders `HistoryLoader` events and only ever appends rows. Show history opens its modal when loading completes.
- ADR-9: disconnect clears the cache. The clear button is always visible, and the context field is required.

**Dependencies**:
- Phase 2 complete.
- Run sequentially: T3.1 → T3.2 → T3.3 → T3.4 → T3.5.
- Shared files: `src/main.ts` (T3.1, T3.3, T3.4, T3.5) and `src/ui/strings.ts` (T3.2, T3.3, T3.4).

---

## Tasks

Connects the cache and loader to Obsidian: wiring, the progressive File versions view, show history, the clear button and diagnostics.

- [x] **T3.1 Wiring: persistence, backup commit, adoption hook, disconnect** `[activity: integration]`

  1. Prime: `[ref: SDD/Integration Points]` `[ref: SDD/ADR-4]` `[ref: SDD/ADR-9]` `[ref: SDD/Technical Debt; resolvePluginDir]`
  2. Test:
     - **Plugin folder:**
       - `resolvePluginDir(plugin)` returns `manifest.dir`, or the `configDir/plugins/<id>` fallback;
       - `PluginStore` and `LegacyTokenMigration` use it, and their existing tests stay green.
     - **BackupService results:**
       - `runFull` and `runIncremental` return `committed: { entry, manifest, indexRebuilt }` when a snapshot was committed;
       - no `committed` on no-change runs;
       - `indexRebuilt` is true only on the self-heal path.
     - **Cache calls after a backup** (lifecycle test or harness):
       - with `committed` set: `applyCommittedSnapshot` is called and no index download follows;
       - with `indexRebuilt`: `invalidateIndex()`;
       - on a no-change run: nothing.
     - **Other invalidation sites:**
       - retention and repair invalidators map to `invalidateIndex()`;
       - `VaultIdentity` calls `onVaultIdChanged` on every `saveVaultId` (adoption and regeneration), which triggers `invalidateIndex()`;
       - a backup run that throws after the index append triggers `invalidateIndex()`.
     - **Disconnect:** `clearAll()` runs after the tokens are cleared.
     - **Storage location:** the cache writes only under `<pluginDir>/manifest-cache/` and never calls `saveData`.
     - **Test harness:** the integration harness accepts an injected fake adapter and Dropbox store (one per fixture, no shared state) and constructs the cache with `persistence`.
  3. Implement:
     - **Plugin folder:** export `resolvePluginDir` from `src/infra/PluginStore.ts` and reuse it in both existing places.
     - **Cache construction:** construct `ManifestDiskStore` and pass `persistence: { store, getIdentity: async () => ({ vaultPrefix, vaultId: await pluginStore.loadVaultId() }) }`.
     - **Backup:** add the additive `committed` return field in `BackupService`, threading the committed entry and `indexRebuilt` up from `commitSnapshot` (l.725-775, today `void`) and `appendToIndexWithSelfHeal` (l.787, today `void`). In main.ts, switch the post-backup call to `applyCommittedSnapshot` / `invalidateIndex` as described, and call `invalidateIndex()` in the backup catch path (l.719ff).
     - **Vault id changes:** add the `onVaultIdChanged` hook to the `VaultIdentity` deps (late-bound) and fire it wherever `saveVaultId` runs (`VaultIdentity.ts:91`, `:119`), which covers adoption and the regeneration inside `checkConsistency`.
     - **Disconnect:** call `clearAll()` in the disconnect flow.
     - **Loader:** construct one `HistoryLoader` and pass it to the `FileVersionsView` deps and to show history.
  4. Validate: all tests; lint; typecheck; build
  5. Success:
     - [x] Cache persists in the plugin folder only `[ref: PRD/F1.3]`
     - [x] Local backups keep the cache and need no index download `[ref: PRD/F2.3]` `[ref: PRD/F2.5]`
     - [x] Adoption cannot reuse another vault's copies `[ref: PRD/F5.4]`
     - [x] Disconnect clears the cache `[ref: PRD/F6.7]`

  - **Carried over from phase 2 validation:** `applyCommittedSnapshot` persists its seed without waiting for the identity check, so on the very first commit (no `meta.json`) the seed is wasted by the first reset. Either gate the persist on `disk.ready()` here, or accept it with a comment.

- [x] **T3.2 Progressive File versions view** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/User Interface & UX]` `[ref: SDD/Runtime View; Primary Flow]`; `src/ui/FileVersionsView.ts` l.235-463; `tests/ui/file-versions-view.test.ts` (setup l.113-125, ~20 tests mocking `listVersionsForPath`)
  2. Test (`tests/ui/file-versions-view.test.ts`). Setup: the fake loader is the real `HistoryLoader` over a deferred fake `HistorySource`. Extend MockEl with an `activeElement`/`contains` seam and a recorded `scrollTop` setter.
     - **Append only:**
       - children only grow, and earlier row elements stay the same objects (`toBe`);
       - after the first batch, `empty()` and `rowSelection.clearRows()` are not called;
       - selection and `scrollTop` are unchanged.
     - **Auto-select:**
       - the first version is auto-selected once, and later batches never change the selection;
       - `focus()` is called only when the list already had focus.
     - **Arrow keys:** capture the handler of a batch-1 row, append batch 2, press ArrowDown on the last batch-1 row: focus moves to the first batch-2 row. ArrowUp likewise.
     - **Renames:** a row with `priorPath` arriving in a later batch renders "renamed from …".
     - **Progress line** (`historyProgress.ts`, injected `now`/`schedule`/`clear`):
       - the first update is immediate, then at most one per 1000 ms, then a trailing final flush;
       - a burst of 100 `onProgress` calls within 1 s gives at most 2 DOM updates;
       - the trailing timer is cleared on completion and on close, and no late write hits a detached element;
       - the element has `role=status aria-live=polite` and sits outside the listbox;
       - `aria-busy` is true while loading and false after.
     - **Final states:**
       - "No versions" appears only after completion with zero versions;
       - `failed > 0` shows the partial note next to the versions;
       - an index failure shows the existing error state. The old "ChainError from listVersionsForPath" test is replaced, because the walker cannot throw.
     - **Abort:** a path switch or closing the view aborts the load, and late events change nothing.
  3. Implement:
     - `src/ui/historyProgress.ts` (why-comment header, shaped like the `BackupProgress` throttle);
     - replace `_loadVersionEntries` and the full re-render with `HistoryLoader.load` plus incremental append;
     - compute the arrow-key neighbours at key time;
     - remove `listVersionsForPath` from `FileVersionsViewDeps.restoreService`;
     - strings `FILE_VERSIONS_PROGRESS(checked, total)` and `FILE_VERSIONS_PARTIAL(failed)`;
     - rewrite the `historyCache` test helper and its call sites.
  4. Validate: UI tests including the existing #137/#138 tests; lint; typecheck; `src/ui/FileVersionsView.ts` stays at or below 571 lines
  5. Success:
     - [x] First versions visible early, newest selected `[ref: PRD/F3.1]` (timing verified in the T4.3 live check)
     - [x] Append-only with stable selection, focus and scroll `[ref: PRD/F3.2]`
     - [x] Arrow keys reach appended rows `[ref: PRD/F3.3]`
     - [x] Calm progress announcement `[ref: PRD/F3.4]`
     - [x] Correct loading, empty and partial states `[ref: PRD/F3.5]` `[ref: PRD/F3.6]` `[ref: PRD/F3.7]`
     - [x] Renames shown correctly in later batches `[ref: PRD/F3.8]`
     - [x] Abort on note switch or close `[ref: PRD/F3.9]`

- [x] **T3.3 Show history via HistoryLoader** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/Runtime View; Secondary Flow: Show history]` `[ref: SDD/ADR-7]`; `src/main.ts` l.1145-1188; `registerShowHistoryCommand` (`src/ui/Commands.ts:111`)
  2. Test (`src/ui/fileHistoryOpener.ts`, injected `now`/`schedule`/`clear`):
     - **Notice timing:**
       - completion at 499 ms, then advance 5 s: no notice ever appears;
       - completion at exactly 500 ms;
       - failure before 500 ms: no notice;
       - failure after the notice: the notice is hidden, then `S.TOAST_ERROR_GENERIC` appears, and no modal opens.
     - **Success:** the modal opens with `result.versions`, and `getTier` uses `result.snapshots`.
     - **Abort:** plugin unload or the total deadline (60 s) aborts the load, hides the notice and opens no modal.
     - **Logging:** no `path` field is logged.
  3. Implement:
     - the opener (why-comment header) plus the `main.ts` call site, and the string `HISTORY_COLLECTING`;
     - then remove `ManifestCache.loadManifestsForHistory` and its tests, since no callers remain.
  4. Validate: tests; lint; typecheck
  5. Success:
     - [x] Progress notice during long collection `[ref: PRD/F4.1]`
     - [x] Warm cache opens without downloads `[ref: PRD/F4.2]` (end to end in T4.2)
     - [x] Errors replace the notice, no empty modal `[ref: PRD/F4.3]`

  - **Carried over from phase 2 validation:** `ManifestFetch` throws a `PathError` whose message embeds the parse error text, which can quote vault paths. The show-history and view catch paths must log by `errCode` only, never `message`.

- [x] **T3.4 Clear button in Settings → Advanced** `[activity: frontend-ui]`

  1. Prime:
     - `[ref: SDD/User Interface & UX; clear button]` `[ref: SDD/Runtime View; Clear]` `[ref: SDD/ADR-9]`
     - `Dropbox.ts` (Disconnect pattern), `Advanced.ts`, `context.ts`
     - settings tests:
       - `settings-notifications-advanced.test.ts`, `settings-dropbox.test.ts`, `settings-tab.test.ts`;
       - `settings-fresh-onchange.test.ts`, `settings-retention.test.ts`, `settings-tab.integration.test.ts`;
       - `settings-definition-builder.test.ts`, `settings-backup-schedule.test.ts`, `settings-search-aliases.test.ts`.
  2. Test:
     - **Button:** Advanced always renders a destructive `actionRow` "Clear local manifest cache" with a description, connected or not.
     - **Confirm:**
       - a click calls `ctx.confirm` with the title, body, ok and cancel strings. Cancel as the default is guaranteed by `openConfirm` (`tests/ui/confirm-modal.test.ts:87`);
       - cancel: `ctx.manifestCache.clear` is not called;
       - confirm: it is called.
     - **Notices:**
       - main.ts wiring: `clear()` calls `clearAll()` and shows `S.MANIFEST_CACHE_CLEARED`;
       - with `failed > 0` it shows `S.MANIFEST_CACHE_CLEAR_PARTIAL` (count-free since T3.5), naming the folder.
       - disconnect: when `disconnectWithCacheClear` returns `failed > 0`, main.ts shows the same partial notice (moved here from T3.1, SDD Error Handling "shown like a partial clear").
     - **Fixtures:** all nine settings test fixtures gain the required `manifestCache` stub.
  3. Implement:
     - the required `manifestCache: { clear(): Promise<void> }` in `SettingsContext`;
     - the action row;
     - main.ts wiring with the notice;
     - strings `MANIFEST_CACHE_CLEAR_*`, `MANIFEST_CACHE_CLEARED` and `MANIFEST_CACHE_CLEAR_PARTIAL`, plus search aliases.
  4. Validate: tests; lint; typecheck, including an ad-hoc test typecheck for the nine fixtures
  5. Success:
     - [x] Button always visible with explanation `[ref: PRD/F6.1]`
     - [x] Confirm with Cancel default; cancel is a no-op `[ref: PRD/F6.2]` `[ref: PRD/F6.4]`
     - [x] Success and partial notices `[ref: PRD/F6.3]` `[ref: PRD/F6.6]`
     - [x] Disconnect shows the partial notice when the cache clear partly fails `[ref: PRD/F6.7]` `[ref: SDD/Error Handling]`

- [x] **T3.5 Diagnostics lines** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/Interface Specifications; DiagnosticsModal]`; `src/ui/DiagnosticsModal.ts` l.40, l.88-142; `tests/ui/diagnostics-modal.test.ts` (l.46, l.85)
  2. Test:
     - **Report content:** the report shows:
       - disk count and size via `formatBytes`, or "not available" without disk;
       - memory entries, weight and budget;
       - session counts from memory, disk and Dropbox;
       - rejected copies.
     - **Privacy:** no sentinel or path content appears.
     - **Existing test:** the pinned line at `:85` is updated.
  3. Implement: extend `DiagnosticsInput.manifestCache`, and feed it from `getStats()` + `await getDiskStats()` in main.ts.
  4. Validate: tests; lint; typecheck
  5. Success:
     - [x] Saved count and size reported `[ref: PRD/F7.1]`
     - [x] Session source counts reported `[ref: PRD/F7.2]`
     - [x] Metadata only `[ref: PRD/F7.3]`

- [x] **T3.6 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`.
  - Grep `src/` and `tests/` for `invalidate()` and `loadManifestsForHistory`; none may remain.
  - Check SDD Features 3, 4, 6 and 7 against tests.
  - `FileVersionsView.ts` stays at or below 571 lines.
  - `[ref: SDD/Acceptance Criteria; Features 3, 4, 6, 7]` `[ref: SDD/Technical Debt]`
