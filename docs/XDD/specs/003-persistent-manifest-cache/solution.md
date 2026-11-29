---
title: "Persistent local manifest cache"
status: draft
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

CON-1 **Platform.** Obsidian desktop plugin in TypeScript, bundled with esbuild. Local files go only through `app.vault.adapter` (`read`, `write`, `remove`, `list`, `stat`, `mkdir`, `rmdir`, `exists`) under the plugin folder (`manifest.dir ?? <configDir>/plugins/<id>`). No new runtime dependency.

CON-2 **Dropbox rate limit.** Every Dropbox request passes the shared token bucket in `DropboxClient` (5 req/s, burst 8, not FIFO, shared with backups). A cold load stays bound by it; the design only changes order and visibility.

CON-3 **MiYo constitution.** Local-first. Logs and diagnostics hold metadata only: snapshot ids, counts, bytes, ms, error codes. No paths, `deleted`/`renames` entries, vault name or raw parse messages. Filesystem code needs tests for the success path and at least one failure path. Files stay below ~300–500 lines and start with a "why" comment. No long synchronous work on the main thread.

CON-4 **Obsidian Sync.** Extra files in the plugin folder are not synced; only `main.js`, `manifest.json`, `styles.css` and `data.json` are (user-confirmed). Other sync tools (iCloud, Syncthing, Dropbox desktop) may copy the folder; correctness must not depend on them.

## Implementation Context

**IMPORTANT**: You MUST read and analyze ALL listed context sources to understand constraints, patterns, and existing architecture.

### Required Context Sources

#### Documentation Context
```yaml
- doc: docs/XDD/specs/003-persistent-manifest-cache/requirements.md
  relevance: HIGH
  why: "Features 1–8 and the 37 acceptance criteria this design satisfies"

- doc: docs/XDD/specs/003-persistent-manifest-cache/README.md
  relevance: HIGH
  why: "User decisions, measurements, out-of-scope issues #163/#164"

- doc: docs/XDD/specs/001-archivist-plugin/solution.md
  relevance: MEDIUM
  why: "ADR-11 (per-device sidecar files, never data.json), ADR-20 (index deliberately omits paths), log policy"

- doc: docs/XDD/specs/002-declarative-settings/solution.md
  relevance: MEDIUM
  why: "Declarative settings sections, actionRow, ctx.confirm"

- doc: PRIVACY.md
  relevance: MEDIUM
  why: "Gets the new 'Local data' section"

- doc: docs/architecture-overview.md
  relevance: LOW
  why: "Local files table (l.161-173) and sync warning (l.127-131) to extend"

- doc: docs/installation.md
  relevance: LOW
  why: "BRAT note listing plugin-folder files (l.66-73)"
```

#### Code Context
```yaml
- file: src/services/ManifestCache.ts
  relevance: HIGH
  why: "Becomes the tiered cache; today an in-memory LRU of 50, invalidate() wipes everything"

- file: src/services/RestoreService.ts
  relevance: HIGH
  why: "listVersionsForPath (l.184-253) moves into VersionWalker; loadChainToFull (l.259-304) relies on ManifestLoader"

- file: src/ui/FileVersionsView.ts
  relevance: HIGH
  why: "_loadVersionEntries (l.265-297), _renderVersionsList (l.322-351), _selectVersion (l.397-463)"

- file: src/main.ts
  relevance: HIGH
  why: "Cache wiring (l.502-513), invalidate after every backup (l.698), show history (l.1145-1188), diagnostics input (l.1209-1253), vault id adoption (l.1048, l.1464)"

- file: src/infra/PluginStore.ts
  relevance: MEDIUM
  why: "Sidecar file pattern, plugin folder resolution (l.90-95), loadVaultId (l.197)"

- file: src/model/Manifest.ts
  relevance: MEDIUM
  why: "SnapshotManifest shape, parseSnapshotManifest (error messages can carry a path)"

- file: src/model/SnapshotIndex.ts
  relevance: MEDIUM
  why: "SnapshotIndexEntry: id, type, parent_id, created_at, device_id, blob_hashes"

- file: src/util/concurrency.ts
  relevance: MEDIUM
  why: "mapWithConcurrency; the ordered window follows the same worker idea"

- file: src/ui/rowSelection.ts
  relevance: MEDIUM
  why: "Keeps selection across appended rows"

- file: src/ui/DiagnosticsModal.ts
  relevance: MEDIUM
  why: "buildDiagnosticsReport manifest cache line (l.131-133)"

- file: src/ui/settings/sections/Advanced.ts
  relevance: MEDIUM
  why: "Gets the clear button"

- file: src/ui/settings/context.ts
  relevance: MEDIUM
  why: "SettingsContext surface for the clear action and confirm"

- file: src/ui/strings.ts
  relevance: MEDIUM
  why: "All new UI strings"

- file: src/services/RetentionService.ts
  relevance: LOW
  why: "Calls the invalidator after pruning (l.157-168)"

- file: src/services/RepairService.ts
  relevance: LOW
  why: "Calls the invalidator after index rebuild (l.98)"
```

#### External APIs (if applicable)
```yaml
- service: Dropbox API (files/download)
  doc: src/infra/DropboxClient.ts
  relevance: MEDIUM
  why: "Unchanged; manifests are still downloaded via downloadJson(snapshotPath, {isManifestEndpoint: true}) when not cached"

- service: Obsidian DataAdapter
  doc: node_modules/obsidian/obsidian.d.ts (interface DataAdapter, l.3181-3344; rmdir(path, recursive))
  relevance: HIGH
  why: "write/read/remove/list/stat/mkdir/rmdir used by ManifestDiskStore"
```

### Implementation Boundaries

- **Must Preserve**:
  - `ManifestLoader.loadManifest(id)` contract used by `RestoreService`.
  - `listVersionsForPath` results for a full manifest list (same entries, same order, same rename attribution).
  - Hash verification on restore (`RestoreService.fetchContent`).
  - The `CHAIN_BROKEN` conversion for a missing parent manifest. Index reconciliation removes pruned ids from disk and from memory, so a pruned parent is not served locally.
  - RowSelection-based in-place selection (#137) and arrow-key focus behaviour (#138).
- **Can Modify**: `ManifestCache` internals and API, `FileVersionsView` loading and rendering, the show-history wiring in `main.ts`, `DiagnosticsModal`, `Advanced.ts`, `SettingsContext`, strings, docs.
- **Must Not Touch**: the backup write path (`BackupService`, `ManifestBuilder`), Dropbox layout, `snapshot_index.json` format, `data.json` schema, `PluginStore` files. Out of scope: #163, #164.

### External Interfaces

#### System Context Diagram

```mermaid
graph TB
    User[Restorer / Maintainer] --> Archivist[Archivist plugin]
    Archivist --> Dropbox[(Dropbox App folder: snapshot_index.json, snapshots/id.json)]
    Archivist --> Disk[(Plugin folder: manifest-cache/)]
    Archivist --> Data[(data.json: vault_prefix, vault_id)]
```

#### Interface Specifications

```yaml
inbound:
  - name: "Restore… (file menu) / File versions view"
    type: Obsidian UI
    data_flow: "Path of the note → progressive version list"
  - name: "Show history command"
    type: Obsidian command
    data_flow: "Active note path → FileHistoryModal after collection"
  - name: "Settings → Advanced → Clear local manifest cache"
    type: Obsidian settings action
    data_flow: "Confirm → delete local copies"
  - name: "Diagnostics command"
    type: Obsidian modal
    data_flow: "Cache counts and sizes"

outbound:
  - name: "Dropbox files/download"
    type: HTTPS via Dropbox SDK (existing DropboxClient)
    format: JSON
    authentication: OAuth (existing)
    data_flow: "snapshot_index.json, snapshots/<id>.json on cache miss"
    criticality: HIGH

data:
  - name: "Local manifest cache"
    type: Files in the plugin folder via DataAdapter
    data_flow: "One compact JSON manifest per snapshot + meta.json identity stamp"
```

### Cross-Component Boundaries (if applicable)

Not applicable: single plugin, no other MiYo component reads these files. No Kokoro contract changes.

### Project Commands

```bash
# Core Commands (from package.json)
Install: npm ci
Dev:     npm run dev
Test:    npm test
Lint:    npm run lint          # eslint + stylelint styles.css
Build:   npm run build         # tsc --noEmit + esbuild
Typecheck: npm run typecheck   # src only (tsconfig includes src/**); new test files are checked ad hoc with a temporary tsconfig that adds tests/**
```

## Solution Strategy

- **Architecture Pattern:** a layered read-through cache with three tiers (memory → disk → Dropbox) behind the existing `ManifestLoader` interface, plus a streaming loader that turns "load all, then compute" into "compute as manifests arrive, newest first".
- **Integration Approach:**
  - `ManifestCache` keeps its role and wiring and gains a disk tier, per-id request sharing, index reconciliation and stats.
  - A new `HistoryLoader` replaces `loadManifestsForHistory` for both history surfaces.
  - The rename logic moves into `VersionWalker`, which `listVersionsForPath` reuses.
  - The UI only renders events.
- **Justification:**
  - Manifests are immutable per id, apart from #164, which the index-entry check catches. So a local copy is always reusable once it matches its index entry.
  - Keeping the `ManifestLoader` contract means `RestoreService`, the Backup Browser and restore operations benefit without changes.
  - Separating disk I/O (`ManifestDiskStore`), caching policy (`ManifestCache`), loading order (`HistoryLoader`) and rename semantics (`VersionWalker`) keeps each file small and testable without Obsidian.
- **Key Decisions:** ADR-1 to ADR-7 below.

## Building Block View

### Components

```mermaid
graph LR
    FV[FileVersionsView] --> HL[HistoryLoader]
    SH[Show history wiring in main.ts] --> HL
    HL --> MC[ManifestCache]
    HL --> VW[VersionWalker]
    RS[RestoreService] --> MC
    RS --> VW
    MC --> DS[ManifestDiskStore]
    MC --> DB[DropboxClient]
    ADV[Advanced settings section] --> MC
    DIAG[DiagnosticsModal] --> MC
    BK[Backup / Retention / Repair] -->|invalidateIndex| MC
```

| Component | Single responsibility |
|---|---|
| `ManifestDiskStore` (new) | Files under `manifest-cache/`: read, write, delete, list, clear, size, identity stamp. No manifest semantics. |
| `ManifestCache` (modified) | Which manifest to serve and from which tier: memory budget, per-id request sharing, validation against the index entry, reconciliation, invalidation, stats. |
| `VersionWalker` (new) | Rename-aware version detection over manifests fed newest to oldest, one at a time. |
| `HistoryLoader` (new) | Order and pacing of a history load: index → ordered window → walker → progress/version/done events, abort. |
| `FileVersionsView` (modified) | Rendering a growing list, progress status, auto-select once, empty/failed states. |
| Show history wiring (modified, `main.ts`) | Delayed notice, open modal on completion, error toast. |
| Advanced settings section (modified) | Clear button with confirm and result notice. |
| `DiagnosticsModal` (modified) | Cache lines in the report. |

### Directory Map

```
.
├── src/
│   ├── infra/
│   │   └── ManifestDiskStore.ts          # NEW: plugin-folder manifest files + identity stamp
│   ├── services/
│   │   ├── ManifestCache.ts              # MODIFY: tiers, budget, request sharing, reconcile, stats, invalidateIndex/clearAll
│   │   ├── VersionWalker.ts              # NEW: incremental rename-aware version walk
│   │   ├── HistoryLoader.ts              # NEW: ordered newest-first history load with events + abort
│   │   └── RestoreService.ts             # MODIFY: listVersionsForPath delegates to VersionWalker
│   ├── ui/
│   │   ├── historyProgress.ts            # NEW: throttled progress status (keeps FileVersionsView from growing)
│   │   ├── fileHistoryOpener.ts          # NEW: show-history open flow with delayed notice (testable outside main.ts)
│   │   ├── FileVersionsView.ts           # MODIFY: progressive append, progress status, nav from DOM
│   │   ├── DiagnosticsModal.ts           # MODIFY: cache lines
│   │   ├── strings.ts                    # MODIFY: new strings
│   │   └── settings/
│   │       ├── context.ts                # MODIFY: manifestCache surface
│   │       └── sections/Advanced.ts      # MODIFY: clear button
│   └── main.ts                           # MODIFY: wiring, invalidateIndex, show history via HistoryLoader
├── tests/
│   ├── infra/manifest-disk-store.test.ts        # NEW
│   ├── services/manifest-cache.test.ts          # MODIFY
│   ├── services/version-walker.test.ts          # NEW
│   ├── services/history-loader.test.ts          # NEW
│   ├── ui/file-versions-view.test.ts            # MODIFY
│   ├── ui/diagnostics-modal.test.ts             # MODIFY
│   └── ui/settings-notifications-advanced.test.ts  # MODIFY: clear button
├── PRIVACY.md                                   # MODIFY: Local data section
└── docs/
    ├── architecture-overview.md                 # MODIFY: local files table
    └── installation.md                          # MODIFY: cache is safe to delete
```

### Interface Specifications

#### Interface Documentation References

```yaml
interfaces:
  - name: "ManifestLoader"
    doc: src/services/RestoreService.ts (l.27-29)
    relevance: CRITICAL
    why: "Unchanged contract; ManifestCache keeps implementing it"
  - name: "SettingsContext / SectionHost actionRow"
    doc: src/ui/settings/context.ts, src/ui/settings/SectionHost.ts (l.114-125)
    relevance: HIGH
    why: "Clear button follows the Dropbox Disconnect pattern"
```

#### Data Storage Changes

No Dropbox or `data.json` change. New local folder in the plugin directory:

```yaml
Folder: <pluginDir>/manifest-cache/          # NEW, per device, not synced by Obsidian Sync
  meta.json:
    schema: 1                                # number; bump wipes the folder
    vault_prefix: string                     # identity stamp
    vault_id: string | null                  # identity stamp (null if none generated yet)
  <snapshot_id>.json:                        # one per snapshot, e.g. 2026-11-29T02-00-full.json
    content: SnapshotManifest                # exact JSON as downloaded, compact (no indentation)
```

- Snapshot ids match the existing id pattern (`src/util/paths.ts:93-101`) and are filesystem-safe. A listed file whose name does not match `<id>.json` is ignored by reconciliation and removed by clear.
- There is no migration. A missing folder means an empty cache.

#### Internal API Changes

No HTTP endpoints. TypeScript interfaces:

```typescript
// src/infra/ManifestDiskStore.ts (NEW)
export interface CacheIdentity { vaultPrefix: string; vaultId: string | null; }

export interface ManifestDiskStoreDeps {
  adapter: Pick<DataAdapter, 'read' | 'write' | 'remove' | 'list' | 'stat' | 'mkdir' | 'rmdir' | 'exists'>;
  dir: string;                 // `${pluginDir}/manifest-cache`
  logger: Logger;
}

export class ManifestDiskStore {
  /** Compare meta.json with `identity`; on mismatch or missing/corrupt meta: clear folder, write new meta. Idempotent per identity.
   *  Throws if the folder cannot be fully cleared or the stamp cannot be written (the cache then disables its disk tier). */
  ensureIdentity(identity: CacheIdentity): Promise<'kept' | 'reset'>;
  /** Raw text of <id>.json, or null when absent or unreadable. */
  read(id: string): Promise<string | null>;
  /** Write compact JSON. Serialized through the store's own queue. The write captures the store epoch when enqueued and is
   *  dropped if clear() ran in between. Failures are logged by code, never thrown. */
  write(id: string, json: string): Promise<void>;
  remove(id: string): Promise<void>;
  /** Snapshot ids present on disk. */
  listIds(): Promise<string[]>;
  /** Delete the whole folder. Runs through the write queue and bumps the epoch. Returns how many files could not be removed. */
  clear(): Promise<{ failed: number }>;
  /** Count and total bytes of manifest files (stat per file; diagnostics only). */
  stats(): Promise<{ count: number; bytes: number }>;
}
```

```typescript
// src/services/ManifestCache.ts (MODIFIED)
export interface ManifestCacheDeps {
  dropbox: DropboxReader;
  vaultPrefix: string;
  logger: Logger;
  disk?: ManifestDiskStore;                          // NEW; absent in tests that need memory-only behaviour
  getIdentity?: () => Promise<CacheIdentity>;        // NEW; vault_prefix + current vault_id
  memoryBudgetWeight?: number;                       // NEW; default 50_000 weight units (1 + file count per manifest)
}

export type ManifestSource = 'memory' | 'disk' | 'dropbox';

export class ManifestCache implements ManifestLoader {
  loadManifest(id: string): Promise<SnapshotManifest>;                    // unchanged signature, now tiered + shared
  loadManifestWithSource(id: string): Promise<{ manifest: SnapshotManifest; source: ManifestSource }>; // NEW
  listSnapshotsNewestFirst(): Promise<SnapshotIndexEntry[]>;              // unchanged
  invalidateIndex(): void;                // NEW: drop index only (replaces invalidate() at all call sites)
  clearAll(): Promise<{ failed: number }>; // NEW: drop index + memory + disk
  getStats(): ManifestCacheStats;          // CHANGED shape
  getDiskStats(): Promise<{ count: number; bytes: number } | null>;       // NEW (null without disk)
  // REMOVED: loadManifestsForHistory (replaced by HistoryLoader), invalidate (split into the two above)
}

export interface ManifestCacheStats {
  memoryEntries: number;        // manifests held in memory
  memoryWeight: number;         // sum of weights (1 + file count)
  memoryBudget: number;
  fromMemory: number;           // session counters
  fromDisk: number;
  fromDropbox: number;
  rejected: number;             // local copies discarded (corrupt / mismatch)
}
```

```typescript
// src/services/VersionWalker.ts (NEW)
export class VersionWalker {
  constructor(currentPath: string);
  /** Feed the next manifest (strictly newest → oldest). Returns the versions it contributes, in alias-map insertion order. */
  add(manifest: SnapshotManifest): VersionEntry[];
}
// RestoreService.listVersionsForPath(path, manifests) becomes: walk all with VersionWalker, concat, then the existing created_at sort.
```

```typescript
// src/services/HistoryLoader.ts (NEW)
export interface HistoryLoadHandlers {
  onSnapshots?(snapshots: SnapshotIndexEntry[]): void;           // index loaded; tiers can be computed
  onVersions?(entries: VersionEntry[]): void;                    // newest first, append-only
  onProgress?(checked: number, total: number): void;             // after each delivered snapshot
}
export interface HistoryLoadResult {
  versions: VersionEntry[];      // all versions in delivery order (index created_at, newest first). Equals listVersionsForPath,
                                 // except for a #164 manifest whose own created_at differs from its index entry.
  total: number;                 // snapshots in the index
  failed: number;                // manifests that could not be loaded
  aborted: boolean;
}
export class HistoryLoader {
  constructor(deps: { manifestCache: ManifestCache; logger: Logger; window?: number /* default 8 */ });
  /** Throws only if the index cannot be loaded. Per-manifest failures are counted in `failed`. */
  load(path: string, handlers: HistoryLoadHandlers, signal?: AbortSignal): Promise<HistoryLoadResult>;
}
```

```typescript
// src/ui/settings/context.ts (MODIFIED)
manifestCache?: { clear(): Promise<{ failed: number }> };  // NEW, optional so existing test contexts stay valid; delegates to ManifestCache.clearAll()
```

```typescript
// src/ui/DiagnosticsModal.ts (MODIFIED)
manifestCache: ManifestCacheStats & { disk: { count: number; bytes: number } | null };
```

#### Application Data Models

```pseudocode
ENTITY: CachedManifest (in memory, ManifestCache)
  FIELDS:
    manifest: SnapshotManifest
    weight: number            # 1 + Object.keys(manifest.files).length

ENTITY: InFlight (in memory, ManifestCache)
  FIELDS:
    byId: Map<string, Promise<{manifest, source}>>   # shared per id until settled

ENTITY: DiskIdentity (meta.json)
  FIELDS: schema: 1, vault_prefix: string, vault_id: string | null
```

`SnapshotManifest`, `SnapshotIndexEntry` and `VersionEntry` are unchanged.

#### Integration Points

```yaml
- from: FileVersionsView
  to: HistoryLoader
  data_flow: "load(path, handlers, signal) → onSnapshots / onVersions / onProgress events, result on completion"

- from: main.ts show history
  to: HistoryLoader
  data_flow: "load(path, {}) → result.versions into FileHistoryModal"

- from: RestoreService (fetchContent, materializeVaultStateAt)
  to: ManifestCache
  data_flow: "loadManifest(id) — shares in-flight requests with a running history load"

- from: main.ts after backup run; RetentionService; RepairService
  to: ManifestCache
  data_flow: "invalidateIndex() via the existing late-bound invalidator holder"

- from: Advanced settings
  to: ManifestCache
  data_flow: "clearAll() after confirm"

Dropbox:
  - integration: "Unchanged DropboxClient.downloadJson for misses"
  - note: "Advanced calls ctx.manifestCache.clear(), which main.ts wires to ManifestCache.clearAll()"
  - critical_data: [snapshot_index.json, snapshots/<id>.json]
```

### Implementation Examples

#### Example: Tiered load with validation and request sharing

**Why this example**: the order of checks decides correctness (#164, vault mix-ups) and the dedup fixes the triple download seen in the measurements.

```typescript
// Guidance, not final code.
async loadManifestWithSource(id: string) {
  const mem = this.memory.get(id);                       // LRU touch
  if (mem) { this.fromMemory++; return { manifest: mem.manifest, source: 'memory' }; }
  const pending = this.inFlight.get(id);
  if (pending) return pending;                           // share with history load / chain walk
  const p = this.loadFromDiskOrDropbox(id).finally(() => this.inFlight.delete(id));
  this.inFlight.set(id, p);
  return p;
}

private async loadFromDiskOrDropbox(id: string) {
  const index = await this.ensureIndexLoaded();          // also runs ensureIdentity + reconcile once per index load
  const entry = index.snapshots.find((s) => s.id === id) ?? null;
  const text = this.disk ? await this.disk.read(id) : null;
  if (text !== null) {
    const local = tryParse(text);                        // parseSnapshotManifest; never log its message
    if (local && entry && matchesEntry(local, entry, this.deps.vaultPrefix)) {
      this.remember(id, local); this.fromDisk++;
      return { manifest: local, source: 'disk' };
    }
    this.rejected++;
    this.deps.logger.debug('manifest_cache_rejected', { id, reason: local ? 'mismatch' : 'corrupt' });
    void this.disk!.remove(id);
  }
  const downloaded = await this.download(id);            // existing path, existing error mapping
  this.remember(id, downloaded); this.fromDropbox++;
  if (this.disk && entry && matchesEntry(downloaded, entry, this.deps.vaultPrefix)) {
    void this.disk.write(id, JSON.stringify(downloaded)); // fire-and-forget; store logs failures
  }                                                       // mismatch (#164): use, but do not persist
  return { manifest: downloaded, source: 'dropbox' };
}

function matchesEntry(m: SnapshotManifest, e: SnapshotIndexEntry, prefix: string): boolean {
  return m.id === e.id && m.type === e.type && m.parent_id === e.parent_id
      && m.created_at === e.created_at && m.vault_prefix === prefix;
}
```

Edge cases:
- **The id is not in the index** (a caller asks for a pruned id): there is no `entry`. The local copy is not used, the download is attempted, and `PATH_NOT_FOUND` maps to `CHAIN_BROKEN` in `loadChainToFull` as today.
- **The disk is full on write:** the store logs `manifest_cache_write_failed {id, code}` and the load result is unaffected.

#### Example: Ordered window, newest first (HistoryLoader)

**Why this example**: the token bucket is not FIFO, so results must be re-ordered before the walker sees them. One slow manifest holds back delivery and new starts; loads already inside the window keep running.

```typescript
// Guidance. ids are newest → oldest (listSnapshotsNewestFirst).
const results = new Array<Promise<Outcome>>(ids.length);
let next = 0;
const start = (i: number) => { results[i] = cache.loadManifestWithSource(ids[i]).then(ok, fail); };
for (; next < Math.min(window, ids.length); next++) start(next);
for (let i = 0; i < ids.length; i++) {
  if (signal?.aborted) return { ...partial, aborted: true };  // no new starts; in-flight ones still cache
  const outcome = await results[i];                           // deliver strictly in order
  if (next < ids.length) start(next++);                       // keep the window full
  if (outcome.ok) emitVersions(walker.add(outcome.manifest)); else failed++;
  handlers.onProgress?.(i + 1, ids.length);
}
```

**Traced walkthrough** (window 3, ids `[A, B, C, D, E]` newest first; completion order `C, A, B, E, D`):

| Step | In flight | Done, not yet delivered | Delivered | Note |
|---|---|---|---|---|
| start | A B C | — | — | window full |
| C done | A B | C | — | C waits for A |
| A done | B D | C | A | delivering A frees a slot, D starts; progress 1/5 |
| B done | D E | — | B, C | delivering B starts E; C follows at once; progress 3/5 |
| E done | D | E | — | E waits for D |
| D done | — | — | D, E | progress 5/5 |

The walker always sees A, B, C, D, E in that order, which equals what `listVersionsForPath` sees today.

#### Example: VersionWalker equals listVersionsForPath

**Why this example**: rename attribution must not change (PRD Feature 3, rename criterion).

- Today `aliases.set(currentPath, { liveSinceIndex: manifests.length - 1 })`. The value is the oldest position, so it means "valid for every manifest still to come".
- In the walker the start value is `Infinity` and the position is a counter of manifests fed so far. Both rename branches work unchanged: a rename into the tracked name narrows that alias to `i` and adds the old name starting at `Infinity`; the path-reuse branch narrows the tracked alias to `i`. Aliases are never deleted, so expired aliases keep blocking both branch conditions as today. Every comparison `i > info.liveSinceIndex` gives the same result as before, because no position ever exceeds `length - 1`.
- Traced example, current path `B.md`:
  - The newest manifest m0 contains `B.md`. It yields a version of `B.md`.
  - m1 has `renames: [{from:'A.md', to:'B.md'}]` and also contains `B.md`.
    - Reverse-applying the rename sets alias `A.md` to `{Infinity, renamedAt: m1.created_at}` and narrows `B.md` to `liveSinceIndex: 1`.
    - m1 then yields `B.md`. Whether it also yields `A.md` depends on m1's files: `A.md` is absent after the rename, so no.
  - m2 contains `A.md` and `B.md` (an older, unrelated file).
    - `B.md` is expired, because 2 > 1.
    - `A.md` is live and yields a version with `priorPath: 'A.md'` and `renamedAt` set to m1's time.
  - Both implementations produce the same three entries in the same order.
- Within one manifest all entries share one `created_at`; the walker keeps the alias map's insertion order with no secondary sort, exactly as the current loop pushes them. Across manifests, the order is the feed order, which is `created_at` descending. `listVersionsForPath` keeps the final global sort for the full-list case, so its output is unchanged.

#### Test Examples as Interface Documentation

```typescript
it('serves a matching disk copy without downloading', async () => {
  const disk = fakeDiskStore({ 'S1': JSON.stringify(manifest('S1')) });
  const cache = new ManifestCache({ dropbox, vaultPrefix: 'v', logger, disk, getIdentity });
  const { source } = await cache.loadManifestWithSource('S1');
  expect(source).toBe('disk');
  expect(dropbox.downloadJson).not.toHaveBeenCalledWith(expect.stringContaining('S1'), expect.anything());
});

it('rejects a disk copy whose created_at differs from the index entry and re-downloads', async () => { /* … */ });
it('shares one download between concurrent loadManifest calls for the same id', async () => { /* … */ });
it('invalidateIndex keeps manifests: second history load downloads nothing', async () => { /* … */ });
it('delivers versions newest first even when downloads finish out of order', async () => { /* HistoryLoader */ });
it('VersionWalker matches listVersionsForPath on the rename fixtures', () => { /* property-style over existing fixtures */ });
```

## Runtime View

### Primary Flow

#### Primary Flow: Restore… on a note
1. The user picks "Restore…". `FileVersionsView` opens for the path, renders the file info, an empty list with `aria-busy="true"`, and a progress status line.
2. `HistoryLoader.load(path, handlers, signal)` starts:
   - `listSnapshotsNewestFirst()` loads the index (memory, or one download).
   - On a fresh index load, `ManifestCache` runs `disk.ensureIdentity()` once and starts reconciliation in the background.
   - `onSnapshots` lets the view compute tiers.
3. The ordered window loads manifests: memory first, then disk, then Dropbox. Each delivered manifest goes through the walker. New versions arrive via `onVersions`, and the view appends rows.
4. On the first non-empty `onVersions`, the view auto-selects the newest version once.
   - `_selectVersion` → `fetchContent` → `loadChainToFull` uses `loadManifest`.
   - The newest inc is already in memory or in flight, so the request is shared.
   - Its full is served from disk, or downloaded once and then shared with the history load.
5. `onProgress` updates the status text, throttled to at most one update per second plus the final one.
6. When `load` resolves:
   - `aria-busy` is set to false and the progress line is removed.
   - The empty state shows if there are no versions.
   - A "N snapshots could not be read" note shows if `failed > 0`.

```mermaid
sequenceDiagram
    actor User
    participant FV as FileVersionsView
    participant HL as HistoryLoader
    participant MC as ManifestCache
    participant DS as ManifestDiskStore
    participant DB as Dropbox

    User->>FV: Restore… on note
    FV->>HL: load(path, handlers, signal)
    HL->>MC: listSnapshotsNewestFirst()
    MC->>DB: snapshot_index.json (if not in memory)
    MC->>DS: ensureIdentity(); reconcile (background)
    loop ordered window (8)
        HL->>MC: loadManifestWithSource(id)
        MC->>DS: read(id)
        alt valid local copy
            DS-->>MC: json
        else miss / rejected
            MC->>DB: snapshots/id.json
            MC->>DS: write(id) (async)
        end
        MC-->>HL: manifest (in order)
        HL-->>FV: onVersions / onProgress
    end
    FV->>FV: auto-select newest (once)
    HL-->>FV: result {versions, failed}
```

#### Secondary Flow: Show history
1. The command resolves the active path and starts a 500 ms timer that shows the notice `S.HISTORY_COLLECTING` (persistent until hidden).
2. It awaits `HistoryLoader.load(path, {})`.
3. On success it hides the notice and opens `FileHistoryModal` with `result.versions` (unchanged modal).
4. On error it hides the notice and shows `S.TOAST_ERROR_GENERIC`, as today. No modal opens.

#### Secondary Flow: Clear local manifest cache
1. Settings → Advanced → the button calls `ctx.confirm({title, body, okLabel, cancelLabel})`. Cancel is the default action.
2. On confirm, `manifestCache.clearAll()`:
   - drops the index, memory and the in-flight references (running promises still settle for their callers);
   - calls `disk.clear()`, which runs through the store's write queue and bumps the store epoch, so writes queued before the clear are dropped;
   - lets loads that resolve after the clear put their (valid) manifests into memory again.
3. A notice shows `S.MANIFEST_CACHE_CLEARED`, or `S.MANIFEST_CACHE_CLEAR_PARTIAL(failed)`.

### Error Handling

- **Index load fails** (network, auth): `HistoryLoader.load` rejects. File versions shows the existing error state (`_renderSnapshotsError`); show history shows the generic toast.
- **A single manifest fails** (`PATH_NOT_FOUND`, `MANIFEST_CORRUPT`, network after retries): it is counted in `failed` and loading continues. The final note reports the count.
- **Corrupt or mismatched local copy:** it is rejected silently (debug log with reason only), removed and re-downloaded.
- **Disk write fails** (full disk, permissions): the store logs `manifest_cache_write_failed {id, code}` and nothing is shown to the user. The next load downloads again.
- **Disk read fails** (I/O error): treated as a miss.
- **Identity mismatch:** `ensureIdentity` clears the folder and writes a new stamp. If clearing or stamping fails it throws; the cache then runs memory-only for the session (`disk` disabled) and logs `manifest_cache_disabled {code}`.
- **Reconciliation fails** (`listIds` or `remove` rejects): caught, logged as `manifest_cache_reconcile_failed {code}`, never affects the load and never becomes an unhandled rejection.
- **Clear fails partially:** a notice with the failed count. The remaining files are re-checked on next use (identity stamp + index check), so they cannot be served wrongly.
- **Abort** (note switch, view closed): no new loads start. Running ones finish and are cached; no events are emitted after abort.

### Complex Logic (if applicable)

```
ALGORITHM: Reconcile disk with index (once per index load, background)
INPUT: index (fresh), disk store
1. ids_on_disk = disk.listIds()
2. live = set(index.snapshots.map(id))
3. FOR id IN ids_on_disk WHERE id NOT IN live: disk.remove(id)   # pruned here or on another device
4. FOR id IN memory WHERE id NOT IN live: drop from memory          # a pruned parent must not be served from memory
5. log debug manifest_cache_evicted {count, reason: 'not_in_index'}   # count only, never the id list
Note: an index rebuilt by Repair may briefly miss entries; an evicted file is merely re-downloaded later.

ALGORITHM: Memory budget (weighted LRU)
remember(id, m): weight = 1 + keys(m.files).length
  insert/promote id; total += weight
  WHILE total > budget AND size > 1: evict least-recently-used (its disk copy remains)
```

## Deployment View

### Single Application Deployment
- **Environment:** Obsidian desktop (Electron). No server.
- **Configuration:** no new setting. Memory budget and window size are constants (`50_000` weight units, `8`).
- **Dependencies:** none new.
- **Performance:**
  - The first load after the update downloads as today, while saving locally.
  - Later loads read from disk. The measured vault needs about 8–10 MB of disk.

### Multi-Component Coordination (if applicable)

No change. Each device builds its own cache; versions without the cache simply ignore the folder. A downgrade leaves the folder unused; the clear button or plugin removal deletes it.

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
- pattern: Per-device sidecar files in the plugin folder (spec 001 ADR-11, PluginStore)
  relevance: HIGH
  why: "Same storage location and adapter usage; own write queue"
- pattern: Late-bound invalidator holder (main.ts l.441, l.513)
  relevance: MEDIUM
  why: "Retention/Repair keep calling it; it now maps to invalidateIndex()"
- pattern: In-place row selection (#137, RowSelection)
  relevance: HIGH
  why: "Append-only rows keep selection and focus"
- pattern: Ordered tiered read-through cache (NEW in this spec)
  relevance: HIGH
  why: "Documented here; no separate pattern file"
```

### User Interface & UX (if applicable)

**Information Architecture:**
- Entry points are unchanged: file menu "Restore…", the command "Show history", Settings → Advanced.

**Design System:**
- Existing classes (`archivist-loading`, list rows, `actionRow`).
- The progress line reuses the `archivist-loading` style.

**Interaction Design:**
- **State:** `loading` (progress line, `aria-busy=true`, rows may already exist), then `done`, `empty`, `partial` (versions plus a failed-count note) or `error`.
- **Progress line:**
  - It is a separate `role="status" aria-live="polite"` element outside the listbox.
  - Text: `S.FILE_VERSIONS_PROGRESS(checked, total)`, for example "Checked 120 of 264 snapshots…".
  - It updates at most once per second and is removed on completion.
- **Arrow keys:** row handlers compute the neighbour at key time from the live row list (container query or `this.versions`), not from a closure index. Rows appended later are reachable.
- **Auto-select:** fires once, on the first version. It never moves later. It never calls `focus()` unless the list container already had focus.
- **Empty state:** shown only after `load` resolves with zero versions.
- **Clear button:**
  - destructive style;
  - description `S.MANIFEST_CACHE_CLEAR_DESC`, which explains that it only removes a local copy, no backups;
  - confirm modal with Cancel as the default.

```
┌ Settings → Advanced ───────────────────────────────────────┐
│ …existing fields…                                          │
│ Local manifest cache                                       │
│ Copies of backup manifests kept on this device so that     │
│ "Restore…" opens quickly. Clearing removes no backups.     │
│                          [ Clear local manifest cache ] ←NEW│
└────────────────────────────────────────────────────────────┘
```

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Loading: onVersions (append) / onProgress
    Loading --> Done: resolved, versions > 0, failed = 0
    Loading --> Partial: resolved, failed > 0
    Loading --> Empty: resolved, versions = 0
    Loading --> Error: index load rejected
    Loading --> [*]: aborted (path change / close)
```

### System-Wide Patterns

- **Security:** no new network surface, no credentials. The local data matches what Dropbox already holds unencrypted (spec 001 ADR-15). The "Local data" section in PRIVACY.md documents it.
- **Error handling:** cache failures degrade to Dropbox; history failures degrade to partial lists. Only an index failure surfaces as an error.
- **Performance:**
  - JSON parsing and validation happen per manifest between awaits. Budget: no single synchronous step above ~50 ms on the baseline vault. `history_loaded` logs `parse_ms_max`; if the live check exceeds the budget, yield with `setTimeout(0)` between deliveries.
  - Disk writes are fire-and-forget through the store's own serialized queue.
  - Reconciliation runs in the background.
- **i18n:** all strings in `S`, sentence case, "…" for progress.
- **Logging:**
  - Debug-level events, metadata only:
    - `history_loaded {snapshot_count, versions, from_memory, from_disk, from_dropbox, failed, first_version_ms, parse_ms_max, ms}` (replaces `history_manifests_loaded`);
    - `manifest_cache_rejected {id, reason}`;
    - `manifest_cache_evicted {count, reason}`;
    - `manifest_cache_write_failed {id, code}`;
    - `manifest_cache_identity_reset {}`;
    - `manifest_cache_cleared {failed}`;
    - `manifest_cache_disabled {code}`;
    - `manifest_cache_reconcile_failed {code}`.
  - Errors are logged by code only: `code = err.code ?? err.name ?? 'unknown'`. The Error object, its message and any `path` field are never passed to the logger (adapter errors carry the absolute plugin-folder path).

## Architecture Decisions

- [x] ADR-1 **Separate disk component:** `ManifestDiskStore` in `src/infra/` owns the plugin-folder files and has its own write queue. `ManifestCache` owns the cache policy.
  - Rationale:
    - Keeps file I/O testable with a fake adapter and keeps `ManifestCache` small.
    - Its own queue avoids delaying `index.json` and queue writes in `PluginStore`.
  - Trade-offs: one more module and wiring step.
  - User confirmed: 2026-11-29

- [x] ADR-2 **One file per snapshot plus an identity stamp:** `manifest-cache/<id>.json` and `meta.json {schema, vault_prefix, vault_id}`. On a mismatch the folder is cleared.
  - Rationale:
    - New snapshots add one small file; eviction is one delete.
    - The stamp prevents mixing vaults (other prefix, adoption, copied folder with a different identity).
  - Trade-offs:
    - Hundreds of small files.
    - Diagnostics size needs a `stat` per file, which is acceptable because it is on demand only.
    - Rejected alternative: a single bundle file, which needs a full rewrite (~10 MB) per new snapshot.
  - User confirmed: 2026-11-29

- [x] ADR-3 **Direct write, strict check on read:**
  - Write with `adapter.write`.
  - On read, parse, validate the schema, and match `id`, `type`, `parent_id`, `created_at` and `vault_prefix` against the index entry. On failure, delete and re-download.
  - A downloaded manifest that does not match its entry (#164) is used but not persisted.
  - Rationale:
    - The read check is needed anyway for #164 and vault safety.
    - It also catches truncated writes, so tmp+rename would double the I/O for no extra safety.
  - Trade-offs: a crash mid-write costs one re-download.
  - User confirmed: 2026-11-29

- [x] ADR-4 **Invalidation drops only the index; reconcile on index load:**
  - The calls after backup, retention and repair use `invalidateIndex()`.
  - Each fresh index load runs identity check plus reconciliation in the background.
  - `clearAll()` is only for the reset button.
  - Rationale: manifests are immutable per id, so wiping them every 15 minutes made any warm cache useless. Reconciliation removes pruned snapshots, including those pruned on another device once this device reloads the index.
  - Trade-offs:
    - A device that never reloads its index (#163) keeps stale files until the next reload.
    - Harmless, because existence always comes from the index.
  - User confirmed: 2026-11-29

- [x] ADR-5 **Streaming history load:** `HistoryLoader` uses an ordered window of 8, feeds the `VersionWalker` newest first, emits version/progress events and supports abort. `listVersionsForPath` delegates to `VersionWalker`.
  - Rationale:
    - The token bucket is not FIFO, so order must be restored before the walker.
    - A window of 8 matches the bucket burst.
    - One walker implementation keeps rename semantics in one place.
  - Trade-offs: one slow manifest delays delivery of later ones, but not their downloads.
  - User confirmed: 2026-11-29

- [x] ADR-6 **Memory budget:** weighted LRU, weight = 1 + file count, budget 50,000 weight units (estimated ~15 MB at ~300 B per file entry in memory). Evicted manifests are re-read from disk.
  - Rationale: a full manifest is ~6,000 times heavier than a typical inc; a count cap of 50 is meaningless for that mix.
  - Trade-offs: a vault with more full-manifest weight than the budget reads some fulls from disk on each open (milliseconds each).
  - User confirmed: 2026-11-29

- [x] ADR-7 **Show history stays non-progressive:** a notice appears after 500 ms and the modal opens on completion.
  - Rationale: the modal receives a static list and paginates; making it stream adds UI work for a secondary path that is fast once the cache is warm.
  - Trade-offs: on a cold cache the user waits with a notice instead of seeing rows.
  - User confirmed: 2026-11-29

## Quality Requirements

- **Performance** (baseline vault, 264 snapshots):
  - Second "Restore…" in a session completes in < 2 s, with 0 Dropbox manifest requests.
  - First "Restore…" after a restart with a warm disk completes in < 3 s, with 0 manifest requests (only the index).
  - Cold: the first version is rendered in < 5 s; the total stays rate-bound.
  - Memory for cached manifests ≤ ~15 MB (budget 50,000 weight units; estimate, not measured).
  - No single synchronous step above ~50 ms during a history load (`parse_ms_max`, checked in the live run).
- **Usability:**
  - Selection, focus and scroll stay stable while rows are appended.
  - Progress is announced politely, at most once per second.
  - Clearing needs an explicit confirm.
- **Security / privacy:**
  - No new network calls.
  - Logs and diagnostics carry metadata only.
  - Local data is documented in PRIVACY.md.
- **Reliability:**
  - A local copy is never served when it does not match its index entry or the current vault identity.
  - Every disk failure degrades to Dropbox without a user-facing error.

## Acceptance Criteria

**Feature 1 — survives restart (PRD F1)**
- [ ] WHEN a history load runs and a matching disk copy exists for an id, THE SYSTEM SHALL serve it without a Dropbox manifest request.
- [ ] WHEN a manifest is downloaded and matches its index entry, THE SYSTEM SHALL write it to `manifest-cache/<id>.json`.
- [ ] THE SYSTEM SHALL keep the cache only in the plugin folder, outside `data.json`.
- [ ] IF writing a manifest file fails, THEN THE SYSTEM SHALL continue the load with the downloaded manifest and log `manifest_cache_write_failed` with id and code only.

**Feature 2 — no repeated downloads (PRD F2)**
- [ ] WHEN `loadManifest` is called for an id that is already being loaded, THE SYSTEM SHALL return the same pending result instead of starting a second download.
- [ ] WHEN a backup run finishes, THE SYSTEM SHALL drop only the snapshot index, keeping cached manifests.
- [ ] WHILE cached manifests exceed the memory budget, THE SYSTEM SHALL evict the least recently used ones from memory and read them from disk on next use.
- [ ] WHEN the auto-selected version is materialized during a history load, THE SYSTEM SHALL reuse manifests in memory or in flight.

**Feature 3 — progressive list (PRD F3)**
- [ ] THE SYSTEM SHALL deliver manifests to the version walker strictly newest first, independent of download completion order.
- [ ] WHEN new versions are delivered, THE SYSTEM SHALL append rows without rebuilding existing rows or changing selection, focus or scroll.
- [ ] WHEN an arrow key is pressed on a row, THE SYSTEM SHALL move to the neighbouring row in the current list, including rows appended later.
- [ ] WHILE loading, THE SYSTEM SHALL show a progress status outside the listbox, updated at most once per second, and set `aria-busy` on the list.
- [ ] IF loading has not finished, THEN THE SYSTEM SHALL NOT show the empty state; WHEN loading finishes with no versions, THE SYSTEM SHALL show it.
- [ ] WHEN loading finishes with failed manifests, THE SYSTEM SHALL show the failed count alongside the versions found.
- [ ] THE SYSTEM SHALL produce the same versions, order and rename attribution as `listVersionsForPath` over the same manifests.
- [ ] WHEN the first version arrives, THE SYSTEM SHALL auto-select it once and never move the selection on later deliveries.
- [ ] WHEN the path changes or the view closes during loading, THE SYSTEM SHALL abort: no new loads start and no further events are applied.

**Feature 4 — show history (PRD F4)**
- [ ] WHEN collecting takes longer than 500 ms, THE SYSTEM SHALL show a collecting notice until completion.
- [ ] WHEN collecting completes, THE SYSTEM SHALL open the history modal with all versions; with a warm cache no manifest is downloaded.
- [ ] IF collecting fails, THEN THE SYSTEM SHALL hide the notice, show the generic error toast and open no modal.

**Feature 5 — trustworthy copy (PRD F5)**
- [ ] WHEN the index is loaded, THE SYSTEM SHALL remove disk copies and in-memory manifests whose ids are not in the index.
- [ ] IF a disk copy fails parsing or schema validation, or does not match its index entry (`id`, `type`, `parent_id`, `created_at`, `vault_prefix`), THEN THE SYSTEM SHALL discard it, re-download and replace it.
- [ ] IF a downloaded manifest does not match its index entry, THEN THE SYSTEM SHALL use it for the load but not persist it.
- [ ] WHEN the stored identity stamp differs from the current `vault_prefix` or `vault_id`, THE SYSTEM SHALL clear the folder before any disk read.
- [ ] THE SYSTEM SHALL list snapshots only from the index, never from disk contents.

**Feature 6 — clear (PRD F6)**
- [ ] THE SYSTEM SHALL show a destructive "Clear local manifest cache" action with an explanatory description in Settings → Advanced.
- [ ] WHEN the action is clicked, THE SYSTEM SHALL ask for confirmation with Cancel as default; IF cancelled, THEN nothing changes.
- [ ] WHEN confirmed, THE SYSTEM SHALL drop index, memory and disk copies, drop writes queued before the clear, and show a success notice.
- [ ] IF some files cannot be removed, THEN THE SYSTEM SHALL show a partial-failure notice with the count.
- [ ] WHILE a history load runs during a clear, THE SYSTEM SHALL let it complete from Dropbox without an error.

**Feature 7 — diagnostics (PRD F7)**
- [ ] WHEN diagnostics are generated, THE SYSTEM SHALL report disk count and bytes, memory entries/budget, and session counts from memory, disk and Dropbox, plus rejected copies.
- [ ] THE SYSTEM SHALL include no paths or note names in these lines.

**Feature 8 — documentation (PRD F8)**
- [ ] THE SYSTEM SHALL document in PRIVACY.md every plugin-folder file, its content, Obsidian Sync status, that manifests hold current and deleted paths, renames and device ids, that they are safe to delete, and how to exclude them from other sync tools.

## Risks and Technical Debt

### Known Technical Issues

- **Index staleness on non-designated devices (#163):** the index reloads only after a local backup, retention, repair or restart. Reconciliation inherits that delay.
- **Same-minute id collisions (#164):** the cache guards itself by the entry match, but cannot fix the overwritten manifest. Such a manifest is never persisted, so it is downloaded again on every open until #164 is fixed.
- **`snapshot_index.json` is ~3 MB** (blob hashes) and is re-downloaded after each backup. That stays as is; it is a separate optimisation.

### Technical Debt

- `RestoreOperations` declares an unused `loader` dependency (`RestoreOperations.ts:33`). Leave it; it is out of scope.
- `loadManifestsForHistory` and `invalidate()` are removed. All call sites (`main.ts`, `FileVersionsView`, tests) move to `HistoryLoader`, `invalidateIndex` and `clearAll` in the same change, so no dead API remains.
- `src/main.ts` is ~1,570 lines and gains wiring here. Accepted existing debt; the show-history flow moves out into `fileHistoryOpener.ts`, other wiring stays.
- `src/ui/FileVersionsView.ts` is 571 lines. The progress status moves into `historyProgress.ts`; the view must not grow beyond its current size.
- spec 001 `solution.md` Data Storage section (l.453–546) is stale (device block, tokens). It is not fixed here; PRIVACY.md and architecture-overview become the current list of local files.

### Implementation Gotchas

- `parseSnapshotManifest` error messages can contain a vault path (`Manifest.ts:85-87`). Log only a reason code.
- `getSettingDefinitions()` is synchronous. The clear button needs no async data. The Could-have size display stays out of scope.
- A plugin folder copied together with `data.json` carries the same `vault_prefix` and `vault_id`. It then points at the same Dropbox vault, so its cached manifests are valid; the identity stamp only discards copies whose identity differs.
- `vault_id` can change at runtime (adoption in `main.ts:1048`, `1464`). `ensureIdentity` runs on each fresh index load, and adoption paths call `invalidateIndex()`, so the next load re-checks identity.
- Writes queued before `clear()` must be dropped: the store keeps an epoch, bumped by `clear()`; each queued write captures the epoch when enqueued and is skipped if it changed.
- A slow index download blocks `onSnapshots`; the progress line must already show "Loading versions from Dropbox…" (existing string) until the total is known.
- Tests: `MockEl` uses `attrs`, not `getAttribute`. `tests/ui/diagnostics-modal.test.ts:85` pins the old cache line and must be updated.
- The Backup Browser and restore operations keep using `loadManifest` and benefit automatically. No UI change there.

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| Snapshot | One backup point (full or incremental) | Listed in `snapshot_index.json` |
| Manifest | JSON describing one snapshot: files with hash/size/mtime, deleted paths, renames, parent | `snapshots/<id>.json` on Dropbox; cached locally by this spec |
| Snapshot index | `snapshot_index.json`: list of all snapshots with id, type, parent, created_at | Source of truth for existence |
| Chain | An incremental snapshot's parents back to its full | `loadChainToFull` |
| Designated device | The one device that runs backups and retention | Other devices only browse/restore |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| Tier | Memory, disk or Dropbox source of a manifest | `ManifestSource` |
| Identity stamp | `meta.json` with vault prefix and vault id | Guards against mixing vaults |
| Reconciliation | Removing disk copies whose ids are not in the index | After each fresh index load |
| Ordered window | Up to N loads in flight, results delivered in input order | `HistoryLoader` |
| Weighted LRU | Least-recently-used eviction by summed weight instead of entry count | Memory budget |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| `ManifestLoader` | Interface with `loadManifest(id)` | Consumed by `RestoreService` |
| `invalidateIndex()` | Drop only the cached snapshot index | After backup, retention, repair |
| `clearAll()` | Drop index, memory and disk copies | Settings clear button |
| EARS | Easy Approach to Requirements Syntax | Acceptance criteria format |
