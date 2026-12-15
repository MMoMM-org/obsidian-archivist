# Specification: 007-settings-live-values

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-15 |
| **Current Phase** | SDD |
| **Decomposition tier** | {{DECOMPOSITION_TIER}} |
| **Model tier** | {{MODEL_TIER}} |
| **Last Updated** | 2026-12-15 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | 5 features (3 Must, 2 Should), 29 acceptance criteria |
| solution.md | in_progress | |
| plan/ | pending | |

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

## Context

GitHub issue #187: the settings context in `src/main.ts` wires placeholders instead of real values — `getUsedBytes` returns 0 (storage usage and the `storage_warn_at_percent` warning never reflect real Dropbox usage), `getRetentionProfile` / `estimateRetention` return zeros (Settings → Retention always reads "Estimate: ~0 snapshots kept, ~0 GB"), and `isDesignated` is hard-coded `true`. Found during spec 006 (docs screenshots, #73) research; the generated settings screenshots show these zeros until this is fixed.

---
*This file is managed by the xdd-meta skill.*
