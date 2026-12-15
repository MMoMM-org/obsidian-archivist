---
title: "Phase 4: Wiring, docs and end-to-end validation"
status: in_progress
version: "1.0"
phase: 4
---

# Phase 4: Wiring, docs and end-to-end validation

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Integration Points]` — main.ts → SettingsLiveValues triggers
- `[ref: SDD/Runtime View; Secondary flow: backup succeeds]`
- `[ref: SDD/Implementation Gotchas]` — pre-population, `LazyDropboxProxy`, spec 006 fake
- `[ref: SDD/Acceptance Criteria; Docs and logs]`
- `src/main.ts` (StorageProbe construction L604-611, settings context L1408-1455, pre-population L1458-1466, backup success L820-845, OAuth callback refresh ~L265, disconnect L1430-1438)
- `docs/settings-reference.md` (L85-87, L121-126), `docs/configuration.md` (L50-51)
- `tests/integration/_harness.ts`, `tests/lifecycle/*` (main wiring tests)

**Key Decisions**:
- ADR-5: invalidate on backup success, connect, disconnect; then `settingsTab?.refresh()`; measurement outside the `JobQueue`.
- Troubleshooting rule: `ctx.liveValues = live.current()` before the tab is constructed.
- Limits stay informational; no change to backup scheduling (PRD F2.6, #204).

**Dependencies**:
- Phases 1–3.

---

## Tasks

Connects the service to the plugin lifecycle, aligns the docs, and proves the whole path end to end.

- [x] **T4.1 `main.ts` wiring and lifecycle triggers** `[activity: integration]`

  1. Prime: SDD integration points and gotchas `[ref: SDD/Integration Points]` `[ref: SDD/Implementation Gotchas]`
  2. Test (lifecycle/integration level, using the existing harness patterns): onload with tokens → `liveValues.usage.state === 'unmeasured'` before the tab exists; without tokens → `disconnected`; a committed backup calls `invalidate('backup_succeeded')` then `settingsTab.refresh()`; **backup success with the settings tab hidden → no probe call**; disconnect → `disconnected` and no listing; OAuth callback → `invalidate('connected')` before `refresh()` (also when it fires before step 15 — no TDZ error); `onunload` → `dispose()` `[ref: PRD/AC-F1.3]` `[ref: PRD/AC-F1.4]` `[ref: PRD/AC-F1.6]` `[ref: PRD/AC-F1.9]`
  3. Implement: In `src/main.ts` build `StorageProbe` (new constructor) and `SettingsLiveValues` into a plugin field `this.liveValues` (`loadVaultStats` = `vaultStatsOf(await pluginStore.loadIndex())`, `getRetention` from `cachedRef`, `connected` from `existingTokens`); remove `void storageProbe`; set `liveValues`, `live.fetch` → `refresh()`, `live.current` → `current()`, `estimateRetention` → the real estimator; call `this.liveValues?.invalidate(…)` at the three lifecycle points and `dispose()` in `onunload`; pre-populate before constructing the tab. Keep the step-15 block compact (no new logic in main.ts beyond wiring).
  4. Validate: Lifecycle/integration tests pass; lint clean; types check; `rg "getUsedBytes|dropboxUsedBytes|getRetentionProfile" src tests` finds nothing.
  5. Success: Settings show real values in a running plugin `[ref: PRD/AC-F1.1]`; designated-device stubs untouched (#203) `[ref: SDD/Implementation Boundaries]`

- [ ] **T4.2 End-to-end settings flow test** `[activity: integration-test]`

  1. Prime: integration harness and the settings-tab integration test `[ref: SDD/Runtime View; Primary Flow]`
  2. Test (extend `tests/ui/settings-tab.integration.test.ts` or add `tests/integration/settings-live-values.test.ts` with a fake Dropbox listing): open tab → "not measured yet" → measurement lands → usage row and estimate show values while a text input being edited keeps its value; a backup success re-measures and the row changes; usage over the threshold shows the banner and the scheduler/backup path is unaffected (backup still runs) `[ref: PRD/AC-F1.5]` `[ref: PRD/AC-F1.6]` `[ref: PRD/AC-F2.6]`
  3. Implement: Test only; fix any wiring gap it reveals.
  4. Validate: `npm test` green; no flakiness over 3 consecutive runs of the file.
  5. Success: The primary and backup-success flows behave as in the SDD sequence diagram `[ref: SDD/Runtime View]`

- [ ] **T4.3 Documentation** `[activity: documentation]` `[parallel: true]`

  1. Prime: PRD Feature 4; current doc text (`docs/settings-reference.md` L85-87, L121-126; `docs/configuration.md` L50-51) `[ref: PRD/AC-F4.1]`
  2. Test: Doc review against the PRD criteria (no automated test): every statement about the usage row, the estimate and the limits matches Features 1–3.
  3. Implement: `docs/settings-reference.md` — usage row (this vault's folder only, reused for 15 minutes, refreshed after each backup, unavailable when disconnected), estimate row (inputs, projection, not the current keep-set; points to *Preview retention (dry run)*), limits informational; replace the stale "*Estimated storage in use*" wording. `docs/configuration.md` — storage setting descriptions. Note in the PR that `docs/ai/memory/tools.md:6` / spec 001 README:42 list three scopes (out of scope).
  4. Validate: Links resolve; wording sentence case; README needs no change (check).
  5. Success: `[ref: PRD/AC-F4.1]` `[ref: PRD/AC-F4.2]` `[ref: PRD/AC-F4.3]`

- [ ] **T4.4 Final Validation** `[activity: validate]`

  - `npm run lint`, `npx tsc --noEmit -p .`, `npm test`, `npm run build` (bundle-size gate). Walk the SDD Acceptance Criteria list and tick each against a test or doc. Manual check in the test vault: settings open instantly, usage appears after the listing, estimate reacts to edits, diagnostic log shows `storage_measured` / `retention_profile_computed` without paths. Live smoke (`live-test` label) still green. Record the post-release KPI checks (usage within 1 % on Privat-Test; estimate within factor 2 after 30 days) as a follow-up note in `docs/ai/memory/context.md`. Spec 006 note: its screenshot fake must set `liveValues` below the warn threshold.
