---
title: "Phase 1: Building blocks"
status: in_progress
version: "1.0"
phase: 1
---

# Phase 1: Building blocks

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Data Storage Changes]` — settings schema 1.2, normalisation
- `[ref: SDD/Internal API Changes]` — ChainCheck, SchedulerFSM, DropboxClient
- `[ref: SDD/Implementation Examples — Chain check core (pure)]` incl. traced walkthrough
- `[ref: SDD/Complex Logic]` — FSM decision logging
- `src/model/Settings.ts` (ScheduleSettings L30-40, defaults L114-124, guards L185-200, migrations L85-100, parseSettings L265-340)
- `src/services/SchedulerFSM.ts` (PendingBackup L80-82, triggerBackupNow L270-283, tick L350-408, recoverOnStartup L441-464, isScheduledFullOverdue L472-494)
- `src/infra/DropboxClient.ts` (downloadJson L446-463), `src/services/ManifestFetch.ts` (L18-30)
- `src/ui/DiagnosticsModal.ts` (chainDepthFromIndex L66-85 — prior art for index-only chain arithmetic)

**Key Decisions**:
- ADR-2: ChainCheck core is pure (entries map + existing-id set in, result out); I/O wrapper lists `snapshots/` once.
- ADR-5: `chain_limit_incs` integer 50–500, default 200; an invalid stored value becomes 200 instead of resetting all settings.
- ADR-7: FSM reasons `scheduled | catchup | manual`; `FullReason` defined once in `src/model/FullReason.ts` (created in T1.4).
- ADR-8: `full_decision` only on change; `snapshot_index_loaded` gains `bytes`, true `download_ms` / `parse_ms`.

**Dependencies**:
- None. All four tasks are independent of each other (they touch disjoint source and test files; FSM test schedule literals are `Pick<>` subsets, so T1.1's new field does not break them).

---

## Tasks

Establishes the new setting, the length-agnostic chain check, the measured index download and the scheduler's reason codes — the pieces Phase 2 and 3 compose.

- [ ] **T1.1 Chain limit setting (model + migration 1.2)** `[activity: domain-modeling]` `[parallel: true]`

  1. Prime: `[ref: SDD/Data Storage Changes]` `[ref: SDD/ADR-5]`; `tests/model/settings.test.ts`
  2. Test (`tests/model/settings.test.ts`):
     - defaults include `schedule.chain_limit_incs = 200`; `CURRENT_SETTINGS_SCHEMA === '1.2'`
     - a 1.1 blob migrates to 1.2 with `chain_limit_incs: 200`, keeping all other schedule fields; a 1.0 blob migrates through 1.1 to 1.2
     - guard accepts integers 50 and 500, rejects 49, 501, 120.5, `'200'`
     - a 1.2 blob with `chain_limit_incs` missing / 0 / 9999 / 120.5 / `'abc'` parses to 200 and keeps every other user value (no fallback to DEFAULT_SETTINGS, no `.bak`)
     - `normalizeChainLimit` is a no-op for blobs without `schedule` (existing bare-blob `parseSettings` tests stay green)
     - `tests/ui/settings-tab.integration.test.ts` (L356-358, L480-483, L502-506; fixture `tests/fixtures/settings-0.11.x.data.json`): update deliberately — loaded settings == fixture + `chain_limit_incs: 200`, schema `1.2`; keep the "0.11.x upgrade loses nothing" guarantee
  3. Implement: `src/model/Settings.ts` — `SettingsSchemaVersion` adds `'1.2'` (and `KNOWN_VERSIONS`, L243); `CHAIN_LIMIT_MIN = 50`, `CHAIN_LIMIT_MAX = 500`, `CHAIN_LIMIT_DEFAULT = 200`; field in `ScheduleSettings` + defaults; migration 1.1 → 1.2; guard; `normalizeChainLimit()` applied in `parseSettings` after migrations, before the guard. Leave the control-key assertion for T3.2.
  4. Validate: settings tests pass; typecheck (fix compile errors in fixtures that build `ScheduleSettings` literals)
  5. Success:
     - [ ] Upgrading users get 200 without losing settings `[ref: PRD/F2 AC1]`
     - [ ] Invalid stored value → 200 `[ref: PRD/Detailed Feature Specifications — edge case invalid limit]`

- [ ] **T1.2 ChainCheck module** `[activity: backend-domain]` `[parallel: true]`

  1. Prime: `[ref: SDD/Implementation Examples — Chain check core (pure)]` `[ref: SDD/Internal API Changes — ChainCheck]` `[ref: SDD/Error Handling]`; current `walkChainToFull` (BackupService.ts L892-980) for the per-link download semantics it replaces; `StartupRecovery.listSnapshotsDir` (L196-204) for listing/filter pattern
  2. Test (`tests/services/chain-check.test.ts`):
     - core: every row of the SDD traced walkthrough (normal, 670-INC intact, missing manifest, cycle, stale index → `needs_manifest`); INC with `parent_id: null` → damaged `invalid_schema`; loop guard reached → `too_long` with `lengthAtLeast`; start at a FULL → intact length 0
     - core boundary: exactly 10 000 INCs → `too_long`; damage at depth 400 of a 670-INC chain → `damaged missing_manifest`
     - wrapper on a fake Dropbox: exactly one `listFolder` call and zero downloads for a complete 500-INC index; `needs_manifest` downloads exactly that manifest and resumes; a downloaded manifest that is `PATH_NOT_FOUND` → damaged `missing_manifest`; listing filters non-`.json` entries and folders; ids match case-insensitively (`path_display` casing); listing `PATH_NOT_FOUND` → empty set → start id missing → damaged; other listing errors propagate
     - without `listSnapshotEntries` the wrapper does not call `listFolder` and walks by per-link downloads (old behaviour, minus the length cap)
     - `stats` reports `list_calls`, `manifest_downloads`
  3. Implement: `src/services/ChainCheck.ts` with file-level "why" comment, `checkChainCore` (pure, returns `ChainCheckStep`), `checkChain` (I/O wrapper, returns `{result, stats}`), exported `ChainCheckResult`, `ChainCheckStep`, `ChainCheckStats`, `ChainDamageReason`, `CHAIN_CHECK_MAX_DEPTH = 10_000`
  4. Validate: tests pass; lint; typecheck
  5. Success:
     - [ ] Intact chains of any length are `intact`/`too_long`, never `damaged` `[ref: PRD/F3 AC1, AC2]`
     - [ ] Missing / looping / null-parent links are `damaged` `[ref: PRD/F3 AC3]`
     - [ ] 1 `listFolder` call, 0 downloads for a complete 500-INC chain `[ref: SDD/Quality Requirements]`

- [ ] **T1.3 Measured snapshot-index download** `[activity: backend-infra]` `[parallel: true]`

  1. Prime: `[ref: SDD/Internal API Changes — DropboxClient]` `[ref: SDD/Implementation Gotchas — parse inside runOp; LazyDropboxProxy; optional reader method]`; `tests/services/manifest-cache.test.ts` (`logged()` helper L170-172, `snapshot_index_loaded` assertions L1378-1389); `src/main.ts` `LazyDropboxProxy` (L75-114)
  2. Test:
     - `tests/infra/dropbox-client.test.ts`: `downloadJsonMeasured` returns `{value, bytes, downloadMs, parseMs}`; malformed JSON is still classified exactly like `downloadJson` (CorruptionError with `corruptionCode` / `isManifestEndpoint`); `downloadJson` behaviour unchanged
     - `tests/services/manifest-cache.test.ts`: with a reader that has `downloadJsonMeasured`, `snapshot_index_loaded` has `bytes` (= encoded length of the fixture) plus `download_ms`, `parse_ms`, `snapshot_count`, `blob_hash_count`; with a reader without it, the line is unchanged (no `bytes`) and loading still works
     - a test that `LazyDropboxProxy` forwards `downloadJsonMeasured` (export the class for the test, or assert via the wired ManifestCache in an existing main-wiring test)
  3. Implement: `DropboxClient.downloadJsonMeasured` (parse inside `runOp`), `downloadJson` delegates to it; `DropboxReader.downloadJsonMeasured?` optional; `fetchSnapshotIndex` uses it when present, else `downloadJson`; **add the forwarder to `LazyDropboxProxy` in `src/main.ts`** (the `as unknown as DropboxClient` cast hides a missing method from typecheck)
  4. Validate: tests pass; lint; typecheck
  5. Success:
     - [ ] Index line reports bytes, transfer-only download time and parse+validate time `[ref: PRD/F8 AC2, AC3]`

- [ ] **T1.4 Scheduler reasons and decision line** `[activity: backend-domain]` `[parallel: true]`

  1. Prime: `[ref: SDD/Complex Logic]` `[ref: SDD/ADR-6, ADR-7]` `[ref: SDD/Implementation Gotchas — full_decision memo]`; `tests/services/scheduler-fsm.test.ts`
  2. Test (`tests/services/scheduler-fsm.test.ts`):
     - `triggerBackupNow('full')` → pending `{type:'full', reason:'manual'}`; `onBackupSuccess` after a manual FULL clears planner state exactly like before; update `tests/ui/commands.test.ts:140` ("Force full backup now" → `manual`); tick/preflight assertions of `scheduled` (scheduler-fsm.test.ts:733, 836; phase-7-integration.test.ts:225) stay
     - `overdueStatus()` reasons: `no_last_full`, `not_yet_due`, `skipped_cycle`, `served_by_preflight_start`, `overdue` (one test each, reusing existing overdue fixtures); `isScheduledFullOverdue` results unchanged for all existing tests
     - `full_decision {decision, reason, last_full_at, next_scheduled_at}` emitted once on the first tick, not again on 5 identical ticks, again when the slot becomes due, again when catch-up is flagged, and again when `getLastFullCommitAt()` changes while the FSM's pending was `inc` (a chain-limit FULL booked by main.ts); emitted from `recoverOnStartup` too (keeps existing `full_schedule_check`)
  3. Implement: `src/model/FullReason.ts` (`FullReason`, `FsmFullReason`, file-level comment); `src/services/SchedulerFSM.ts` — `PendingBackup` uses `FsmFullReason`, `overdueStatus()`, decision memo keyed `decision:reason:last_full_at`
  4. Validate: all scheduler tests pass (existing + new); lint; typecheck
  5. Success:
     - [ ] Decision changes logged once, unchanged decisions silent `[ref: PRD/F6 AC1, AC2, AC3]`
     - [ ] "Force full backup now" reports `manual` `[ref: PRD/F7 AC1]`

- [ ] **T1.5 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run typecheck`, `npm run lint`. Verify against SDD Internal API Changes and PRD ACs listed above. No behaviour change visible to users yet except the migrated setting.
