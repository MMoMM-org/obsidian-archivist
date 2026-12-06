---
title: "Phase 3: Driver, capture, docs-shot runner and app tests"
status: pending
version: "1.0"
phase: 3
---

# Phase 3: Driver, capture, docs-shot runner and app tests

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Building Block View — Driver, Capture, DocShots runner, DOC_SHOTS registry, App tests]`
- `[ref: SDD/Runtime View — Primary Flow, Error Handling]`
- `[ref: SDD/User Interface & UX — shot list]`
- `[ref: SDD/ADR-7, ADR-8, ADR-9]`
- `[ref: research.md §A — Run end to end, Registry shape, Lessons recorded]`
- Manabi `test/live/{page,driver,capture,theme,png,docShots,docScenes}.ts`, `scripts/{docs-screenshots,live-open}.ts`

**Key Decisions**:
- ADR-8 Manabi capture rules unchanged (1200×800, light, clean state, region after clean step, brightness > 140 with
  3 attempts, mouse away, atomic write, failed shot never overwrites).
- ADR-9 docs run is a script; app checks are vitest.
- No jsdom in this repo (CON-2): page snippets are kept small; their decision logic (region rectangles, heading spans,
  theme probe thresholds) lives in pure functions tested in `tests/app-unit/`; the DOM-side behaviour is covered by
  the app tests on the Mac.

**Dependencies**:
- Phase 2 complete.

---

## Tasks

Delivers the docs screenshot command, the app tests and the open command on top of the session.

- [ ] **T3.1 Page snippets and driver** `[activity: frontend-ui]`

  1. Prime: Manabi `page.ts` (generic snippets) and `driver.ts` `[ref: research.md §A — Mixed modules]`
  2. Test: `tests/app-unit/page.test.ts` (pure parts): region from a heading span (settings section down to the next
     heading of its level; "Dropbox account" is the last section), clip rounding and window bounds check, theme probe
     thresholds; `tests/app-unit/driver.test.ts` with a fake CDP: `until` timeout message names expected, last seen,
     open dialogs and leaves; `closeAll` fails by name when a dialog stays; settings open/close including the
     separate settings window; command failure lists `archivist:` command ids
  3. Implement: `tests/app/page.ts` (generic subset: theme, mark window, region rect, clean state, two frames, dialogs,
     settings open/close, window state) and `tests/app/driver.ts` (eval, until, command, settings section, open note,
     open Backup Browser / File Versions via `archivistProbe.ts`, mouse away, cleanups, diagnose)
  4. Validate: unit tests green
  5. Success: waits fail with a full diagnosis `[ref: PRD/DS-6.4]`

- [ ] **T3.2 Capture** `[activity: frontend-ui]` (after T3.1: uses its mark-window and clean-state snippets)

  1. Prime: Manabi `capture.ts`, `theme.ts`, `png.ts` `[ref: SDD/ADR-8]`
  2. Test: `tests/app-unit/{png,theme,capture}.test.ts`: PNG decode and mean brightness on synthetic images
     (encoder fixture on `node:zlib`); `verifiedShot` retries a dark frame and fails after 3 attempts with the measured
     value; marked-window target selection with a fake transport; the settings window gets the same 1200×800
     device-metrics override as the main window; clean-state style applied and removed
  3. Implement: `tests/app/{capture,theme,png}.ts` without mockup fit/tiling
  4. Validate: unit tests green
  5. Success: wrong-theme images are never written; images are clean `[ref: PRD/DS-4.1, DS-4.2, DS-4.3, DS-4.5]`

- [ ] **T3.3 Docs-shot runner and command** `[activity: backend-api]`

  1. Prime: Manabi `docShots.ts`, `scripts/docs-screenshots.ts` `[ref: SDD/Runtime View — Primary Flow]`
  2. Test: `tests/app-unit/docShots.test.ts` with a fake stage, synthetic PNGs and an injected shot list (the script
     entry is wired to `DOC_SHOTS` in T3.4): missing build fails before launch; a notice, modal or advisory banner
     present before a scene (checked before the clean step) fails that shot; a window shot that is not 1200×800 fails; `--only` parsing (comma, `=`,
     repeated, unknown name lists valid names before launch); atomic write; failed scene keeps the old image and
     writes `failed/<name>.{png,json}`; stale `failed/` removed on success; run continues after a failure; progress
     lines and summary; exit code 1 on a failed shot or on journal `write`/`unexpected` entries; `report.json` content
     incl. journal counts
  3. Implement: `tests/app/docShots.ts` (runner, start layout = single tab `Welcome.md` + recorded baseline),
     `scripts/docs-screenshots.ts`, `package.json` `docs:screenshots` → `node scripts/run-ts.mjs scripts/docs-screenshots.ts`
  4. Validate: unit tests green
  5. Success: `[ref: PRD/DS-1.2, DS-1.3, DS-1.4, DS-1.5, DS-2.1, DS-2.2, DS-2.3, DS-2.4, DS-2.5, DS-3.6]`

- [ ] **T3.4 DOC_SHOTS registry** `[activity: frontend-ui]`

  1. Prime: `[ref: SDD/User Interface & UX — shot list]`
  2. Test: `tests/app-unit/docScenes.test.ts`: exactly the 8 names of the SDD; kebab-case and unique; `readme-*` are
     window shots without height; settings shots use the real section headings from `src/ui/strings.ts`; scenes only
     reference notes that exist in `archivist-demo/`
  3. Implement: `tests/app/docScenes.ts`; wire `scripts/docs-screenshots.ts` to `DOC_SHOTS`
  4. Validate: unit tests green
  5. Success: `[ref: PRD/DS-1.1, DS-7.1]`

- [ ] **T3.5 App tests and open command** `[activity: validate]` `[maintainer-run]`

  1. Prime: `[ref: PRD/DS-6.1, DS-3.1..DS-3.6, DS-8; SDD/Acceptance Criteria DS-6, DS-8]`
  2. Test (`tests/app/`, skipped without Obsidian): `views.test.ts` — Backup Browser lists all five date groups with
     FULL and INC, preview shows the selected version's text; File Versions for `Projects/Garden plan.md` lists ≥ 4
     versions incl. the pre-rename path; `settings.test.ts` — five sections, Dropbox section shows
     `demo@example.com` connected; `restore.test.ts` — restore to new location writes a timestamped copy with the
     version's bytes and leaves the live note unchanged; `quietStart.test.ts` — 60 s after start no modal, no notice,
     no advisory banner, zero journal `write`/`unexpected` entries (the docs run repeats the notice/modal/banner check
     before every scene, so the whole run is covered)
  3. Implement: the four test files; `scripts/app-open.ts` (session until Obsidian exits or Ctrl-C, then cleanup) and
     `package.json` `app:open`
  4. Validate: maintainer runs `npm run build && npm run test:app` and `npm run app:open` (quit after a look); sends
     `tests/app/output/app-*.log`
  5. Success: all app tests pass on the Mac; `app:open` leaves no process or temp folder
     `[ref: PRD/DS-6.1, DS-3.1..DS-3.6, DS-8.1, DS-8.2]`

- [ ] **T3.6 Phase Validation** `[activity: validate]`

  - `npm test`, `npm run lint`, `npm run build` green in the container; maintainer's `test:app` run green.
