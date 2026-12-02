# Specification: 004-chain-depth-cap

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-02 |
| **Current Phase** | Implemented |
| **Decomposition tier** | Incremental |
| **Model tier** | hard |
| **Last Updated** | 2026-12-02 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | 8 features, 26 acceptance criteria |
| solution.md | completed | ADR-1…ADR-8 confirmed |
| plan/ | completed | 4 phases, 15 tasks |

**Status values**: `pending` | `in_progress` | `completed` | `skipped`

**Decomposition tier**: `Direct` (no plan) | `Incremental` (phase plan). Set by the classifier at the decomposition step and confirmed by the user; leave the placeholder until then. Read back by `spec.py --read`, which treats anything it does not recognise as absent.

**Model tier**: `routine` | `hard` | `frontier`. The classifier recommends it at the decomposition step and the user confirms it; leave the placeholder until then. `spec.py --read` treats anything it does not recognise as absent.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-02 | Spec created for issue #146 | Chain depth cap (`CHAIN_WALK_MAX_DEPTH = 100`) treats a long intact chain as corruption; chain length also drives restore latency. |
| 2026-12-02 | Scope includes #141 (timing logs) | The issue defers the #146 decision until #141 shows the real walk cost; combining both lets the timing instrumentation ship with the fix instead of blocking it. |
| 2026-12-02 | Start with PRD, Standard research mode | Narrow fix; parallel one-shot research agents are enough. |
| 2026-12-02 | #141 scope narrowed to the gaps left after PR #147 | Research found PR #147 (`4c13c39`) already shipped `snapshot_index_loaded`, `manifest_loaded`, `materialize_done`, `restore_blob_fetched`, `chain_walk_done`, `full_schedule_check`, `backup_run_*`. Remaining in scope: FULL reason (incl. booking the fallback FULL as FULL), scheduler decision reasons (log on change), FULL lifecycle events, `browser_snapshots_rendered` + index bytes / true parse time. |
| 2026-12-02 | Strategy: proactive chain-length FULL + no corruption signal for `depth_exceeded` | Keeps restore chains short (the issue comment's latency concern), not just the startup walk. A long intact chain is not corruption: no banner, no `warn`. Rejected: schedule-derived cap and verified-link cursor alone — neither bounds restore latency. |
| 2026-12-02 | Chain-length threshold is a user setting; default value decided in the SDD | User choice (non-default; recommendation was a fixed constant). SDD must justify the default from FULL cost vs restore/walk cost. |
| 2026-12-02 | `backup_failed` raw `message`/`stack` logging fixed in this spec | User choice (non-default; recommendation was a separate issue). Violates solution.md:1270 (no verbatim SDK messages, no paths in default logs). |
| 2026-12-02 | PRD approved, continue to SDD | User approval. Open for SDD: default and range of the chain limit; whether a scheduled FULL still runs shortly after a chain-limit FULL. |
| 2026-12-02 | FULL cost (full re-upload) left for a separate issue | User choice, tracked in #178. Default chain limit chosen with today's FULL cost; see solution.md CON-4. |
| 2026-12-02 | ADR-2: start-up chain check via one `snapshots/` listing + index parent links | Cost independent of chain length; still detects missing/looping links. Corrupt-content manifests are caught on read instead. |
| 2026-12-02 | ADR-5: `schedule.chain_limit_incs` default 200, range 50–500 (settings schema 1.2) | ~32 INCs per writing day → covers a normal week between weekly FULLs; restore reads ≤ 201 manifests. |
| 2026-12-02 | ADR-6: scheduled FULL slots unaffected by chain-limit FULLs | Predictable schedule, no new scheduler rule. |
| 2026-12-02 | ADR-3, ADR-4, ADR-7, ADR-8 confirmed; SDD complete | In-memory chain length in BackupService; effective run kind flows back to main.ts; five FULL reasons; diagnostics placement and privacy-safe `backup_failed`. |
| 2026-12-02 | Decomposition tier: Incremental | Classifier recommended Incremental (change_type=fix, 5 Must-Have features, 26 acceptance criteria, 1 new component ChainCheck). Accepted. |
| 2026-12-02 | Model tier: hard (override) | Classifier recommended frontier (novel_pattern=true for "pure core + thin I/O wrapper", high_risks=2). User chose hard because the pattern is standard, only new to this repo. |
| 2026-12-02 | Spec validation (consistency/coverage + code alignment): 6 FAIL, 25 WARN, all addressed in PRD/SDD/plan | Key fixes: chain-limit promotion after the empty-queue short-circuits (manual "Back up now" has no queue check); `LazyDropboxProxy` must forward `downloadJsonMeasured` (cast hides it from typecheck); integer `validate` on the settings field; FSM decision key includes `last_full_at`; third `runFull` delegation (`parentId === null`) moved up; optional `DropboxReader.downloadJsonMeasured`; listing-free fallback keeps existing fakes; extra docs and tests named. |
| 2026-12-02 | BackupService bootstrap FULL uses reason `catchup`; `FullReason` defined in `src/model/FullReason.ts` | Matches the FSM's fresh-install catch-up; one shared type created in Phase 1 so the FSM task does not depend on Phase 2. |
| 2026-12-02 | PRD F6 AC1: chain-limit decision logged as `chain_limit_reached` by BackupService, not in `full_decision` | Follows ADR-3 (decision taken in BackupService); PRD AC reworded accordingly. |
| 2026-12-02 | PRD Could-have "chain limit in Diagnostics" deferred | No task in this spec; revisit with #178. |
| 2026-12-02 | Two pre-existing defects fixed in T3.1 (plan deviation) | User choice. (1) A failed `chain_repair` FULL left the chain marked verified, so the next run appended an INC to the damaged chain; now the check stays pending until the repair commits. (2) `warn vault_meta_claim_failed` logged `err.message` (may contain paths); now only the error code. Both fit F3 / F5. |
| 2026-12-02 | New module `src/services/backupRunOutcome.ts` (T3.1, plan deviation) | main.ts's run handler had no tests; the booking/logging decisions moved into a pure, tested helper (run-kind tracker, success/failure booking, privacy-safe `backup_failed`). `surfaceBlockingConfigError` gained a `kind` parameter so a permanent failure during a FULL is no longer recorded as `inc` (F4). |
| 2026-12-02 | Implementation complete | Branch `spec/146-chain-depth-cap`, phases 1–4: ChainCheck (listing-based check), chain-limit FULL + `schedule.chain_limit_incs` (settings 1.2), FULL reasons + lifecycle/diagnostic lines, privacy-safe `backup_failed`, docs, end-to-end tests. Suite 2121 → 2272 tests, typecheck/lint/build green. PR pending. |

## Context

GitHub issue [#146](https://github.com/MMoMM-org/obsidian-archivist/issues/146). `walkChainToFull` (`src/services/BackupService.ts`) returns `broken: true, reason: 'depth_exceeded'` at depth 100; `runIncremental` then logs `dropbox_chain_broken_falling_back_to_full`, fires `onChainCorruptionDetected` (recovery banner) and runs a FULL. With weekly FULLs and 15-minute incrementals a week can hold ~670 incrementals. Restore reads (`RestoreService.loadChainToFull`) download the chain sequentially, so chain length matters for read latency too. Also covers #141 (timing logs for browser load, restore and scheduler decisions). Related: #144 (scheduler bug, fixed), #64 / #131.

---
*This file is managed by the xdd-meta skill.*
