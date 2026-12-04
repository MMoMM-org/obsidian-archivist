# Context Memory

<!-- reconciled 2026-11-27 (#68) — replaces the 2026-04-23..28 snapshot -->

## Current state (2026-12-04)

- **Spec 005 (`docs/XDD/specs/005-full-blob-reuse/`, #178) Implemented** on `feat/178-full-blob-reuse` (all 4 phases; PR pending): JobQueue, BlobInventory + pre-commit re-check, abortable GC/retention, FULL/INC blob reuse, chain-limit default 150 / settings 1.3, docs + spec 001 ADR-5 correction, `tests/integration/blob-reuse.test.ts`. User to measure the < 5 min Privat-Test KPI after release. Follow-ups: GCService↔BlobInventory import cycle, duplicated closed-queue check, harness copy of main.ts `runQueued` (shared factory), main.ts 1729 / BackupService.ts 1256 lines (#181).

- Latest release **0.15.3**, listed in the official community plugin registry.
- **Spec 004 (`docs/XDD/specs/004-chain-depth-cap/`) is Ready** on branch `spec/146-chain-depth-cap`: covers #146 (chain-limit FULL, length ≠ damage, listing-based start-up check) and the remaining #141 diagnostics + privacy-safe `backup_failed`. Incremental tier, model tier hard. All 4 phases implemented (2026-12-02), spec Implemented; next: PR for review. Follow-ups: other pre-existing log lines with `err.message` (oauth_callback_failed, gc_sweep_failed, vault_id_adoption_failed, diagnostics_command_failed, vault_meta_corrupt_surfaced); SchedulerFSM.ts (671 LOC) and BackupService.ts (~1150 LOC) over the size guideline.
- Open issues: #146 + #141 (spec 004), #178 (FULL re-uploaded every blob — fixed by spec 005, in implementation), #177 (dev-only audit findings, wait for upstream). P2: #165, #167. #153 settings icon. Needs the user: #73 (README screenshots). Priority labels: `P0-must` / `P1-should` / `P2-could`.
- Local `node_modules` refreshed 2026-12-02 via a non-sandboxed `npm ci` (obsidian 1.14.4): `typecheck`, `lint`, `build` pass locally again.

## Done (history)

- **2026-11-30:** #166 retention warn logs use `errCode` only (`manifest_cache_invalidate_failed`, `gc_sweep_trigger_failed`).
- **2026-11-29/30:** #134 / spec 003 persistent local manifest cache (`<pluginDir>/manifest-cache/`) + progressive file history (0.15.0, PRs #168, #170).

- **2026-11-28:** #135 row `aria-label` (0.14.3); #138 LOW polish batch (shared timestamp formatter, `pathsUnderDir`, `BannerCode` union, listbox labels, arrow-key fix) (0.14.4); #137 in-place row selection via `RowSelection` (`src/ui/rowSelection.ts`) (0.14.5).
- **2026-11-29:** #136 directory restore runs 4 files at a time via `mapWithConcurrency` (`src/util/concurrency.ts`) (0.14.6); #67 chain-break retention integration test (`tests/integration/retention-chain-break.test.ts`).
- **Post-V1 review of PRs #11–#15 (2026-04-28), 37 findings in clusters A–G — all shipped:** A a11y → #16 (also covers H5), B vault identity → #19, C repair perf + tests → #20, G chain-walk depth → #21 (comments corrected in #131 / #64), D hot paths → #22, F `data.json` write serialization → #23, E docs + copy (incl. M2 Path B) → #24.
- **2026-04-25 session TODOs:** the file-history rework became FileVersionsView (`1847b86`); the right-click entry ships via the `file-menu` hook in `main.ts` (covers file explorer + note more-options menu).
- Phase 1–10 progress notes, the Dropbox app registration and the test-vault setup are in git history, `docs/XDD/specs/001-archivist-plugin/README.md` and `tools.md`.
