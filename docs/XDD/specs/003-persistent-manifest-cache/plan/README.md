---
title: "Persistent local manifest cache"
status: draft
version: "1.0"
---

# Implementation Plan

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All `[NEEDS CLARIFICATION: ...]` markers have been addressed
- [x] All specification file paths are correct and exist
- [x] Each phase follows TDD: Prime → Test → Implement → Validate
- [x] Every task has verifiable success criteria
- [x] A developer could follow this plan independently

### QUALITY CHECKS (Should Pass)

- [x] Context priming section is complete
- [x] All implementation phases are defined with linked phase files
- [x] Dependencies between phases are clear (no circular dependencies)
- [x] Parallel work is properly tagged with `[parallel: true]`
- [x] Activity hints provided for specialist selection `[activity: type]`
- [x] Every phase references relevant SDD sections
- [x] Every test references PRD acceptance criteria
- [x] Integration & E2E tests defined in final phase
- [x] Project commands match actual project setup

---

## Output Schema

### PLAN Status Report

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| specId | string | Yes | Spec identifier (NNN-name format) |
| title | string | Yes | Feature title |
| status | enum: `DRAFT`, `IN_REVIEW`, `COMPLETE` | Yes | Document readiness |
| phases | PhaseStatus[] | Yes | Status of each implementation phase |
| totalTasks | number | Yes | Total tasks across all phases |
| parallelTasks | number | Yes | Tasks marked `[parallel: true]` |
| specReferences | number | Yes | Count of `[ref: ...]` specification links |
| clarificationsRemaining | number | Yes | Count of `[NEEDS CLARIFICATION]` markers |

### PhaseStatus

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| phase | number | Yes | Phase number |
| name | string | Yes | Phase name |
| status | enum: `COMPLETE`, `NEEDS_CLARIFICATION`, `IN_PROGRESS` | Yes | Current state |
| tasks | number | Yes | Task count in this phase |
| file | string | Yes | Path to phase file (phase-N.md) |
| detail | string | No | What needs clarification or what's in progress |

---

## Specification Compliance Guidelines

### How to Ensure Specification Adherence

1. **Before Each Phase**: Complete the Pre-Implementation Specification Gate
2. **During Implementation**: Reference specific SDD sections in each task
3. **After Each Task**: Run Specification Compliance checks
4. **Phase Completion**: Verify all specification requirements are met

### Deviation Protocol

When implementation requires changes from the specification:
1. Document the deviation with clear rationale
2. Obtain approval before proceeding
3. Update SDD when the deviation improves the design
4. Record all deviations in this plan for traceability

## Metadata Reference

- `[parallel: true]` - Tasks that can run concurrently
- `[component: component-name]` - For multi-component features
- `[ref: document/section; lines: 1, 2-3]` - Links to specifications, patterns, or interfaces and (if applicable) line(s)
- `[activity: type]` - Activity hint for specialist agent selection
- `[model: routine|hard|frontier]` - Overrides the spec's model tier for this task

### Success Criteria

**Validate** = Process verification ("did we follow TDD?")
**Success** = Outcome verification ("does it work correctly?")

```markdown
# Single-line format
- Success: [Criterion] `[ref: PRD/AC-X.Y]`

# Multi-line format
- Success:
  - [ ] [Criterion 1] `[ref: PRD/AC-X.Y]`
  - [ ] [Criterion 2] `[ref: SDD/Section]`
```

PRD acceptance criteria are referenced as `PRD/F<feature>.<n>`, where n is the criterion's position in that feature's list in requirements.md.

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/XDD/specs/003-persistent-manifest-cache/requirements.md` - Product Requirements (features 1–8, 39 criteria)
- `docs/XDD/specs/003-persistent-manifest-cache/solution.md` - Solution Design (components, interfaces, ADR-1–10, 42 EARS criteria)
- `docs/XDD/specs/003-persistent-manifest-cache/README.md` - Decisions log, measurements, out-of-scope #163/#164

**Key Design Decisions**:

- **ADR-1/2/8**: `ManifestDiskStore` (src/infra) owns `manifest-cache/<id>.json` + `meta.json {schema, vault_prefix, vault_id}`; identity mismatch clears the folder; one FIFO queue for write/remove/clear; every id checked against `SNAPSHOT_ID_RE` before a path is built.
- **ADR-3**: direct `adapter.write`; every served manifest (memory, disk, persisted download) matches its index entry (id, type, parent_id, created_at, device_id, vault_prefix, file-hash set = `blob_hashes`); mismatching downloads are used but not persisted (#164).
- **ADR-4/10**: local backups call `applyCommittedSnapshot()` (no index download); retention/repair/vault id changes call `invalidateIndex()`; reconcile memory synchronously, disk in the background; one cache `generation` captured at load start guards against stale results.
- **ADR-5**: `HistoryLoader` (against `HistorySource`) uses an ordered window of 8 + reorder buffer 24 + 30 s item timeout, feeds `VersionWalker` newest first, slices work every ~12 ms, aborts immediately; `listVersionsForPath` delegates to `VersionWalker` and a frozen legacy copy is the test oracle.
- **ADR-6/7/9**: weighted LRU (budget 150,000 weight units); show history opens its modal on completion with a notice after 500 ms; disconnect clears the cache; the clear button is always visible.

**Implementation Context**:

```bash
# Testing
npm test                    # vitest unit + integration (tests/integration)

# Quality
npm run lint                # eslint + stylelint
npm run typecheck           # src only; check new test files with a temp tsconfig that includes tests/

# Full validation
npm run build               # tsc --noEmit + esbuild production bundle
```

Notes for implementers:
- `MockEl` exposes `attrs` (no `getAttribute`), `_focusCalled` and `dispatchEvent`.
- `tests/ui/diagnostics-modal.test.ts:85` pins the current cache line and must change with T3.5.
- Never log manifest parse error messages, paths, `deleted`/`renames` entries or `vault_name`. Errors are logged as `code = err.code ?? err.name ?? 'unknown'`; never pass the Error object to the logger.
- Sizes in UI and diagnostics use the existing `formatBytes` (`src/ui/FileHistoryModal.ts`).
- Filesystem tests use the shared `tests/fixtures/fake-data-adapter.ts` (T1.1); logging tests use the sentinel `/SECRET/vault/Notes/diary.md`.
- Perf tests never gate a build. Live timing on the user's vault is announced to and run by the user (T4.3).

---

## Implementation Phases

Each phase is defined in a separate file. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [x] [Phase 1: Building blocks](phase-1.md)
- [x] [Phase 2: Tiered cache and history loader](phase-2.md)
- [x] [Phase 3: UI and wiring](phase-3.md)
- [ ] [Phase 4: Documentation and end-to-end validation](phase-4.md)

---

## Plan Verification

Before this plan is ready for implementation, verify:

| Criterion | Status |
|-----------|--------|
| A developer can follow this plan without additional clarification | ✅ |
| Every task produces a verifiable deliverable | ✅ |
| All PRD acceptance criteria map to specific tasks | ✅ |
| All SDD components have implementation tasks | ✅ |
| Dependencies are explicit with no circular references | ✅ |
| Parallel opportunities are marked with `[parallel: true]` | ✅ |
| Each task has specification references `[ref: ...]` | ✅ |
| Project commands in Context Priming are accurate | ✅ |
| All phase files exist and are linked from this manifest as `[Phase N: Title](phase-N.md)` | ✅ |

### PRD criteria → tasks

| PRD feature | Criteria | Task(s) |
|---|---|---|
| F1 survives restart | F1.1–F1.4 | T1.2 (store), T2.1 (disk tier), T3.1 (wiring), T4.2 (restart e2e) |
| F2 no repeated downloads | F2.1–F2.5 | T2.1 (sharing, budget), T2.2 (lifecycle, commit), T2.4 (preview concurrency), T3.1 (backup call site), T4.2 |
| F3 progressive list | F3.1–F3.9 | T1.3 (walker + oracle), T2.3 (ordered loader, abort), T3.2 (view) |
| F4 show history | F4.1–F4.3 | T3.3, T4.2 |
| F5 trustworthy copy | F5.1–F5.5 | T1.2 (identity stamp, id check), T2.1 (entry match), T2.2 (identity, reconcile), T4.2 |
| F6 clear | F6.1–F6.7 | T1.2 (clear), T2.2 (clearAll, generation), T3.1 (disconnect), T3.4 (button) |
| F7 diagnostics | F7.1–F7.3 | T2.2 (stats), T3.5 |
| F8 documentation | F8.1–F8.3 | T4.1 |

### PRD criteria → verification (T4.3)

Each of the 39 criteria in requirements.md is traced to the test or doc that verifies it. `[x]` means a test or doc verifies it. `[ ]` means it closes outside the suite: a live check (T4.3), user confirmation, or the T1.1 probe. Tests are cited as file › test name. File abbreviations: `e2e` = tests/integration/manifest-cache-e2e.test.ts, `backup-it` = tests/integration/manifest-cache-backup.test.ts, `cache` = tests/services/manifest-cache.test.ts, `wiring` = tests/services/manifest-cache-wiring.test.ts, `view` = tests/ui/file-versions-view.test.ts, `opener` = tests/ui/file-history-opener.test.ts, `settings` = tests/ui/settings-notifications-advanced.test.ts, `diag` = tests/ui/diagnostics-modal.test.ts, `store` = tests/infra/manifest-disk-store.test.ts.

| ✓ | Criterion | Status | Verified by |
|---|---|---|---|
| [x] | F1.1 restart downloads no manifest, only the index | tested | e2e › "downloads only the index, lists the same versions and still hash-verifies restored content"; backup-it › "after a restart on the same device the committed manifests come from the plugin folder" |
| [x] | F1.2 only manifests not yet saved are downloaded | tested | cache › "reports parseMs from the injected clock for disk and Dropbox loads, none for a memory hit" (the saved id comes from disk, the unsaved id from Dropbox); e2e › "%s is re-downloaded and replaced, and only that one" (a restart downloads exactly the one id without a usable copy). No e2e adds a snapshot between two sessions; the per-id path is the same |
| [ ] | F1.3 Obsidian Sync does not transfer the saved manifests | user-confirmed | Assumption in requirements.md, confirmed by the user. Supporting: wiring › `"writes only under <pluginDir>/manifest-cache/ and never calls saveData"`; PRIVACY.md:59, PRIVACY.md:61 |
| [x] | F1.4 disk full while saving: the list still loads, no error | tested | cache › "survives ENOSPC with a truncated file; the next session rejects the copy and re-downloads"; store › "logs a failing write by id and code, resolves, and keeps the queue moving" |
| [x] | F2.1 a second open in the session downloads no manifest | tested | e2e › "a cold first load downloads each manifest once; a load for another note downloads none" |
| [x] | F2.2 the preview reuses loaded and in-flight manifests | tested | tests/services/history-preview-concurrency.test.ts › "history first: the preview joins the running loads, one download per id" and "preview first: the history load joins the preview chain, one download per id" |
| [x] | F2.3 a no-change backup triggers no re-download | tested | backup-it › "a no-change backup leaves the cached index alone"; wiring › "touches nothing on a no-change run" |
| [x] | F2.4 memory budget; evicted manifests come back from disk | tested | cache › "a second scan over a working set just above the budget downloads nothing (evictions come back from disk)", "keeps manifests whose total weight equals the budget" |
| [x] | F2.5 a local commit is listed without index or manifest download | tested | backup-it › "a committed backup extends the loaded index and seeds the new manifest without any download"; e2e › "a backup committed during a load leaves that list alone and shows on the next open without any download" |
| [ ] | F3.1 first versions within 5 s cold, newest selected and previewed | live check (T4.3) | Timing only in the live run. Supporting: view › "selects the first version once and never moves on later batches"; tests/services/history-preview-concurrency.test.ts › "delivers versions newest first when downloads complete oldest first"; e2e › "on the first delivered manifest of a note in the newest snapshot, onVersions has already fired" |
| [x] | F3.2 appended rows keep selection, focus and scroll | tested | view › "grows the rows and keeps the earlier row elements", "keeps the user selection and never writes scrollTop", "does not focus a row when the list did not have focus" |
| [x] | F3.3 arrow keys reach appended rows | tested | view › "moves from the last batch-1 row to the first appended row and back" |
| [x] | F3.4 progress line, announced at most once per second | tested | view › "is a polite status outside the listbox, and the list is busy while loading", "writes the first count at once, then at most once per second"; tests/ui/history-progress.test.ts › "writes at most once per interval and flushes the latest value with a trailing timer" |
| [x] | F3.5 no "No versions" while loading | tested | view › "shows \"No versions\" only after the load finished with zero versions" (asserts none after the first of two manifests) |
| [x] | F3.6 "No versions" once loading finished with none | tested | view › "shows \"No versions\" only after the load finished with zero versions"; view › "renders empty placeholder when no snapshot holds the file" |
| [x] | F3.7 failed manifests counted, other versions shown | tested | view › "shows the partial note next to the versions when manifests failed"; tests/services/history-loader.test.ts › "counts an item that exceeds itemTimeoutMs as failed and continues", "counts a failure at the window head and still delivers the rest in order" |
| [x] | F3.8 later old-name versions labelled as in a full load | tested | view › "labels a renamed version that arrives in a later batch"; tests/services/history-loader.test.ts › "equals the frozen oracle over the delivered manifests, renames included"; tests/services/version-walker.test.ts › "matches the oracle and listVersionsForPath on 600 seeded cases" |
| [x] | F3.9 note switch or close stops loading, no stale rows | tested | view › "a path switch aborts the old load and its late events change nothing", "closing the view aborts the load: no new loads start and nothing renders"; tests/services/history-loader.test.ts › "emits nothing after abort, even when the held item resolves later" |
| [x] | F4.1 notice after 0.5 s of collecting | tested | opener › "shows the notice when collection completes at exactly 500 ms and hides it before the modal opens", "shows no notice when collection completes at 499 ms, not even 5 s later" |
| [x] | F4.2 warm cache: modal opens without manifest downloads | tested | e2e › "Show history on a warm cache opens the modal with every version and downloads no manifest" |
| [x] | F4.3 failure replaces the notice, no empty modal | tested | opener › "replaces the notice with the generic error when collection fails after it appeared" (asserts no modal opened), "replaces the notice with the generic error when opening the modal throws" |
| [x] | F5.1 unlisted snapshot hidden and its copy deleted | tested | e2e › "a retention prune during a load counts the pruned id as failed, then drops it from memory, disk and the list"; cache › "prune regression: a pruned id is not served from memory or disk after invalidateIndex", "removes disk copies missing from the index in the background and logs a count only"; tests/integration/retention-chain-break.test.ts (PRD F5.1 header) |
| [x] | F5.2 mismatched copy replaced; mismatched download used, not saved | tested | cache › "rejects a disk copy with %s: removed, re-downloaded, re-written" (id, type, parent_id, created_at, device_id, vault_prefix, file-hash and extra-file cases), "returns a #164-style mismatching download but does not persist or serve it again", "does not serve a memory entry that fails matchesEntry" |
| [x] | F5.3 damaged copy replaced silently | tested | e2e › "%s is re-downloaded and replaced, and only that one" (truncated file, wrong schema); cache › "rejects a disk copy with %s: removed, re-downloaded, re-written" (unparsable text, schema-invalid JSON) |
| [x] | F5.4 vault change: old copies unused and deleted | tested | e2e › "adopting another vault id (VaultIdentity → onVaultIdChanged) clears disk and memory and re-downloads"; cache › "an identity reset drops the old identity from memory and the disk, and bumps the generation"; tests/services/vault-identity.test.ts › "fires after an adoption is saved" |
| [x] | F5.5 copied plugin folder: copies used only for the same prefix and identity | tested | store › "resets on %s", "keeps a matching stamp and writes nothing"; e2e › "a %s meta.json at restart resets the folder and re-downloads everything" |
| [x] | F6.1 button with explanation in any connection state | tested | settings › "renders a destructive clear action with a description when %s (F6.1)" (connected, disconnected), "the description says only a local copy is removed, no backups" |
| [x] | F6.2 confirmation dialog, Cancel the default | tested | settings › "a click asks for confirmation with the clear wording (F6.2)"; tests/ui/confirm-modal.test.ts › "makes Cancel the default button, never the destructive OK" (the dialog behind `ctx.confirm`, src/main.ts:1335) |
| [x] | F6.3 confirm deletes disk and memory copies, notice confirms | tested | settings › "confirm clears the cache (F6.3)"; wiring › "clears the cache and confirms it (PRD F6.3)"; cache › "clearAll drops memory and disk copies"; e2e › "after clearAll the folder holds only meta.json, and the next load repopulates it" |
| [x] | F6.4 cancel deletes nothing | tested | settings › "cancel leaves the cache alone (F6.4)" |
| [x] | F6.5 a load running during a clear completes cleanly | tested | cache › "a load that started before clearAll neither remembers nor persists its manifest", "a rejected disk copy whose re-download straddles clearAll is neither remembered nor persisted" |
| [x] | F6.6 partial failure: notice names the folder | tested | wiring › "shows the partial notice when files remain (PRD F6.6)", "the partial notice names the cache folder"; store › "reports how many removals failed and still leaves a stamped folder" |
| [x] | F6.7 disconnect deletes the saved manifests | tested | e2e › "disconnect clears the tokens first, then the cache, and the next load downloads again"; wiring › "clears the cache only after the tokens are cleared", "reports a partial clear and shows the partial notice (PRD F6.7)" |
| [x] | F7.1 Diagnostics shows saved count and size | tested | diag › "reports backup state, chain depth, snapshot counts and cache stats", "formats the device size with formatBytes"; cache › "getDiskStats returns count and bytes of the manifest files"; store › "sums count and UTF-8 bytes of manifest files only" |
| [x] | F7.2 Diagnostics shows session counts by source | tested | diag › "reports the session sources and rejected copies"; cache › "reports memory entries, weight and budget plus per-tier session counters" |
| [x] | F7.3 counts and sizes only, no paths or names | tested | diag › "contains metadata only: counts, sizes and budget, no ids or paths" |
| [x] | F8.1 "Local data" lists every plugin-folder file and its sync status | doc | PRIVACY.md:48 (section), PRIVACY.md:52–59 (table with a "Synced by Obsidian Sync?" column), PRIVACY.md:61 |
| [x] | F8.2 states content (paths incl. deleted, renames, device ids) and safe deletion | doc | PRIVACY.md:69 (content), PRIVACY.md:59 and PRIVACY.md:79 (safe to delete) |
| [x] | F8.3 other sync tools: the copies travel, how to exclude them | doc | PRIVACY.md:83–87 (Syncthing, Dropbox desktop app, iCloud Drive) |

Totals: 34 tested, 3 doc, 1 live check (F3.1), 1 user-confirmed (F1.3). No criterion depends only on the probe, but the real-adapter behaviour behind the disk tests (F1.1, F1.4, F5.3, F6.6) rests on the fake's contract tests until the T1.1 probe runs (probe pending (T1.1)).

### Unverified acceptance gates (residual risk)

- Timing targets (< 2 s, < 3 s, first rows < 5 s, ≤ ~50 ms slices) are verified only in the user's live run (T4.3), per the repo's perf-test rule. Status: live check (T4.3).
- Obsidian Sync not transferring `manifest-cache/` is user-confirmed, not tested. Status: user-confirmed.
- Real `DataAdapter` semantics are pinned by the fake's contract tests plus one probe in the dev vault (T1.1). Status: probe pending (T1.1).
