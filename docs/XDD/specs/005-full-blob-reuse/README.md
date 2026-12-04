# Specification: 005-full-blob-reuse

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-03 |
| **Current Phase** | Implemented |
| **Decomposition tier** | Incremental |
| **Model tier** | frontier |
| **Last Updated** | 2026-12-04 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | Approved 2026-12-03 |
| solution.md | completed | Approved 2026-12-03, ADR-1..10 (revised after validation) |
| plan/ | completed | 4 phases, 12 tasks; validated 2026-12-03 |

**Status values**: `pending` | `in_progress` | `completed` | `skipped`

**Decomposition tier**: `Direct` (no plan) | `Incremental` (phase plan). Set by the classifier at the decomposition step and confirmed by the user; leave the placeholder until then. Read back by `spec.py --read`, which treats anything it does not recognise as absent.

**Model tier**: `routine` | `hard` | `frontier`. The classifier recommends it at the decomposition step and the user confirms it; leave the placeholder until then. `spec.py --read` treats anything it does not recognise as absent.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-03 | Spec created for issue #178 | FULL re-uploads every blob; 0.16.0 shipped spec 004 with chain-limit default 200 because of FULL cost (spec 004 solution.md CON-4) |
| 2026-12-03 | Start with PRD, Standard research mode | User choice |
| 2026-12-03 | Skip set = snapshot-index union ∩ `content/` listing | Index alone trusts referenced-but-missing blobs; listing alone counts orphans GC is about to delete; intersection costs ~1 + N/2000 calls and reuses GC code (research: index trust) |
| 2026-12-03 | Race guard = local mutex (backup, retention, GC, manual retention/GC commands) + pre-commit recheck of skipped hashes | Research found the race real on one device: retention starts un-awaited after a backup (`main.ts:777`), GC age gate (5 min) never covers old skipped blobs; also fixes today's race for FULLs > 5 min. Recheck covers other devices |
| 2026-12-03 | Scope adds: INC uses the skip set too; correct spec 001 ADR-5; lower chain-limit default (value decided in SDD) | User choice; INC today re-uploads renames and restored content |
| 2026-12-03 | PRD approved; transition to SDD | Manual retention/GC commands wait during a backup; installs still on chain limit 200 move to the new default, custom values kept; KPI FULL < 5 min on Privat-Test with <= 5% new content |
| 2026-12-03 | Inventory as in-memory cache (ADR-2) | Refreshed per FULL, lazy for first INC, extended by local commits, invalidated after local retention/GC; INCs need no extra requests |
| 2026-12-03 | JobQueue module wired in main.ts (ADR-3) | Services stay unaware; no nested locking, no retention→GC deadlock |
| 2026-12-03 | Chain-limit default 150 (ADR-6) | User chose a cautious step over the recommended 100; schema 1.3 migrates stored 200 → 150 |
| 2026-12-03 | ADR-4, 5, 7, 8, 9 approved in batch; SDD complete | Recheck after 2nd conflict check; INC candidates = manifest hashes; fallback to upload-all; listFolderMeasured + debug lines; spec 001 ADR-5 correction |
| 2026-12-03 | Decomposition tier: Incremental | Classifier recommended Incremental (3 must-have features, 26 ACs, 2 new components: JobQueue, BlobInventory). Accepted. |
| 2026-12-03 | Model tier: frontier | Classifier recommended frontier (novel_pattern=true: device-local JobQueue; high_risks=2; adr_count=9). Accepted. |
| 2026-12-03 | Validation revisions (3 validators) | Re-check moved between step 1 and step 2 and widened to all snapshot hashes; foreign fresh gc_lock refuses the commit (GC_IN_PROGRESS, user confirmed); GC/retention abortable on unload (ADR-10, user confirmed); no queue timeout, job_waited at info from 10 min (user confirmed); Repair backup index queued; MaintenanceScheduler runs retention + LocalIndex save in one job; GC keeps its own listing/filter/missing-folder error; LazyDropboxProxy forwarder; PRD gains F2 AC7–AC9 and F5 AC5. |
| 2026-12-03 | Specification finalized → Ready | PRD, SDD and plan complete and validated; docs PR first, implementation on its own branch. |

## Context

Issue #178 — perf(backup): a FULL backup re-uploads every unique blob, even when Dropbox already holds it.

- `collectNewBlobs` (`src/services/BackupService.ts`) de-duplicates only within the vault; `uploadBlob` writes with `mode: 'overwrite'`.
- Privat-Test (~12.8k files): a fallback FULL of ~6k blobs took ~40 min and competed with Backup Browser and restore for the shared Dropbox rate-limit gate.
- Cheaper FULLs would allow a lower chain-limit default (spec 004) and shorter restore chains.

Must be designed (from the issue):
- Crash safety — the commit protocol pre-uploads all FULL blobs at step 1 (spec 001 crash-recovery matrix).
- Retention / GC — a blob referenced only by a snapshot pruned between the existence decision and the new FULL's commit must not disappear.
- Trust in the snapshot index (`blob_hashes`) versus probing Dropbox.

Branch: `spec/178-full-blob-reuse`.

---
*This file is managed by the xdd-meta skill.*
| 2026-12-03 | Phase 1 drift: glossary fixed, rest deferred | SDD glossary gained 'repair'; duplicate 64-hex regex (BlobInventory vs util/paths) and 1.1→1.2 migration filling the current default kept (both correct); stale 200 in docs/configuration.md + architecture-overview.md handled in phase 4 |
| 2026-12-03 | Phase 2 drift: SDD updated, rest deferred | SDD now records BLOB_BYTES_MISSING, INDEX_MISSING, 'aborted' state + gc_aborted/retention_aborted, nowMs, GC_AGE_GATE_MS caveat, no last_retention_at after abort, INC ADR-5 without inventory; GCService↔BlobInventory import cycle (runtime-only) and BackupService size (#181) deferred |
| 2026-12-03 | GC_IN_PROGRESS retried quietly | User choice: main.ts classifies it separately (info log, no banner, no toast); added to T3.1 together with a check that GCService gets no maxClockSkewMinutes |
| 2026-12-03 | Phase 3 drift: SDD updated, AC3 test moved to T4.2 | SDD now lists backup_deferred, the closed-queue log family, maintenance_retention_aborted, MAINTENANCE_STARTED timing, backup timing inside the job, RepairService signal; T4.2 gains 'backup waits behind running GC/retention' (PRD F2 AC3); duplicated closed-queue check and main.ts size (1729 lines) deferred |
| 2026-12-03 | Warning icon after GC_IN_PROGRESS accepted | FSM sits in ERROR until the next due tick (no banner, no toast); the status-bar click explains it; a neutral 'deferred' FSM state is not pursued |
| 2026-12-03 | Paused after phase 3 | User choice; resume with /implement 005 at phase 4 |
| 2026-12-04 | TDD exception for T4.2 | tdd-guardian blocked three times (tests for existing behaviour cannot be red first); user recorded the exception: characterisation tests with a per-scenario mutation check, only test files committed |
| 2026-12-04 | Phase 4 drift: accepted | Extra docs touched (commands-reference, retention-guide, troubleshooting/dropbox-corruption) describe user-visible queue waits and GC abort — accurate; SDD log field fix maintenance_retention_dropped { code }; scenario 8 split into GC and retention tests; harness duplicates main.ts runQueued (follow-up: shared factory); optional manual dev-vault check and the < 5 min Privat-Test KPI left to the user after release |
| 2026-12-04 | Implementation complete | Branch feat/178-full-blob-reuse: 4 phases, 13 tasks; JobQueue, BlobInventory + pre-commit re-check, abortable GC/retention, FULL/INC blob reuse, chain-limit default 150 (settings 1.3), docs + spec 001 ADR-5 correction, end-to-end tests; suite 2444 passed (baseline 2277); PR pending |
