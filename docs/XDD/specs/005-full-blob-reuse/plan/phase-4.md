---
title: "Phase 4: Docs, integration tests and release check"
status: in_progress
version: "1.0"
phase: 4
---

# Phase 4: Docs, integration tests and release check

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Quality Requirements]`
- `[ref: SDD/Acceptance Criteria]`
- `[ref: SDD/ADR-8, ADR-9]`
- `[ref: PRD/Tracking Requirements]`
- `docs/troubleshooting.md` (debug catalogue incl. `full_committed` L281), `docs/settings-reference.md`, `docs/configuration.md` (chain-limit default 200), `docs/architecture-overview.md`, `docs/XDD/specs/001-archivist-plugin/solution.md` (commit protocol L852-905, ADR-5 L1304)
- `tests/integration/_harness.ts`, `tests/integration/gc-orphans.test.ts`, `tests/integration/chain-limit.test.ts`, `tests/integration/rename-history.test.ts`

**Key Decisions**:
- All PRD ACs except F1 AC6 (covered here) have unit tests in Phases 1–3; this phase proves the end-to-end path and documents the user-visible and diagnostic changes.

**Dependencies**:
- Phases 1–3 complete.

---

## Tasks

Proves blob reuse end to end and documents the new default, log lines and guarantee.

- [ ] **T4.1 Documentation and spec 001 correction** `[activity: documentation]` `[parallel: true]`

  1. Prime: `[ref: SDD/ADR-6, ADR-8, ADR-9]` `[ref: PRD/F6]`
  2. Test: n/a (docs). Review checklist: every log line of SDD System-Wide Patterns appears in `docs/troubleshooting.md` with its fields; `full_committed.blob_count` meaning change noted; default 150 everywhere the chain limit is documented; spec 001 ADR-5 no longer claims the ordering rules out the GC race
  3. Implement: `docs/troubleshooting.md` (new lines, `full_committed`), `docs/settings-reference.md` and `docs/configuration.md` (default 150, full backups upload only new content), `docs/architecture-overview.md` (one sentence on blob reuse and the device-local job queue), spec 001 `solution.md` ADR-5 + a note under the commit protocol / crash matrix linking spec 005
  4. Validate: links resolve; sentence case; values match `Settings.ts` and `strings.ts`
  5. Success:
     - [ ] Design record states the real guarantee `[ref: PRD/F6 AC1]`
     - [ ] Diagnostics documented `[ref: PRD/Tracking Requirements]`

- [ ] **T4.2 End-to-end blob reuse tests** `[activity: testing]`

  1. Prime: `[ref: SDD/Runtime View — Primary Flow]` `[ref: SDD/Quality Requirements]`; integration harness
  2. Test (`tests/integration/blob-reuse.test.ts`):
     - FULL → edits → INCs → second FULL: the second FULL uploads only the content that changed since; restoring any file from the second FULL yields bytes whose SHA-256 equals the manifest hash `[PRD F1 AC1, AC2, AC6]`
     - FULL with an index entry whose blob was deleted on the fake Dropbox → that blob is uploaded `[PRD F1 AC3]`
     - retention due right after a backup while the next (long, slowed) FULL is already queued: no GC sweep runs on the device until the FULL is committed; every hash in the committed manifest exists afterwards `[PRD F2 AC1, AC4]`
     - "another device" deletes a reused blob between plan and commit (fake Dropbox hook) → re-check uploads it; committed snapshot restorable `[PRD F2 AC5]`
     - a fresh foreign `gc_lock` at commit time → no snapshot recorded, retryable failure; after the lock is gone the next run commits `[PRD F2 AC7]`
     - "Repair backup index" started during a backup → runs after it; the rebuilt index contains the backup's row `[PRD F2 AC9]`
     - unload during a GC sweep → no further delete after the abort; a queued backup does not run `[PRD F2 AC8]`
     - a backup that becomes due while a GC or retention job is running starts only after that job has settled (no upload, no commit before) `[PRD F2 AC3]` (added at the phase 3 checkpoint: no lifecycle-level test covered it)
     - corrupt snapshot index → FULL falls back to uploading everything and succeeds `[PRD F1 AC5]`
     - INC after copying files with existing content uploads no content `[PRD F3 AC1]`
     - request count: FULL on an unchanged vault issues listing/index requests only (no blob uploads)
  3. Implement: test file (and harness helpers if needed). **TDD exception (user decision 2026-12-04):** characterisation tests for behaviour built in phases 1–3; each scenario is written first, run green against the real code, then proven able to fail by temporarily disabling the behaviour it covers (red output recorded), source restored before commit; only test files are committed
  4. Validate: `npm test` green
  5. Success:
     - [ ] End-to-end behaviour matches PRD F1–F3 `[ref: PRD/F1, F2, F3]`
     - [ ] Every committed snapshot is restorable `[ref: SDD/Quality Requirements — Reliability]`

- [ ] **T4.3 Final validation** `[activity: validate]`

  - `npm run build`, `npm run lint`, `npm test` green (CI is authoritative).
  - Optional manual check in the dev test vault with Diagnostic logging on: a forced full backup shows `blob_inventory_built`, `backup_blobs_planned` with `upload` ≈ 0, `blob_recheck_done`; running "GC orphan content" during a backup shows `job_waited`; reloading the plugin during GC stops it. Not a perf test — no timing claims; the Privat-Test KPI (< 5 min) is measured by the user after release.
  - Spec README: phase checkboxes updated; deviations recorded.
