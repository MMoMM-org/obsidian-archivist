# Context Memory

<!-- reconciled 2026-11-27 (#68) — replaces the 2026-04-23..28 snapshot -->

## Current state (2026-12-15)

- Latest release **0.18.0** (2026-12-15, spec 007), listed in the official community plugin registry. Spec 004 (#146, chain-limit FULL; 0.16.0) and spec 005 (#178, FULL blob reuse; 0.17.0) shipped. User to measure the < 5 min Privat-Test KPI. Follow-ups from spec 005: GCService↔BlobInventory import cycle, duplicated closed-queue check, harness copy of main.ts `runQueued`; file-size split tracked in #181.
- Done 2026-12-15: #186 (restore.mjs release asset, PR #201; attested via release.yml from the next release on, PR #207 — 0.18.0's restore.mjs is not attested), #188 (dry-run setting removed, PR #202).
- **Spec 007 (`docs/XDD/specs/007-settings-live-values/`, #187) shipped in 0.18.0** (PR #206, spec PR #205): real Dropbox usage row + storage warning + retention estimate in settings. Re-upload probe: identical content keeps its Dropbox revision (recorded in the SDD). Open: manual test-vault check (`containerEl.isShown()` false after closing settings, `storage_measured` / `retention_profile_computed` logs without paths); post-release KPIs on Privat-Test — usage within 1 % of the folder size, estimate within factor 2 of measured usage after 30 days. Split out: #203 designated-device toggle stubbed (migration hazard: every install stores `designated: false`), #204 ribbon-tooltip warning + 100 % pause. Spec ID 006 belongs to `spec/73-docs-screenshots` (not on main); its screenshot fake must adopt the new settings-context members. Then #73 screenshots.
- #209 (Dropbox mail 2026-12): one email can map to several Dropbox accounts; the account-switch cache clear now compares `dropbox_account_id` (from the token response), never the email. Owner, after its release: enable "Multi-Workspace OAuth" for ObsidianArchivist in the Dropbox Developer Console (Dropbox enables it automatically on 2027-06-10).
- Other open: #141 remaining diagnostics (P1), #181 refactor, #165/#167 (P2), #153 settings icon, #177 dev-only audit findings, #199 simplify `captureFocus` once minAppVersion >= 1.16.0. Priority labels: `P0-must` / `P1-should` / `P2-could`.
- Dependabot (2026-12-15): prefix is scope-less (`chore` / `ci`) so titles pass the PR-title check; codeql-action steps grouped (#198). The tar/glob/minimatch alerts from npm bundled in `@semantic-release/npm` were dismissed as tolerable risk — no upstream fix (npm 12.2.3 still ships tar ^7.5.22).
- Local `node_modules` is from 2026-12-02 (obsidian 1.14.4); `main` now pins obsidian 1.16.0 — refresh with a non-sandboxed `npm ci` before relying on local lint for deprecations.

## Done (history)

- **2026-11-30:** #166 retention warn logs use `errCode` only (`manifest_cache_invalidate_failed`, `gc_sweep_trigger_failed`).
- **2026-11-29/30:** #134 / spec 003 persistent local manifest cache (`<pluginDir>/manifest-cache/`) + progressive file history (0.15.0, PRs #168, #170).

- **2026-11-28:** #135 row `aria-label` (0.14.3); #138 LOW polish batch (shared timestamp formatter, `pathsUnderDir`, `BannerCode` union, listbox labels, arrow-key fix) (0.14.4); #137 in-place row selection via `RowSelection` (`src/ui/rowSelection.ts`) (0.14.5).
- **2026-11-29:** #136 directory restore runs 4 files at a time via `mapWithConcurrency` (`src/util/concurrency.ts`) (0.14.6); #67 chain-break retention integration test (`tests/integration/retention-chain-break.test.ts`).
- **Post-V1 review of PRs #11–#15 (2026-04-28), 37 findings in clusters A–G — all shipped:** A a11y → #16 (also covers H5), B vault identity → #19, C repair perf + tests → #20, G chain-walk depth → #21 (comments corrected in #131 / #64), D hot paths → #22, F `data.json` write serialization → #23, E docs + copy (incl. M2 Path B) → #24.
- **2026-04-25 session TODOs:** the file-history rework became FileVersionsView (`1847b86`); the right-click entry ships via the `file-menu` hook in `main.ts` (covers file explorer + note more-options menu).
- Phase 1–10 progress notes, the Dropbox app registration and the test-vault setup are in git history, `docs/XDD/specs/001-archivist-plugin/README.md` and `tools.md`.
