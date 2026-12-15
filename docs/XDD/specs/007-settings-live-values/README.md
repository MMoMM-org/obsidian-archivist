# Specification: 007-settings-live-values

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-15 |
| **Current Phase** | Implemented |
| **Decomposition tier** | Incremental |
| **Model tier** | hard |
| **Last Updated** | 2026-12-15 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | 5 features (3 Must, 2 Should), 29 acceptance criteria |
| solution.md | completed | 6 ADRs confirmed 2026-12-15 |
| plan/ | completed | 4 phases, 15 tasks |

**Status values**: `pending` | `in_progress` | `completed` | `skipped`

**Decomposition tier**: `Direct` (no plan) | `Incremental` (phase plan). Set by the classifier at the decomposition step and confirmed by the user; leave the placeholder until then. Read back by `spec.py --read`, which treats anything it does not recognise as absent.

**Model tier**: `routine` | `hard` | `frontier`. The classifier recommends it at the decomposition step and the user confirms it; leave the placeholder until then. `spec.py --read` treats anything it does not recognise as absent.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-15 | Spec ID 007, not 006 | 006 is taken by `006-docs-screenshots` on branch `spec/73-docs-screenshots` (not yet on main). |
| 2026-12-15 | Research: Standard mode, three perspectives (technical, Dropbox integration, UX) | Scope is one settings surface; findings in `research.md`. |
| 2026-12-15 | Designated device out of scope → #203 | The toggle, ownership and scheduler gate are all stubbed; `device.json` stores `designated: false` on every install, so wiring it changes backup behaviour and needs a migration. |
| 2026-12-15 | Usage = bytes in this vault's Archivist folder (StorageProbe), not the account quota | Matches spec 001 F2 AC-5 / S3, `context.ts:19` and the meaning of the cap settings; no new API call or PRIVACY change. |
| 2026-12-15 | Retention estimate = steady-state projection (heuristic estimator with a real profile) | What spec 001 intended ("Based on last 7-day edit rate"); reacts live to setting changes. Current keep-set (real planner) not shown. |
| 2026-12-15 | Storage warning in Settings only; ribbon tooltip and 100 % pause → #204 | Limits stay "informational only" as documented; pause changes backup behaviour. |
| 2026-12-15 | PRD approved, continue to SDD | Estimate shown from ≥ 1 day of history; quality KPI: estimate within factor 2 of measured usage after 30 days. |
| 2026-12-15 | SDD approved: ADR-1..6 confirmed | ADR-1 one listing for usage + history; ADR-2 content-addressed storage model (old estimator charged the full vault per FULL); ADR-3 SettingsLiveValues owns state, StorageProbe stateless; ADR-4 tri-state usage; ADR-5 triggers outside JobQueue; ADR-6 always-present rows, shared formatBytes. |
| 2026-12-15 | Decomposition tier: Incremental | Classifier recommended Incremental (3 new components: SettingsLiveValues, historyProfile, util/format; 3 Must-Have features; 29 ACs). Accepted. |
| 2026-12-15 | Plan written (4 phases) | Measurement + derivation → live values service → settings tab → wiring/docs/E2E. |
| 2026-12-15 | Spec validation: Critical (2 HIGH, 5 FAIL) → all fixed in the documents | Post-backup re-measure only while the tab is shown; single flight keyed by generation; derived `after_backup` trigger; index loaded after usage, `loadIndex()` null handled; leading `/` in listing paths; PATH_NOT_FOUND → 0 B; `dispose()` on unload; clock clamp + NaN guard; no-FULL fallback; root files and unique-hash vault size in the estimate; PRD: folder change takes effect after restart, warning KPI from `percent_of_cap`, measurable wording. |
| 2026-12-15 | Spec finalized: Ready (readiness HIGH) | All 29 PRD criteria traced to SDD EARS criteria and plan tasks; 6 ADRs confirmed; validation findings fixed. Open item: T1.0 live probe on `server_modified`. |
| 2026-12-15 | Model tier: hard | Classifier recommended hard (novel_pattern=true — generation counter; high_risks=1; adr_count=6). Accepted. |
| 2026-12-15 | Implementation complete | Branch feat/187-settings-live-values, 4 phases / 15 tasks; StorageProbe (stateless listing), historyProfile, estimator rewrite, SettingsLiveValues, settings tab + Retention rows, main.ts lifecycle wiring, E2E test, docs. Suite 2567/2567. PR #206. Re-upload probe: identical content keeps its revision (`server_modified` unchanged). Open: manual test-vault check. |

## Context

GitHub issue #187: the settings context in `src/main.ts` wires placeholders instead of real values — `getUsedBytes` returns 0 (storage usage and the `storage_warn_at_percent` warning never reflect real Dropbox usage), `getRetentionProfile` / `estimateRetention` return zeros (Settings → Retention always reads "Estimate: ~0 snapshots kept, ~0 GB"), and `isDesignated` is hard-coded `true`. Found during spec 006 (docs screenshots, #73) research; the generated settings screenshots show these zeros until this is fixed.

---
*This file is managed by the xdd-meta skill.*
