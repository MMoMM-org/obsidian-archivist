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
- `[ref: SDD/Risks and Technical Debt]`
- `docs/settings-reference.md` (L22-24), `docs/configuration.md` (Backup schedule table L22-34), `docs/troubleshooting.md` (L164-230), `docs/troubleshooting/dropbox-corruption.md` (L45-50), `docs/architecture-overview.md` (L72-73), `README.md` (L46)
- `tests/integration/_harness.ts`, `tests/integration/incremental-cycle.test.ts`, `tests/integration/retention-chain-break.test.ts`

**Key Decisions**:
- All PRD ACs are already covered by unit tests in Phases 1–3; this phase proves the end-to-end path and documents user-visible changes.

**Dependencies**:
- Phases 1–3 complete.

---

## Tasks

Proves the feature end to end and documents the new setting and log lines.

- [ ] **T4.1 User and diagnostic documentation** `[activity: documentation]` `[parallel: true]`

  1. Prime: `[ref: SDD/ADR-5, ADR-8]` `[ref: PRD/Tracking Requirements]`
  2. Test: n/a (docs). Review checklist: every new/changed log event in SDD ADR-8 appears in `docs/troubleshooting.md` with fields and meaning; `chain_walk_done` → `chain_check_done` replacement noted; the `CHAIN_RECOVERY` banner section says it now means real damage only
  3. Implement: `docs/settings-reference.md` — new "Full backup after incremental backups" entry (default 200, range 50–500, trade-off), correct the L22-24 claim; `docs/configuration.md` — table row; `docs/troubleshooting.md` — new lines; `docs/troubleshooting/dropbox-corruption.md` — `backup_failed` example without `message`; `docs/architecture-overview.md` — corrupt manifest content is caught on read, missing/looping links at start-up
  4. Validate: links resolve; wording sentence case; matches `strings.ts`
  5. Success:
     - [ ] Setting and log lines documented `[ref: SDD/Deployment View]`

- [ ] **T4.2 End-to-end chain tests** `[activity: testing]`

  1. Prime: `[ref: SDD/Quality Requirements]` `[ref: SDD/Runtime View — Primary Flow]`; integration harness
  2. Test (`tests/integration/chain-limit.test.ts`):
     - long intact chain (limit + 30 INCs seeded) → next backup cycle through FSM + BackupService runs one `chain_limit` FULL, no `CHAIN_RECOVERY` banner, scheduler state treats it as last FULL; subsequent edits produce INCs again
     - restore of a version after the chain-limit FULL reads at most `limit + 1` manifests (count loader calls), parameterised over limits 50 and 200
     - scheduled FULL due at the moment the limit is reached → exactly one FULL, reason `scheduled`; no chain-limit FULL follows
     - chain with a deleted manifest → banner + `chain_repair` FULL (damage path unchanged)
     - start-up check on the long chain uses 1 `listFolder` call and 0 manifest downloads
     - main-level wiring (Phase 3 drift check): `tests/lifecycle/main.test.ts` asserts that `onRunKindResolved` reaches the run-kind tracker (a failed `chain_repair` FULL is recorded as `full`) and that the registered `BackupBrowserView` receives `plugin.logger`
     - small cleanups from Phase 3 reviews: build `SETTINGS_CHAIN_LIMIT_DESC`'s "50–500" from `CHAIN_LIMIT_MIN`/`MAX` (or pin it with a test); remove the pre-existing duplicate `manifestCache` key in `tests/ui/backup-browser-view.test.ts` `makeDeps`
  3. Implement: test file only (plus harness helpers if needed)
  4. Validate: `npm test` green
  5. Success:
     - [ ] End-to-end behaviour matches PRD F1/F3/F4 `[ref: PRD/F1, F3, F4]`
     - [ ] Restore bound holds `[ref: SDD/Quality Requirements]`

- [ ] **T4.3 Final validation** `[activity: validate]`

  - `npm run build`, `npm run lint`, `npm test` green (CI is authoritative if local `node_modules` is stale).
  - Optional manual check in the dev test vault with Diagnostic logging on: setting visible, `full_decision`, `chain_check_done`, `browser_snapshots_rendered` appear; a forced full shows `full_started {reason:'manual'}`. Not a perf test — no timing claims.
  - Spec README: phase checkboxes updated; deviations recorded.
