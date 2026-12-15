---
title: "Phase 3: Settings tab and Retention rows"
status: pending
version: "1.0"
phase: 3
---

# Phase 3: Settings tab and Retention rows

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Internal API Changes]` — `SettingsContext` members removed/added
- `[ref: SDD/User Interface & UX]` — row texts per state, layout, UI visualization
- `[ref: SDD/Acceptance Criteria]` — usage row, storage warning, estimate
- `[ref: SDD/Implementation Gotchas]` — header-triggered fetch, stable keys
- `src/ui/SettingsTab.ts` (header fetch L103-110, refresh L177-179, single flight L203-224, fetchAsyncFields/applyFetched L242-268)
- `src/ui/settings/sections/Retention.ts` (banner L26-36, estimate L136-142)
- `src/ui/settings/DefinitionBuilderHost.ts` (static keys L208-210), `src/ui/settings/customRows.ts` (static row render L88-93)
- `src/ui/strings.ts` (STORAGE_LIMIT_WARN L432-433, SETTINGS_STORAGE_ESTIMATE L494)
- Settings test fakes: `tests/ui/settings-tab.test.ts` L80-116 and `stubFetch` L640-661, `settings-tab.integration.test.ts` L154-185, `settings-retention.test.ts` L29-60, plus backup-schedule, dropbox, fresh-onchange, search-aliases, notifications-advanced, definition-builder

**Key Decisions**:
- ADR-4: `ctx.liveValues` (pre-fetched snapshot) + `ctx.live.fetch()` / `ctx.live.current()` replace `dropboxUsedBytes`, `dropbox.getUsedBytes`, `getRetentionProfile`; `estimateRetention(profile, settings)` stays injectable.
- ADR-6: usage row and estimate row always present (positional static keys stay stable); texts from `strings.ts`.
- Designated-device fields and their race guard stay untouched (#203).

**Dependencies**:
- Phase 1 (T1.1 format, T1.2 `percentOfCap`, T1.4 estimator), Phase 2 (`UsageReading`, `LiveValues` types).

---

## Tasks

Makes the settings tab carry live values and render the usage row, the warning and the estimate from them.

- [ ] **T3.1 Context and tab carry `LiveValues`** `[activity: frontend-ui]`

  1. Prime: async-field pattern and race guard `[ref: SDD/Pattern Documentation]` `[ref: SDD/Runtime View; Primary Flow]`
  2. Test (update `tests/ui/settings-tab.test.ts` and the shared fakes): the header-triggered fetch calls `live.fetch()` and writes `ctx.liveValues`; a changed reading (state, bytes, `measured_at`, `stale`, profile identity) schedules one `update()`, an unchanged one none; a rejecting `live.fetch` keeps the cached `liveValues` (existing per-field fallback); a forced `refresh()` while the tab is hidden (`containerEl.isShown()` false) reads `live.current()` and starts no measurement; the tab closed before `live.fetch` resolves → no throw, and the next open shows the measured value without a new probe call; designated-toggle race tests still pass unchanged; an input row's `Setting` survives an update triggered by a late measurement (key stability) `[ref: PRD/AC-F1.4]` `[ref: PRD/AC-F1.5]`
  3. Implement: Update `SettingsContext` in `src/ui/settings/context.ts` per SDD (remove `dropboxUsedBytes`, `dropbox.getUsedBytes`, `getRetentionProfile`; add `liveValues`, `live`); update `AsyncFields`, `fetchAsyncFields`, `applyFetched` in `src/ui/SettingsTab.ts` (change detection on state, bytes, `measured_at`, profile identity; visibility check per SDD gotcha); update every settings test fake to the new members (shared helper where one exists). `main.ts` gets a temporary context member set that type-checks (real wiring in T4.1).
  4. Validate: All settings tests pass; lint clean; types check.
  5. Success: Live values reach the renderers without I/O on the render path `[ref: SDD/Quality Requirements]`

- [ ] **T3.2 Retention section: usage row, warning, estimate** `[activity: frontend-ui]`

  1. Prime: row texts and layout `[ref: SDD/User Interface & UX]`; spec 002 banner EARS (`docs/XDD/specs/002-declarative-settings/solution.md:784`)
  2. Test (update `tests/ui/settings-retention.test.ts`, `settings-tab.integration.test.ts` labels):
     - measured → "Storage in use: 4.2 GB of 200 GB (2 %), measured 5 minutes ago." directly after the warn % input; cap 0 → no cap/percent part `[ref: PRD/AC-F1.1]` `[ref: PRD/AC-F1.2]`
     - disconnected / unmeasured texts; never "0" for unknown `[ref: PRD/AC-F1.3]` `[ref: PRD/AC-F1.4]`
     - banner when measured ≥ threshold; none below, none when unknown, none when cap or warn % is 0; changing cap/warn % flips it on the next render with no `live.fetch` call `[ref: PRD/AC-F2.1]`–`[ref: PRD/AC-F2.5]`
     - estimate row from `estimateRetention(profile, settings)` with "about N snapshots kept, about X GB" and the basis sentence with the history days; profile `null` → "not enough backup history yet" `[ref: PRD/AC-F3.1]` `[ref: PRD/AC-F3.5]` `[ref: PRD/AC-F3.6]`
     - changing a retention field or `full_cadence` re-renders the estimate with no `live.fetch` call `[ref: PRD/AC-F3.2]`
     - same number of static rows in every state (key stability) `[ref: SDD/Architecture Decisions; ADR-6]`
  3. Implement: `src/ui/settings/sections/Retention.ts` — usage row, banner condition via `percentOfCap` on measured usage only, estimate row; new strings in `src/ui/strings.ts` (sentence case), remove `SETTINGS_STORAGE_ESTIMATE`; update the section's header comment.
  4. Validate: Unit + integration settings tests pass; lint clean (obsidianmd sentence-case rule); types check.
  5. Success: Retention section matches the SDD UI table in every state `[ref: SDD/User Interface & UX]`; editing shows no delay (pure, sync recompute) `[ref: PRD/AC-F3.7]`

- [ ] **T3.3 Phase Validation** `[activity: validate]`

  - Run all settings tests, `npm run lint`, `npx tsc --noEmit -p .`, `npm test`. Check every SDD "Usage row" and "Storage warning" EARS criterion against a test.
