---
title: "Phase 3: Wiring, settings UI and browser timing"
status: in_progress
version: "1.0"
phase: 3
---

# Phase 3: Wiring, settings UI and browser timing

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Integration Points]`
- `[ref: SDD/Error Handling]`
- `[ref: SDD/User Interface & UX]`
- `[ref: SDD/System-Wide Patterns — privacy]`
- `[ref: SDD/Acceptance Criteria — F4, F5, F8]`
- `src/main.ts` (BackupService construction L426, ManifestCache L529, FSM wiring L660-700, run + success/failure L705-860, BackupBrowserView L1377)
- `src/ui/settings/sections/BackupSchedule.ts` (number field pattern L125-138), `src/ui/strings.ts`
- `src/ui/BackupBrowserView.ts` (deps L71-95, `_loadInitialSnapshots` L835-854, `_renderSnapshotsList` L856-867, `_refreshSnapshots` L937-981)

**Key Decisions**:
- ADR-4: `main.ts` books `lastCommitRef`, toast and log lines from the effective kind (result on success, `onRunKindResolved` on failure).
- ADR-8: `backup_failed` at `error` = `{code, kind, reason, ms, permanent}` only; message/stack → `debug backup_failed_detail`. `lastErrorRef` keeps message/stack for the user-opened ErrorDetailsModal.

**Dependencies**:
- Phase 2 for T3.1. T3.2 needs only T1.1; T3.3 needs nothing from Phase 2. Only T3.1 edits `src/main.ts` (it also wires the browser logger), so T3.2 and T3.3 can run in parallel with T3.1.

---

## Tasks

Connects the new behaviour to the plugin: correct booking and privacy-safe failures, the user-facing setting, and the browser timing line.

- [ ] **T3.1 main.ts wiring: booking and privacy-safe failures** `[activity: backend-integration]`

  1. Prime: `[ref: SDD/ADR-4, ADR-8]` `[ref: SDD/Implementation Gotchas — lazy closure for listSnapshotEntries]`; existing main-level tests that cover the run handler (search `tests/` for `backup_failed` / `lastCommitRef` / `showSuccess`); if none exist, extract the success/failure booking into a small pure helper in `main.ts`'s neighbourhood (e.g. `src/services/backupRunOutcome.ts`) and test that — record this as a deviation if it adds a module
  2. Test:
     - success where `pending.type === 'inc'` but result `kind === 'full'` → `lastCommitRef.full` set, `inc` null, toast `{type:'full'}`, `backup_run_done {kind:'full', reason:'chain_limit'}` `[F1 AC3, F4 AC1]`
     - failure after `onRunKindResolved('full','chain_repair')` → `lastErrorRef.kind === 'full'`, `backup_failed {kind:'full', reason:'chain_repair'}` `[F4 AC2]`
     - transient and permanent failures: `backup_failed` payload keys are exactly `code, kind, reason, ms, permanent`; an error whose message contains a vault path produces no `error`/`warn`/`info` line containing that path or the stack `[F5 AC1, AC3]`
     - with the diagnostic flag on, `backup_failed_detail {code, message, stack}` is emitted; with it off, nothing (Logger gate) `[F5 AC2]`
     - failure **before** `onRunKindResolved` (chain-check listing error) → attributed to the FSM's pending kind and reason (`inc`, `null`)
     - FSM FULLs call `runFull({reason: pending.reason})` (scheduled / catchup / manual reach `full_started`) `[F7 AC1]`
     - `listSnapshotEntries` is wired lazily to `manifestCache.listSnapshotsNewestFirst`; `onChainCorruptionDetected` still shows the `CHAIN_RECOVERY` banner
     - no test covers the run handler today (no test references `backup_failed` / `backup_run_done`), so extract the booking/logging into a pure helper (e.g. `src/services/backupRunOutcome.ts`) and test it; record the new module as a plan deviation
     - **Deviation (2026-12-02, user-approved):** if a `chain_repair` FULL fails, the next run re-checks the chain (banner + repair again) instead of appending an INC to the damaged chain — `BackupService` sets `dropboxChainVerified` only after a successful repair commit; regression test in `tests/services/backup-service.test.ts`
     - **Deviation (2026-12-02, user-approved):** `warn vault_meta_claim_failed` (BackupService) logs `{code: errCode(err)}` instead of `err.message`; regression test with a path-bearing error
     - a chain-check listing failure fires no `onRunKindResolved` and leaves the check pending for the next run (BackupService test; drift-check finding from Phase 2)
  3. Implement: `src/main.ts` changes per SDD; FSM FULLs call `runFull({reason: pending.reason})`; pass `logger: this.logger` into the `BackupBrowserView` deps (for T3.3)
  4. Validate: tests pass; lint; typecheck
  5. Success:
     - [ ] Fallback and chain-limit FULLs booked and toasted as FULL `[ref: PRD/F1 AC3, F4 AC1, AC2]`
     - [ ] No path or raw message at default log levels `[ref: PRD/F5 AC1, AC2, AC3]`

- [ ] **T3.2 Chain limit field in Backup schedule settings** `[activity: frontend-ui]` `[parallel: true]`

  1. Prime: `[ref: SDD/User Interface & UX]`; `docs/ai/memory` reference on declarative settings (`reference_obsidian_declarative_settings` in user memory: keyed re-render, debounce); existing settings-tab tests
  2. Test (`tests/ui/settings-backup-schedule.test.ts`, plus the control-key list in `tests/ui/settings-tab.integration.test.ts` L480-483):
     - field renders after the incremental interval with label and description from `strings.ts`, value 200 by default
     - entering 120 saves `schedule.chain_limit_incs = 120` via `ctx.updateSettings` `[F2 AC2]`
     - entering 49, 501, 120.5 (in range, non-integer) or text leaves the stored value unchanged `[F2 AC3]`
     - the integration test's exact control-key list gains `schedule.chain_limit_incs`
  3. Implement: `host.field({kind:'number', key:'schedule.chain_limit_incs', min: CHAIN_LIMIT_MIN, max: CHAIN_LIMIT_MAX, validate: (n) => Number.isInteger(n) ? null : S.SETTINGS_CHAIN_LIMIT_INTEGER, …})` — the host rejects NaN/min/max but not non-integers (DefinitionBuilderHost.ts:120-131); strings in sentence case
  4. Validate: tests pass; lint (obsidianmd sentence-case rule); typecheck
  5. Success:
     - [ ] User can set the limit within 50–500 only `[ref: PRD/F2 AC2, AC3]`

- [ ] **T3.3 Backup Browser render timing** `[activity: frontend-ui]` `[parallel: true]`

  1. Prime: `[ref: SDD/ADR-8]` `[ref: SDD/Acceptance Criteria — F8]`; `BackupBrowserDeps`; existing backup-browser tests
  2. Test:
     - initial load emits `browser_snapshots_rendered {rows, ms, trigger:'initial'}` once, with `rows === snapshots.length` and `ms` covering the `listSnapshotsNewestFirst` await (injected clock)
     - refresh emits the same with `trigger:'refresh'`
     - without a logger in deps the view works unchanged (tests that omit it still pass)
     - with a real `createLogger` whose diagnostic flag is off, nothing is written `[F8 AC3]`
  3. Implement: optional `logger?` (and reuse `now?`) in `BackupBrowserDeps`; emit in `_loadInitialSnapshots` / `_refreshSnapshots` (`tests/ui/backup-browser-view.test.ts`); the `main.ts` wiring is done in T3.1
  4. Validate: tests pass; lint; typecheck
  5. Success:
     - [ ] Snapshot list timing visible with Diagnostic logging `[ref: PRD/F8 AC1, AC3]`

- [ ] **T3.4 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`. Grep `src/` for `backup_failed` and confirm no `message`/`stack` keys at `error` level.
