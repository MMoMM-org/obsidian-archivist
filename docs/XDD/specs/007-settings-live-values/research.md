# Research — 007 settings live values (#187)

Collected 2026-12-15 by three read-only research agents (technical, Dropbox integration, UX). Facts with `file:line` references as of `main` @ 117b000; no design decisions — those live in `requirements.md` / `solution.md`.

## Headline findings

1. **`StorageProbe` already measures Archivist's Dropbox usage but is never called.** `src/main.ts:604-611` constructs it and then `void storageProbe; // referenced to prevent unused-variable lint`. `getUsedBytes` is wired as `() => Promise.resolve(0)` (`main.ts:1440`), `dropboxUsedBytes: 0` (`:1417`).
2. **A pure retention estimator exists but is never imported in `src/`** (`src/services/retention/estimator.ts:26`, only its tests use it). Nothing produces the `RetentionProfile` it needs.
3. **The designated-device feature is stubbed end to end, not just `isDesignated`.** The toggle's `takeOwnership` / `releaseOwnership` are no-ops, the scheduler is wired `isDesignated: () => true`, and `DeviceCoordinator`'s real methods are never called. The real state (`device.json`) defaults to `designated: false`, so wiring only the getter would show the toggle OFF on every install while backups keep running.
4. **The stubs are known debt:** introduced in `9fcfa93` (T10.1 main.ts wiring, 2026-04-25) without a stated reason; spec 002 records them under "Known Technical Issues" and deliberately keeps parity (`docs/XDD/specs/002-declarative-settings/solution.md:813-819`).

## Settings context — interface and production state

Defined in `src/ui/settings/context.ts:44-66`; wired in `src/main.ts:1409-1455`.

| Member | Type | Production state |
|---|---|---|
| `getSettings` / `updateSettings` | sync / async | real |
| `deviceDesignated` | `boolean` (pre-fetched cache) | placeholder `true` (1415) |
| `dropboxAccountEmail` | `string\|null` (pre-fetched) | real (filled 1464-1465 from `tokenStore`) |
| `dropboxUsedBytes` | `number` (pre-fetched) | placeholder `0` (1417) |
| `device.isDesignated()` | `Promise<boolean>` | placeholder `Promise.resolve(true)` (1419) |
| `device.takeOwnership(label?)` / `releaseOwnership()` | `Promise<void>` | placeholder no-ops (1420-1421) |
| `dropbox.getAccountEmail` / `disconnect` | async | real |
| `dropbox.getUsedBytes()` | `Promise<number>` | placeholder `Promise.resolve(0)` (1440) |
| `getRetentionProfile()` | sync → `{vault_bytes, avg_edits_per_day}` (context.ts:28-37) | placeholder zeros (1449) |
| `estimateRetention(profile, settings)` | sync → `{snapshots, gb}` | placeholder `{0, 0}` (1450) |
| `oauth.*`, `manifestCache.clear`, `confirm` | async | real |

`context.ts:19` documents `getUsedBytes` as "Current bytes used under the plugin's app-scoped Dropbox folder."

### How async values reach the declarative tab (spec 002)

- `getSettingDefinitions()` is synchronous by contract — "no await, no I/O" (`SettingsTab.ts:132-143`). Re-render is a debounced `update()` (150 ms, `:49,98`); rows are keyed and survive `update()` (`DefinitionBuilderHost.ts:208-221`, `customRows.ts:11-17,88-93`).
- Async values are pre-fetched into mutable ctx fields; renderers read them sync (`context.ts:47-55`: "async device lookups would race with the render pass").
- `fetchAsyncFields` (`SettingsTab.ts:242-250`) runs `Promise.all` over `isDesignated()`, `getAccountEmail()`, `getUsedBytes()`; each `.catch` falls back to the cached ctx value. `applyFetched` (`:257-268`) schedules `update()` only on change. Single-flight with `inFlight` / `pendingForce` (`:203-224`). A designated write during a fetch is preserved (`designatedWrites`, `:169-171,228-232,259`).
- The fetch starts from the header row's render callback (`:103-110`), i.e. **on every render** → a real `getUsedBytes` needs its own cache/throttle. No TTL in the tab itself.
- `refresh()` (`:177-179`) forces fetch + `update()`; called after OAuth callback (`main.ts:265`), disconnect (`:1437-1438`), email backfill (`:1481-1490`).
- No loading or error state exists in `AsyncFields`; failures only log `settings_refresh_failed` (`:234`) and keep the old value.
- **Gotcha** (`docs/ai/memory/troubleshooting.md:12`): every async-sourced ctx field must be pre-populated at onload before constructing the tab, or the first fetch sees a diff and rebuilds the tab mid-typing (wiped the vault-prefix input once). `main.ts:1455-1466` does this for the email only.

### Consumers

- `ctx.dropboxUsedBytes` — only `src/ui/settings/sections/Retention.ts:26-35`, the section-level STORAGE banner:
  ```ts
  const warnThresholdBytes = (r.storage_warn_at_percent / 100) * r.storage_hard_limit_gb * GB;
  if (ctx.dropboxUsedBytes >= warnThresholdBytes && warnThresholdBytes > 0) { … S.STORAGE_LIMIT_WARN(pct) … }
  ```
  Recomputed every render, so changing cap / warn % re-evaluates live.
- `getRetentionProfile` / `estimateRetention` — called synchronously inside every definitions build (`Retention.ts:136-142`), i.e. after every settings edit (within the 150 ms debounce). Hard-coded string, not in `strings.ts`:
  ```ts
  host.field({ kind: 'static', text: `Estimate: ~${est.snapshots} snapshots kept, ~${est.gb} GB. Based on last 7-day edit rate.` });
  ```
- `ctx.deviceDesignated` — only the `ui.device_designated` toggle "This device backs up the vault" (`BackupSchedule.ts:60-70`, `S.SETTINGS_DESIGNATED_TOGGLE` `strings.ts:454`); `onChange` → `takeOwnership()` / `releaseOwnership()`.
- No usage row exists. `S.SETTINGS_STORAGE_ESTIMATE` (`strings.ts:494`, raw byte count, `Estimated storage in use: ${bytes} bytes`) is unused, yet `docs/settings-reference.md:86` tells users to "Watch *Estimated storage in use* in the settings tab".
- Nothing refreshes the settings tab after a backup (`main.ts:820-845`), although PRD 001 S3 says "Updated after each backup".

## Storage usage — data sources

### StorageProbe (`src/services/StorageProbe.ts`, 135 LOC, tested in `tests/services/storage-probe.test.ts`)

- `estimateUsage({force?})`: recursive `listFolder(vaultRoot(prefix))`, sums file `.size`, 15-minute in-memory cache. Returns `{total_bytes, limit_bytes, percent_used, banner: ok|warn|exceeded, measured_at}`; `limit_bytes === 0` → 0 %. `computeBanner` (`:128-135`) unused.
- Reads settings via `pluginStore.loadSettings()`, not the cached ref.
- `vaultRoot(prefix)` = this vault's folder only (`src/util/paths.ts:68-71`) — other vaults under `Apps/Archivist/` are not counted.
- Counts everything under the vault root: blobs (incl. orphans), manifests, index, HEAD. Large vaults → many list pages.
- Built against `dropboxProxy`, which throws until connected; behaviour when disconnected not verified.
- Uses only `files.metadata.read` (already documented in PRIVACY.md:30).

### Other sources

- `BlobInventory.listStoredBlobs` lists `content/` recursively (`BlobInventory.ts:63-85`) but drops `size` (`StoredBlob` = `{hash, path, server_modified}`, `:36-40`); rebuilt on every FULL, private hash-set cache.
- `GCService.ts:261` also lists `content/` recursively; no byte accounting.
- Offline only partly possible: no compression/encryption in `src/` (stored blob size = file size); manifest entries carry `{hash, size, mtime}` (`src/model/Manifest.ts:5-29`); `LocalIndex` too (`src/model/Index.ts:4-13,58`); `SnapshotIndexEntry` = `{id, type, parent_id, created_at, device_id, blob_hashes}` — **no sizes** (`src/model/SnapshotIndex.ts:7-20`). A local total would mean de-duplicating hashes across all cached manifests and would miss manifest/index/HEAD files and orphans.
- No per-snapshot or per-blob byte totals are persisted anywhere; the only byte sums today are StorageProbe and `ManifestCache.getDiskStats()` (local copies).

### Dropbox account usage (`users/get_space_usage`)

- Not used anywhere. SDK `usersGetSpaceUsage()` → `{used, allocation: individual|team}`, route scope `account_info.read` (`node_modules/dropbox/types/index.d.ts:4880-4890`).
- `account_info.read` **is already requested** (`src/config/dropbox.ts:22-23`, sent at `OAuthConnectFlow.ts:184`, pinned by `tests/config/dropbox-scopes.test.ts`, since commit 65a5989); justified today only by the account email (PRIVACY.md:32, `dropbox.ts:16`). No re-auth expected, but the app console must also have the scope enabled — not verifiable from the repo.
- Docs disagree on the registered scopes: `docs/ai/memory/tools.md:6` and `docs/XDD/specs/001-archivist-plugin/README.md:42` say three scopes (no `account_info.read`); PRIVACY.md:3 notes the 2026-12-04 correction; code requests four.
- Spec 001 `solution.md:164`: "MUST NOT call any endpoint that operates outside `Apps/Archivist/`" — an account-level call would need that rule clarified. CON-4 (`solution.md:42`) lists only the three `files.*` scopes.
- It measures the whole account, not Archivist — a different number from what the cap settings describe.

### Dropbox client facts

- Official `dropbox` SDK pinned `10.66.0` (package.json:34), built lazily `main.ts:305-321`, transport `src/infra/requestUrlFetch.ts` (Obsidian `requestUrl`).
- `src/infra/DropboxClient.ts` (875 LOC) is "the SOLE network boundary"; `DropboxLike` (`:56-65`) exposes only `files*` + `auth`; services reach it via `LazyDropboxProxy` (`main.ts:87+`) — a new method needs forwarding there too. Exception: `OAuthConnectFlow.fetchAccountEmail` (`:282-305`) calls `/2/users/get_current_account` via raw `requestUrl`.
- Auth refresh (`:595-745`): proactive within 60 s, one retry on 401, shared in-flight refresh. Errors (`classifyError` ~`:300-360`): 429 → `RateLimitError` with retry-after; 507 → `QuotaExceededError` (no retry); 5xx/network retryable; `retry.ts` default 5 attempts. Token bucket 5 req/s burst 8; shared reactive back-off after any 429.
- `JobQueue` (`src/services/JobQueue.ts:27-33`) serialises only vault-wide jobs (backup, retention, gc, repair) — not individual calls.

## Retention estimate — data sources

- **Heuristic estimator** `src/services/retention/estimator.ts:26` `estimateRetention(profile, settings)`: pure projection (its comment, `:7-10`, says it is not the planner). Uses `recent_hours`, `never_prune_window_days`, `daily_days`, `monthly_years`, `schedule.full_cadence`; **ignores `always_keep_n`**; `gb` rounded to 2 decimals. Tested for monotonicity and purity (`tests/services/retention/estimator.test.ts`).
- `RetentionProfile` inputs nobody produces today:
  - `vault_bytes`: could be summed from `LocalIndex.files[*].size` (loaded async via `pluginStore.loadIndex()`, used at `main.ts:596,669,1361`).
  - `avg_edits_per_day`: nothing tracks it; candidates — snapshot `created_at` over the last 7 days, or EventQueue (only pending, uncommitted events).
- **Real planner (pure, sync):** `evaluateTiers(snapshots, retentionSettings, now): Set<string>` (`src/services/retention/evaluator.ts:148-164`) = union of always-keep-N, never-prune, recent, daily, monthly; `classifyTiers` (`:181-197`); `augmentWithAncestors(tierKept, snapshots, logger)` (`chainIntegrity.ts`). Combined in the private `RetentionService.computeKeepSet` (~`:290`); `RetentionService.dryRun(now)` (~`:212`) returns `{state, total_snapshots, would_prune[], would_keep[]}` (downloads the snapshot index). The "Preview retention (dry run)" command (`src/ui/Commands.ts:265-310`) toasts counts only, no bytes.
- Snapshot index available via `snapshotIndexStore.read()` (Dropbox download) or `manifestCache.ensureIndexLoaded()` (session-cached, `src/services/ManifestCache.ts:130`). `blob_hashes` = full set for FULL, delta for INC.
- Bytes for "kept": unique blob bytes over the keep-set's `blob_hashes` need a size source (content/ listing sizes or manifest `files[].size`); summing FULL manifest sizes overcounts (dedup). Neither available synchronously today.
- Spec 001 phase-7 mockups (`plan/phase-7-mockups.md:151-152,227,268`) show "Estimate: ~487 snapshots kept, ~12.4 GB / Based on last 7-day edit rate." as a "live-updating estimate row" and name a never-created string `SETTINGS_RETENTION_ESTIMATE(snapshots, gb)`.
- Retention fields: `always_keep_n`, `recent_hours`, `never_prune_window_days`, `daily_days`, `monthly_years`, `storage_hard_limit_gb` (default 200), `storage_warn_at_percent` (default 80) (`src/model/Settings.ts:20-34,151-152`); no weekly tier (3-tier MVP).

## Designated device

- Single-owner backup coordination (PRD 001 F5). Real state: `device.json` in the plugin data dir, not synced (`src/infra/PluginStore.ts:9-15,51-78,222-266`), `DeviceBlock {device_id, designated, device_label}`, **default `designated: false`** (`EMPTY_DEVICE_BLOCK`, `:63-67`); legacy `data.json.device` migrated on first load.
- `DeviceCoordinator` (`src/services/DeviceCoordinator.ts:58`, instance `main.ts:381`): `isActiveOwner()` (`:94-97`), `takeOwnership(label?)` (`:99-108`), `releaseOwnership()` (`:110-114`), `verifyNoConflict()` (`:116`). The first three are never called in `src/`.
- Scheduler wired `isDesignated: () => true` (`main.ts:762`, "DeviceCoordinator gates actual upload via verifyNoConflict"); FSM consults it at `SchedulerFSM.ts:250` (PASSIVE skip), `:297` (manual trigger → `'not_designated'`, surfaced at `Commands.ts:69-70` `S.BACKUP_NOW_NOT_DESIGNATED`), `:376` (tick). `SchedulerFSM.setDesignated(bool)` (`:262`) never called.
- Unused strings: `DEVICE_NOT_DESIGNATED_TITLE/BODY`, `DEVICE_TAKEOVER_CONFIRM_*` (`strings.ts:421-430`), `S.SETTINGS_SECTION_DEVICE`. `DEVICE_CONFLICT` is an error banner (`SettingsTab.ts:66-71`).
- Spec 001 `solution.md:1530`: "WHILE this device's designated flag is false, THE SYSTEM SHALL NOT upload" (scheduler check `:919`).
- Wiring the toggle for real means wiring `takeOwnership`/`releaseOwnership`, FSM `isDesignated`/`setDesignated`, and a default/migration for existing installs (all currently `designated: false` on disk while backing up).

## Storage warning — surfaces and promises

- Shown only as the Retention section banner (above). No Notice, no `NoticeCenter` code (`BannerCode` union `NoticeCenter.ts:50-59` has `QUOTA_EXCEEDED` for HTTP 507 but no STORAGE; header comment `:11-12` mentions "StorageLimit"), nothing in the ribbon tooltip (`StatusTooltip.ts`).
- Hard-limit pause (PRD 001 F2 AC-6) not implemented; `STORAGE_LIMIT_HIT_TITLE/BODY`, `STORAGE_LIMIT_CONTINUE_ANYWAY` (`strings.ts:434-437`) unused.
- Docs: `docs/configuration.md:50-51` (cap "informational ceiling shown in the settings tab"; warn "Surface a warning when used storage reaches this percentage"); `docs/settings-reference.md:85-87` ("Watch *Estimated storage in use*"), `:121-126` (both "informational only … drive the settings-tab storage indicator but do not enforce uploads"). Neither doc describes the estimate row.
- Spec 001: PRD F2 AC-5 (`requirements.md:130-131`) — usage *for Archivist* over the warn threshold, detected after a backup → persistent warning in Settings **and the ribbon tooltip**; AC-6 (`:131-132`) — pause at 100 % with "continue anyway"; S3 (`:193`) — Settings shows current usage for the Archivist folder and a computed retention estimate, updated after each backup; SDD EARS `solution.md:1516`. Plan: `phase-6.md:95-101` (T6.5 StorageProbe → SettingsTab in phase 10, RibbonIcon in phase 7), `phase-7.md:146-158` (T7.8).
- Spec 002: `requirements.md:128` (warning in Retention at threshold), `:135` (background-fetched designation and usage; on failure last value stays), `:116` / `solution.md:775` (estimate row `searchable: false`), `solution.md:784` (EARS STORAGE banner), `:793` (ownership reject writes nothing).

## UX states today

- Disconnected: only the Dropbox section branches (`Dropbox.ts:28-33`, "Not connected." `S.OAUTH_NOT_CONNECTED` `strings.ts:154`; "Connected as …" `:156`; label `'Account'` is a literal). Retention does not branch; `getUsedBytes` is called regardless of connection.
- Offline / error: log only, no row text. No snapshots yet: no handling in settings (only command strings `RETENTION_DRY_RUN_NO_SNAPSHOTS` / `RETENTION_RUN_NO_SNAPSHOTS`, `strings.ts:61,72`). Loading: no loading text in settings; existing loading strings elsewhere use sentence case + "…" (`strings.ts:155,340,343`). No "—" placeholder anywhere in settings.
- Accessibility: settings tab has no `aria-live` / `role=status`; static rows are a plain `<p class="archivist-static-text">` (`customRows.ts:91`). Patterns elsewhere: `BackupBrowserView.ts:756-759` (banner region `role=status aria-live=polite`, "announces newly added persistent banners (chain recovery, storage warnings)"), `:1214`, `FileVersionsView.ts:186,403,421`, `historyProgress.ts:5`; `RibbonIcon.ts:9` — colour never the only signal.

## Tests

- Every settings test hand-builds a `SettingsContext` mirroring the production stubs: `tests/ui/settings-tab.test.ts:80-116`, `settings-tab.integration.test.ts:154-185` (real PluginStore, `opts.usedBytes`, fixed estimate `{123, 4.5}`), `settings-retention.test.ts:29-60` (`estimateCalls`, `opts.dropboxUsedBytes`, `opts.estimateResult`), plus backup-schedule, dropbox, fresh-onchange, search-aliases, notifications-advanced, definition-builder.
- Async refresh tests: `settings-tab.test.ts` `stubFetch` (`:640-661`), refresh/concurrency/failure `:709-1110` (e.g. `:943-985` rejected `getUsedBytes` keeps cache; `:1085-1104` designated-toggle race). Banner tests: `settings-retention.test.ts:147-185`, `settings-tab.test.ts:293-330`.
- Dropbox fake SDK `tests/fixtures/dropbox-sdk-mock.ts` mocks only `files*` + `auth` (`:56-63,108-115`); higher-level fakes in `tests/integration/_harness.ts`, `tests/fixtures/fake-data-adapter.ts`. Live test `tests/live/smoke.test.ts` (separate config, secrets, `live-dropbox.yml`).
- FSM `isDesignated` fakes: `scheduler-fsm.test.ts:109`, `commands.test.ts:44`, `ribbon-icon.test.ts:100`, `_harness.ts:584`, `lifecycle/phase-7-integration.test.ts:90`, `perf/idle-tick.test.ts:56`.
- **Nothing tests the settings-context wiring in `main.ts`.**

## Constraints

- `src/main.ts` 1729 lines; settings wiring (step 15) at `:1405-1491`. Neighbours: SettingsTab.ts 296, Retention.ts 150, StorageProbe.ts 135, PluginStore.ts 319. (#181 targets BackupService.ts and SchedulerFSM.ts, not main.ts.) Possible seam: a settings-context factory or a small "settings live values" service holding the caches.
- Constitution (quoted in spec 003 CON-3): files ~300–500 LOC with a "why" comment; no long synchronous work on the main thread; logs metadata only.
- Spec 005 CON-4: no new synchronous O(vault) work (set ops ≤ ~50k hashes fine). Spec 004 CON-2: no per-link manifest downloads.
- Sync contract: profile/estimate must be pre-computed into a cache (async fetch in `refreshAsyncFields`, a new ctx field, or a cache main updates after backup/retention).

## Interaction with spec 006 (docs screenshots, `origin/spec/73-docs-screenshots`)

- `research.md:140-146` documents the zeros; `requirements.md:296` puts fixing them out of scope ("images show them until then").
- DS-3.4 (`requirements.md:197-198`): connected account `demo@example.com`. DS-3.6 (`:201-203`): no notice or advisory banner may be present in a shot — so the screenshot stand-in must return plausible usage **below** the warn threshold. DS-3.1: demo history ≥ 8 snapshots over ≥ 60 days; DS-3.5: no network.

## Smaller issues found on the way

- Estimate text and the `'Account'` label are literals, not in `strings.ts`; usage string has no human-readable byte formatting.
- Unused: `S.SETTINGS_SECTION_DEVICE`, storage-limit-hit strings, `StorageProbe.computeBanner`.
- `docs/ai/memory/tools.md:6` and spec 001 README:42 list three Dropbox scopes; code and PRIVACY.md have four.
