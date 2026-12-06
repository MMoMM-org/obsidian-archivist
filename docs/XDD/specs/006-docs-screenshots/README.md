# Specification: 006-docs-screenshots

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-12-04 |
| **Current Phase** | Ready |
| **Decomposition tier** | Incremental |
| **Model tier** | hard |
| **Last Updated** | 2026-12-06 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | DS-1..DS-9, 41 criteria; approved 2026-12-04 |
| solution.md | completed | ADR-1..ADR-10 confirmed |
| plan/ | completed | 4 phases, 20 tasks (3 maintainer-run on the Mac) |

**Status values**: `pending` | `in_progress` | `completed` | `skipped`

**Decomposition tier**: `Direct` (no plan) | `Incremental` (phase plan). Set by the classifier at the decomposition step and confirmed by the user; leave the placeholder until then. Read back by `spec.py --read`, which treats anything it does not recognise as absent.

**Model tier**: `routine` | `hard` | `frontier`. The classifier recommends it at the decomposition step and the user confirms it; leave the placeholder until then. `spec.py --read` treats anything it does not recognise as absent.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-12-04 | Port the approach of obsidian-manabi (live harness over CDP + `npm run docs:screenshots`, its spec 004) | User request: README and docs screenshots should be generated automatically the way Manabi does it, instead of by hand (#73). |
| 2026-12-04 | Backup data for the shots comes from a fake in-memory Dropbox injected through a dev-only seam (option A) | User decision. Deterministic and offline, fixed snapshot dates (Today / This week / Older groups), no real account email in images. Rejected: a real test Dropbox account (snapshots all dated today, not reproducible, account email visible). *Partly superseded below: snapshot times are relative to the run time, and research shows no production seam is needed (PRD DS-3.9).* |
| 2026-12-04 | Runs on the macOS host only | Obsidian cannot be launched in the Docker container; the container builds and runs the parts testable without Obsidian. |
| 2026-12-04 | Research done (`research.md`) | Manabi harness ~half generic; Archivist needs probably no production seam: every service shares one `LazyDropboxProxy`, reachable over CDP as `_backupService.dropbox`, so `proxy.set(fake)` redirects all of them. |
| 2026-12-04 | Fake snapshot times are relative to the run time | User decision. The Backup Browser groups by the real clock (`deps.now` not wired); relative times keep Today / Yesterday / This week / This month / Older filled without production change. Images that changed only in time labels are not committed (as Manabi ADR-3). Rejected: frozen clock. |
| 2026-12-04 | Hard-coded zeros in Settings stay as they are in the images; fixed separately in #187 | User decision. Spec 006 does not change production logic; re-run the shots after #187. |
| 2026-12-04 | New committed demo vault + fake Dropbox; the git-ignored test vault `test/Archivist/` is not used | User decision ("alles neu bzw fake"). The test vault's real Dropbox tokens live in the OS keychain of the user's Obsidian profile and are unreachable from the isolated temp profile; a committed demo vault keeps the run reproducible. |
| 2026-12-04 | Scope beyond the shots: docs checks in `npm test`, a live test suite (`npm run test:live`), and `live:open` | User decision. *Names superseded by ADR-3: `npm run test:app`, `npm run app:open`.* |
| 2026-12-04 | PRD approved, phase → SDD | User approval. Images move to a docs image folder with kebab-case names (path fixed in the SDD). |
| 2026-12-06 | SDD approved: ADR-1 HTTP-level fake via test-only helper plugin (gate: probe as first task, fallback client-level fake), ADR-2 copy Manabi harness, ADR-3 names tests/app + test:app + app:open, ADR-4 esbuild run-ts wrapper, ADR-5 scripted per-run history, ADR-6 quiet start by seeded state with default settings, ADR-7 docs/images 8 shots, ADR-8 Manabi capture rules, ADR-9 script vs vitest, ADR-10 docs check in npm test | User confirmation (ADR-1 separately 2026-12-04, ADR-3 and ADR-6 individually, rest as a block). |
| 2026-12-06 | Decomposition tier: Incremental | Classifier recommended Incremental (7 Must features, 41 criteria, 14 new components; the SDD names no parallel work — the plan later marks only T2.3 parallel with T2.1). Accepted. |
| 2026-12-06 | Model tier: hard | Classifier recommended hard (adr_count=10; no High risks; no new patterns). Accepted. |
| 2026-12-06 | Plan written and validated; all findings applied | Two validators (plan vs repo, spec consistency): 3 FAIL fixed — `data.json` is nested `{ schema_version, settings, vault_id }` (PluginStore.loadSettings), the separate settings window gets the 1200×800 override for `readme-settings`, T3.2 depends on T3.1. WARNs applied: refused writes answer 400 (non-retryable) instead of 403, store keys without leading slash, `archivistProbe.ts` values hard-coded and pinned by source-text tests, notice/modal/banner check before each scene, traceability and task order fixed, vague PRD terms made measurable, logo exempt from the README size rule. |

## Context

GitHub issue [#73](https://github.com/MMoMM-org/obsidian-archivist/issues/73) (README screenshots drifted from the UI). Reference implementation: [MMoMM-org/obsidian-manabi](https://github.com/MMoMM-org/obsidian-manabi) — `docs/live-testing.md`, `test/live/*`, `scripts/docs-screenshots.ts`, `docs/XDD/specs/004-*`. Not related to #186 (restore.mjs release asset).

---
*This file is managed by the xdd-meta skill.*
