---
title: "Automated docs screenshots and live tests in real Obsidian"
status: approved
version: "1.0"
---

# Solution Design Document

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All required sections are complete
- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Architecture pattern is clearly stated with rationale
- [x] **All architecture decisions confirmed by user**
- [x] Every interface has specification

### QUALITY CHECKS (Should Pass)

- [x] All context sources are listed with relevance ratings
- [x] Project commands are discovered from actual project files
- [x] Constraints → Strategy → Design → Implementation path is logical
- [x] Every component in diagram has directory mapping
- [x] Error handling covers all error types
- [x] Quality requirements are specific and measurable
- [x] Component names consistent across diagrams
- [x] A developer could implement from this design
- [x] Implementation examples use actual schema column names (not pseudocode), verified against migration files
- [x] Complex queries include traced walkthroughs with example data showing how the logic evaluates

---

## Output Schema

### SDD Status Report

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| specId | string | Yes | Spec identifier (NNN-name format) |
| architecture | ArchitectureSummary | Yes | Architecture overview |
| sections | SectionStatus[] | Yes | Status of each SDD section |
| adrs | ADRStatus[] | Yes | Architecture decision statuses |
| validationPassed | number | Yes | Validation items passed |
| validationPending | number | Yes | Validation items pending |
| nextSteps | string[] | Yes | Recommended next actions |

### ArchitectureSummary

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| pattern | string | Yes | Selected architecture pattern |
| keyComponents | string[] | Yes | Main system components |
| externalIntegrations | string[] | No | External services integrated |

### SectionStatus

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| name | string | Yes | Section name |
| status | enum: `COMPLETE`, `NEEDS_DECISION`, `IN_PROGRESS` | Yes | Current state |
| detail | string | No | What decision is needed or what's in progress |

### ADRStatus

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| id | string | Yes | ADR identifier (e.g., ADR-1) |
| name | string | Yes | Decision name |
| status | enum: `CONFIRMED`, `PENDING` | Yes | Confirmation state |

---

## Constraints

- **CON-1 Platform.** Obsidian runs only on the maintainer's Mac (default binary
  `/Applications/Obsidian.app/Contents/MacOS/Obsidian`). The container builds, type-checks and runs every part that does
  not need Obsidian; the AI assistant works from the files a Mac run leaves behind.
- **CON-2 Dependencies.** No new runtime dependency and no new dev dependency. Available: `esbuild` 0.28, `vitest` 4.1,
  `typescript` 6, Node built-ins (`node:zlib`, `node:http`, global `WebSocket` from Node 22). `vite-node` is **not**
  installed (Manabi's runner does not carry over as is). No puppeteer, playwright or image library.
- **CON-3 Shipped plugin unchanged (PRD DS-3.9).** No file under `src/`, `manifest.json`, `styles.css` or
  `esbuild.config.mjs` changes for this feature. Everything lives in tests, scripts, the demo vault and docs.
- **CON-4 No network (Constitution L1, PRD DS-3.5).** No request of a run leaves the machine; unknown requests fail
  loudly instead of passing through.
- **CON-5 Privacy (PRD DS-3.7, Constitution L2).** Images and committed files contain demo data only; run logs hold
  metadata and plugin console lines, never vault content.
- **CON-6 Docs images.** README images must render in the community plugin browser: plain Markdown images with
  absolute `raw.githubusercontent.com/.../main/...` addresses.
- **CON-7 Workflows.** The container token cannot push `.github/workflows/` changes; this feature needs none (it does
  not run in CI, PRD Won't Have).

## Implementation Context

### Required Context Sources

#### Documentation Context

```yaml
- doc: docs/XDD/specs/006-docs-screenshots/requirements.md
  relevance: CRITICAL
  why: "DS-1..DS-9, the acceptance criteria this design satisfies"
- doc: docs/XDD/specs/006-docs-screenshots/research.md
  relevance: CRITICAL
  why: "Facts on Manabi's harness and Archivist's seams, with file:line references"
- doc: docs/XDD/specs/001-archivist-plugin/solution.md
  relevance: MEDIUM
  why: "Storage layout on Dropbox (ADR-15 manifests, content-addressed blobs) the fake history must follow"
- doc: docs/development.md
  relevance: MEDIUM
  why: "Developer page that documents the new commands (DS-7.3)"
- url: https://github.com/MMoMM-org/obsidian-manabi/blob/main/docs/live-testing.md
  relevance: HIGH
  why: "Reference implementation: harness isolation, docs-shot runner, troubleshooting"
- url: https://github.com/MMoMM-org/obsidian-manabi/tree/main/docs/XDD/specs/004-user-documentation
  relevance: HIGH
  why: "Manabi's spec 004 ADR-1..9 and lessons, adopted where noted"
```

#### Code Context

```yaml
- file: src/main.ts
  relevance: HIGH
  why: "LazyDropboxProxy (87-138), buildDropboxClient (305-324), settings context (1408-1455), layout-ready probe (1588-1672)"
- file: src/infra/requestUrlFetch.ts
  relevance: CRITICAL
  why: "Every Dropbox SDK call goes through obsidian.requestUrl; the fake answers there"
- file: src/infra/DropboxClient.ts
  relevance: CRITICAL
  why: "DropboxLike SDK surface (56-66) and SDK-error mapping (300-345) the fake's HTTP answers must satisfy"
- file: src/ui/OAuthConnectFlow.ts
  relevance: HIGH
  why: "fetchAccountEmail calls /2/users/get_current_account directly via requestUrl"
- file: src/infra/TokenStore.ts
  relevance: HIGH
  why: "Secret 'archivist-dropbox-tokens' JSON shape seeded by the harness"
- file: src/infra/PluginStore.ts
  relevance: HIGH
  why: "index.json, device.json (DeviceBlock), pending_changes.json file names seeded in the copy"
- file: src/model/Index.ts
  relevance: HIGH
  why: "LocalIndex shape (last_full_snapshot_id, last_full_commit_at, ...)"
- file: src/model/Settings.ts
  relevance: HIGH
  why: "PluginSettings (schedule, retention, notifications, advanced, ui) seeded into data.json"
- file: src/model/SnapshotIndex.ts
  relevance: HIGH
  why: "snapshot_index.json shape generated by the fake history"
- file: src/model/Manifest.ts
  relevance: HIGH
  why: "SnapshotManifest shape; INC manifests list only changed files"
- file: src/model/VaultMeta.ts
  relevance: MEDIUM
  why: "vault_meta.json shape; vault_id must equal data.json vault_id"
- file: src/services/ManifestMatch.ts
  relevance: HIGH
  why: "matchesEntry rules the generated manifests must pass"
- file: src/util/paths.ts
  relevance: HIGH
  why: "Dropbox path helpers and snapshot id pattern"
- file: src/services/ManifestBuilder.ts
  relevance: MEDIUM
  why: "deriveSnapshotId (UTC minute) reused by the history generator"
- file: src/ui/BackupBrowserView.ts
  relevance: MEDIUM
  why: "Date groups (134-171) the history must fill"
- file: src/ui/Commands.ts
  relevance: MEDIUM
  why: "Command ids used by scenes and live tests"
- file: esbuild.config.mjs
  relevance: MEDIUM
  why: "Production build into build/ consumed by the harness"
- file: vitest.config.ts
  relevance: HIGH
  why: "npm test includes tests/**; excludes tests/live/** (Dropbox API suite) — new folders must fit"
- file: package.json
  relevance: MEDIUM
  why: "Scripts and devDependencies (CON-2)"
```

#### External APIs

```yaml
- service: Dropbox HTTP API v2 (emulated, never called)
  doc: https://www.dropbox.com/developers/documentation/http/documentation
  relevance: HIGH
  why: "The fake answers the endpoints the SDK and OAuthConnectFlow call, in the wire format the SDK parses"
- service: Chrome DevTools Protocol (Obsidian's Electron renderer)
  doc: https://chromedevtools.github.io/devtools-protocol/
  relevance: HIGH
  why: "Runtime.evaluate, Page.captureScreenshot, Emulation.setDeviceMetricsOverride, Input.dispatchMouseEvent"
```

### Implementation Boundaries

- **Must Preserve:** Everything under `src/`, the build, the existing test suites (`tests/**` unit/integration,
  `tests/live/**` Dropbox API suite with `vitest.live.config.ts`, `tests/soak/**`), CI workflows.
- **Can Modify:** `package.json` scripts, `vitest.config.ts` (include the new unit folders), `.gitignore`, README and
  docs image references, `docs/development.md`, `assets/` (remove replaced screenshots).
- **Must Not Touch:** `src/**`, `manifest.json`, `styles.css`, `esbuild.config.mjs`, `.github/workflows/**`,
  the git-ignored test vault `test/Archivist/`.

### External Interfaces

#### System Context Diagram

```mermaid
graph TB
    Maint[Maintainer on the Mac] -->|npm run docs:screenshots / test:app / app:open| Tool[App tooling - Node]
    Tool -->|spawn, temp profile, CDP over localhost| Obs[Obsidian - temp profile + demo copy]
    Obs --> Arch[Archivist plugin - unchanged build]
    Obs --> Fake[archivist-app-fake helper plugin]
    Fake -->|replaces obsidian.requestUrl| Arch
    Tool -->|PNG, report.json, failed/, logs| Files[(docs/images, tests/app/output)]
    Demo[(archivist-demo/ committed)] -->|copied| Obs
    Assist[AI assistant in container] -->|reads| Files
```

#### Interface Specifications

```yaml
inbound:
  - name: "CLI commands"
    type: npm scripts
    format: argv
    data_flow: "docs:screenshots [--only a,b]; test:app; app:open"
outbound:
  - name: "Obsidian process"
    type: child process + CDP WebSocket on 127.0.0.1:<free port>
    format: CDP JSON-RPC
    authentication: none (localhost, temp profile)
    data_flow: "Evaluate snippets, capture PNGs, drive mouse/keys"
    criticality: HIGH
data:
  - name: "Demo vault"
    type: committed folder archivist-demo/
    data_flow: "Read-only source; copied per run"
  - name: "Fake Dropbox store"
    type: JSON file in the temp copy (.obsidian/plugins/archivist-app-fake/store.json)
    data_flow: "Written by the tool at run start, read by the helper plugin at load"
  - name: "Run output"
    type: files under tests/app/output/ (git-ignored) and docs/images/ (committed)
    data_flow: "Images, report.json, failed/<name>.png|json, run logs, fake request journal"
```

### Cross-Component Boundaries

- **API Contracts:** The tooling depends on these plugin internals (verified at HEAD 2ce1407), all in one module
  (`tests/app/archivistProbe.ts`) so a refactor breaks one place: plugin id `archivist`, command ids
  `archivist:archivist-*`, view types of the Backup Browser and File Versions, the secret id
  `archivist-dropbox-tokens`, the plugin data files `data.json` / `index.json` / `device.json`, and the Dropbox
  storage layout. No dependency on TS-private fields. The ids, view types, secret id and file names are module-private
  in `src/` or live in modules that load the `obsidian` runtime, so `archivistProbe.ts` hard-codes them and a unit
  test pins each value against the source text of `src/ui/Commands.ts`, `src/ui/BackupBrowserView.ts`,
  `src/ui/FileVersionsView.ts`, `src/infra/TokenStore.ts` and `src/infra/PluginStore.ts`.
- **Team Ownership:** Single maintainer.
- **Shared Resources:** None at runtime; the harness never touches the maintainer's Obsidian profile.
- **Breaking Change Policy:** A plugin change that breaks a contract above shows as a failing `npm run test:app` check
  and is fixed in the tooling in the same PR.

### Project Commands

```bash
Install: npm install
Dev:     npm run dev
Test:    npm test                      # includes tests/app-unit/** and tests/docs/** (new)
Lint:    npm run lint
Build:   npm run build                 # tsc --noEmit + esbuild into build/
# New (this spec)
Shots:   npm run docs:screenshots [-- --only readme-backup-browser,settings-dropbox]
AppTest: npm run test:app              # vitest --config vitest.app.config.ts (needs Obsidian; skips without)
Open:    npm run app:open              # Obsidian with the demo copy + fake history, until quit
```

## Solution Strategy

- **Architecture Pattern:** External test harness driving the real app over CDP (ported from Manabi), plus a
  **test-only helper plugin** loaded next to the unchanged Archivist build that emulates the Dropbox HTTP API by
  replacing `requestUrl` on the shared `obsidian` module object.
- **Integration Approach:** Archivist runs exactly as shipped, with real `DropboxClient`, real SDK, real error mapping
  and real token handling. The harness seeds a temporary copy of a committed demo vault with plugin state and fake
  tokens, writes a generated Dropbox store for the helper plugin, launches Obsidian with an isolated profile, and then
  takes shots (docs run) or makes assertions (app tests).
- **Justification:** HTTP-level emulation is the only seam that needs no production change (CON-3) and still yields
  correct `PathError` instances (`err instanceof PathError` is checked in 14 places; a client-level fake cannot create
  instances of the bundled class). It also tests the plugin's whole Dropbox path in the app tests.
- **Key Decisions:** ADR-1..ADR-10 below.

## Building Block View

### Components

```mermaid
graph LR
    CLI[scripts: docs-screenshots, app-open, run-ts] --> Runner[DocShots runner]
    CLI --> Session[Session builder]
    Runner --> Driver
    Runner --> Capture
    Session --> Harness
    Session --> History[Fake history generator]
    Session --> Seed[Plugin state seeder]
    Harness --> CDP[CDP client]
    Driver --> CDP
    Capture --> CDP
    Capture --> PNG[PNG check]
    History --> Store[(store.json)]
    FakePlugin[archivist-app-fake helper plugin] --> FakeApi[Fake Dropbox API]
    Store --> FakePlugin
    Scenes[DOC_SHOTS registry] --> Runner
    AppTests[tests/app/*.test.ts] --> Session
    AppTests --> Driver
    DocsCheck[tests/docs/docs-check.test.ts] --> Scenes
```

| Component | Responsibility (single owner) | PRD |
|---|---|---|
| **CDP client** (`cdp.ts`) | Targets list, WebSocket JSON-RPC, evaluate, screenshot, input | infra for DS-1, DS-6 |
| **Harness** (`harness.ts`, `config.ts`, `vault.ts`, `emergency.ts`, `version.ts`, `window.ts`) | Isolated launch of Obsidian on a temp vault copy and profile; community plugins on; window size; version checks; cleanup on end, error and signals | DS-1.5, DS-1.6, DS-1.7, DS-9 |
| **Fake history generator** (`fake/history.ts`) | Builds the Dropbox store (index, manifests, blobs, vault_meta, HEAD) from the demo vault and the history script, relative to a given `now` | DS-3.1, DS-3.2, DS-3.3 |
| **Fake Dropbox API** (`fake/api.ts`) | Answers Dropbox HTTP requests from the store in the wire format the SDK parses; refuses writes; journals every request; rejects unknown hosts | DS-3.4, DS-3.5 |
| **Helper plugin** (`fake/plugin.ts`, bundled at run time) | Loads `store.json`, installs the Fake Dropbox API as `requestUrl` on the shared `obsidian` module, exposes the journal | DS-3.5 |
| **Plugin state seeder** (`seed.ts`) | Single owner of the seeded files: `data.json` (defaults + prefix, vault id), `index.json`, `device.json`, `community-plugins.json`, and the fake token secret, so nothing is due or blocked | DS-3.6 |
| **Session builder** (`session.ts`) | One call that composes copy (demo vault untouched) + history + seed + helper bundle + launch + wait-ready, and checks for unwanted notices, modals and banners on request; used by docs run, app tests and app:open | DS-3.8, DS-8 |
| **Driver** (`driver.ts`, `page.ts` snippets) | UI actions and waits: commands, settings tab/section, views, close-all, mouse away, cleanups, diagnosis of window state | DS-2.3, DS-6.4 |
| **Capture** (`capture.ts`, `theme.ts`, `png.ts`) | Find the window that shows the state, light theme, clean state, region rect, screenshot, brightness check with retries | DS-4.1..DS-4.5 |
| **DocShots runner** (`docShots.ts`) | Arg parsing (`--only`), per-shot reset/scene/capture/cleanup, atomic write, failed/ diagnosis, report.json, progress and summary, exit code | DS-1.2..DS-1.4, DS-2.1..DS-2.5 |
| **DOC_SHOTS registry** (`docScenes.ts`) | The 8 shots: name, region, scene | DS-1.1, DS-7.1 |
| **App tests** (`tests/app/*.test.ts`, `vitest.app.config.ts`, `runLog.ts`) | Real-app checks of DS-6.1, skipped without Obsidian, run log file | DS-6.1..DS-6.4 |
| **Docs check** (`tests/docs/docs-check.test.ts`) | Links/anchors, images vs registry vs files, alt text, size, README rules | DS-5.1..DS-5.4, DS-7.2 |
| **Demo vault** (`archivist-demo/`) | Committed English demo notes and Obsidian config (light theme, start layout) | DS-3.7, DS-3.8 |
| **Docs** (`docs/development.md`, `docs/app-testing.md`) | How to run, needs, outputs, troubleshooting | DS-7.3 |

### Directory Map

```
.
├── archivist-demo/                         # NEW: committed demo vault (English, invented content)
│   ├── .obsidian/{app.json,appearance.json,core-plugins.json,workspace.json}
│   ├── Welcome.md, Ideas.md, Reading list.md, ...
│   ├── Projects/Garden plan.md, Projects/Trip to Lisbon.md, ...
│   ├── Journal/2026-11-30.md, ...
│   └── Attachments/garden-sketch.png
├── docs/
│   ├── images/                             # NEW: generated PNGs (8), committed
│   ├── app-testing.md                      # NEW: harness, env vars, outputs, troubleshooting
│   ├── development.md                      # MODIFY: commands section links app-testing.md
│   ├── getting-started.md, configuration.md# MODIFY: image references → docs/images/
├── README.md                               # MODIFY: absolute raw URLs → docs/images/
├── assets/                                 # MODIFY: remove the 7 hand-made plugin screenshots
├── scripts/
│   ├── run-ts.mjs                          # NEW: esbuild bundle-and-run for .ts scripts (ADR-4)
│   ├── docs-screenshots.ts                 # NEW: entry for npm run docs:screenshots
│   └── app-open.ts                         # NEW: entry for npm run app:open
├── tests/
│   ├── app/                                # NEW: needs Obsidian (vitest.app.config.ts, scripts)
│   │   ├── cdp.ts, wait.ts, cleanups.ts, emergency.ts, version.ts, window.ts   # ported generic
│   │   ├── config.ts, vault.ts, harness.ts                                   # ported, renamed env/prefixes
│   │   ├── page.ts, driver.ts                                                # ported generic subset + Archivist snippets
│   │   ├── capture.ts, theme.ts, png.ts, runLog.ts                           # ported (no mockup fit/tiling)
│   │   ├── docShots.ts                                                       # ported runner, Archivist start layout
│   │   ├── docScenes.ts                                                      # NEW: DOC_SHOTS registry (8)
│   │   ├── archivistProbe.ts                                                 # NEW: all plugin contracts in one place
│   │   ├── seed.ts, session.ts                                               # NEW
│   │   ├── fake/history.ts, fake/historyScript.ts, fake/api.ts, fake/plugin.ts, fake/store.ts  # NEW
│   │   ├── probe.test.ts                                                     # NEW: gate (ADR-1)
│   │   └── views.test.ts, settings.test.ts, restore.test.ts, quietStart.test.ts # NEW: DS-6.1, DS-3.6
│   ├── app-unit/                           # NEW: runs in npm test (container-friendly)
│   │   └── *.test.ts (cdp, config, vault, emergency, version, window, png, theme, capture,
│   │                  docShots, page snippets, history, api, seed, runLog, docScenes invariants)
│   └── docs/docs-check.test.ts             # NEW: DS-5
├── vitest.app.config.ts                    # NEW: tests/app/**/*.test.ts, single fork, 90 s
├── vitest.config.ts                        # MODIFY: also exclude tests/app/** (include stays tests/**)
├── package.json                            # MODIFY: scripts docs:screenshots, test:app, app:open
└── .gitignore                              # MODIFY: tests/app/output/
```

### Interface Specifications

#### Interface Documentation References

```yaml
interfaces:
  - name: "Dropbox HTTP API v2 subset (emulated)"
    doc: this document, "Fake Dropbox API" below
    relevance: CRITICAL
    why: "Wire format must match what dropbox SDK 10.66 parses and DropboxClient maps"
  - name: "Manabi live harness"
    doc: research.md §A
    relevance: HIGH
    why: "Ported modules and their behaviour"
```

#### Data Storage Changes

No database. Files:

```yaml
store.json (NEW, in the temp copy only):
  version: 1
  account_email: "demo@example.com"
  vault_prefix: "archivist-demo"
  files: Record<dropboxPath, { base64: string; server_modified: ISO }>
    # dropboxPath as the src/util/paths.ts helpers return it: no leading slash (archivist-demo/snapshot_index.json).
    # The fake strips the wire form's leading slash and looks paths up case-insensitively; the journal records the
    # wire form (/archivist-demo/snapshot_index.json).
seeded in the temp copy (shapes from src/model, values below):
  .obsidian/plugins/archivist/data.json     # { schema_version: "1.3", settings: { retention, schedule,
                                            #   notifications, advanced: { ..., vault_prefix: "archivist-demo" },
                                            #   ui: { preview_plugin_advisory_dismissed: true } }, vault_id }
                                            # (PluginStore.loadSettings reads blob.settings + top-level
                                            #  schema_version; vault_id is top-level)
  .obsidian/plugins/archivist/index.json    # LocalIndex
  .obsidian/plugins/archivist/device.json   # DeviceBlock { device_id, designated: true, device_label: "Demo Mac" }
  .obsidian/community-plugins.json          # ["archivist-app-fake", "archivist"]
  secret "archivist-dropbox-tokens"         # { schema_version: "1.0", access_token, refresh_token,
                                            #   access_token_expires_at (ISO, far future), dropbox_account_email },
                                            # set over CDP before plugins enable
```

#### Internal API Changes

None in the plugin. The Fake Dropbox API emulates these endpoints (all `POST`):

```yaml
Endpoint: oauth2/token (api.dropboxapi.com)        # refresh; only if the SDK decides to refresh
  Response 200: { access_token: "fake-access", token_type: "bearer", expires_in: 14400 }
Endpoint: 2/users/get_current_account (api.dropboxapi.com)
  Response 200: { email: store.account_email, name: { display_name: "Demo" }, account_id: "dbid:demo" }
Endpoint: 2/files/list_folder (api.dropboxapi.com)   Request: { path, recursive? }
Endpoint: 2/files/list_folder/continue               Request: { cursor }
  Response 200: { entries: [{ ".tag": "file", name, path_lower, path_display, size, server_modified,
                  rev, content_hash? } | { ".tag": "folder", name, path_lower, path_display }],
                  cursor, has_more }               # pages of 500 entries
  Missing path → 409 path/not_found
Endpoint: 2/files/download (content.dropboxapi.com)  Arg header Dropbox-API-Arg: { path }
  Response 200: body = bytes; header dropbox-api-result = { name, path_lower, path_display, size, server_modified, rev }
  Missing path → 409 { error_summary: "path/not_found/..", error: { ".tag": "path", path: { ".tag": "not_found" } } }
Endpoint: 2/files/upload, 2/files/upload_session/*, 2/files/delete_v2
  Response: 400 "archivist-app-fake: write refused"; journaled as write. DropboxClient maps 400 to
  PathError('BAD_REQUEST', retryable false), so a refused write is not retried (403 would be retried up to 5 times).
Any other host or path:
  requestUrl rejects with Error("archivist-app-fake: unexpected request <METHOD> <host><path>"); journaled; never
  forwarded to the original requestUrl
```

The exact field set the SDK requires (e.g. `dropbox-api-result` header casing, error body shape mapped by
`is404PathNotFound`) is pinned by unit tests in `tests/app-unit/api.test.ts` that run the real `dropbox` SDK with
`requestUrlFetch`-equivalent glue against the Fake Dropbox API in Node (`rateLimit: { enabled: false }`,
`retry: { maxAttempts: 1 }`).

#### Application Data Models

```pseudocode
ENTITY: HistoryScript (NEW, tests/app/fake/historyScript.ts)
  steps: ordered list of { at: RelativeTime; type: 'full' | 'inc'; changes: Change[] }
  RelativeTime: { daysAgo: number; hour: number; minute: number } | { minutesAgo: number }
  Change: { put: path, content: string } | { rename: from, to } | { delete: path }
  RULE: applying all steps to the empty vault yields exactly the demo vault's files (checked by a unit test)

ENTITY: FakeStore (NEW)
  files: Map<path_lower, { bytes, server_modified, path_display }>
  BEHAVIORS: get(path) | list(path, recursive) | journal

ENTITY: JournalEntry (NEW)
  { at: ISO; method; host; path; dropboxPath?; kind: 'read' | 'write' | 'auth' | 'unexpected'; status }

ENTITY: DocShot (NEW, ported type)
  name: kebab-case; region: "window" | { selector } | { heading, through? }; height?; scene(ui)

ENTITY: ShotResult / RunReport (ported)
  report.json: { obsidian, window: {1200, 800}, shots: [{ name, file, status, reason?, bytes?, width?, height?,
                 brightness?, cleanupErrors }], fakeJournal: { reads, writes, unexpected } }
```

#### Integration Points

```yaml
- from: Tool (Node)
  to: Obsidian renderer
    - protocol: CDP over WebSocket (127.0.0.1)
    - data_flow: "Runtime.evaluate snippets; Page.captureScreenshot; Input events; Emulation metrics"
- from: Helper plugin
  to: Archivist plugin
    - protocol: shared `obsidian` module object (requestUrl property)
    - data_flow: "Every Dropbox HTTP request of Archivist is answered by the Fake Dropbox API"
- from: Tool
  to: Helper plugin
    - protocol: files in the temp copy (store.json) + page global window.__archivistAppFake (journal, read-only)
```

### Implementation Examples

#### Example: Installing the fake on the shared `obsidian` module

**Why this example:** The whole design rests on this seam; it must never forward to the network.

```typescript
// tests/app/fake/plugin.ts — bundled by esbuild (external: obsidian) into the temp copy as main.js
import * as obsidian from 'obsidian';
import { Plugin } from 'obsidian';
import { FakeDropboxApi } from './api';

export default class ArchivistAppFake extends Plugin {
  async onload(): Promise<void> {
    const raw = await this.app.vault.adapter.read(`${this.manifest.dir}/store.json`);
    const api = new FakeDropboxApi(JSON.parse(raw));
    const mod = obsidian as unknown as { requestUrl: unknown };
    // Never keep a path to the real requestUrl: the fake answers or rejects (CON-4).
    mod.requestUrl = (req: unknown) => api.handle(req);
    (window as unknown as { __archivistAppFake: unknown }).__archivistAppFake = api.publicView();
  }
}
```

The gate (ADR-1) checks that `mod.requestUrl` is writable and that Archivist's own `require('obsidian')` returns the
same object: after launch, opening the Backup Browser must produce `read` entries in the journal.

#### Example: Relative history times (traced)

**Why this example:** The Backup Browser groups by the real clock; times must land in the intended group in every run.

```text
Group boundaries (BackupBrowserView.groupSnapshotsByDate, local time):
  Today ≥ todayStart; Yesterday ≥ todayStart−1d; This week ≥ todayStart−6d; This month ≥ todayStart−29d; Older.
Step times: { minutesAgo } → now − m, clamped to ≥ todayStart + 1 min (never crosses into Yesterday)
            { daysAgo, hour, minute } → todayStart − daysAgo·1d + hour:minute
Snapshot id = deriveSnapshotId(UTC created_at) → unique per minute; generator bumps by +1 min on a collision.

Run at 2026-12-04 09:30 local:
  FULL  daysAgo 75 10:00 → 2026-09-20 10:00 → Older
  INC   daysAgo 41 18:20 → 2026-10-24 18:20 → Older
  FULL  daysAgo 20 03:00 → 2026-11-14 03:00 → This month
  INC   daysAgo 12 21:05 → 2026-11-22 21:05 → This month
  INC   daysAgo 4 16:40  → 2026-11-30 16:40 → This week
  INC   daysAgo 1 19:15  → 2026-12-03 19:15 → Yesterday
  FULL  minutesAgo 95    → 2026-12-04 07:55 → Today   (newest FULL: nothing due, ADR-6)
  INC   minutesAgo 20    → 2026-12-04 09:10 → Today
Run at 2026-12-04 00:10: the two Today steps clamp to 00:01 and 00:02 (distinct minutes) → still Today.
```

#### Test Examples as Interface Documentation

```typescript
// tests/app-unit/api.test.ts — the real dropbox SDK against the fake, in Node
it('maps a missing download to Dropbox path/not_found', async () => {
  const sdk = sdkAgainst(new FakeDropboxApi(storeWith({})));
  await expect(sdk.filesDownload({ path: '/archivist-demo/HEAD.json' }))
    .rejects.toMatchObject({ status: 409, error: { error: { '.tag': 'path' } } });
});
it('refuses and journals writes', async () => { /* filesUpload → 403, journal.kind === 'write' */ });
it('rejects unknown hosts without forwarding', async () => { /* https://example.com → throws, journal 'unexpected' */ });
```

## Runtime View

### Primary Flow

#### Primary Flow: `npm run docs:screenshots [-- --only …]`

1. `run-ts.mjs` bundles `scripts/docs-screenshots.ts` (esbuild, platform node, format esm) into a temp file and runs it.
2. Parse args against `DOC_SHOTS` names (fail fast: DS-1.4). Check `build/main.js` + `manifest.json` (DS-1.5) and
   the Obsidian binary.
3. Session builder: copy `archivist-demo/` to `<tmp>/<random>/Archivist demo` (keep file times, refuse symlinks);
   generate the store from the history script relative to `now`; write `store.json` and the bundled helper plugin;
   install the Archivist build; seed plugin state.
4. Harness launch: temp profile, CDP port, wait for the workspace; set the token secret over CDP; enable community
   plugins (localStorage flag + reload); wait for both plugins; size the window 1200×800.
5. `prepareDocWindow`: close start-up popups, open `Welcome.md` as the single tab, record the baseline layout.
6. Per shot: remove old `failed/` files → reset (close dialogs/settings/extra leaves, restore baseline, mouse away) →
   scene → capture (target window, light theme, clean state, region, brightness check ×3) → atomic write → cleanups.
   Report line per shot; `report.json` rewritten.
7. End: summary line; journal counts into `report.json`; `close()` quits Obsidian and removes profile and copy;
   exit code 1 if any shot failed or the journal has `write`/`unexpected` entries.

```mermaid
sequenceDiagram
    actor Maint as Maintainer
    participant Script as docs-screenshots
    participant Session
    participant Obs as Obsidian
    participant Fake as Helper plugin
    participant Arch as Archivist
    Maint->>Script: npm run docs:screenshots
    Script->>Session: build(copy, history, seed, helper)
    Session->>Obs: spawn temp profile + CDP
    Session->>Obs: set token secret, enable plugins, reload
    Obs->>Fake: onload (patch requestUrl)
    Obs->>Arch: onload (tokens → DropboxClient)
    Arch->>Fake: vault_meta / index / manifests / blobs via requestUrl
    loop each shot
      Script->>Obs: reset, scene, capture region
      Obs-->>Script: PNG
      Script->>Script: brightness check, write docs/images/<name>.png
    end
    Script->>Obs: close; remove temp dirs
```

### Error Handling

- **Bad input** (unknown shot, missing build, missing binary, version below minAppVersion or ≠ expected): fail before
  launch with a one-line reason; exit 1.
- **Launch failure** (Obsidian exits, vault chooser shown, plugin load timeout, CDP 403): cleanup runs, error names the
  cause and the Obsidian log file path.
- **Scene or capture failure** (timeout, missing region, region outside window, wrong theme after 3 attempts): the shot
  fails, old image untouched, `failed/<name>.png` (whole window) + `failed/<name>.json` (reason, region, window state:
  dialogs, leaves, active file, notices, plugin FSM state via the commands' visible state); run continues.
- **Cleanup failure:** recorded in `cleanupErrors`; the next shot's reset fails by name if a dialog stayed open.
- **Unexpected Dropbox traffic:** any `write` or `unexpected` journal entry fails the run (DS-3.5, DS-3.6) and is
  listed in `report.json`.
- **Signals:** SIGINT/SIGTERM/exit kill the started Obsidian and delete its directories synchronously (emergency).

## Deployment View

No change to deployment: nothing ships to users. Runs on the maintainer's Mac only; Node ≥ 22. Env vars:

| Variable | Default | Effect |
|---|---|---|
| `OBSIDIAN_BIN` | `/Applications/Obsidian.app/Contents/MacOS/Obsidian` | Executable to launch |
| `OBSIDIAN_EXPECT_VERSION` | unset | Fail unless Obsidian reports this version (DS-9.1) |
| `ARCHIVIST_APP` | unset | `0` skips app tests even when Obsidian exists |
| `ARCHIVIST_PLUGIN_DIR` | `build/` | Where the plugin build is copied from |
| `ARCHIVIST_APP_WINDOW` | `1200x800` | Window size for app tests and app:open (docs shots always 1200×800) |

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
- pattern: Manabi live harness (research.md §A)
  relevance: CRITICAL
  why: "Ported; behaviour and lessons carried over"
- pattern: tests/integration/_harness.ts MockDropboxClient
  relevance: LOW
  why: "Prior in-memory fake; not reused (client-level, test-only imports)"
```

### User Interface & UX

No plugin UI change. Shot list (ADR-7):

| Name | Region | Scene | Used in |
|---|---|---|---|
| `readme-backup-browser` | window | Open Backup Browser, select the second-newest snapshot, select `Projects/Garden plan.md`, wait for preview | README |
| `readme-file-versions` | window | Open `Projects/Garden plan.md`, open File Versions for it, select an older version, wait for preview | README |
| `readme-settings` | window (settings window) | Open settings → Archivist, top of the tab | README |
| `settings-schedule` | heading "Schedule" | Open settings → Archivist, scroll to section | configuration, getting-started |
| `settings-retention` | heading "Retention" | same | configuration |
| `settings-notifications` | heading "Notifications" | same | configuration |
| `settings-advanced` | heading "Advanced" | same | configuration |
| `settings-dropbox` | heading "Dropbox account" | same (shows `demo@example.com` connected) | getting-started |

### System-Wide Patterns

- **Security:** CDP bound to 127.0.0.1 on a free port for the run's lifetime; temp profile; no credentials; fake
  tokens are random strings with far-future expiry.
- **Error Handling:** fail fast before launch; per-shot isolation; never overwrite a good image; always clean up.
- **Performance:** one Obsidian launch per docs run; app tests launch once per test file (single fork).
- **Logging/Auditing:** run log and Obsidian stdout/stderr under `tests/app/output/`; journal holds endpoint and
  Dropbox path only (metadata).

## Architecture Decisions

- [x] **ADR-1 Fake Dropbox at the HTTP level through a test-only helper plugin.** A helper plugin
  (`archivist-app-fake`, only ever written into the temp copy) replaces `requestUrl` on the shared `obsidian` module;
  Archivist runs unchanged with its real `DropboxClient` and SDK.
  - Rationale: No production change (CON-3); correct `PathError` instances via the real error mapping; real
    "connected" state and account email; app tests cover the full Dropbox path.
  - Trade-offs: Emulating ~8 endpoints in the SDK's wire format; relies on the shared module object being writable.
    **Gate:** the first implementation task (`tests/app/probe.test.ts`) proves it on the Mac. If it fails, fall back to
    a client-level fake set through `LazyDropboxProxy.set()` with every path pre-seeded and the account email patched
    in the settings context (option A1, research.md §B).
  - User confirmed: 2026-12-04

- [x] **ADR-2 Port Manabi's harness by copying into this repo.** Copy the generic modules (cdp, wait, cleanups,
  emergency, version, window, config, vault, harness, capture, theme, png, runLog, docShots runner, generic page and
  driver snippets) with renamed env vars, temp prefixes and plugin id; drop the mockup-only parts (viewport fit and
  tiling, mockups registry, screen scenarios, mobile, IME).
  - Rationale: Constitution L1 "no shared code across repos"; proven code with its lessons; a shared package is out
    of scope (PRD Won't Have).
  - Trade-offs: Two copies drift; fixes found in one repo must be ported by hand (noted in Technical Debt).
  - User confirmed: 2026-12-06

- [x] **ADR-3 Names: `tests/app/`, `tests/app-unit/`, `npm run test:app`, `npm run app:open`.**
  - Rationale: `tests/live/` and `vitest.live.config.ts` already mean "live Dropbox API" in this repo; reusing "live"
    for the Obsidian app would mix two suites. "app" = the real Obsidian app.
  - Trade-offs: Differs from Manabi's `test:live` / `live:open` names and from the PRD wording ("live test command",
    "open command" — the PRD names no script).
  - User confirmed: 2026-12-06

- [x] **ADR-4 Run TypeScript scripts with an esbuild bundle-and-run wrapper (`scripts/run-ts.mjs`).**
  - Rationale: `vite-node` is not installed (CON-2); esbuild already is and also bundles the helper plugin; avoids
    Node type-stripping constraints (`.ts` import extensions, Node ≥ 22.18).
  - Trade-offs: A ~30-line wrapper to maintain; stack traces point into the bundle (sourcemap inline mitigates).
  - User confirmed: 2026-12-06

- [x] **ADR-5 History generated per run from a scripted history; demo vault holds only the current state.** The
  history script lists snapshots with relative times and changes; applying it must yield the demo vault exactly. The
  store is written as `store.json` into the helper plugin folder of the temp copy.
  - Rationale: Relative times (user decision) fill every group; the committed vault stays small and readable; a unit
    test guards consistency.
  - Trade-offs: Earlier note versions live as text in the history script, not as files.
  - User confirmed: 2026-12-06

- [x] **ADR-6 Quiet start by seeded state with default settings.** The history's newest FULL is today (95 minutes
  before the run, clamped to today as in the traced example) and an INC follows 20 minutes before the run;
  `index.json` points at both (`last_full_*`,
  `last_inc_*`), so no catch-up or scheduled full is due. `data.json` keeps every setting at its default except
  `advanced.vault_prefix` `archivist-demo`, the `vault_id` of the fake `vault_meta.json`, and
  `ui.preview_plugin_advisory_dismissed`, in the nested layout `{ schema_version, settings, vault_id }`;
  `device.json` is designated with `device_label` "Demo Mac"; the token secret has a
  far-future expiry and the demo email, so `onload` makes no request.
  - Rationale: The settings shots must show defaults; the plugin has no "scheduler off" setting and `dry_run_mode` is
    a no-op. A docs run (< 5 min) ends inside the default 10-minute startup grace. Writes refused by the fake make any
    unexpected backup visible.
  - Trade-offs: In `app:open` sessions longer than 10 minutes an edit can trigger an incremental backup, which the
    fake refuses (the plugin then shows its error state); documented in `docs/app-testing.md`.
  - User confirmed: 2026-12-06

- [x] **ADR-7 Images in `docs/images/<kebab-name>.png`; 8 shots; hand-made images stay in `assets/`.** README uses
  absolute raw URLs, docs pages relative paths (Manabi ADR-8). `assets/setup/dropbox-unverified-app-warning.png`
  stays hand-made and is allow-listed by the docs check. The 7 old plugin screenshots in `assets/` are removed.
  - Rationale: One folder the registry owns; kebab names without spaces; same layout as Manabi.
  - Trade-offs: Old image URLs in external links break (none known).
  - User confirmed: 2026-12-06

- [x] **ADR-8 Adopt Manabi's capture rules unchanged:** 1200×800 at scale 1; README shots full window, others clipped
  regions measured after the clean step; light theme with PNG brightness check (> 140, 3 attempts); clean-state style;
  mouse away before each attempt; atomic temp-file write; failed shot never overwrites (Manabi ADR-2, 5, 7, 9).
  Addition: the separate settings window gets the same 1200×800 device-metrics override as the main window, so the
  `readme-settings` window shot is 1200×800; before each scene (and before the clean step hides notices) the runner
  checks for notices, modals and advisory banners and fails the shot if one is present (DS-3.6).
  - Rationale: Each rule exists because of a recorded failure in Manabi.
  - Trade-offs: None new.
  - User confirmed: 2026-12-06

- [x] **ADR-9 The docs screenshot run is a script, app checks are a vitest suite.** (Manabi ADR-1.) App tests use
  `describe.skipIf(!appAvailable)` so `npm run test:app` exits 0 without Obsidian; `npm test` never launches Obsidian.
  - Rationale: Progress output, `--only`, own exit code for the docs run; standard reporting for checks.
  - Trade-offs: Two entry points share the session builder.
  - User confirmed: 2026-12-06

- [x] **ADR-10 Docs check as a unit test in `npm test`** (`tests/docs/docs-check.test.ts`): relative links and
  anchors resolve; every referenced `docs/images` file exists, every file there is referenced, every registry shot has
  a file; alt text on every image; PNG ≤ 500 KB; README images 1200×800 with absolute default-branch URLs. Exempt:
  the README logo (`assets/Obsidian-Archivist-Logo.png`, size rule only) and the hand-made
  `assets/setup/dropbox-unverified-app-warning.png`. Scope: `README.md`, `PRIVACY.md`, `SECURITY.md`, `docs/**`
  without `docs/XDD/**` and `docs/ai/**`.
  - Rationale: DS-5; catches broken references before merge; runs in CI via the existing `npm test` job.
  - Trade-offs: A new shot needs its image committed in the same PR, or `npm test` fails.
  - User confirmed: 2026-12-06

## Quality Requirements

- **Performance:** a full docs run (8 shots) completes in < 5 min wall time on the Mac; `npm test` grows by < 10 s.
- **Reliability:** two consecutive docs runs: every shot taken on the first run; images differ only in time/date
  labels; 0 leftover Obsidian processes or `archivist-app-*` temp folders after runs, including Ctrl-C.
- **Security/Privacy:** 0 journal entries of kind `unexpected`; images and committed files contain only demo data.
- **Maintainability:** all plugin contracts in `archivistProbe.ts`; ported modules keep Manabi's file names for
  side-by-side diffing.

## Acceptance Criteria

**DS-1 One command**
- [ ] WHEN `npm run docs:screenshots` runs with a build and Obsidian, THE SYSTEM SHALL write all 8 registry images to
  `docs/images/` (DS-1.1).
- [ ] WHEN a shot ends, THE SYSTEM SHALL print `<name>: taken` or `<name>: failed — <reason>`, and at the end
  `taken n · failed m · skipped k`, exiting 1 if m > 0 (DS-1.2).
- [ ] WHERE `--only a,b` is given, THE SYSTEM SHALL take only a and b and report the rest as skipped (DS-1.3).
- [ ] IF a name is unknown or `build/main.js` is missing, THEN THE SYSTEM SHALL exit 1 before spawning Obsidian,
  listing valid names or "run npm run build first" (DS-1.4, DS-1.5).
- [ ] WHEN the run ends normally, by error or by SIGINT/SIGTERM, THE SYSTEM SHALL kill the Obsidian it started and
  remove its temp profile and copy (DS-1.6).
- [ ] THE SYSTEM SHALL launch Obsidian only with `--user-data-dir=<temp>` and a profile listing only the temp copy
  (DS-1.7).

**DS-2 Failure safety**
- [ ] WHEN a shot fails, THE SYSTEM SHALL continue with the next shot, leave `docs/images/<name>.png` unchanged, and
  write `failed/<name>.png` and `failed/<name>.json` (DS-2.1..DS-2.3).
- [ ] WHEN a shot succeeds, THE SYSTEM SHALL delete its old `failed/` files (DS-2.4).
- [ ] THE SYSTEM SHALL keep `report.json` with every shot's status, reason, width, height, bytes, brightness (DS-2.5).

**DS-3 Demo history**
- [ ] WHEN the Backup Browser opens, THE SYSTEM SHALL show ≥ 1 snapshot in each of Today, Yesterday, This week, This
  month and Older, ≥ 8 snapshots in total, the oldest ≥ 60 days back, and ≥ 1 FULL and ≥ 1 INC (DS-3.1).
- [ ] WHEN File Versions opens for `Projects/Garden plan.md`, THE SYSTEM SHALL list ≥ 4 versions including one under
  its pre-rename path (DS-3.2), and previews SHALL show that version's bytes (DS-3.3).
- [ ] WHEN the Dropbox settings render, THE SYSTEM SHALL show `demo@example.com` as connected (DS-3.4).
- [ ] THE SYSTEM SHALL answer every Archivist request from the store or reject it, never forwarding (DS-3.5).
- [ ] IF the journal holds a `write` or `unexpected` entry, or a notice, modal or advisory banner is present at start
  or before a scene (checked before the clean step), THEN THE SYSTEM SHALL fail the shot or the quiet-start check
  (DS-3.6).
- [ ] THE SYSTEM SHALL show the vault name "Archivist demo" and no host user name, `/Users/` path, `archivist-app-`
  folder name or address other than `demo@example.com` (DS-3.7; checked by review of the images in T4.1).
- [ ] WHEN a run ends, THE SYSTEM SHALL leave `archivist-demo/` byte-identical (DS-3.8).
- [ ] THE SYSTEM SHALL not change `src/`, `manifest.json`, `styles.css` or the build (DS-3.9).

**DS-4 Image rules**
- [ ] THE SYSTEM SHALL capture in the light theme, desktop, README shots 1200×800 full window, other shots clipped to
  their region; the settings window gets the 1200×800 override for `readme-settings` (DS-4.1, DS-4.2).
- [ ] WHILE capturing, THE SYSTEM SHALL hide caret, tooltips, popovers and notices and close leftovers (DS-4.3).
- [ ] IF brightness stays ≤ 140 after 3 attempts, THEN THE SYSTEM SHALL fail the shot (DS-4.5). Two runs SHALL differ
  only in time labels (DS-4.4, verified by the maintainer's second run).

**DS-5 Docs check**
- [ ] WHEN `npm test` runs, THE SYSTEM SHALL fail on a broken relative link or anchor, a missing or unreferenced
  `docs/images` file, a registry shot without file, a missing alt text, a PNG > 500 KB, or a README image that is not
  1200×800 or not absolute, with the exemptions of ADR-10 (DS-5.1..DS-5.4).

**DS-6 App tests**
- [ ] WHEN `npm run test:app` runs with Obsidian, THE SYSTEM SHALL check plugin load, 5 settings sections, Browser
  list + preview, File Versions list, and restore-to-new-location content on disk (DS-6.1).
- [ ] WHERE Obsidian is absent or `ARCHIVIST_APP=0`, THE SYSTEM SHALL skip app tests (DS-6.2).
- [ ] THE SYSTEM SHALL write `tests/app/output/app-<stamp>.log` with every result and console line (DS-6.3).
- [ ] WHEN a wait times out, THE SYSTEM SHALL report expected, last seen, and open dialogs/leaves (DS-6.4).

**DS-7 Docs use generated images**
- [ ] THE SYSTEM SHALL reference only `docs/images/*` for plugin screenshots in README, getting-started and
  configuration; the 7 old assets SHALL be gone (DS-7.1); the Dropbox warning image SHALL stay allow-listed (DS-7.2);
  `docs/development.md` SHALL name the three commands and link `docs/app-testing.md`, which documents how to run
  them, what they need and what they write (DS-7.3).

**DS-8 / DS-9**
- [ ] WHEN `npm run app:open` runs, THE SYSTEM SHALL open the demo copy with the fake history until Obsidian quits,
  then clean up (DS-8.1, DS-8.2).
- [ ] IF `OBSIDIAN_EXPECT_VERSION` differs or the app is below minAppVersion, THEN THE SYSTEM SHALL fail before the
  first shot/check naming both versions (DS-9.1, DS-9.2).

## Risks and Technical Debt

### Known Technical Issues

- Settings show hard-coded zeros for the retention estimate and storage usage (#187); shots show them until fixed.
- `advanced.dry_run_mode` is read nowhere (found in research; not part of this spec — file an issue).
- Backup Browser `deps.now` is not wired (why times are relative).

### Technical Debt

- Two copies of the harness (Manabi, Archivist) — candidates for a shared dev package later (Kokoro decision).
- `tests/` is not type-checked in CI (#167); the new tooling inherits that until #167 lands.

### Implementation Gotchas

- `require('obsidian')` in the DevTools console is Node's require and fails; only plugin code gets the Obsidian
  module — hence the helper plugin and the gate.
- Plugin load order is not guaranteed; the fake only needs to be installed before Archivist's first request
  (layout-ready probe), and tokens with an email mean `onload` makes no request.
- Snapshot ids derive from the UTC minute; two steps in the same minute collide → generator shifts by one minute.
- `ManifestMatch.matchesEntry`: each manifest's distinct file hashes must equal its index entry's `blob_hashes`
  exactly, and `vault_prefix` must equal `archivist-demo`.
- On Obsidian 1.15 desktop the settings open in their own window: capture from the marked window's CDP target.
- The Obsidian vault name comes from the copy's folder name: copy into `<tmp>/<random>/Archivist demo`.
- File Versions shows "Live vault" only if the path exists in the copy.
- macOS first-open prompt makes a fresh binary exit during start: open it once by hand (troubleshooting).

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| Snapshot | One backup point: FULL (all files) or INC (changes since parent) | Fake history |
| Manifest | JSON listing a snapshot's files with hashes | Dropbox store |
| Blob | File content stored under its SHA-256 hash | Dropbox store |
| Demo vault | Committed folder `archivist-demo/` with invented notes | Copied per run |
| Shot | One docs image: name, region, scene | DOC_SHOTS |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| CDP | Chrome DevTools Protocol, JSON-RPC over WebSocket to Electron's renderer | Harness |
| Helper plugin | `archivist-app-fake`, test-only Obsidian plugin installed in the temp copy | ADR-1 |
| Journal | In-page list of every request the fake answered or refused | DS-3.5/3.6 |
| Clean state | Temporary style hiding caret, tooltips, popovers, notices during capture | ADR-8 |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| `requestUrl` | Obsidian's network function; Archivist's SDK fetch and account fetch call it | Seam |
| `path/not_found` | Dropbox 409 error tag mapped by DropboxClient to `PathError('PATH_NOT_FOUND')` | Fake API |
| `dropbox-api-result` | Response header carrying file metadata for content downloads | Fake API |
