# Research: 006-docs-screenshots

Research notes gathered 2026-12-04 before the PRD. Two parallel investigations: the reference implementation in
obsidian-manabi, and the seams in Archivist a fake Dropbox can use. Facts only; decisions belong to the PRD/SDD.

## A. Manabi's docs-screenshot pipeline (reference)

Source: MMoMM-org/obsidian-manabi, `docs/live-testing.md`, `docs/XDD/specs/004-user-documentation/`, `test/live/*`,
`scripts/docs-screenshots.ts`. Spec 004: Implemented, Incremental tier, model tier hard, 33 criteria, ADR-1..9.

### Run, end to end

- `npm run docs:screenshots` = `vite-node scripts/docs-screenshots.ts --` (~48 LOC). Parses `--only` (comma list,
  `--only=`, repeated) before launch; an unknown name fails listing the valid names.
- Copies the committed demo vault `manabi-demo/` to `<tmp>/manabi-live-vault-XXXX/Manabi demo` (`fs.cp`,
  `preserveTimestamps`, skips `.trash/`, refuses symlinks), installs `build/` (`main.js`, `manifest.json` required,
  `styles.css` optional) into `.obsidian/plugins/<id>/`.
- `launchObsidian` (`harness.ts`, ~302 LOC): temp profile (`--user-data-dir`, own `obsidian.json` listing only the temp
  vault, `updateDisabled`), free port, `--remote-debugging-port`, polls `/json/list`, Node 22 global `WebSocket`,
  waits for `app.workspace.layoutReady`, checks basePath, version checks (minAppVersion, `OBSIDIAN_EXPECT_VERSION`,
  asar), enables community plugins via `localStorage["enable-plugin-"+app.appId]` + reload (fallback
  `app.plugins.setEnable(true)` + `enablePlugin`), waits for `app.plugins.plugins[id]`, sizes the window
  (`@electron/remote` `BrowserWindow.setBounds`, else CDP `Browser.setWindowBounds`, else `moveTo`/`resizeTo`).
  `close()`: SIGTERM, SIGKILL after 10 s, removes profile and owned vault. `emergency.ts` kills and cleans up on
  exit/SIGINT/SIGTERM.
- `prepareDocWindow` once: device metrics 1200×800 scale 1; waits for Manabi index, Homepage note, Notebook Navigator;
  closes release notes and dialogs; records a start-layout baseline.
- Per shot (`runDocShots` → `takeShot` → `runScenario`): delete old `failed/<name>.*`; reset (close dialogs, settings
  incl. its separate window, Escape/backdrop, restore baseline leaves and sidebars, mouse to 2,2, 400 ms); scene
  (registers undo steps on a `CleanupStack`); capture in the window that shows the state (marks `<html>` with a token,
  finds the CDP target carrying it — on 1.15 desktop settings open in their own window); `ensureTheme("light")`;
  clean-state style (hides caret, tooltips, popovers, notices; status bar in clipped shots); region measured after the
  clean step (`"window"`, selector, settings heading span with `through`, editor lines); `checkClip`; up to 3 attempts
  with a PNG brightness check (dependency-free decoder on `node:zlib`; light > 140, dark < 110); atomic write
  `docs/images/.<name>.png.tmp` → rename. On failure: whole window to `failed/<name>.png` + `failed/<name>.json`, old
  image untouched. `report.json` rewritten after every shot. Lines `<name>: taken` / `failed — <reason>`, summary
  `taken n · failed m · skipped k`, exit 1 if any failed.

### Registry shape (`test/live/docScenes.ts`)

```ts
export type Region = "window" | { selector: string } | HeadingSpan | EditorLines;
export interface DocShot {
	name: string;            // kebab-case; docs/images/<name>.png
	region: Region;
	height?: number;         // taller window for clipped shots > 800 px
	scene: (ui: Driver) => Promise<void>;  // registers undo steps with ui.onCleanup
}
export interface HeadingSpan { heading: string; through?: string; }
export interface EditorLines { editorLines: { from: string; before: number }; }
```

### Portability of modules (approx. LOC)

- Generic as-is: `cdp.ts` 253, `wait.ts` 26, `cleanups.ts` 67, `emergency.ts` 91, `version.ts` 58, `png.ts` 122,
  `theme.ts` 82, `window.ts` 146, `runLog.ts` 122, `openArgs.ts` 32, `viewport.ts` 110 (mockup run only).
- Generic after renames (`MANABI_*` env vars, `manabi-live-*` prefixes, `PLUGIN_ID`): `config.ts` 76, `vault.ts` 182,
  `harness.ts` 302, `capture.ts` 248, `docShots.ts` 416 (runner generic; `prepareDocWindow` / start layout assume
  Manabi's home note, index and Notebook Navigator), `scripts/docs-screenshots.ts` 48, `scripts/live-open.ts` 12.
- Mixed: `page.ts` ~1226 (generic snippets for theme, marking, regions, clean state, dialogs, settings; Manabi form /
  settings-tab / index snippets), `driver.ts` ~434 (generic eval/wait/click/settings/open/vault helpers/mouse/cleanups;
  Manabi command listing, index, `withPlugin`, form leaves).
- Manabi-only: `docScenes.ts` (registry), `mockups.ts`, `screenScenarios.ts`, `fixtures.ts`, `disk.ts`, `seedPlan.ts`,
  `templateMix.ts`, `openSession.ts`.
- No test hook in Manabi `src/`; the harness uses public plugin fields over `Runtime.evaluate`. Only dev switch: a
  compile-time `__MANABI_DEV__` define for an unrelated dev command.

### Tests

- `npm test` includes `test/live-unit/**` (node env; `page.test.ts` and `docStartLayout.test.ts` in jsdom): docShots
  runner with a fake `ShotStage` (359), capture (338), cdp with fake transport (260), png (96) + `pngFixture.ts` encoder,
  theme, window, emergency, config, version, vault, cleanups, runLog, openArgs, page snippets (1259).
- `vitest.live.config.ts`: `test/live/**/*.test.ts`, single fork, no parallelism, 90 s test timeout, live suites
  `describe.skipIf(!liveAvailable)`. The docs-screenshot script is not a vitest test (ADR-1).
- Needs real Obsidian on the Mac: `launchObsidian`, `driverStage`, `prepareDocWindow` waits, `ensureTheme` live,
  `Driver`, `sizeWindow`.

### Spec 004 ADRs (Manabi)

ADR-1 standalone vite-node script, runner in `test/live/docShots.ts` · ADR-2 1200×800 scale 1; README shots full
window, others clipped; per-shot taller height allowed · ADR-3 keep demo file times, no frozen clock, images changed only
in time labels are not committed · ADR-4 docs checks in `npm test` (links/anchors, images vs registry vs files, alt
text, ≤ 500 KB, README 1200×800, absolute README URLs) · ADR-5 region capture via `Page.captureScreenshot` clip,
measured after clean step · ADR-6 copy at `<tmp>/<random>/<Vault name>` so no temp name shows · ADR-7 clean state per
shot · ADR-8 README images absolute raw URLs, doc pages relative · ADR-9 failed shot never overwrites; temp + rename.

Constraints: CON-1 Obsidian only on the maintainer's Mac · CON-2 no new runtime/dev dependency, no image library ·
CON-3 demo vault read-only · CON-4 README image rules for the plugin browser.

### Lessons recorded

- Second run: 27/30 images byte-identical; differences were time labels, encoding noise, and a hover from the real
  pointer (fix: move the mouse away before each attempt).
- DOM theme probe alone gave light "-dark" frames (late `changeTheme`, stale compositor frame) → PNG brightness check.
- Settings open in their own window on 1.15 desktop → rect and screenshot from that window's CDP client.
- A SuggestModal is a bare `.prompt` in 1.15; Cmd+Enter cannot be sent over CDP on macOS.
- Window sizing on 1.15 works via `@electron/remote` `BrowserWindow.setBounds`; CDP `Browser.setWindowBounds` is not in
  Electron 43.
- macOS first-open prompt makes Obsidian exit during start: open the bundle once by hand.
- WebSocket 403 → an `Origin` header was sent; add `--remote-allow-origins`.

### Dependencies

`vite-node` (explicit devDependency in Manabi; ships with vitest), `jsdom` for snippet tests, Node ≥ 22 (global
`WebSocket`), no puppeteer/playwright, no PNG library. Gitignored: `test/live/output/`, `test/live/screenshots/`.

## B. Archivist seams for a fake Dropbox (HEAD 2ce1407, 0.17.0)

### Dropbox client and wiring

- `DropboxClient` (`src/infra/DropboxClient.ts:363`), concrete class, no interface. Methods: `uploadBlob` :416,
  `uploadJson` :455, `downloadBytes` :460, `downloadJson` :470, `downloadJsonMeasured` :478, `listFolder` :498,
  `listFolderMeasured` :507, `deleteV2` :531, `uploadLarge` :550. Missing paths must throw
  `PathError('PATH_NOT_FOUND')` (`src/model/Errors`); VaultIdentity and DeviceCoordinator branch on it. No account-info
  method on the client: the email is fetched by `OAuthConnectFlow.fetchAccountEmail()`.
- `LazyDropboxProxy` (`src/main.ts:87-138`): `set(client)` + forwarders for all 9 methods; throws
  `'DropboxClient not yet initialised'` until set. One proxy instance is created in `onload` (:303) and passed to every
  service. `buildDropboxClient()` only runs when tokens exist (:305-324, again after OAuth :256).
- **Runtime swap without production change:** the proxy is reachable as `app.plugins.plugins.archivist._backupService
  .dropbox` (also `_restoreService.deps.dropbox`, `_manifestCache.deps.dropbox`); `proxy.set(fake)` redirects every
  service. esbuild `minify: false`, so names survive. Calls made while the proxy is empty fail quietly.

### Existing fakes

- `MockDropboxClient` in `tests/integration/_harness.ts:75-187` (~110 lines in a 735-line file): in-memory
  `Map<string, Uint8Array>`, all 9 methods, `seedJson`/`readJson`, `PATH_NOT_FOUND` on missing paths; `listFolder` is a
  prefix scan without folder entries or content_hash. Needs only `src/model/Errors`; would have to be extracted.
- `tests/fixtures/dropbox-sdk-mock.ts` imports `vi` (not usable at runtime); `obsidian-mock.ts` replaces the
  `obsidian` module (not usable in the app); `fake-data-adapter.ts` in-memory `DataAdapter`.
- `_manifest-cache-e2e.ts` helpers (`buildHistory`, `warmDevice`) with a fixed clock.

### What the UI reads

- **Backup Browser** (`src/ui/BackupBrowserView.ts`, wired `main.ts:1495-1524`): `manifestCache
  .listSnapshotsNewestFirst()`, `restoreService.materializeVaultStateAt(id)` (walks the chain to a FULL),
  `restoreService.fetchContent(id, path)` (SHA-256 checked), `tiersFor`, banners. `deps.now` exists but is not wired:
  grouping uses the real `new Date()`. Buckets: Today, Yesterday, This week (−6 d), This month (−29 d), Older.
- **File Versions** (`src/ui/FileVersionsView.ts`): `historyLoader.load(path)`; `vaultHasPath` decides the "Live vault"
  label, so the file must exist in the vault. **Show history of current file** needs an active file.
- **Settings** (`src/ui/SettingsTab.ts`): order Schedule, Retention, Notifications, Advanced, Dropbox; banners on top.
  Context built in `main.ts:1408-1455`: `getAccountEmail` reads `tokenStore.load()?.dropbox_account_email` and is
  re-fetched on every render; `getUsedBytes` hard-coded 0; `isDesignated` hard-coded true; retention estimate
  hard-coded zeros ("Estimate: ~0 snapshots kept, ~0 GB"). Dropbox section shows "connected" iff the email is not null.
  Reachable as `plugin.settingsTab.deps.context`. Faking "connected": patch `context.dropbox.getAccountEmail`, or put a
  token secret into `app.secretStorage` before load (then a real SDK client is built and may make network calls, incl.
  proactive refresh within 60 s of expiry).
- **Show diagnostics** needs `advanced.diagnostic_logging`.
- Ribbon / status bar follow the FSM and the tooltip input.

### Dropbox storage format

`<prefix>/snapshot_index.json`, `vault_meta.json`, `HEAD.json`, `gc_lock`, `snapshots/<id>.json` (id
`^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-(full|inc)$` from UTC `created_at`), `content/<first2hex>/<sha256hex>` (raw bytes, no
compression). Types: `src/model/SnapshotIndex.ts`, `src/model/Manifest.ts` (INC manifests list only changed files),
`src/model/VaultMeta.ts`. `ManifestMatch.matchesEntry`: manifest must equal its index entry on id, type, parent_id,
created_at, device_id; `vault_prefix` must match; distinct file hashes must equal `blob_hashes`. Loaded manifests are
also written to `<pluginDir>/manifest-cache/`.

### Dev-only gating

`esbuild.config.mjs` `--dev` → test vault output, watch, sourcemaps, dev-stamped manifest (`-dev.YYYYMMDD-HHMM`); no
`define`, no dev constant in `src`. `src/dev/ModalPreview.ts` (PR #128) gates "Dev: preview …" commands on the version
stamp at runtime — the code ships in the production bundle.

### Startup side effects

- Scheduler: LOADING → GRACE (`startup_grace_minutes`, default 10) → QUIET_WAIT (2) → READY; tick 60 s.
  `recoverOnStartup` sets a catch-up FULL when `last_full_snapshot_id` is null in the local `index.json` or a full is
  overdue → a FULL against the fake ~12 min after load. No "scheduler enabled" setting; `advanced.dry_run_mode` is not
  read anywhere (no-op).
- Vault identity: `ensureLocalVaultId()` at onload; the `onLayoutReady` probe runs `checkConsistency` → Adopt dialog,
  or sticky notice + banner + BLOCKED on mismatch. With an empty proxy the probe throws and is swallowed. Quiet: seed
  data.json `vault_id` = fake `vault_meta.vault_id`, or omit vault_meta, or inject after layout-ready.
- Aut-O-Backups advisory only if `obsidian-dropbox-backups` is enabled; Preview-plugin advisory suppressed by
  `ui.preview_plugin_advisory_dismissed`. Notifications: `preflight_notice_enabled`, `toast_after_*`, `toast_on_error`.
- Fire-and-forget `fetchAccountEmail` network call when tokens exist but the email is empty (:1481-1490).

### Plugin access

Id `archivist` → `app.plugins.plugins.archivist`; commands `archivist:<id>` (`src/ui/Commands.ts:33-383`); view types
`BACKUP_BROWSER_VIEW_TYPE`, `FILE_VERSIONS_VIEW_TYPE`. Public fields `_backupService`, `_restoreService`,
`_manifestCache`, `_historyLoader`, `_noticeCenter`, `_fsm`; TS-private at runtime: `settingsTab`, `fsm`, `jobQueue`,
`maintenanceScheduler`, `logger`, `oauthFlow`.

### Current screenshots

`assets/`: Backup Browser, File Versions, Settings - Schedule / Retention / Notifications / Advanced / Dropbox (from
2026-04-28, stale; Dropbox shot shows a blurred email and old `tokens.json` wording). Referenced in `README.md`
(Browser, File Versions, Schedule — absolute raw URLs), `docs/configuration.md` (Schedule, Retention, Notifications,
Advanced), `docs/getting-started.md` (Schedule, Dropbox, and `assets/setup/dropbox-unverified-app-warning.png`, a
Dropbox web page that the pipeline cannot take).

### Environment

Archivist: vitest 4.1.12, TypeScript 6.0.3, `@types/node` 22; container Node 24. Test vault `test/Archivist/`
(git-ignored) has personal-test content, not a shareable demo vault.
