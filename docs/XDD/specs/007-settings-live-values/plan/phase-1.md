---
title: "Phase 1: Measurement and derivation"
status: in_progress
version: "1.0"
phase: 1
---

# Phase 1: Measurement and derivation

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Internal API Changes]` — `StorageProbe` (modified), `percentOfCap`
- `[ref: SDD/Application Data Models]` — `StorageListingSummary`, `VaultStats`, `RetentionProfile`
- `[ref: SDD/Implementation Examples]` — history profile + estimator traced walkthrough
- `[ref: SDD/Complex Logic]` — summarize listing
- `[ref: SDD/Implementation Gotchas]` — `server_modified` probe, snapshot id time, path matching
- `src/services/StorageProbe.ts`, `src/services/retention/estimator.ts`, `src/ui/settings/context.ts` (RetentionProfile L28-37)
- `src/infra/DropboxClient.ts` (ListFolderEntry L138-145, listFolderMeasured L507-531, normalizeEntry L779-789)
- `src/util/paths.ts` (vaultRoot, snapshotsDir, contentPath, SNAPSHOT_ID_RE), `src/util/time.ts` (epochMsFromSnapshotId L17)
- `src/ui/FileHistoryModal.ts` (formatBytes L184) and its tests (`tests/ui/file-history-modal.test.ts` L901-916, `file-versions-view.test.ts` L48, `diagnostics-modal.test.ts` L129)

**Key Decisions**:
- ADR-1: the probe's single listing yields usage, snapshots (id, type, created time, manifest bytes, commit time) and blob uploads (bytes, upload time).
- ADR-2: bytes = vault + churn/day × (never-prune + daily + 12 × monthly years × `MONTHLY_PIN_DAYS`) + FULL manifests + INC manifests; count ≥ `always_keep_n`.
- ADR-3: `StorageProbe` loses its cache, banner, settings read and `PluginStoreLike` dependency.
- ADR-6: one `formatBytes` in `src/util/format.ts` with a GB tier; `formatAge` beside it.

**Dependencies**:
- None. T1.0, T1.1 and T1.2 touch disjoint files; T1.3 needs T1.2's summary type; T1.4 needs T1.3's profile shape.

---

## Tasks

Establishes the measurement and the pure functions that turn a listing into usage, a history profile and an estimate.

- [x] **T1.0 Live probe: does an identical re-upload move `server_modified`?** `[activity: integration-probe]` `[parallel: true]` `[model: routine]`

  1. Prime: ADR-1 trade-off and the gotcha `[ref: SDD/Architecture Decisions; ADR-1]` `[ref: SDD/Implementation Gotchas]`; `tests/live/smoke.test.ts` for the live harness and cleanup pattern.
  2. Test: Add a case to the live suite: upload a small blob, read its `server_modified` from a listing, wait ≥ 2 s, upload the identical bytes to the same path via `uploadBlob`, list again; record both timestamps and the rev. Clean up.
  3. Implement: Only the live test; no product code.
  4. Validate: Run with the live config (locally with secrets, or CI label `live-test`); read the step log for the recorded values (memory: a green CI step is not evidence).
  5. Success: The finding (moves / does not move) is written into SDD "Implementation Gotchas" and the ADR-1 trade-off text is corrected accordingly `[ref: SDD/Architecture Decisions; ADR-1]`. If the live run is not possible in this session, record "unverified" and continue — the result changes only a documented trade-off, not the design.

- [x] **T1.1 Shared byte and age formatting** `[activity: utility]` `[parallel: true]`

  1. Prime: ADR-6; existing `formatBytes` and its three test call sites `[ref: SDD/Architecture Decisions; ADR-6]`
  2. Test: `formatBytes` keeps B/KB/MB output for existing cases and adds GB from 1 GiB ("4.2 GB"); `formatAge` gives "just now" (< 1 min), "5 minutes ago", "1 hour ago", "3 hours ago", "2 days ago"; move the `formatBytes` tests from `file-history-modal.test.ts` to `tests/util/format.test.ts`.
  3. Implement: Create `src/util/format.ts` (why-comment header); re-point `FileHistoryModal.ts`, `FileVersionsView.ts`, `DiagnosticsModal.ts`, `BackupBrowserView.ts` and tests to it; delete the old export.
  4. Validate: Unit tests pass; lint clean; types check; no other `formatBytes` definition remains (`rg`).
  5. Success: Usage text can show GB and a measurement age `[ref: PRD/AC-F1.1]` `[ref: PRD/AC-F1.2]`

- [ ] **T1.2 Stateless `StorageProbe.measure()` with listing summary** `[activity: backend-domain]` `[parallel: true]`

  1. Prime: SDD StorageProbe surface, `StorageListingSummary`, summarize algorithm `[ref: SDD/Internal API Changes]` `[ref: SDD/Complex Logic]`
  2. Test (rewrite `tests/services/storage-probe.test.ts` against a fake `listFolderMeasured`, using realistic `path_display` values with a leading `/` and mixed case, e.g. `/My-Vault/snapshots/…`): sums file sizes under the vault root only and counts files; ignores folders/deleted; counts `requests`; `snapshots/<id>.json` with a valid id → snapshot fact with type, `created_ms` from the id, `manifest_bytes`, `committed_ms`; non-matching names under `snapshots/` and non-64-hex names under `content/` skipped and counted in `skipped_entries`; 64-hex `content/` files → blob uploads; files at the vault root → `root_bytes`; missing size or unparseable `server_modified` → skipped and counted; `server_modified` later than `measured_at` clamped; `PATH_NOT_FOUND` → empty summary (0 B, 0 files) — the "not backed up yet" case; any other Dropbox error propagates (failure case); a 15 000-entry listing is summarized correctly (no timing assertion — performance checks never gate the suite); `percentOfCap` returns the percentage and `null` when cap or warn % is 0.
  3. Implement: Rework `src/services/StorageProbe.ts` per SDD: `measure()`, `percentOfCap` export; remove `estimateUsage`, cache, `computeBanner`, `StorageUsageReport`, `PluginStoreLike`; update the header comment (consumers: `SettingsLiveValues`; RibbonIcon is #204).
  4. Validate: Unit tests pass; lint clean; types check (main.ts construction updated to the new constructor; it stays unused until Phase 4).
  5. Success: Only this vault's folder is counted `[ref: PRD/AC-F1.10]`; a not-yet-created folder measures 0 B `[ref: PRD/Detailed Feature Specifications; Edge Cases]`; the warning threshold arithmetic is shared `[ref: PRD/AC-F2.1]` `[ref: PRD/AC-F2.5]`; the listing carries everything ADR-1 needs `[ref: SDD/Application Data Models]`

- [ ] **T1.3 `historyProfile` and the new `RetentionProfile` shape** `[activity: backend-domain]`

  1. Prime: traced walkthrough and variants `[ref: SDD/Implementation Examples; History profile and the estimate]`; `RetentionProfile` new fields `[ref: SDD/Application Data Models]`
  2. Test (`tests/services/retention/history-profile.test.ts`): walkthrough numbers (140 snapshots/7 days → 20/day, 70 MiB → 10 MiB/day, manifest means, `fixed_bytes` = `root_bytes`, `history_days` 7); window starts at the first commit when younger than 7 days (initial upload excluded); < 1 day after first commit → `null`; no snapshots (e.g. first FULL still uploading: blobs, no manifest) → `null`; `VaultStats` `null` → `null`; no INC → 4 KiB fallback; no FULL → `file_count` × 160 B; a non-finite window → `null` (no NaN fields); pure (same input → same output, no clock reads). `vaultStatsOf`: sums `size` over unique hashes (two paths with one hash count once), `null` index → `null`.
  3. Implement: Change `RetentionProfile` in `src/ui/settings/context.ts` (fields per SDD, incl. `fixed_bytes`; remove `avg_edits_per_day`); create `src/services/retention/historyProfile.ts` with `historyProfile(summary, stats, now)`, `vaultStatsOf(index: LocalIndex | null)` and the `MANIFEST_BYTES_PER_FILE` constant.
  4. Validate: Unit tests pass; lint clean; types check (temporary type errors in `main.ts`'s stub profile are fixed by returning the new shape until Phase 4).
  5. Success: A profile exists only with ≥ 1 day of history and a local index `[ref: PRD/AC-F3.1]` `[ref: PRD/AC-F3.5]`

- [ ] **T1.4 Estimator storage model and floor** `[activity: backend-domain]`

  1. Prime: ADR-2, walkthrough and variants `[ref: SDD/Architecture Decisions; ADR-2]` `[ref: SDD/Implementation Examples]`
  2. Test (update `tests/services/retention/estimator.test.ts`): walkthrough → 529 snapshots, ≈ 3 178 MiB incl. `fixed_bytes` (≈ 3.1 GB); larger `daily_days` / `never_prune_window_days` / `monthly_years` / `recent_hours` never lower count or bytes; `always_keep_n` 600 → count 600; vault bytes counted once regardless of `full_cadence`; pure.
  3. Implement: Rewrite the byte model in `src/services/retention/estimator.ts` with named constants (`MONTHLY_PIN_DAYS`); use `snapshots_per_day` where `avg_edits_per_day` was used; add the floor; update its header comment (content-addressed model, calibration constants).
  4. Validate: Unit tests pass; lint clean; types check.
  5. Success: Estimate derived from the profile `[ref: PRD/AC-F3.1]`; monotonic and floored `[ref: PRD/AC-F3.3]` `[ref: PRD/AC-F3.4]`; storage model per ADR-2 `[ref: SDD/Architecture Decisions; ADR-2]`

- [ ] **T1.5 Phase Validation** `[activity: validate]`

  - Run all Phase 1 tests, `npm run lint`, `npx tsc --noEmit -p .`, `npm test`. Verify against SDD data models and the walkthrough numbers. T1.0 finding recorded in the SDD (or marked unverified).
