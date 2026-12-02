---
title: "Phase 2: BackupService chain logic and FULL reasons"
status: in_progress
version: "1.0"
phase: 2
---

# Phase 2: BackupService chain logic and FULL reasons

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Solution Strategy]`
- `[ref: SDD/Internal API Changes — BackupService]`
- `[ref: SDD/Application Data Models — BackupService runtime state]`
- `[ref: SDD/Implementation Examples — Chain-limit promotion in runIncremental; Test Examples]`
- `[ref: SDD/Runtime View — Primary Flow, Error Handling]`
- `[ref: SDD/Implementation Gotchas]`
- `src/services/BackupService.ts` (constants L57-95, deps L127-200, runFull L392-497, runIncremental L499-760, walkChainToFull L875-980)
- `tests/services/backup-service.test.ts` (makeHarness L220, makeFakeDropbox L49 — no `listFolder`, chain-walk block L2187-2398, seedChain L2194-2220); `tests/lifecycle/phase-5-multi-cycle.test.ts` fake (no `listFolder`)
- `[ref: SDD/Implementation Examples — Kind resolution order in runIncremental]`

**Key Decisions**:
- ADR-1: `depth_exceeded` disappears; long chains run a `chain_limit` FULL without banner or warn.
- ADR-3: `chainLength` in memory; set by the check, `0` after FULL, `+1` after a committed INC, unchanged on no-change runs and failures.
- ADR-4: `BackupRunResult.kind` / `fullReason`; `onRunKindResolved` fires once per run before work.
- ADR-7: `chain_limit` / `chain_repair` owned by BackupService.

**Dependencies**:
- Phase 1 (T1.1 setting, T1.2 ChainCheck). T2.2 builds on T2.1's promotion branches; run sequentially.

---

## Tasks

Makes BackupService bound the chain, separate damage from length, and report and log every FULL with its reason.

- [ ] **T2.1 Chain check, chain length and chain-limit promotion** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/ADR-1, ADR-2, ADR-3]` `[ref: SDD/Implementation Examples]` `[ref: SDD/Error Handling]`
  2. Test (`tests/services/backup-service.test.ts`; rewrite `seedChain` so ids are valid timestamps for any count (today hours overflow from i ≥ 1 440, ids fail the regex from i ≥ 4 500); harness gains optional `listSnapshotEntries` (+ `listFolder` on the fake when set) and `chainLimit`; existing tests without them keep the per-link path):
     - intact chain of 670 INCs, limit 200 → `runIncremental` runs a FULL with `fullReason: 'chain_limit'`; `onChainCorruptionDetected` not called; no `warn` (rewrites the old 105-INC `depth_exceeded` test)
     - chain of 60 INCs, limit 200 → INC runs; next committed INC → internal length 61 (observable via a following run at limit 61)
     - limit lowered between runs below current length → next run is a `chain_limit` FULL `[F2 AC4]`
     - after a chain-limit FULL commits, the next run is an INC `[F1 AC3]`
     - chain-limit FULL throws → next `runIncremental` again runs a FULL `[F1 AC5]`
     - empty queue at the limit (including a manual "Back up now" path, i.e. `runIncremental` called with an empty queue) → `{kind:'inc', filesWritten:0}`, no FULL, length unchanged `[F1 AC4]`
     - damage at depth 400 of a 670-INC chain → banner + `chain_repair` (damage wins over length)
     - missing manifest / cycle / null parent → banner callback called with `reason`, FULL with `fullReason: 'chain_repair'`, existing `dropbox_chain_broken_falling_back_to_full` warn kept
     - `too_long` from the check → no banner, no warn, `chain_limit` FULL
     - `chain_check_done {start_id, status, length, list_calls, manifest_downloads, ms}` debug line replaces `chain_walk_done`; `chain_limit_reached {chain_length, limit}` debug line on promotion
     - rewrite (not delete) the existing 105-INC `depth_exceeded` test (L2238-2279) and the 60-INC depth-warn test (L2281-2313): `warn dropbox_chain_walk_depth_high` no longer exists
  3. Implement: in `BackupService` replace `walkChainToFull` usage with `checkChain`; add `chainLength`; place the promotion after the empty-queue / empty-after-reconcile short-circuits and before `progress.start({kind:'inc'})` (settings read per run); pass `reason` to `onChainCorruptionDetected`; delete `CHAIN_WALK_MAX_DEPTH`, `CHAIN_WALK_DEPTH_WARN`, `walkChainToFull`, the depth-warn line and their comments; add `listSnapshotEntries?` to `BackupServiceDeps`
  4. Validate: backup-service tests pass; no remaining reference to `depth_exceeded` or `walkChainToFull` in `src/`; lint; typecheck
  5. Success:
     - [ ] Long intact chains never raise the banner `[ref: PRD/F3 AC1, AC2]`
     - [ ] Real damage still does, with a `chain_repair` FULL `[ref: PRD/F3 AC3]`
     - [ ] Chain-limit FULL at, and only at, the limit `[ref: PRD/F1 AC1, AC2, AC4, AC5; F2 AC4]`

- [ ] **T2.2 FULL reason, effective kind and lifecycle lines** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/ADR-4, ADR-7, ADR-8]` `[ref: SDD/Acceptance Criteria — F7]` `[ref: SDD/Implementation Examples — Kind resolution order]` `[ref: SDD/Implementation Gotchas — runFull inside runIncremental, onRunKindResolved once]`. Three `runFull` delegations exist today inside `runIncremental`: index null (L527-529), chain break (L569), `parentId === null` inside the INC try after `progress.start` (L690-695)
  2. Test (`tests/services/backup-service.test.ts`):
     - `runFull()` without reason → result `{kind:'full', fullReason:'scheduled'}`; `runFull({reason:'manual'})` → `manual`; `runIncremental` INC path → `{kind:'inc', fullReason:null}`; both bootstrap paths (no local index; index with neither last INC nor last FULL id) → FULL with `fullReason: 'catchup'`; the `parentId === null` check moves up next to the index-null check, so no INC progress is started first
     - `onRunKindResolved` called exactly once per run with the effective kind/reason on every path (INC, chain_limit, chain_repair, bootstrap, direct runFull), and before any upload
     - debug lines: `full_started {reason, chain_length}`; `full_phase {phase, total, ms}` for reading / uploading / committing; `full_committed {snapshot_id, file_count, blob_count, ms}`; on a thrown error `full_failed {reason, code, ms}` and the error is rethrown unchanged
     - existing `info` lines (`Starting full backup at`, progress every 100 blobs, `full backup done at`, `N files written`) unchanged
     - progress reporter `start`/`end` pair exactly once when `runIncremental` delegates to `runFull`
  3. Implement: use `FullReason` from `src/model/FullReason.ts`; `runFull` opts `reason`; result fields; `onRunKindResolved?` dep; lifecycle lines at the existing `progress.setPhase` points; `catch` + rethrow for `full_failed` using `errCode()`
  4. Validate: all backup-service and integration tests pass; lint; typecheck
  5. Success:
     - [ ] Every FULL reports and logs its reason `[ref: PRD/F7 AC1, AC2, AC3]`
     - [ ] Effective kind available for success and failure attribution `[ref: PRD/F4 AC1, AC2]`

- [ ] **T2.3 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run typecheck`, `npm run lint`. Check SDD Runtime View sequence against the code path. Confirm no `info`/`warn` line added (CON-1).
