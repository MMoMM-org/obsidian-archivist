---
title: "Phase 1: Harness foundation and seam gate"
status: pending
version: "1.0"
phase: 1
---

# Phase 1: Harness foundation and seam gate

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Building Block View — Components (CDP client, Harness)]`
- `[ref: SDD/Directory Map]`
- `[ref: SDD/Implementation Examples — Installing the fake on the shared obsidian module]`
- `[ref: SDD/Deployment View — env vars]`
- `[ref: research.md §A — Portability of modules, Lessons recorded]`

**Key Decisions**:
- ADR-1 (gate in T1.4), ADR-2 (copy, rename, drop mockup parts), ADR-3 (names), ADR-4 (run-ts wrapper), ADR-9
  (script vs vitest; app tests skip without Obsidian).

**Dependencies**:
- None. T1.4 blocks Phase 2: if the gate fails, stop and get approval for the ADR-1 fallback.

---

## Tasks

Establishes an isolated, leak-free launch of real Obsidian with the unchanged Archivist build plus a test-only helper
plugin, and proves the HTTP-level seam on the maintainer's Mac.

- [ ] **T1.1 Ported harness core** `[activity: backend-api]`

  1. Prime: Manabi `test/live/{cdp,wait,cleanups,emergency,version,window,config,vault,harness,runLog}.ts` and their
     `test/live-unit` tests `[ref: research.md §A; SDD/Building Block View]`
  2. Test (in `tests/app-unit/`): CDP client against a fake transport and a local `/json/list` server (evaluate,
     errors, target picking, vault-chooser detection); config resolution (`OBSIDIAN_BIN`, `OBSIDIAN_EXPECT_VERSION`,
     `ARCHIVIST_APP=0`, `ARCHIVIST_PLUGIN_DIR`, `ARCHIVIST_APP_WINDOW` parsing and bounds); version problems (below
     minAppVersion, expected ≠ actual — names both); temp vault copy into `<tmp>/<random>/Archivist demo` with kept
     file times, symlink refusal, plugin install (missing `main.js` → "run npm run build first"); temp profile
     `obsidian.json` lists only the copy; emergency cleanup on exit/SIGINT/SIGTERM with a fake process; cleanup stack;
     run-log reporter writes `tests/app/output/app-<stamp>.log`
  3. Implement: `tests/app/{cdp,wait,cleanups,emergency,version,window,config,vault,harness,runLog}.ts` copied from
     Manabi with `MANABI_*` → `ARCHIVIST_*`, `manabi-live-*` → `archivist-app-*`, plugin id `archivist`; no asar
     support, no perf/dev/screenshot flags; `harness.launchObsidian(vault)` resolves when both `archivist` and
     `archivist-app-fake` are loaded (unit-tested with a fake process and fake CDP; the real check is the T1.4 gate);
     `runLog.ts` reporter included here so T1.2 can wire it
  4. Validate: `npm test` green; ported files keep Manabi's names for diffing (tests/ and scripts/ are outside
     `tsc`/`eslint` today, #167)
  5. Success: launch is isolated and always cleaned up `[ref: PRD/DS-1.6, DS-1.7]`; missing build fails before launch
     `[ref: PRD/DS-1.5]`; the temp copy is named "Archivist demo" `[ref: PRD/DS-3.7]`; version checks fail before
     work `[ref: PRD/DS-9.1, DS-9.2]`; run log exists `[ref: PRD/DS-6.3]`

- [ ] **T1.2 Script runner, configs and npm scripts** `[activity: build-tooling]` (after T1.1: wires its run-log
  reporter)

  1. Prime: `package.json`, `vitest.config.ts`, `esbuild.config.mjs` `[ref: SDD/ADR-3, ADR-4; Project Commands]`
  2. Test: `scripts/run-ts.mjs` bundles a sample `.ts` entry (platform node, esm, inline sourcemap), passes argv
     through, propagates the exit code and removes its temp bundle; `npm test` does not collect `tests/app/**`
  3. Implement: `scripts/run-ts.mjs`; `vitest.app.config.ts` (`tests/app/**/*.test.ts`, single fork, no file
     parallelism, 90 s test / 30 s hook timeout, run-log reporter); a skip test: without the binary or with
     `ARCHIVIST_APP=0` the app suites are skipped and `npm run test:app` exits 0; `vitest.config.ts` adds `tests/app/**` to
     `exclude`; `package.json` scripts `test:app`, `docs:screenshots`, `app:open` (entries filled in Phase 3);
     `.gitignore` adds `tests/app/output/`
  4. Validate: `npm test`, `npm run lint`, `npm run build` unchanged in result
  5. Success: no new dependency in `package.json` `[ref: SDD/CON-2]`; app tests skip without Obsidian
     `[ref: PRD/DS-6.2]`

- [ ] **T1.3 Helper plugin skeleton and session builder (minimal)** `[activity: backend-api]`

  1. Prime: `[ref: SDD/Implementation Examples — helper plugin; Integration Points; Data Storage Changes]`,
     `src/infra/TokenStore.ts`
  2. Test: `tests/app-unit/`: the helper bundle is built with esbuild (`external: obsidian`, cjs) into
     `.obsidian/plugins/archivist-app-fake/{main.js,manifest.json}`; `community-plugins.json` lists
     `archivist-app-fake` before `archivist` (written by `seed.ts`, its single owner; T2.4 completes the seeder);
     `archivistProbe.ts` values (command ids, view types, secret id, data file names) are hard-coded and each pinned
     by a test that reads the source text of `src/ui/Commands.ts`, `src/ui/BackupBrowserView.ts`,
     `src/ui/FileVersionsView.ts`, `src/infra/TokenStore.ts`, `src/infra/PluginStore.ts`; minimal Fake API: journals every request, answers
     `2/users/get_current_account` with the store's email, rejects any other host/path with
     `archivist-app-fake: unexpected request …` and never calls a forwarded function; session builder writes the copy,
     the helper, the Archivist build and an (empty) `store.json`, and sets the token secret over CDP before plugins are
     enabled
  3. Implement: `tests/app/fake/{plugin,api,store}.ts` (skeleton; `store.ts` completed in T2.2), `tests/app/seed.ts`
     (skeleton: `community-plugins.json`, token secret), `tests/app/session.ts` (`buildSession({ store })`
     → `{ session, journal() }`), `tests/app/archivistProbe.ts` (plugin id, command ids, view types, secret id, data
     file names)
  4. Validate: unit tests green; the helper bundle contains no reference to the real network function
  5. Success: no request can leave a run `[ref: PRD/DS-3.5; SDD/CON-4]`

- [ ] **T1.4 Seam gate on the Mac** `[activity: validate]` `[maintainer-run]`

  1. Prime: `[ref: SDD/ADR-1 (gate and fallback); Implementation Gotchas]`
  2. Test: `tests/app/probe.test.ts` (skipped without Obsidian): launch a session with an empty store and tokens;
     assert (a) `require('obsidian').requestUrl` was replaced by the helper (`window.__archivistAppFake.installed`),
     (b) after `archivist:archivist-open-backup-browser` the journal holds a `read` of the wire path
     `/archivist-demo/snapshot_index.json` (409 `path/not_found` is fine; the prefix falls back to the slug of the
     vault name "Archivist demo"), (c) zero `unexpected` entries, (d) the
     process and temp folders are gone after `close()`
  3. Implement: the probe test only
  4. Validate: maintainer runs `npm run build && npm run test:app -- probe` and sends `tests/app/output/app-*.log`
  5. Success: gate passes → continue with Phase 2. Gate fails → stop; record the deviation (ADR-1 fallback) and get
     approval before Phase 2 `[ref: SDD/ADR-1]`

- [ ] **T1.5 Phase Validation** `[activity: validate]`

  - `npm test`, `npm run lint`, `npm run build` green in the container; gate result recorded in the spec README
    Decisions Log.
