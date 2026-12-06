---
title: "Phase 2: Demo vault, fake history and Fake Dropbox API"
status: pending
version: "1.0"
phase: 2
---

# Phase 2: Demo vault, fake history and Fake Dropbox API

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Application Data Models — HistoryScript, FakeStore, JournalEntry]`
- `[ref: SDD/Internal API Changes — emulated endpoints]`
- `[ref: SDD/Implementation Examples — Relative history times (traced)]`
- `[ref: SDD/ADR-5, ADR-6]`
- `[ref: PRD/Detailed Feature Specifications — DS-3 business rules and edge cases]`
- `src/model/{SnapshotIndex,Manifest,VaultMeta,Index,Settings}.ts`, `src/services/{ManifestBuilder,ManifestMatch}.ts`,
  `src/util/paths.ts`, `src/infra/{DropboxClient,requestUrlFetch,PluginStore}.ts`, `src/ui/BackupBrowserView.ts`
  (date groups)

**Key Decisions**:
- ADR-5 history generated per run from a script; demo vault holds the current state only.
- ADR-6 quiet start: newest FULL today, defaults kept, only prefix / vault id / advisory set.
- The generator reuses the plugin's own builders (`buildFullManifest`, `buildIncManifest`, `deriveSnapshotId`, path
  helpers, `DEFAULT_SETTINGS`) so the fake cannot drift from the real format.

**Dependencies**:
- Phase 1 complete and the T1.4 gate passed.

---

## Tasks

Gives every run a believable, consistent backup history from invented demo content, served in Dropbox's wire format.

- [ ] **T2.1 Demo vault** `[activity: content]` (parallel with T2.3 only; T2.2 and T3.4 need its output)

  1. Prime: `[ref: PRD/DS-3 Rule 4; SDD/Directory Map — archivist-demo/; Glossary]`
  2. Test: `tests/app-unit/demoVault.test.ts`: only English, invented content; no symlinks; contains
     `Projects/Garden plan.md` and `Welcome.md`; `.obsidian/` holds `app.json`, `appearance.json` (light theme),
     `core-plugins.json`, `workspace.json` (one tab `Welcome.md`, left sidebar file explorer, right sidebar collapsed);
     no `plugins/` folder and no `data.json` committed
  3. Implement: `archivist-demo/` with 10–15 `.md` files in `Projects/`, `Journal/`, `Reading/` and the root, one PNG
     attachment ≤ 50 KB (the test checks counts and size; "invented, English, no personal data" is a manual review)
  4. Validate: unit test green; manual read for privacy (no names of real people, paths or accounts)
  5. Success: demo content is safe to show `[ref: PRD/DS-3.7]`

- [ ] **T2.2 History script and generator** `[activity: domain-modeling]`

  1. Prime: `[ref: SDD/Application Data Models; Implementation Examples — relative times]`, `ManifestMatch.matchesEntry`
  2. Test: `tests/app-unit/history.test.ts`: applying the script yields exactly the demo vault's files (bytes);
     snapshots fall into Today, Yesterday, This week, This month and Older for fixed `now` values incl. 00:10 and
     23:50 and a DST change day; ids unique (minute collision shifts +1 min) and match `SNAPSHOT_ID_RE`; every manifest
     passes `matchesEntry` against its index entry with prefix `archivist-demo`; INC manifests list only changed
     files; `Projects/Garden plan.md` has ≥ 4 versions including one at its pre-rename path; one deleted file;
     newest snapshot is an INC after a FULL of today; ≥ 8 snapshots, the oldest ≥ 60 days back, ≥ 1 rename, ≥ 1 delete;
     blobs addressed `content/<2hex>/<sha256>`; `vault_meta.json` and `HEAD.json` present; store keys are the
     `src/util/paths.ts` form without a leading slash
  3. Implement: `tests/app/fake/historyScript.ts` (steps), `tests/app/fake/history.ts`
     (`generateStore(demoFiles, script, now) → store.json` object), complete `tests/app/fake/store.ts` (types,
     (de)serialisation, case-insensitive lookup, leading-slash stripping)
  4. Validate: unit tests green
  5. Success: history fills every group and is consistent `[ref: PRD/DS-3.1, DS-3.2, DS-3.3]`

- [ ] **T2.3 Fake Dropbox API (complete)** `[activity: backend-api]` `[parallel: true]` (with T2.1)

  1. Prime: `[ref: SDD/Internal API Changes]`, `src/infra/DropboxClient.ts:56-66, 300-345`,
     `src/infra/requestUrlFetch.ts`, `src/ui/OAuthConnectFlow.ts` (`fetchAccountEmail`)
  2. Test: `tests/app-unit/api.test.ts` runs the real `dropbox` SDK with `requestUrlFetch` (its `requestUrl` routed to
     the fake with `vi.mock('obsidian', …)` over the existing mock — the mock's `requestUrl` is an ESM export and
     cannot be reassigned) and a real `DropboxClient` (`rateLimit: { enabled: false }`, `retry: { maxAttempts: 1 }`,
     fake TokenStore and Logger): download returns bytes and
     `dropbox-api-result`; missing path → `PathError('PATH_NOT_FOUND')`; `listFolder` recursive and direct with paging
     via `list_folder/continue`; `downloadJsonMeasured` works; account email returned; token refresh answered; upload,
     upload session and delete refused with 400 (mapped to non-retryable `PathError('BAD_REQUEST')`, one journal entry
     per attempt) and journaled as `write`; the journal records wire paths with the leading slash; unknown host rejected and journaled as
     `unexpected`; path lookup is case-insensitive like Dropbox
  3. Implement: `tests/app/fake/api.ts` (`FakeDropboxApi.handle(req)`, `publicView()` with journal counts)
  4. Validate: unit tests green
  5. Success: Archivist's real client works against the fake and can never reach the network
     `[ref: PRD/DS-3.4, DS-3.5]`

- [ ] **T2.4 Plugin state seeder and full session** `[activity: backend-api]`

  1. Prime: `[ref: SDD/ADR-6; Data Storage Changes]`, `src/infra/PluginStore.ts`, `src/model/{Index,Settings}.ts`
  2. Test: `tests/app-unit/seed.test.ts`: `data.json` has the nested layout `{ schema_version: "1.3", settings,
     vault_id }` (`src/infra/PluginStore.ts:138-193`); round-tripping `settings` through `parseSettings` gives
     `DEFAULT_SETTINGS` except `advanced.vault_prefix` `archivist-demo` and `ui.preview_plugin_advisory_dismissed`
     true; top-level `vault_id` = store `vault_meta.vault_id`; `index.json`
     passes `isLocalIndex` and points at the newest FULL and INC with their commit times; `device.json`
     `{ device_id, designated: true, device_label: "Demo Mac" }`; token secret JSON has `schema_version: "1.0"`, the
     demo email and a far-future ISO expiry; the committed demo vault is
     byte-identical after building a session (copy only)
  3. Implement: `tests/app/seed.ts`; `session.ts` composes copy → generate store (now) → seed → helper → build →
     launch → wait ready
  4. Validate: unit tests green
  5. Success: nothing is due or blocked at start; demo vault untouched `[ref: PRD/DS-3.6, DS-3.8]`

- [ ] **T2.5 Phase Validation** `[activity: validate]`

  - `npm test`, `npm run lint`, `npm run build` green. Review the demo vault and history script for privacy and
    readability.
