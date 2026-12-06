# Context Memory

<!-- reconciled 2026-11-27 (#68) — replaces the 2026-04-23..28 snapshot -->

## Current state (2026-12-06)

- Latest release **0.17.0** (spec 004 chain-limit FULL #146 → 0.16.0; spec 005 full blob reuse #178 → 0.17.0), listed in the official community plugin registry. README restructured after the Manabi layout (PR #185).
- **Spec 006 (`docs/XDD/specs/006-docs-screenshots/`, #73) Ready** on `spec/73-docs-screenshots` (pushed, no PR yet): automated docs screenshots + real-Obsidian app tests ported from obsidian-manabi; fake Dropbox at the HTTP level via a test-only helper plugin (`src/` unchanged). Incremental, model tier hard. First task T1.4 is a seam gate the user runs on the Mac.
- Waiting on the user: Privat-Test KPI for 0.17.0 (< 5 min FULL), which also closes #141.
- Open issues: #181 (split BackupService.ts / main.ts; spec 005 follow-ups: GCService↔BlobInventory import cycle, duplicated closed-queue check, harness copy of `runQueued`), #186 (`restore.mjs` not shipped with releases), #187 (settings show hard-coded zeros for retention estimate / usage), #188 (dry-run mode has no effect), #177 (wait for upstream). P2: #165, #167. #153 settings icon. Priority labels: `P0-must` / `P1-should` / `P2-could`.
- Local `node_modules` refreshed 2026-12-02 via a non-sandboxed `npm ci` (obsidian 1.14.4): `typecheck`, `lint`, `build` pass locally again.

## Done (history)

- **2026-11-30:** #166 retention warn logs use `errCode` only (`manifest_cache_invalidate_failed`, `gc_sweep_trigger_failed`).
- **2026-11-29/30:** #134 / spec 003 persistent local manifest cache (`<pluginDir>/manifest-cache/`) + progressive file history (0.15.0, PRs #168, #170).

- **2026-11-28:** #135 row `aria-label` (0.14.3); #138 LOW polish batch (shared timestamp formatter, `pathsUnderDir`, `BannerCode` union, listbox labels, arrow-key fix) (0.14.4); #137 in-place row selection via `RowSelection` (`src/ui/rowSelection.ts`) (0.14.5).
- **2026-11-29:** #136 directory restore runs 4 files at a time via `mapWithConcurrency` (`src/util/concurrency.ts`) (0.14.6); #67 chain-break retention integration test (`tests/integration/retention-chain-break.test.ts`).
- **Post-V1 review of PRs #11–#15 (2026-04-28), 37 findings in clusters A–G — all shipped:** A a11y → #16 (also covers H5), B vault identity → #19, C repair perf + tests → #20, G chain-walk depth → #21 (comments corrected in #131 / #64), D hot paths → #22, F `data.json` write serialization → #23, E docs + copy (incl. M2 Path B) → #24.
- **2026-04-25 session TODOs:** the file-history rework became FileVersionsView (`1847b86`); the right-click entry ships via the `file-menu` hook in `main.ts` (covers file explorer + note more-options menu).
- Phase 1–10 progress notes, the Dropbox app registration and the test-vault setup are in git history, `docs/XDD/specs/001-archivist-plugin/README.md` and `tools.md`.
