---
title: "Phase 2: Live values service"
status: completed
version: "1.0"
phase: 2
---

# Phase 2: Live values service

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Internal API Changes]` — `SettingsLiveValues` surface
- `[ref: SDD/Application Data Models]` — `UsageReading`, `LiveValues`
- `[ref: SDD/Implementation Examples; Usage state transitions]` — refresh / measure / invalidate sketch
- `[ref: SDD/Error Handling]` — failures, auth, unreadable index, malformed entries
- `[ref: SDD/System-Wide Patterns]` — log events and fields
- `[ref: SDD/User Interface & UX]` — state diagram
- `src/infra/Logger.ts` (debug/info/warn signatures, error redaction), `src/model/Errors.ts` (error codes for `code` fields)

**Key Decisions**:
- ADR-3: one owner for TTL (15 min), single flight, generation discard and logs; `refresh` never rejects.
- ADR-4: `UsageReading` tri-state; staleness stays internal to the service; profile nullable.
- ADR-5: `refresh()` takes no argument; the logged trigger is derived (`after_backup` when a backup made the value stale, else `settings_opened`); invalidation reasons `backup_succeeded` / `connected` / `disconnected`; `dispose()` on unload; no `JobQueue`.

**Dependencies**:
- Phase 1 (T1.2 `StorageProbe.measure`, T1.3 `historyProfile` / `vaultStatsOf`).

---

## Tasks

Delivers the session state behind the settings rows: when to measure, what to keep, what to discard, and what to log.

- [x] **T2.1 `SettingsLiveValues` service** `[activity: backend-domain]`

  1. Prime: SDD sketch, state diagram, error handling and log fields `[ref: SDD/Implementation Examples; Usage state transitions]` `[ref: SDD/Error Handling]`
  2. Test (`tests/services/settings-live-values.test.ts`, fake probe + fake clock + fake logger):
     - initial state from `connected` (`disconnected` / `unmeasured`), `current()` does no I/O `[ref: PRD/AC-F1.3]` `[ref: PRD/AC-F1.4]`
     - `refresh` while disconnected makes no probe call `[ref: PRD/AC-F1.3]`
     - first refresh measures → `measured` with bytes, `measured_at`, profile; logged trigger `settings_opened` `[ref: PRD/AC-F1.1]`
     - second refresh within 15 min → no probe call; after 15 min → measures `[ref: PRD/AC-F1.7]`
     - concurrent refreshes share one probe call (single flight)
     - `invalidate('backup_succeeded')` → value kept; next refresh measures with logged trigger `after_backup` `[ref: PRD/AC-F1.6]` `[ref: PRD/AC-F5.1]`
     - backup committed while a measurement runs → that result is discarded and the following `refresh()` starts a new probe call instead of joining the old flight (two probe calls, value from the second) `[ref: PRD/AC-F1.6]`
     - probe failure after a success keeps the old value and age; failure with no prior success stays `unmeasured`; never rejects `[ref: PRD/AC-F1.8]`
     - `invalidate('disconnected')` / `invalidate('connected')` reset state and profile; a measurement finishing afterwards is discarded `[ref: PRD/AC-F1.9]`
     - `loadVaultStats` resolving `null` (no/corrupt index) or rejecting → usage still recorded, profile `null`, `retention_profile_failed {code: 'INDEX_MISSING'}` logged
     - `dispose()` while the probe is pending → no `loadVaultStats` call, no log, state unchanged
     - logs: `storage_measured {trigger, ms, requests, bytes, files, skipped_entries, percent_of_cap}`, `storage_measure_failed {trigger, code, ms}`, `retention_profile_computed {vault_bytes, snapshots_per_day, churn_bytes_per_day, history_days}`; a reused value logs neither `storage_measured` nor `storage_measure_failed`; no log field contains a path `[ref: PRD/AC-F5.1]` `[ref: PRD/AC-F5.2]` `[ref: PRD/AC-F5.3]`
  3. Implement: Add `UsageReading` and `LiveValues` to `src/ui/settings/context.ts` (types only; members of `SettingsContext` change in Phase 3); create `src/services/SettingsLiveValues.ts` (why-comment header, ≤ ~200 LOC) per the SDD sketch — single flight keyed by generation, index load after the usage is stored, `dispose()`; resolved promises when fresh (no work per keystroke-triggered render).
  4. Validate: Unit tests pass; lint clean; types check.
  5. Success: Every freshness and discard rule of PRD Feature 1 Business Rules 2–5 holds in tests `[ref: PRD/Detailed Feature Specifications; Business Rules]`

- [x] **T2.2 Phase Validation** `[activity: validate]`

  - Run Phase 2 tests, `npm run lint`, `npx tsc --noEmit -p .`, `npm test`. Verify state transitions against the SDD state diagram and log fields against the SDD list.
