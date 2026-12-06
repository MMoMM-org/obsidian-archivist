---
title: "Phase 4: Generated images in the docs and final validation"
status: pending
version: "1.0"
phase: 4
---

# Phase 4: Generated images in the docs and final validation

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/ADR-7, ADR-10]`
- `[ref: SDD/Acceptance Criteria — DS-4, DS-5, DS-7]`
- `[ref: SDD/Quality Requirements]`
- `README.md`, `docs/getting-started.md`, `docs/configuration.md`, `docs/development.md`, `assets/`

**Key Decisions**:
- ADR-7 images in `docs/images/<kebab>.png`; README absolute raw URLs on `main`, docs pages relative paths;
  `assets/setup/dropbox-unverified-app-warning.png` stays hand-made and allow-listed.
- ADR-10 docs check runs in `npm test`.
- Images that changed only in time labels are not committed (Decisions Log 2026-12-04).

**Dependencies**:
- Phase 3 complete (maintainer's `test:app` run green).

---

## Tasks

Puts the generated images into the docs, guards them with `npm test`, and verifies the whole feature end to end.

- [ ] **T4.1 First and second docs runs** `[activity: validate]` `[maintainer-run]`

  1. Prime: `[ref: SDD/Runtime View; Quality Requirements]`
  2. Test: run 1 — every shot taken on the first attempt, `report.json` journal counts zero `write`/`unexpected`;
     review each image against DS-3.7 (no host user name, no `/Users/`, no `archivist-app-`, only
     `demo@example.com`, vault name "Archivist demo"); run 2 — the assistant compares run-1 and run-2 PNGs visually
     (no image library): differences only in snapshot times/dates, relative "last backup" labels and recent-item
     order, result recorded in the spec README; zero leftover processes and `archivist-app-*` temp folders
  3. Implement: maintainer runs `npm run build && npm run docs:screenshots` twice; the assistant reviews the PNGs, the
     report and any `failed/` files and fixes scenes until both runs pass
  4. Validate: wall time of a full run < 5 min (from the report timestamps)
  5. Success: 8 images in `docs/images/`, demo data only `[ref: PRD/DS-1.1, DS-3.7, DS-4.4]`

- [ ] **T4.2 Docs use the generated images** `[activity: documentation]`

  1. Prime: current image references `[ref: research.md §B — Current screenshots]`
  2. Test: covered by T4.3
  3. Implement: README → absolute `raw.githubusercontent.com/MMoMM-org/obsidian-archivist/main/docs/images/<name>.png`
     with alt text and captions; `docs/getting-started.md` and `docs/configuration.md` → relative `images/<name>.png`;
     remove the 7 plugin screenshots from `assets/`; new `docs/app-testing.md` (prerequisites, the three commands,
     env vars, outputs, the `app:open` 10-minute limitation, troubleshooting from Manabi's lessons);
     `docs/development.md` links it; `docs/README.md` lists it under For developers
  4. Validate: done together with T4.3 (its real-repo run is this task's check)
  5. Success: `[ref: PRD/DS-7.1, DS-7.2, DS-7.3]`

- [ ] **T4.3 Docs check** `[activity: validate]`

  1. Prime: `[ref: SDD/ADR-10]`
  2. Test: `tests/docs/docs-check.test.ts` first against fixture folders (red cases: broken link, broken anchor,
     missing image, unreferenced image, registry shot without file, missing alt text, PNG > 500 KB, README image not
     1200×800 or not absolute), then against the real repo docs (green)
  3. Implement: the check, with the allow-list for `assets/setup/dropbox-unverified-app-warning.png` and the logo
  4. Validate: `npm test` green
  5. Success: `[ref: PRD/DS-5.1, DS-5.2, DS-5.3, DS-5.4]`

- [ ] **T4.4 Final validation** `[activity: validate]`

  - `npm test`, `npm run lint`, `npm run typecheck`, `npm run build` green; `git diff main -- src manifest.json
    styles.css esbuild.config.mjs` is empty `[ref: PRD/DS-3.9]`; maintainer's last `test:app` and
    `docs:screenshots` runs green; every PRD criterion in the plan's traceability table checked; spec README updated;
    close #73 via the PR.
