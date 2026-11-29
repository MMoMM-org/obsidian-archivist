---
title: "Phase 3: UI and wiring"
status: pending
version: "1.0"
phase: 3
---

# Phase 3: UI and wiring

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Integration Points]`
- `[ref: SDD/User Interface & UX]` (states, progress line, arrow keys, clear button wireframe)
- `[ref: SDD/Runtime View — Primary Flow, Show history, Clear]`
- `[ref: SDD/Implementation Gotchas]`
- `src/main.ts` (l.441-528 wiring, l.698 backup invalidate, l.1048/l.1464 adoption, l.1145-1188 show history, l.1209-1253 diagnostics, l.1260-1305 settings context)
- `src/ui/FileVersionsView.ts`, `src/ui/rowSelection.ts`, `src/ui/loadingState.ts`
- `src/ui/settings/sections/Advanced.ts`, `src/ui/settings/sections/Dropbox.ts` (actionRow + confirm pattern), `src/ui/settings/context.ts`
- `src/ui/DiagnosticsModal.ts`, `src/ui/strings.ts`

**Key Decisions**:
- ADR-4: every former `invalidate()` call becomes `invalidateIndex()`; adoption paths call it too.
- ADR-5: the view only renders `HistoryLoader` events; rows are appended, never rebuilt.
- ADR-7: show history opens the modal on completion; notice after 500 ms.

**Dependencies**:
- Phase 2 complete.
- Run sequentially: T3.1 → T3.2 → T3.3 → T3.4 → T3.5. T3.2 needs the HistoryLoader wiring from T3.1. Shared files: `src/main.ts` (T3.1, T3.3, T3.4, T3.5) and `src/ui/strings.ts` (T3.2, T3.3, T3.4), so no task in this phase runs in parallel.

---

## Tasks

Connects the new cache and loader to Obsidian: wiring, the progressive File versions view, show history, the clear button and diagnostics.

- [ ] **T3.1 Wiring in main.ts** `[activity: integration]`

  1. Prime: `[ref: SDD/Integration Points]` `[ref: SDD/ADR-4]`; `src/main.ts` sections listed above; `PluginStore` plugin-dir resolution and `loadVaultId`
  2. Test:
     - lifecycle/integration tests (`tests/lifecycle/`, `tests/integration/_harness.ts`) construct `ManifestCache` with a disk store and identity provider
     - after a backup run, the late-bound invalidator and the post-backup call use `invalidateIndex()` (assert manifests stay cached)
     - retention and repair invalidators map to `invalidateIndex()`
     - vault id adoption (recovery and adopt modal) triggers `invalidateIndex()` so the next index load re-checks identity
  3. Implement:
     - construct `ManifestDiskStore` with `adapter`, `dir = <pluginDir>/manifest-cache` and the logger;
     - pass `disk` and `getIdentity = async () => ({ vaultPrefix, vaultId: await pluginStore.loadVaultId() })` to `ManifestCache`;
     - replace all `invalidate()` calls;
     - construct one `HistoryLoader` and pass it to `FileVersionsView` deps and to show history.
  4. Validate: all tests; lint; typecheck; build
  5. Success:
     - [ ] Cache persists in the plugin folder only `[ref: PRD/F1.3]`
     - [ ] Routine backups keep manifests `[ref: PRD/F2.3]`
     - [ ] Adoption cannot reuse another vault's copies `[ref: PRD/F5.4]`

- [ ] **T3.2 Progressive File versions view** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/User Interface & UX]` `[ref: SDD/Runtime View; Primary Flow]`; `src/ui/FileVersionsView.ts` l.235-463; #137/#138 tests in `tests/ui/file-versions-view.test.ts`
  2. Test (`tests/ui/file-versions-view.test.ts`, fake `HistoryLoader` emitting controlled events):
     - rows from successive `onVersions` calls are appended; earlier row elements stay the same objects (`toBe`), selection, focus and the list's `scrollTop` unchanged
     - first version auto-selected once; later batches never change selection; focus is not moved unless the list already had focus
     - ArrowDown from the last row of the first batch reaches the first row of a later batch; ArrowUp likewise
     - progress status element (`role=status`, `aria-live=polite`) exists outside the listbox while loading, updates at most once per second (fake timers) plus a final update, and is removed on completion; list has `aria-busy="true"` while loading and `false` after
     - "No versions" never shows before completion; shows after completion with zero versions
     - completion with `failed > 0` shows the failed-count note next to the versions
     - switching path or closing the view aborts the load (signal aborted) and late events change nothing
     - index failure shows the existing error state
  3. Implement:
     - move the progress status and its once-per-second throttle into `src/ui/historyProgress.ts` (why-comment header, own unit tests);
     - replace `_loadVersionEntries` / full re-render with a `HistoryLoader.load` call plus incremental append;
     - compute arrow-key neighbours at key time;
     - add the progress status;
     - add the new strings in `strings.ts`: `FILE_VERSIONS_PROGRESS(checked, total)` and `FILE_VERSIONS_PARTIAL(failed)`.
  4. Validate: UI tests including existing #137/#138 tests; lint; typecheck; `src/ui/FileVersionsView.ts` stays at or below its current 571 lines
  5. Success:
     - [ ] First versions visible early, newest selected `[ref: PRD/F3.1]` (timing verified in the T4.3 live check)
     - [ ] Append-only with stable selection, focus and scroll `[ref: PRD/F3.2]`
     - [ ] Arrow keys reach appended rows `[ref: PRD/F3.3]`
     - [ ] Calm progress announcement `[ref: PRD/F3.4]`
     - [ ] Correct loading vs empty vs partial states `[ref: PRD/F3.5]` `[ref: PRD/F3.6]` `[ref: PRD/F3.7]`
     - [ ] Abort on note switch or close `[ref: PRD/F3.9]`
     - [ ] Auto-select reuses in-flight manifests `[ref: PRD/F2.2]`

- [ ] **T3.3 Show history via HistoryLoader** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/Runtime View; Secondary Flow: Show history]` `[ref: SDD/ADR-7]`; `src/main.ts` l.1145-1188; `registerShowHistoryCommand` in `src/ui/Commands.ts`
  2. Test: extract the on-open handler into a testable function (e.g. `openFileHistory(deps, path)` in `src/ui/fileHistoryOpener.ts`) and test with fake timers:
     - completion under 500 ms shows no notice
     - a slower load shows `S.HISTORY_COLLECTING` and hides it on completion
     - success opens the modal with `result.versions`
     - failure hides the notice, shows `S.TOAST_ERROR_GENERIC` and opens no modal
  3. Implement: the extracted opener `src/ui/fileHistoryOpener.ts` (why-comment header) plus the `main.ts` call site; the new string `HISTORY_COLLECTING`. Then remove `ManifestCache.loadManifestsForHistory` (no callers left) and its tests.
  4. Validate: tests; lint; typecheck
  5. Success:
     - [ ] Progress notice during long collection `[ref: PRD/F4.1]`
     - [ ] Warm cache opens without downloads `[ref: PRD/F4.2]`
     - [ ] Errors replace the notice, no empty modal `[ref: PRD/F4.3]`

- [ ] **T3.4 Clear button in Settings → Advanced** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/User Interface & UX; clear button]` `[ref: SDD/Runtime View; Clear]`; `src/ui/settings/sections/Dropbox.ts` (Disconnect pattern), `Advanced.ts`, `context.ts`, `tests/ui/settings-notifications-advanced.test.ts`, `tests/ui/settings-dropbox.test.ts`
  2. Test:
     - Advanced renders a destructive `actionRow` with label and description strings
     - a click calls `ctx.confirm` with the title/body/ok/cancel strings (Cancel as default action is guaranteed by `openConfirm`, covered in `tests/ui/confirm-modal.test.ts:87`)
     - cancel → `manifestCache.clear` not called
     - confirm → clear called, success notice
     - `{failed > 0}` → partial notice with the count
  3. Implement:
     - add the optional `manifestCache?: { clear() }` to `SettingsContext` (existing test contexts stay valid) and wire it in `main.ts` to `ManifestCache.clearAll()`; the action row is hidden when the field is absent;
     - add the action row;
     - add the strings `MANIFEST_CACHE_CLEAR_*`, `MANIFEST_CACHE_CLEARED`, `MANIFEST_CACHE_CLEAR_PARTIAL(n)` and search aliases.
  4. Validate: tests; lint; typecheck
  5. Success:
     - [ ] Button with explanation `[ref: PRD/F6.1]`
     - [ ] Confirm with Cancel default; cancel is a no-op `[ref: PRD/F6.2]` `[ref: PRD/F6.4]`
     - [ ] Success and partial notices `[ref: PRD/F6.3]` `[ref: PRD/F6.6]`

- [ ] **T3.5 Diagnostics lines** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/Interface Specifications; DiagnosticsModal]`; `src/ui/DiagnosticsModal.ts` l.40, l.88-142; `tests/ui/diagnostics-modal.test.ts`
  2. Test:
     - the report shows the disk count and size via the existing `formatBytes` (or "not available" without disk), memory entries/weight/budget, session counts from memory/disk/Dropbox, and rejected copies
     - no path-like content
     - the old pinned line (`:85`) is updated
  3. Implement:
     - extend `DiagnosticsInput.manifestCache`;
     - feed it from `getStats()` + `await getDiskStats()` in `main.ts`.
  4. Validate: tests; lint; typecheck
  5. Success:
     - [ ] Saved count and size reported `[ref: PRD/F7.1]`
     - [ ] Session source counts reported `[ref: PRD/F7.2]`
     - [ ] Metadata only `[ref: PRD/F7.3]`

- [ ] **T3.6 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`. Grep for leftover `invalidate()` / `loadManifestsForHistory` references in `src/` and `tests/` (must be none). Check SDD Features 3, 4, 6, 7 criteria against tests. `FileVersionsView.ts` ≤ 571 lines. `[ref: SDD/Acceptance Criteria; Features 3, 4, 6, 7]` `[ref: SDD/Technical Debt]`
