---
title: "Settings show real storage use and a real retention estimate"
status: complete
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

CON-1 **Obsidian plugin, TypeScript, desktop.** No long synchronous work on the main thread; `getSettingDefinitions()` is synchronous by contract ("no await, no I/O", `SettingsTab.ts:132`), so every value a section renders must already sit in memory.
CON-2 **MiYo constitution / repo rules.** Local-first, no new network host or Dropbox scope, no telemetry; logs carry metadata only (counts, bytes, durations, codes — no paths, no hashes); files stay below ~300–500 LOC with a "why" header comment; filesystem/network paths need tests for the happy path and one failure case.
CON-3 **Dropbox surface unchanged.** Only `files/list_folder` (+ `/continue`), already used and documented under `files.metadata.read` (PRIVACY.md:30). Calls go through `DropboxClient` (retry, auth refresh, shared rate limiting); no raw `requestUrl`.
CON-4 **Stored shapes unchanged.** No settings schema bump, no new persisted file; all new state is in memory and rebuilt per session.
CON-5 **Declarative settings tab (spec 002).** Row keys must stay stable across background updates (inputs keyed by setting key, static rows by position `static:<group>:<n>`, banners by `banner:<code>`), so a late value never resets an input (`docs/ai/memory/troubleshooting.md:12`).

## Implementation Context

**IMPORTANT**: You MUST read and analyze ALL listed context sources to understand constraints, patterns, and existing architecture.

### Required Context Sources

#### Documentation Context
```yaml
- doc: docs/XDD/specs/007-settings-live-values/requirements.md
  relevance: CRITICAL
  why: "The 29 acceptance criteria this design traces to"

- doc: docs/XDD/specs/007-settings-live-values/research.md
  relevance: CRITICAL
  why: "Code facts with file:line references: stubs, StorageProbe, estimator, tests"

- doc: docs/XDD/specs/002-declarative-settings/solution.md
  relevance: HIGH
  why: "Declarative tab contract, row keys, async-field pattern; 'Known Technical Issues' lists these stubs (813-819)"

- doc: docs/XDD/specs/001-archivist-plugin/requirements.md
  relevance: MEDIUM
  why: "Original intent: F2 AC-5, S3 (usage for the Archivist folder, estimate)"

- doc: docs/ai/memory/troubleshooting.md
  relevance: HIGH
  why: "Pre-populate async ctx fields before the tab is built (line 12)"

- doc: PRIVACY.md
  relevance: MEDIUM
  why: "Documented network surface; must stay unchanged"
```

#### Code Context
```yaml
- file: src/services/StorageProbe.ts
  relevance: CRITICAL
  why: "Becomes the stateless measurement; today has a TTL cache and banner logic nobody calls"

- file: src/services/retention/estimator.ts
  relevance: CRITICAL
  why: "Pure estimator; storage model rewritten (ADR-2), count floor added"

- file: src/ui/settings/context.ts
  relevance: CRITICAL
  why: "SettingsContext interface; usage/profile members replaced (ADR-4)"

- file: src/ui/SettingsTab.ts
  relevance: HIGH
  why: "fetchAsyncFields / applyFetched (242-268), single-flight refresh, header-triggered fetch (103-110)"

- file: src/ui/settings/sections/Retention.ts
  relevance: HIGH
  why: "Storage banner (26-36) and estimate row (136-142)"

- file: src/main.ts
  relevance: HIGH
  why: "StorageProbe construction (604-611), settings context (1408-1455), pre-population (1458-1466), backup success (820-845), OAuth callback refresh (~265), disconnect (1430-1438)"

- file: src/infra/DropboxClient.ts
  relevance: MEDIUM
  why: "listFolderMeasured (507-531) returns entries + request count; ListFolderEntry (138-145)"

- file: src/util/paths.ts
  relevance: MEDIUM
  why: "vaultRoot, snapshotsDir, contentPath, SNAPSHOT_ID_RE"

- file: src/util/time.ts
  relevance: MEDIUM
  why: "epochMsFromSnapshotId (17) — snapshot time from its id"

- file: src/ui/FileHistoryModal.ts
  relevance: LOW
  why: "formatBytes (184) moves to src/util/format.ts and gains a GB tier"

- file: src/model/Index.ts
  relevance: MEDIUM
  why: "LocalIndex.files → vault size and file count"
```

#### External APIs (if applicable)
```yaml
- service: Dropbox API v2 — files/list_folder (recursive) + files/list_folder/continue
  doc: https://www.dropbox.com/developers/documentation/http/documentation#files-list_folder
  relevance: HIGH
  why: "Entries carry size and server_modified for files; paginated, already wrapped by DropboxClient.listFolderMeasured"
```

### Implementation Boundaries

- **Must Preserve**: the storage banner condition and text (`S.STORAGE_LIMIT_WARN`, spec 002 EARS `solution.md:784`); the designated-device fields and their fetch (#203 owns them); single-flight refresh and the designated-write race guard in `SettingsTab`; backups, retention and GC behaviour; settings schema 1.3; the Dropbox scope list and PRIVACY.md network surface.
- **Can Modify**: `StorageProbe` (drop its cache, banner and settings read); `estimator.ts` storage model; the `SettingsContext` members for usage and profile; Retention section rows; `formatBytes` location; settings tests and their context fakes.
- **Must Not Touch**: `DeviceCoordinator`, `SchedulerFSM` designation, `JobQueue`, `BackupService`, retention evaluator/planner, `OAuthConnectFlow` internals.

### External Interfaces

#### System Context Diagram

```mermaid
graph TB
    Owner[Vault owner] -->|opens Settings, edits retention| Plugin[Archivist plugin]
    Maint[Maintainer] -->|reads diagnostic log| Plugin
    Plugin -->|files/list_folder recursive on the vault folder| Dropbox[Dropbox API]
    Plugin -->|reads index.json| LocalStore[(Plugin data dir: LocalIndex)]
```

#### Interface Specifications

```yaml
inbound:
  - name: "Settings tab"
    type: Obsidian PluginSettingTab (declarative, spec 002)
    format: SettingDefinition list rebuilt on update()
    authentication: n/a (local UI)
    data_flow: "Owner opens settings / edits retention → reads LiveValues from memory"

outbound:
  - name: "Dropbox list_folder"
    type: HTTPS via DropboxClient (official SDK over Obsidian requestUrl)
    format: JSON
    authentication: OAuth2 bearer (existing TokenStore + refresh)
    data_flow: "Recursive listing of Apps/Archivist/<vault>/ → sizes, server_modified, names"
    criticality: MEDIUM

data:
  - name: "LocalIndex (index.json in the plugin data dir)"
    type: JSON file via PluginStore.loadIndex()
    connection: Obsidian adapter
    data_flow: "files[path].size → vault bytes and file count"
```

### Cross-Component Boundaries (if applicable)

- **API Contracts**: none public. `SettingsContext` is internal; spec 006 (docs screenshots, branch `spec/73-docs-screenshots`) fakes it — whichever spec merges second adapts its fake to the new members (see Risks).
- **Team Ownership**: single maintainer.
- **Shared Resources**: the Dropbox request budget (token bucket + shared 429 back-off in `DropboxClient`), shared with backups.
- **Breaking Change Policy**: n/a (no stored-shape change).

### Project Commands

```bash
# Core Commands (package.json)
Install: npm ci
Dev:     npm run dev
Test:    npm test                 # vitest unit + integration
Lint:    npm run lint             # eslint (obsidianmd) + stylelint
Build:   npm run build            # tsc --noEmit + esbuild production bundle
Typecheck: npx tsc --noEmit -p .
Live:    live Dropbox smoke via vitest.live.config.ts (CI, label live-test)
```

## Solution Strategy

- **Architecture Pattern:** Layered, as the rest of the plugin: a stateless measurement (`StorageProbe`, infra-facing service) → pure derivation (`historyProfile`, `estimator`) → a small stateful service holding the session's live values (`SettingsLiveValues`) → the declarative settings tab reading a synchronous snapshot. `main.ts` only wires and forwards lifecycle events.
- **Integration Approach:** One recursive `list_folder` of the vault folder feeds both the usage figure and the estimate's history inputs (ADR-1). The vault size comes from the local index. Results are cached in memory with a 15-minute window, invalidated by backup success, connect and disconnect (ADR-5). The settings context exposes a tri-state usage reading and a nullable profile (ADR-4); the tab's existing async-field pattern carries them.
- **Justification:** Everything needed already exists (measurement, listing with request counts, pure estimator, async-field pattern); the gap is wiring and a correct storage model. A single listing keeps the network cost at what usage alone costs and avoids a ~3 MB snapshot-index download.
- **Key Decisions:** ADR-1 one listing for usage and history; ADR-2 storage model for content-addressed storage; ADR-3 `SettingsLiveValues` owns state, `StorageProbe` is stateless; ADR-4 tri-state usage in the context; ADR-5 refresh triggers outside the job queue; ADR-6 always-present rows and shared byte formatting.

## Building Block View

### Components

```mermaid
graph LR
    Tab[ArchivistSettingTab] -->|liveValues / live.fetch| Ctx[SettingsContext]
    Ret[Retention section] -->|reads ctx.liveValues, calls estimateRetention| Ctx
    Ctx --> Live[SettingsLiveValues]
    Live -->|measure| Probe[StorageProbe]
    Live -->|summary + vault stats| Hist[historyProfile]
    Probe -->|listFolderMeasured| DBX[DropboxClient]
    Live -->|loadIndex| Store[PluginStore]
    Ret -->|profile, settings| Est[estimator]
    Main[main.ts wiring] -->|invalidate on backup / connect / disconnect| Live
```

**Responsibility matrix (each PRD capability → exactly one owner):**

| Capability | Owner |
|---|---|
| List the vault folder, sum sizes, count requests/files, extract snapshot + blob facts | `StorageProbe` |
| Turn a listing summary + vault stats into a `RetentionProfile` (or none) | `historyProfile` |
| Project snapshots and bytes from profile + settings | `estimator` |
| Usage state machine, 15-min reuse, single flight, discard stale results, measurement logs | `SettingsLiveValues` |
| Percent-of-cap arithmetic used by banner and log | `StorageProbe` (pure export `percentOfCap`) |
| Carry live values into the tab, change detection, re-render | `ArchivistSettingTab` |
| Render usage row, banner, estimate row | Retention section |
| Lifecycle triggers (backup success, connect, disconnect), pre-population | `main.ts` |
| Human-readable bytes and age | `src/util/format.ts` |
| User docs | `docs/settings-reference.md`, `docs/configuration.md` |

### Directory Map

**Component**: plugin (`src/`)
```
.
├── src/
│   ├── services/
│   │   ├── StorageProbe.ts            # MODIFY: stateless measure() → StorageListingSummary; drop cache, banner, settings read; export percentOfCap
│   │   ├── SettingsLiveValues.ts      # NEW: usage state, 15-min reuse, single flight, generation discard, logs
│   │   └── retention/
│   │       ├── historyProfile.ts      # NEW: pure — summary + vault stats + now → RetentionProfile | null
│   │       └── estimator.ts           # MODIFY: content-addressed storage model, always_keep_n floor
│   ├── ui/
│   │   ├── SettingsTab.ts             # MODIFY: fetch/apply LiveValues instead of used bytes
│   │   ├── strings.ts                 # MODIFY: usage + estimate strings; drop unused SETTINGS_STORAGE_ESTIMATE
│   │   ├── FileHistoryModal.ts        # MODIFY: import formatBytes from util
│   │   └── settings/
│   │       ├── context.ts             # MODIFY: UsageReading, LiveValues, RetentionProfile fields
│   │       └── sections/Retention.ts  # MODIFY: usage row, banner on measured usage, estimate row from strings
│   ├── util/
│   │   └── format.ts                  # NEW: formatBytes (+ GB tier), formatAge
│   └── main.ts                        # MODIFY: wire SettingsLiveValues, triggers, pre-population; remove `void storageProbe`
├── tests/
│   ├── services/storage-probe.test.ts             # MODIFY: measure() summary
│   ├── services/settings-live-values.test.ts      # NEW
│   ├── services/retention/history-profile.test.ts # NEW
│   ├── services/retention/estimator.test.ts       # MODIFY: new model, floor, monotonicity
│   ├── util/format.test.ts                        # NEW (formatBytes tests move here)
│   └── ui/settings-*.test.ts                      # MODIFY: context fakes, usage/estimate rows
└── docs/
    ├── settings-reference.md          # MODIFY: usage row, estimate row, limits informational
    └── configuration.md               # MODIFY: storage setting descriptions
```

### Interface Specifications

#### Interface Documentation References

```yaml
interfaces:
  - name: "SettingsContext"
    doc: src/ui/settings/context.ts
    relevance: CRITICAL
    sections: [DropboxSurface, RetentionProfile, SettingsContext]
    why: "Members for usage and profile change (ADR-4)"

  - name: "DropboxClient.listFolderMeasured"
    doc: src/infra/DropboxClient.ts:507-531
    relevance: HIGH
    sections: [MeasuredListing, ListFolderEntry]
    why: "The only network call; request count comes for free"
```

#### Data Storage Changes

None. All new state is in memory for the session (CON-4).

#### Internal API Changes

No HTTP endpoints. TypeScript surfaces:

```yaml
StorageProbe (MODIFIED):
  constructor(deps: { dropbox: Pick<DropboxClient, 'listFolderMeasured'>, vaultPrefix: string, now?: () => Date })
  measure(): Promise<StorageListingSummary>      # throws on Dropbox failure (callers classify)
  percentOfCap(bytes: number, retention: RetentionSettings): number | null   # pure export; null when cap or warn % is 0
  REMOVED: estimateUsage(), cache, StorageUsageReport.banner/limit_bytes, pluginStore dependency, computeBanner

SettingsLiveValues (NEW):
  constructor(deps: {
    probe: Pick<StorageProbe, 'measure'>,
    loadVaultStats: () => Promise<VaultStats>,     # from PluginStore.loadIndex()
    getRetention: () => RetentionSettings,         # for percent_of_cap in the log
    connected: boolean,                            # initial state from tokens at onload
    logger: Logger, now?: () => number, ttlMs?: number   # ttlMs default 15 min
  })
  current(): LiveValues                            # sync, no I/O
  refresh(trigger: 'settings_opened' | 'after_backup'): Promise<LiveValues>   # never rejects
  invalidate(reason: 'backup_succeeded' | 'connected' | 'disconnected'): void

SettingsContext (MODIFIED):
  - dropboxUsedBytes: number                      # REMOVED
  - dropbox.getUsedBytes(): Promise<number>       # REMOVED
  - getRetentionProfile(): RetentionProfile       # REMOVED
  + liveValues: LiveValues                        # pre-fetched snapshot, read by renderers
  + live: { fetch(): Promise<LiveValues> }        # called by the tab's async-field fetch
  ~ estimateRetention(profile: RetentionProfile, settings: PluginSettings): RetentionEstimate   # profile now the new shape
```

#### Application Data Models

```pseudocode
ENTITY: StorageListingSummary (NEW, StorageProbe.ts)
  FIELDS:
    total_bytes: number          # Σ size of all file entries under the vault folder
    file_count: number
    requests: number             # list pages of the successful attempt
    duration_ms: number
    measured_at: number          # epoch ms
    snapshots: Array<{ id: string, type: 'full'|'inc', created_ms: number, manifest_bytes: number, committed_ms: number }>
                                 # entries under snapshots/ whose name matches SNAPSHOT_ID_RE + '.json';
                                 # created_ms = epochMsFromSnapshotId(id); committed_ms = server_modified
    blob_uploads: Array<{ bytes: number, uploaded_ms: number }>
                                 # entries under content/; uploaded_ms = server_modified

ENTITY: VaultStats (NEW, historyProfile.ts)
  FIELDS: vault_bytes: number, file_count: number      # Σ / count of LocalIndex.files

ENTITY: RetentionProfile (CHANGED, context.ts)
  FIELDS:
    vault_bytes: number
    ~ snapshots_per_day: number          # replaces avg_edits_per_day (CHANGED meaning: measured backups, not edits)
    + churn_bytes_per_day: number        # new content uploaded per day in the window
    + full_manifest_bytes: number        # mean size of FULL manifests on Dropbox
    + inc_manifest_bytes: number         # mean size of INC manifests (fallback 4 KiB when none)
    + history_days: number               # window length actually used, 1..7

ENTITY: UsageReading (NEW, context.ts)
  VARIANTS:
    { state: 'disconnected' }
    { state: 'unmeasured' }
    { state: 'measured', bytes: number, measured_at: number, stale: boolean }   # stale = backup since, or older than TTL

ENTITY: LiveValues (NEW, context.ts)
  FIELDS: usage: UsageReading, profile: RetentionProfile | null
```

#### Integration Points

```yaml
- from: main.ts
  to: SettingsLiveValues
    - protocol: in-process calls
    - endpoints: [invalidate('backup_succeeded') after a committed backup, invalidate('connected') in the OAuth callback, invalidate('disconnected') in ctx.dropbox.disconnect]
    - data_flow: "Lifecycle events; then settingsTab.refresh() if open"

- from: ArchivistSettingTab
  to: SettingsLiveValues (via ctx.live.fetch)
    - protocol: in-process async
    - data_flow: "Header render → fetch → refresh('settings_opened') (TTL-gated) → LiveValues"

Dropbox:
  - doc: research.md → "Dropbox client facts"
  - sections: [files/list_folder, files/list_folder/continue]
  - integration: "DropboxClient.listFolderMeasured(vaultRoot(prefix), {recursive:true})"
  - critical_data: [path name, size, server_modified, tag]
```

### Implementation Examples

#### Example: History profile and the estimate (traced walkthrough)

**Why this example**: the profile and the storage model are the only non-trivial logic; the constants are calibration points for the quality KPI.

```typescript
// historyProfile — pure. Window: the last ≤ 7 days, never before the first commit.
const DAY = 86_400_000;
export function historyProfile(s: StorageListingSummary, v: VaultStats, now: number): RetentionProfile | null {
  if (s.snapshots.length === 0) return null;
  const firstCommit = Math.min(...s.snapshots.map((x) => x.committed_ms));
  const windowStart = Math.max(now - 7 * DAY, firstCommit);   // excludes the initial upload
  const historyDays = (now - windowStart) / DAY;
  if (historyDays < 1) return null;                            // PRD F3: "not enough backup history"
  const inWindow = (t: number) => t > windowStart && t <= now;
  const fulls = s.snapshots.filter((x) => x.type === 'full');
  const incs = s.snapshots.filter((x) => x.type === 'inc');
  return {
    vault_bytes: v.vault_bytes,
    snapshots_per_day: s.snapshots.filter((x) => inWindow(x.created_ms)).length / historyDays,
    churn_bytes_per_day: sum(s.blob_uploads.filter((b) => inWindow(b.uploaded_ms)).map((b) => b.bytes)) / historyDays,
    full_manifest_bytes: mean(fulls.map((x) => x.manifest_bytes)) ?? 0,
    inc_manifest_bytes: mean(incs.map((x) => x.manifest_bytes)) ?? 4 * 1024,
    history_days: Math.min(7, historyDays),
  };
}

// estimator — storage model (ADR-2). Count model unchanged except the floor.
const MONTHLY_PIN_DAYS = 1; // days of churn a kept monthly snapshot pins (calibration constant)
const snapshots = Math.max(r.always_keep_n, recent + neverPrune + daily + monthly + fullCount);
const retainedChangeDays = r.never_prune_window_days + r.daily_days + 12 * r.monthly_years * MONTHLY_PIN_DAYS;
const bytes =
  p.vault_bytes                                   // current content, stored once (content-addressed)
  + p.churn_bytes_per_day * retainedChangeDays    // older versions kept alive by retained snapshots
  + fullCount * p.full_manifest_bytes             // FULL manifests list every file
  + (snapshots - fullCount) * p.inc_manifest_bytes;
```

**Traced walkthrough** (default settings: `always_keep_n 3`, `recent_hours 24`, `never_prune_window_days 14`, `daily_days 30`, `monthly_years 3`, `full_cadence weekly`):

| Input | Value |
|---|---|
| Listing | 140 snapshots created in the last 7 days; first commit 90 days ago; content uploaded in the window 70 MiB; FULL manifests avg 2 MiB; INC manifests avg 4 KiB |
| LocalIndex | vault 2 048 MiB |
| `historyProfile` | window = 7 days; `snapshots_per_day` = 20; `churn_bytes_per_day` = 10 MiB; `history_days` = 7 |
| Count | events/h = min(2, 20/24) = 0.833 → recent 20, never-prune round(14·24·0.833) = 280, daily 30, monthly 36, fulls ceil((3 + 44/365)·52) = 163 → 529 (≥ 3) |
| Bytes | 2 048 + 10·(14 + 30 + 36) = 800 + 163·2 = 326 + 366·0.004 ≈ 1.4 → ≈ 3 175 MiB → shown "about 3.1 GB" |

Variants:
- **New vault, first backup 20 h ago** → `historyDays` = 20/24 < 1 → profile `null` → "Not enough backup history yet for an estimate."
- **First commit 3 days ago** → window = 3 days (not 7): the initial upload (before `firstCommit`) is excluded, `history_days` = 3.
- **No INC yet** → `inc_manifest_bytes` = 4 KiB fallback.
- **`daily_days` 30 → 60** → `retainedChangeDays` +30 and daily count +30 → bytes and count rise (monotonic, PRD F3).
- **`always_keep_n` 600 with the profile above** → count 600 (floor), bytes use 600 − 163 INC manifests.

#### Example: Usage state transitions (SettingsLiveValues)

**Why this example**: the TTL, single flight and generation discard are where the PRD's freshness rules live.

```typescript
refresh(trigger) {
  if (this.usage.state === 'disconnected') return Promise.resolve(this.current());
  if (this.usage.state === 'measured' && !this.isStale()) return Promise.resolve(this.current());
  return (this.inFlight ??= this.measure(trigger).finally(() => { this.inFlight = null; }));
}
private async measure(trigger) {
  const gen = this.generation;
  try {
    const summary = await this.deps.probe.measure();
    const stats = await this.deps.loadVaultStats();
    if (gen !== this.generation) return this.current();          // disconnected / reconnected meanwhile
    this.usage = { state: 'measured', bytes: summary.total_bytes, measured_at: summary.measured_at, stale: false };
    this.profile = historyProfile(summary, stats, this.now());
    this.log('storage_measured', trigger, summary);               // + retention_profile_computed
  } catch (err) {
    if (gen === this.generation) this.logFailure(trigger, err);   // last good value stays (PRD F1)
  }
  return this.current();
}
invalidate(reason) {
  this.generation++;
  if (reason === 'disconnected') { this.usage = { state: 'disconnected' }; this.profile = null; }
  else if (reason === 'connected') { this.usage = { state: 'unmeasured' }; this.profile = null; }
  else this.forceStale = true;                                   // backup_succeeded: keep value, measure on next refresh
}
```

`isStale()` = `forceStale || now − measured_at ≥ ttlMs`. A `backup_succeeded` invalidation bumps the generation too, so a measurement that started before the backup committed is not taken as the post-backup value; `forceStale` is cleared by the next successful measurement.

#### Test Examples as Interface Documentation

```typescript
describe('SettingsLiveValues', () => {
  it('reuses a measurement for 15 minutes and re-measures after a backup', async () => {
    const live = makeLive({ connected: true });          // fake probe counts measure() calls
    await live.refresh('settings_opened');
    await live.refresh('settings_opened');
    expect(probe.calls).toBe(1);
    live.invalidate('backup_succeeded');
    await live.refresh('after_backup');
    expect(probe.calls).toBe(2);
  });

  it('keeps the last good value when a measurement fails', async () => {
    await live.refresh('settings_opened');               // 4.2 GB
    probe.failNext(new RateLimitError(...));
    clock.advance(16 * MINUTE);
    const v = await live.refresh('settings_opened');
    expect(v.usage).toMatchObject({ state: 'measured', bytes: 4.2 * GiB });
  });

  it('discards a measurement that finishes after a disconnect', async () => {
    const pending = live.refresh('settings_opened');     // probe resolves later
    live.invalidate('disconnected');
    probe.resolve(summaryOf(4.2 * GiB));
    expect((await pending).usage).toEqual({ state: 'disconnected' });
  });
});
```

## Runtime View

### Primary Flow

#### Primary Flow: Owner opens settings and edits retention
1. Owner opens Settings → Archivist; the tab builds rows synchronously from `ctx.liveValues` (pre-populated at onload: `unmeasured` or `disconnected`).
2. The header render starts the tab's async-field fetch; `ctx.live.fetch()` → `SettingsLiveValues.refresh('settings_opened')`.
3. If a fresh value exists, it returns at once; otherwise `StorageProbe.measure()` lists the vault folder (background, shared request budget) and `historyProfile` derives the profile.
4. The tab writes the new `LiveValues` into `ctx.liveValues`; a change schedules the debounced `update()`. Static rows keep their positional keys, so inputs are untouched.
5. Owner edits a retention field → `update()` → Retention section recomputes banner (from the measured bytes) and estimate (from the cached profile) synchronously.

```mermaid
sequenceDiagram
    actor Owner
    participant Tab as ArchivistSettingTab
    participant Live as SettingsLiveValues
    participant Probe as StorageProbe
    participant DBX as DropboxClient
    Owner->>Tab: open settings
    Tab->>Tab: build rows from ctx.liveValues (sync)
    Tab->>Live: live.fetch() → refresh('settings_opened')
    alt fresh value
        Live-->>Tab: LiveValues (no I/O)
    else stale / unmeasured
        Live->>Probe: measure()
        Probe->>DBX: listFolderMeasured(vault, recursive)
        DBX-->>Probe: entries, requests
        Probe-->>Live: StorageListingSummary
        Live->>Live: historyProfile(summary, vault stats)
        Live-->>Tab: LiveValues
    end
    Tab->>Tab: ctx.liveValues = …; update() if changed
    Owner->>Tab: change daily_days
    Tab->>Tab: update() → estimate + banner recomputed (sync)
```

#### Secondary flow: backup succeeds
`main.ts` backup success path → `live.invalidate('backup_succeeded')` → `settingsTab?.refresh()` (only re-measures if the tab exists; the tab's forced fetch calls `refresh`, which now sees `stale`). If settings are closed, the next open measures.

### Error Handling

- **Not connected** (`dropboxProxy` throws "not yet initialised", or no tokens): state `disconnected`, set at onload from tokens and by `invalidate('disconnected')`; `refresh` makes no call.
- **Network / 5xx**: `DropboxClient` retries (5 attempts); a final failure is caught in `SettingsLiveValues.measure`, logged `storage_measure_failed {trigger, code, ms}`, last good value kept; retried at the next trigger, never in a loop.
- **Rate limit (429)**: shared back-off in `DropboxClient`; same handling as above.
- **Auth revoked** (`AuthError TOKEN_REVOKED`): logged as a failure code; the existing auth banners handle re-connect; `invalidate('connected')` after re-auth resets the state.
- **LocalIndex unreadable**: `loadVaultStats` rejects → usage is still recorded, profile `null`, log `retention_profile_failed {code}`; estimate row shows "not enough backup history".
- **Malformed entries** (missing `size`, non-matching names under `snapshots/`): skipped; counted in `skipped_entries` on `storage_measured`.

### Complex Logic (if applicable)

```
ALGORITHM: summarize listing (StorageProbe.measure)
INPUT: entries from listFolderMeasured(vaultRoot(prefix), recursive)
OUTPUT: StorageListingSummary

1. For each entry with tag 'file' and numeric size: total_bytes += size; file_count++.
2. If its path is <prefix>/snapshots/<name>.json and <name> matches SNAPSHOT_ID_RE:
     push { id, type (suffix), created_ms = epochMsFromSnapshotId(id), manifest_bytes = size, committed_ms = server_modified }.
3. Else if its path is under <prefix>/content/: push { bytes = size, uploaded_ms = server_modified }.
4. Entries without size or server_modified where needed: skip, count as skipped.
```

Path comparison is case-insensitive (Dropbox returns `path_lower`/display variants); use the normalized form `normalizeEntry` already produces.

## Deployment View

No change. Ships in the next plugin release; no setting, migration or permission change. Logs only with Diagnostic logging on.

### Single Application Deployment
- **Environment**: Obsidian desktop, in-process.
- **Configuration**: none new.
- **Dependencies**: existing Dropbox SDK and `DropboxClient`.
- **Performance**: one recursive listing per 15 minutes while settings are used, plus one after each backup if the tab is open (≈ 1 request per 2 000 stored files).

### Multi-Component Coordination (if applicable)

Not applicable — single plugin. Spec 006's screenshot fake must adopt the new context members when both land (Risks).

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
# Existing patterns used in this feature
- pattern: Async-field pre-fetch into SettingsContext (SettingsTab.ts:203-268, context.ts:47-55)
  relevance: CRITICAL
  why: "Renderers are sync; LiveValues rides the same fetch/apply/update path as email and designation"

- pattern: Measured Dropbox listing (DropboxClient.listFolderMeasured, spec 005)
  relevance: HIGH
  why: "Request count for the diagnostic log without extra code"

- pattern: Pure, injectable domain functions (estimator.ts, retention/evaluator.ts)
  relevance: HIGH
  why: "historyProfile and the estimator stay testable without Obsidian or Dropbox"

# New patterns created for this feature
- pattern: Generation counter to discard results that finish after a lifecycle change (SettingsLiveValues)
  relevance: MEDIUM
  why: "Disconnect / reconnect / backup while a measurement runs must not surface an old value"
```

### User Interface & UX (if applicable)

**Information Architecture:**
- Navigation: unchanged; all rows live in the Retention section.
- Content Organization: storage banner (only when over threshold) at the top; tier inputs; cap and warn %; **usage row** directly after the warn % input; **estimate row** last.
- User Flows: open → read usage → edit tiers → estimate follows.

**Design System:**
- Components: existing `static` field kind (`customRows.ts`) for both rows; existing `banner` kind for the warning.
- Tokens: none new; no CSS change.
- Patterns: sentence case, "…" only for in-progress text; never "0" for unknown.

**Interaction Design:**
- State Management: `ctx.liveValues` snapshot; tab re-renders only on change.
- Feedback: row text per state (table below). No spinner; "not measured yet" covers the first seconds.
- Accessibility: plain text rows (no colour-only signal); the warning keeps its banner semantics. No `aria-live` added (not required by the PRD; the row updates on the next render).

| State | Usage row text (strings.ts) |
|---|---|
| disconnected | `Storage in use: available after you connect Dropbox.` |
| unmeasured | `Storage in use: not measured yet.` |
| measured | `Storage in use: 4.2 GB of 200 GB (2 %), measured 5 minutes ago.` — cap and percent omitted when the cap is 0 |

| Profile | Estimate row text |
|---|---|
| present | `Estimate: about 529 snapshots kept, about 3.1 GB. Based on this vault's size and its backups over the last 7 days.` (N days when shorter) |
| null | `Estimate: not enough backup history yet.` |

#### UI Visualization Guide

```
┌ Retention ──────────────────────────────────────────────┐
│ ⚠ Archivist backups are using 85% of the configured …   │ ← only when measured ≥ warn threshold
│ Always keep the last N        [ 3 ]                     │
│ Recent window (hours)         [ 24 ]                    │
│ …                                                        │
│ Hard storage limit (GB)       [ 200 ]                   │
│ Warn at percent of cap        [ 80 ]                    │
│ Storage in use: 4.2 GB of 200 GB (2 %), measured 5 …    │ ← NEW (always present)
│ Estimate: about 529 snapshots kept, about 3.1 GB. …     │ ← now real
└──────────────────────────────────────────────────────────┘
```

```mermaid
stateDiagram-v2
    [*] --> disconnected: onload, no tokens
    [*] --> unmeasured: onload, tokens
    disconnected --> unmeasured: connected
    unmeasured --> measured: measure ok
    unmeasured --> unmeasured: measure failed
    measured --> measured: measure ok / failed (value kept)
    measured --> disconnected: disconnected
    measured --> unmeasured: connected (other account)
```

### System-Wide Patterns

- Security: no new scope, host or credential use; listing uses the existing app-folder token.
- Error Handling: local — `SettingsLiveValues` never rejects; the tab's existing per-field fallback stays as a second guard.
- Performance: no I/O in renderers; one listing per trigger; summarizing is O(files) in plain loops (≈ 13 k entries for Privat-Test, well under 10 ms).
- i18n/L10n: English strings in `strings.ts`, sentence case.
- Logging/Auditing: `storage_measured {trigger, ms, requests, bytes, files, skipped_entries, percent_of_cap}`, `storage_measure_failed {trigger, code, ms}`, `retention_profile_computed {vault_bytes, snapshots_per_day, churn_bytes_per_day, history_days}`, `retention_profile_failed {code}`; debug level; no paths, no hashes.

### Multi-Component Patterns (if applicable)

Not applicable — single in-process component.

## Architecture Decisions

- [x] ADR-1 One listing for usage and history: the recursive `list_folder` that measures usage also yields snapshot times/types, manifest sizes and blob upload times; the vault size comes from the local index.
  - Rationale: no extra request and no ~3 MB snapshot-index download when settings open; the listing is needed for usage anyway.
  - Trade-offs: churn is inferred from blob upload times. Until 0.17 every FULL re-uploaded all content, so for up to 7 days after updating from an older version a FULL inside the window inflates churn (estimate too high). Whether a re-upload of identical content moves `server_modified` is unverified — see Gotchas.
  - User confirmed: 2026-12-15

- [x] ADR-2 Storage model for content-addressed storage: bytes = vault once + churn/day × (never-prune days + daily days + 12 × monthly years × `MONTHLY_PIN_DAYS`) + FULL manifests + INC manifests; count ≥ `always_keep_n`; count model otherwise unchanged.
  - Rationale: the old model charged the full vault size per FULL (×52/year), many times reality; PRD quality KPI (factor 2) needs the real structure.
  - Trade-offs: `MONTHLY_PIN_DAYS` and the inherited full-count term are heuristics, calibrated against Privat-Test after release; the count model's full-count term overcounts kept FULLs (debt, see below).
  - User confirmed: 2026-12-15

- [x] ADR-3 `SettingsLiveValues` owns state; `StorageProbe` becomes a stateless measurement.
  - Rationale: one owner for the 15-minute reuse, single flight, invalidation and logs; probe stays a simple, testable listing summarizer; keeps `main.ts` to wiring.
  - Trade-offs: one new ~150-LOC service; existing probe tests rewritten.
  - User confirmed: 2026-12-15

- [x] ADR-4 Tri-state usage in the settings context (`disconnected` / `unmeasured` / `measured`), nullable profile; replaces `dropboxUsedBytes`, `getUsedBytes`, `getRetentionProfile`.
  - Rationale: "unknown" must never render as 0 (PRD F1/F2); the banner needs a known value.
  - Trade-offs: every settings test fake changes; spec 006's fake must follow.
  - User confirmed: 2026-12-15

- [x] ADR-5 Triggers: settings opened (TTL 15 min), backup success, connect, disconnect; measurement runs outside the `JobQueue`.
  - Rationale: matches PRD freshness rules; the listing is read-only, so it neither needs nor should wait behind backups/GC (PRD Rule 7).
  - Trade-offs: a listing during GC may count blobs that are about to be deleted — accepted, the next measurement corrects it.
  - User confirmed: 2026-12-15

- [x] ADR-6 Usage and estimate rows always rendered (text varies by state); `formatBytes` moves to `src/util/format.ts` with a GB tier, plus `formatAge`.
  - Rationale: stable positional keys (CON-5); one byte formatter (DRY).
  - Trade-offs: File history shows GB for files ≥ 1 GiB instead of large MB numbers (harmless change).
  - User confirmed: 2026-12-15

## Quality Requirements

- Performance: opening the settings tab performs no network or disk I/O on the render path; summarizing a 15 k-entry listing < 10 ms; at most one listing per 15 minutes per session from settings, plus one per successful backup while the tab is open.
- Usability: no "0" shown for unknown usage; estimate row reacts within the existing 150 ms update debounce; an input being edited keeps its value and focus through background updates.
- Security: no new scope/host; logs without paths or hashes.
- Reliability: `SettingsLiveValues.refresh` never rejects; a failure never replaces a good value; results after disconnect/reconnect are discarded.
- Accuracy (KPI, post-release): usage within 1 % of the folder size on Privat-Test; estimate within factor 2 of measured usage after 30 days.

## Acceptance Criteria

**Usage row — PRD F1**
- [ ] WHILE usage is measured, THE SYSTEM SHALL render "Storage in use: <bytes> of <cap> (<pct> %), measured <age>" in the Retention section (F1.1, F1.2).
- [ ] WHILE Dropbox is not connected, THE SYSTEM SHALL render the "available after you connect Dropbox" text and make no listing request (F1.3).
- [ ] WHILE usage is unmeasured, THE SYSTEM SHALL render "not measured yet" and build the tab without awaiting a measurement (F1.4).
- [ ] WHEN a measurement completes while the tab is open, THE SYSTEM SHALL update the row via the debounced `update()` with unchanged row keys (F1.5).
- [ ] WHEN a backup commits, THE SYSTEM SHALL mark the usage stale and re-measure on the next refresh (immediately if the tab is open) (F1.6).
- [ ] IF the last successful measurement is younger than 15 minutes and no backup committed since, THEN THE SYSTEM SHALL return it without a request (F1.7).
- [ ] WHEN a measurement fails after an earlier success, THE SYSTEM SHALL keep the earlier value and its age (F1.8).
- [ ] WHEN Dropbox is disconnected or (re)connected, THE SYSTEM SHALL discard the stored value and any in-flight result (F1.9; a vault-folder change requires a restart, which starts empty).
- [ ] THE SYSTEM SHALL count only entries under `vaultRoot(prefix)` (F1.10).

**Storage warning — PRD F2**
- [ ] IF usage is measured AND ≥ warn % × cap AND cap > 0 AND warn % > 0, THEN THE SYSTEM SHALL render the STORAGE banner with the percentage (F2.1, F2.5); otherwise none (F2.2, F2.4, F2.5).
- [ ] WHEN the cap or warn % changes, THE SYSTEM SHALL re-evaluate the banner on the next render from the stored measurement without a request (F2.3).
- [ ] THE SYSTEM SHALL NOT change backup scheduling or uploads based on usage (F2.6).

**Estimate — PRD F3**
- [ ] WHILE a profile exists (≥ 1 day of history after the first commit), THE SYSTEM SHALL render the estimate from `estimateRetention(profile, settings)` (F3.1).
- [ ] WHEN a retention setting or the full cadence changes, THE SYSTEM SHALL recompute the estimate synchronously from the cached profile (F3.2, F3.7).
- [ ] THE SYSTEM SHALL produce counts and bytes that never decrease when a retention window grows (F3.3) and counts ≥ `always_keep_n` (F3.4).
- [ ] IF no profile exists, THEN THE SYSTEM SHALL render "not enough backup history yet" (F3.5).
- [ ] THE SYSTEM SHALL state the basis ("this vault's size and its backups over the last N days") in the row (F3.6).

**Docs and logs — PRD F4, F5**
- [ ] THE SYSTEM's settings reference SHALL describe the usage row (scope, 15-minute reuse, after-backup refresh), the estimate row (inputs, projection) and the informational limits; the configuration reference SHALL match (F4.1–F4.3).
- [ ] WHEN a measurement ends, THE SYSTEM SHALL log `storage_measured` or `storage_measure_failed` with trigger, duration, requests, bytes, files or code — no paths (F5.1); a reused value SHALL log nothing at info level (F5.2); a profile computation SHALL log `retention_profile_computed` (F5.3).

## Risks and Technical Debt

### Known Technical Issues

- Spec 002 debt: the stubs this spec removes (`solution.md:813-819`). The designated-device stub stays (#203).
- The inherited count model counts FULLs over the whole retention span (`fullCount`), although retention keeps far fewer; it inflates the count and the FULL-manifest term. Kept for this spec (PRD asks only monotonicity, the floor and the factor-2 bytes KPI); revisit with calibration data.

### Technical Debt

- `StorageProbe` header and spec 001 plan text name RibbonIcon as a consumer; it is not (#204). Update the header comment.
- `S.SETTINGS_STORAGE_ESTIMATE` is unused and removed; `docs/settings-reference.md:86` references the row name — rewritten in F4.
- `docs/ai/memory/tools.md:6` and spec 001 README:42 list three Dropbox scopes; code requests four. Out of scope; note in the PR.

### Implementation Gotchas

- **Probe before trusting ADR-1's churn signal:** verify on a live/test vault whether re-uploading identical content to the same path changes `server_modified` (Dropbox may return the existing revision). If it does not, pre-0.17 FULLs do not inflate churn at all — either way record the finding in this SDD.
- **Snapshot id timezone:** use `epochMsFromSnapshotId` (util/time.ts), not a hand parse; ids are minute-precision.
- **Path matching:** compare against the lower-cased vault prefix; `normalizeEntry` output decides which path field to use.
- **Header-triggered fetch runs on every render;** `refresh` must return synchronously-resolved promises when fresh, or every keystroke-triggered `update()` would start work.
- **Pre-population:** set `ctx.liveValues = live.current()` before constructing the tab (troubleshooting.md:12).
- **`LazyDropboxProxy`** already forwards `listFolderMeasured`; no new forwarding needed.
- **Spec 006 fake** (`origin/spec/73-docs-screenshots`) patches `context.dropbox.getUsedBytes`; after this spec it must set `liveValues` / `live.fetch` with usage below the warn threshold and a profile (its DS-3.6 forbids banners).

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| Vault folder | `Apps/Archivist/<vault prefix>/` on Dropbox | Scope of "storage in use" |
| Snapshot (FULL / INC) | A recorded backup; FULL lists every file, INC only changes since its parent | Counted for the backup rate; manifest sizes feed the estimate |
| Churn | New content uploaded per day (bytes of blobs whose upload time falls in the window) | Estimate's growth term |
| Cap / warn % | `storage_hard_limit_gb` / `storage_warn_at_percent` | Banner threshold, informational only |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| Content-addressed storage | Each blob is stored once under its SHA-256; snapshots reference hashes | Why a FULL does not re-store the vault |
| TTL | Time-to-live, here 15 minutes | Reuse window for a measurement |
| Single flight | At most one measurement in progress; callers share its result | `SettingsLiveValues.refresh` |
| Generation counter | Integer bumped on lifecycle events; a result from an older generation is discarded | Disconnect / reconnect / backup during a measurement |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| `list_folder` (recursive) | Dropbox endpoint listing all entries under a path, paginated via `/continue` | The only network call |
| `server_modified` | Dropbox's timestamp of the file's last upload | Blob upload time and manifest commit time |
| `LiveValues` | `{ usage: UsageReading, profile: RetentionProfile \| null }` | Settings context snapshot |
