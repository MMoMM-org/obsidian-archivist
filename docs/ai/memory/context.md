# Context Memory

<!-- reconciled 2026-11-27 (#68) — replaces the 2026-04-23..28 snapshot -->

## Current state (2026-11-29)

- Latest release **0.14.6**, listed in the official community plugin registry.
- Open issues: **#73** (README screenshots — needs the user to capture them), plus the deferred items below. Priority labels: `P0-must` / `P1-should` / `P2-could`.
- **In progress:** #134 / spec 003 (persistent local manifest cache, `<pluginDir>/manifest-cache/`) on `feat/134-persistent-manifest-cache`. Phases 1–3 done; phase 4: docs (PRIVACY.md "Local data", troubleshooting events) + e2e tests (`tests/integration/manifest-cache-e2e*.test.ts`).

## Still-open deferred review items

From the 2026-04-27 review, filed as issues on 2026-11-27:

- **P1** #134 FileVersionsView manifest cache thrashes above 50 snapshots (M7) — being fixed by spec 003, see "In progress"

## Done (history)

- **2026-11-28:** #135 row `aria-label` (0.14.3); #138 LOW polish batch (shared timestamp formatter, `pathsUnderDir`, `BannerCode` union, listbox labels, arrow-key fix) (0.14.4); #137 in-place row selection via `RowSelection` (`src/ui/rowSelection.ts`) (0.14.5).
- **2026-11-29:** #136 directory restore runs 4 files at a time via `mapWithConcurrency` (`src/util/concurrency.ts`) (0.14.6); #67 chain-break retention integration test (`tests/integration/retention-chain-break.test.ts`).
- **Post-V1 review of PRs #11–#15 (2026-04-28), 37 findings in clusters A–G — all shipped:** A a11y → #16 (also covers H5), B vault identity → #19, C repair perf + tests → #20, G chain-walk depth → #21 (comments corrected in #131 / #64), D hot paths → #22, F `data.json` write serialization → #23, E docs + copy (incl. M2 Path B) → #24.
- **2026-04-25 session TODOs:** the file-history rework became FileVersionsView (`1847b86`); the right-click entry ships via the `file-menu` hook in `main.ts` (covers file explorer + note more-options menu).
- Phase 1–10 progress notes, the Dropbox app registration and the test-vault setup are in git history, `docs/XDD/specs/001-archivist-plugin/README.md` and `tools.md`.
