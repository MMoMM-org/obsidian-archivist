---
title: "Full backups reuse content already on Dropbox"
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

CON-1 **Backup format unchanged.** Manifests, `snapshot_index.json`, HEAD and the content layout `/<vault_prefix>/content/<hh>/<sha256>` (`src/util/paths.ts:115-121`) stay byte-compatible. Older plugin versions must read every snapshot written by this version. A FULL that reuses blobs is indistinguishable on Dropbox from one that uploaded them.

CON-2 **Shared request budget.** Every Dropbox call goes through `DropboxClient`'s token bucket (5 req/s, burst 8, `DropboxClient.ts:103-104`) and the shared 429 back-off gate. A paginated `listFolder` takes one bucket token for the whole pagination (`DropboxClient.ts:491-511`, `runOp`).

CON-3 **Logging rule** (spec 001 SDD Logging, #180): no paths, file names, hashes or error messages at default level; details only at `debug` (Diagnostic logging).

CON-4 **Main thread.** No new synchronous O(vault) work beyond what FULL already does (hashing). Set operations over ≤ ~50k hashes are acceptable (spec 001 performance budget).

CON-5 **File size.** `BackupService.ts` is ~1190 lines and already flagged (#181). New logic lives in new modules; BackupService only calls them.

CON-6 **Spec 004 stays authoritative** for when a FULL runs, FULL reasons, chain length and the chain-limit setting. Only `CHAIN_LIMIT_DEFAULT` changes (PRD F4).

## Implementation Context

### Required Context Sources

#### Documentation Context

```yaml
# Internal documentation and patterns
- doc: docs/XDD/specs/005-full-blob-reuse/requirements.md
  relevance: CRITICAL
  why: "PRD F1–F6 and acceptance criteria"
- doc: docs/XDD/specs/005-full-blob-reuse/README.md
  relevance: HIGH
  why: "Decisions log: reuse rule, race guard, cache, default 150"
- doc: docs/XDD/specs/001-archivist-plugin/solution.md
  relevance: HIGH
  why: "Commit protocol + crash-recovery matrix (:852-905), ADR-5 (:1304), ADR-20 (snapshot index), ROB-002 async maintenance (:887, :923)"
- doc: docs/XDD/specs/004-chain-depth-cap/solution.md
  relevance: MEDIUM
  why: "CON-4 (FULL cost), chain-limit setting and schema 1.2 migration, full_* log lines"
- doc: docs/troubleshooting.md
  relevance: MEDIUM
  why: "Diagnostic log catalogue to extend"
```

#### Code Context

```yaml
- file: src/services/BackupService.ts
  relevance: CRITICAL
  why: "executeFull (:444-560) pre-uploads at :481-500 (collectNewBlobs defined :997); INC progress total :799; commitSnapshot (:839-891) uploads INC blobs at step 1 for all fileBytes; uploadBlobs/uploadBlob (:1010-1031)"
- file: src/services/GCService.ts
  relevance: HIGH
  why: "buildReferencedSet (:238-255) and content listing (:198-218) are the two halves of the inventory; age gate; gc_lock"
- file: src/main.ts
  relevance: HIGH
  why: "Wiring: GC trigger (:504-510), MaintenanceScheduler runRetention (:532-542), BACKUP_RUNNING handler (:737-800), scheduleRetentionIfDue before fsm.onBackupSuccess (:777-778)"
- file: src/services/MaintenanceScheduler.ts
  relevance: MEDIUM
  why: "runJob posted un-awaited (:59-65); saves last_retention_at from an index loaded before the job (:84-91); abort on unload"
- file: src/services/RetentionService.ts, src/services/RepairService.ts
  relevance: MEDIUM
  why: "prune loop (deletes) needs an abort check; rebuildSnapshotIndex (:85-107) rewrites the index and must be queued"
- file: src/main.ts LazyDropboxProxy (:84-129)
  relevance: HIGH
  why: "services get the proxy cast to DropboxClient; every new DropboxClient method needs a forwarder (as downloadJsonMeasured)"
- file: src/ui/Commands.ts
  relevance: MEDIUM
  why: "RepairCommandsDeps (:130-135), Repair backup index (:159-162), runGcOrphanContent (:195-225), RetentionCommandsDeps (:234-239), Run retention now (:288-325) — manual entry points"
- file: src/services/SnapshotIndexStore.ts
  relevance: MEDIUM
  why: "read() downloads the ~3 MB index on every call (no cache)"
- file: src/infra/DropboxClient.ts
  relevance: MEDIUM
  why: "listFolder pagination (:491-511), ListFolderEntry (:137-144), PATH_NOT_FOUND mapping (:325), downloadJsonMeasured pattern (spec 004)"
- file: src/model/Settings.ts
  relevance: MEDIUM
  why: "CHAIN_LIMIT_DEFAULT (:15), SETTINGS_MIGRATIONS (:90-124), schema version union (:7-8)"
```

#### External APIs (if applicable)

```yaml
- service: Dropbox API v2
  doc: https://www.dropbox.com/developers/documentation/http/documentation#files-list_folder
  relevance: MEDIUM
  why: "files/list_folder (recursive) + list_folder/continue; up to ~2000 entries per page; path/not_found on a missing folder"
```

### Implementation Boundaries

- **Must Preserve:** backup format (CON-1); commit order steps 2–7; ROB-001 double conflict check; spec 004 FULL decision and reasons; GC's index-first/list-second order and age gate; restore and startup recovery (they never read `content/` listings).
- **Can Modify:** FULL step-1 upload set; INC step-1 upload set; `commitSnapshot` gains a re-check between step 1 and step 2; GC reuses the extracted index helper and exposes its lock freshness check; GC and retention accept an abort signal; MaintenanceScheduler runs its whole job (incl. saving `last_retention_at`) through an injected exclusive runner; main.ts wiring of backup/retention/GC/repair; Commands deps; `RepairService.gcOrphanContent` signal pass-through; `LazyDropboxProxy`; settings schema 1.3 and `CHAIN_LIMIT_DEFAULT`.
- **Must Not Touch:** retention tier logic and what retention keeps; what GC deletes (incl. non-hash files in `content/`) and GC's failure on a missing `content/` folder; `gc_lock` format and staleness rule; RestoreService; StartupRecovery; snapshot index schema.

### External Interfaces

#### System Context Diagram

```mermaid
graph TB
    Timer[Scheduler FSM / Backup-now commands] -->|backup job| JQ[JobQueue]
    Maint[MaintenanceScheduler] -->|retention job| JQ
    Ret[RetentionService] -->|gc trigger| JQ
    Cmd[Run retention now / GC orphan content / Repair backup index] -->|manual jobs| JQ
    JQ --> BS[BackupService]
    JQ --> RS[RetentionService.runIfDue / runNow]
    JQ --> GC[GCService.sweep]
    JQ --> RP[RepairService.rebuildSnapshotIndex]
    BS --> BI[BlobInventory]
    GC --> BH[blobInventory helpers]
    BI --> BH
    BI --> SIS[SnapshotIndexStore]
    BI --> DBX[(Dropbox content/)]
    BS --> DBX
```

#### Interface Specifications

```yaml
# Inbound Interfaces (what calls this system)
inbound:
  - name: "Backup run"
    type: Internal (FSM BACKUP_RUNNING handler)
    format: startBackupRun(backupService, pending) wrapped in jobQueue.run('backup', …)
  - name: "Retention (background, manual)"
    type: Internal
    format: jobQueue.run('retention' | 'retention_manual', …)
  - name: "GC (after retention, manual)"
    type: Internal
    format: jobQueue.run('gc' | 'gc_manual', …)
  - name: "Repair backup index (manual)"
    type: Internal
    format: jobQueue.run('repair', …)

# Outbound Interfaces (what this system calls)
outbound:
  - name: Dropbox files/list_folder (recursive) on content/
    type: HTTPS via DropboxClient.listFolderMeasured
    data_flow: "Stored blob names + server_modified; request count for logging"
    criticality: MEDIUM (failure → fallback to upload-all, or abort before manifest for the re-check)
  - name: Dropbox snapshot_index.json download
    type: HTTPS via SnapshotIndexStore.read
    data_flow: "Referenced blob hashes per retained snapshot"
    criticality: MEDIUM (failure → fallback to upload-all)

# Data Interfaces
data:
  - name: snapshot_index.json
    type: Dropbox JSON (unchanged schema)
    connection: SnapshotIndexStore
    data_flow: read-only for the inventory
  - name: settings (data.json)
    type: Local plugin data
    connection: PluginStore
    data_flow: schema 1.2 → 1.3 migration of schedule.chain_limit_incs
```

### Cross-Component Boundaries (if applicable)

Not applicable — single plugin, no cross-repo contracts (MiYo Kokoro unaffected).

### Project Commands

```bash
# Core Commands (discovered from package.json)
Install: npm ci
Test:    npm test            # vitest
Typecheck: npm run typecheck # tsc --noEmit
Lint:    npm run lint        # eslint (obsidianmd) + stylelint
Build:   npm run build       # tsc check + esbuild
```

## Solution Strategy

- **Architecture pattern:** a content-addressed reuse filter in front of the existing upload step, plus device-local mutual exclusion of the jobs that write or delete on Dropbox. No change to the storage format or the commit protocol order.
- **Reuse rule:** a blob is reused iff a retained snapshot references it (snapshot index) **and** it is present in the `content/` listing (README decision; ADR-1).
- **Inventory:** the set "referenced ∩ stored" lives in an in-memory cache (`BlobInventory`): refreshed at every FULL, built lazily for the first INC after start, extended by every local commit, invalidated after every local retention or GC job (ADR-2).
- **Safety:** backup, retention, GC and the manual index repair run one at a time on the device through a FIFO `JobQueue` (ADR-3); running GC/retention stop at unload (ADR-10). Between step 1 and step 2 of the commit, every hash the snapshot refers to is re-checked against a fresh `content/` listing, missing ones are uploaded, and the commit is refused while another device's GC holds a fresh `gc_lock` (ADR-4).
- **Justification:** removes ~all upload work from a FULL on an already-backed-up vault (~6k uploads → ~10–20 list requests on Privat-Test), closes the existing long-FULL race, and keeps every recovery path unchanged because blobs are found only by hash.

## Building Block View

### Components

```mermaid
graph LR
    subgraph main.ts wiring
      JQ[JobQueue]
    end
    BS[BackupService] -->|plan / recheck / recordCommitted| BI[BlobInventory]
    BI -->|referencedHashes, listStoredBlobs| H[blobInventory helpers]
    GC[GCService] -->|referencedHashes, listStoredBlobs| H
    H --> DC[DropboxClient.listFolderMeasured]
    BI --> SIS[SnapshotIndexStore]
    JQ -. invalidate after retention/gc .-> BI
```

| Component | Single responsibility | PRD owner of |
|---|---|---|
| `JobQueue` (new) | Runs backup / retention / GC / repair jobs one at a time on this device, FIFO, logs waits, aborts the running job at close | F2 rules 1–2, F2 AC8, F5 wait lines |
| `BlobInventory` (new) | Knows which blob hashes are reusable (referenced ∩ stored); plans uploads; re-checks reused hashes | F1 reuse decision, F2 rule 3–5, F3 reuse, F5 inventory/recheck lines |
| blob-inventory helpers (new, same file, exported) | `referencedHashes` (pure, shared with GC); `listStoredBlobs` (inventory only: 64-hex names, missing folder = empty); `planUploads` (pure) | one definition of "referenced" |
| `BackupService` (modified) | Builds candidate sets, uploads `toUpload`, calls re-check inside `commitSnapshot`, reports counts | F1/F3 integration, F5 planned line, Could-have progress |
| `GCService` (modified) | Unchanged deletions; uses `referencedHashes`; exports `readGcLockState`; `sweep(signal?)` stops before the next delete when aborted | F2 AC7 (lock state), F2 AC8 |
| `RetentionService` (modified) | `runIfDue/runNow(…, signal?)` stops before the next snapshot delete when aborted | F2 AC8 |
| `MaintenanceScheduler` (modified) | Runs retention **and** the `last_retention_at` save inside one injected exclusive runner, reloading the local index right before saving | F2 rule 1 (no stale LocalIndex overwrite) |
| `Settings` (modified) | Default 150, schema 1.3 migration 200 → 150 | F4 |
| main.ts / Commands (modified) | Route the six entry points through `JobQueue`; invalidate inventory inside retention/GC jobs; `listFolderMeasured` forwarder in `LazyDropboxProxy`; backup handler ignores `JOB_QUEUE_CLOSED` | F2 rule 1 wiring, F2 AC9 |
| spec 001 `solution.md` (doc) | ADR-5 text and crash matrix note | F6 |

### Directory Map

```
.
├── src/
│   ├── services/
│   │   ├── JobQueue.ts            # NEW: FIFO device-local job serialiser
│   │   ├── BlobInventory.ts       # NEW: reuse inventory + pure helpers (referencedHashes, listStoredBlobs, planUploads)
│   │   ├── BackupService.ts       # MODIFY: FULL/INC use inventory plan; commitSnapshot re-check; counts
│   │   ├── GCService.ts           # MODIFY: referencedHashes, readGcLockState export, abortable sweep
│   │   ├── RetentionService.ts    # MODIFY: abortable prune loop
│   │   └── MaintenanceScheduler.ts # MODIFY: whole job (retention + save) via injected exclusive runner
│   ├── infra/
│   │   └── DropboxClient.ts       # MODIFY: listFolderMeasured (entries + request count)
│   ├── model/
│   │   └── Settings.ts            # MODIFY: CHAIN_LIMIT_DEFAULT 150, schema 1.3 migration
│   ├── ui/
│   │   └── Commands.ts            # MODIFY: repair + retention deps gain jobQueue; three commands run through it
│   └── main.ts                    # MODIFY: construct JobQueue + BlobInventory; wrap backup/retention/gc/repair; proxy forwarder
├── tests/
│   ├── services/job-queue.test.ts          # NEW
│   ├── services/blob-inventory.test.ts     # NEW
│   └── integration/blob-reuse.test.ts      # NEW: end-to-end with fake Dropbox
└── docs/
    ├── troubleshooting.md, settings-reference.md, configuration.md   # MODIFY
    └── XDD/specs/001-archivist-plugin/solution.md                    # MODIFY: ADR-5, crash matrix note
```

### Interface Specifications

#### Interface Documentation References

```yaml
- doc: docs/XDD/specs/001-archivist-plugin/solution.md
  sections: ["Commit Protocol for a New Snapshot", "ADR-5", "ADR-20"]
  relevance: HIGH
- doc: docs/troubleshooting.md
  sections: ["Debug information", "Full backup lines"]
  relevance: MEDIUM
```

#### Data Storage Changes

```yaml
# No Dropbox schema change (CON-1).
Local settings (data.json):
  schema_version: '1.2' → '1.3'
  migration 1.2 → 1.3:
    if schedule.chain_limit_incs === 200 → 150   # old default → new default
    any other value → unchanged (normalizeChainLimit still repairs invalid values to the default)
  CHAIN_LIMIT_DEFAULT: 200 → 150; CHAIN_LIMIT_MIN/MAX unchanged (50 / 500)
```

#### Internal API Changes

```yaml
# src/services/JobQueue.ts
JobKind: 'backup' | 'retention' | 'retention_manual' | 'gc' | 'gc_manual' | 'repair'
class JobQueue:
  constructor(deps: { logger: Logger; now?: () => number })
  run<T>(kind: JobKind, job: (signal: AbortSignal) => Promise<T>): Promise<T>
    # Starts job after every earlier job has settled (FIFO). Resolves/rejects with the job's result.
    # A failure of an earlier job never blocks or fails a later one.
    # If the job waited, logs job_waited { job: kind, behind: <kind of job it waited for>, ms } —
    # debug below 10 min, info from 10 min (WAIT_INFO_THRESHOLD_MS = 600_000).
  close(): void
    # Called from onunload. Aborts the running job's signal; jobs not yet started settle with
    # JobQueueClosedError (code JOB_QUEUE_CLOSED) without running. Every caller ignores that error
    # silently (debug log only) — including the BACKUP_RUNNING handler, which must not book a failure.
  Rule: a job must never await jobQueue.run(...) (would deadlock). Fire-and-forget enqueue from inside a job is allowed.
  No timeout: a waiting job waits until the running one settles (aborting a deletion run midway is worse); long waits are visible at info level.

# src/services/BlobInventory.ts — pure helpers
referencedHashes(index: SnapshotIndex): Set<string>          # moved from GCService.buildReferencedSet
listStoredBlobs(dropbox, contentFolder): Promise<{ blobs: StoredBlob[]; requests: number }>
  # inventory only (GC keeps its own listing, filters and missing-folder error):
  # recursive listFolderMeasured; keeps entries with tag 'file' and a 64-hex name; PATH_NOT_FOUND → { blobs: [], requests: 1 }
StoredBlob: { hash: string; path: string; server_modified?: string }
planUploads(candidates: ReadonlySet<string>, reusable: ReadonlySet<string>): { toUpload: Set<string>; reused: Set<string> }

# src/services/BlobInventory.ts — class
class BlobInventory:
  constructor(deps: { dropbox; snapshotIndexStore; vaultPrefix; logger; now?: () => number })
  plan(kind: 'full' | 'inc', candidates: ReadonlySet<string>): Promise<UploadPlan>
    # FULL: always refreshes (index read + listing). INC: uses the cache; builds it if absent.
    # On any error building the inventory: logs, returns { toUpload: candidates, reused: ∅, fallback: true }.
  recheck(hashes: ReadonlySet<string>): Promise<Set<string>>   # returns hashes that are now missing
    # 1. readGcLockState(vault root): a fresh gc_lock (≤ 65 min, GC's own staleness rule) → throw
    #    GcInProgressError (ArchivistError, code GC_IN_PROGRESS, retryable). Our own device cannot hold
    #    one here (JobQueue), so a fresh lock is another device's sweep.
    # 2. Fresh listing; replaces the cached stored set. Errors propagate (caller aborts before step 2).
  recordCommitted(hashes: Iterable<string>): void             # adds to referenced and stored after step 4
  invalidate(): void                                         # drops the cache
UploadPlan: { toUpload: Set<string>; reused: Set<string>; fallback: boolean }

# src/infra/DropboxClient.ts
listFolderMeasured(path, opts?: { recursive?: boolean }): Promise<{ entries: ListFolderEntry[]; requests: number }>
listFolder(path, opts) keeps its signature and delegates (returns .entries)
# src/main.ts LazyDropboxProxy: forwarder for listFolderMeasured (services receive the proxy cast to DropboxClient)

# src/services/GCService.ts
export readGcLockState(dropbox, vaultPrefix, now: Date): Promise<'none' | 'fresh' | 'stale'>   # extracted from checkExistingLock
sweep(signal?: AbortSignal): Promise<GCResult>   # checks signal before each delete; aborted → state 'aborted', lock removed in finally
GC keeps: its own listFolder call, tag filter, missing-folder error, age gate, delete set (no behaviour change)
export GC_AGE_GATE_MS   # GC's age gate at the default clock skew (5 min); the re-check trigger uses it.
                        # Must not exceed any GCService instance's gate: main.ts passes no maxClockSkewMinutes.
GCResult.state gains 'aborted'; info gc_aborted { deleted_count }

# src/services/RetentionService.ts
runIfDue(now?, signal?) / runNow(now?, signal?)  # checks signal before each snapshot delete; aborted → stops, does not trigger GC
  # aborted → RetentionState 'aborted' with the ids pruned so far; last_retention_at is NOT written (due again next start);
  # info retention_aborted { pruned_count }. A snapshot's delete and its index removal are never split.
  # Manual commands show no notice for 'aborted' (it only happens at unload).

# src/services/MaintenanceScheduler.ts
deps.runExclusive?: <T>(job: (signal: AbortSignal) => Promise<T>) => Promise<T>
runJob: runExclusive(async (signal) => { await runRetention(signal); const fresh = await loadIndex(); await saveIndex({ ...fresh, last_retention_at }) })
  # retention gets one signal aborted by scheduler.onunload() or the queue's job signal; aborted (with or without
  # runExclusive) → no last_retention_at, MAINTENANCE_FAILED. MAINTENANCE_STARTED is emitted when the job starts,
  # not when it is queued.

# src/services/RepairService.ts
gcOrphanContent(signal?) forwards the signal to GCService.sweep (manual GC stops at unload, ADR-10)

# src/main.ts
runQueued(kind, job): jobQueue.run + blobInventory.invalidate() in finally for retention, retention_manual, gc, gc_manual
backup run timing (runStartedAt, backup_run_started) starts inside the backup job, so durations exclude queue waits
GC_IN_PROGRESS: info backup_deferred, lastErrorRef set (status-bar click explains the warning icon), fsm.onBackupFailure()

# src/services/BackupService.ts
deps.blobInventory?: BlobInventory      # optional: absent → FULL uploads every unique blob as today; INC uses
                                        # ADR-5 candidates (hashes of manifest.files) with or without the inventory
deps.nowMs?: () => number               # millisecond clock for the run age (deps.now keeps returning ISO strings)
commitSnapshot args gain: reusedHashes: ReadonlySet<string>; runStartedAtMs: number (for the re-check trigger)
  # re-check set = entry.blob_hashes (unique hashes of manifest.files; every one was read this run)
```

#### Application Data Models

```pseudocode
ENTITY: InventoryCache (in-memory, BlobInventory private state)
  FIELDS:
    referenced: Set<string> | null   # union of index blob_hashes at build time + local commits
    stored: Set<string> | null       # content/ listing at build/recheck time + local commits/uploads
  DERIVED:
    reusable = referenced ∩ stored
  LIFECYCLE:
    null at plugin load
    built by plan('full') always, by plan('inc') when null
    recordCommitted(h) after commit step 4: referenced ∪= h, stored ∪= h
    stored replaced by recheck listing
    invalidate() after every local retention or GC job (success or failure) and when the vault folder changes (new instance)
```

#### Integration Points

```yaml
# Inter-Component Communication
- from: main.ts BACKUP_RUNNING handler
  to: JobQueue → runBackupWithCache(startBackupRun)
- from: MaintenanceScheduler (deps.runExclusive in main.ts)
  to: JobQueue.run('retention', job) — job = retention + LocalIndex save; blobInventory.invalidate() in the job's finally
- from: RetentionService.triggerGcSweep (dep in main.ts)
  to: void JobQueue.run('gc', (s) => gcService.sweep(s)) — invalidate() in finally; fire-and-forget, never awaited
- from: Commands runGcOrphanContent / Run retention now / Repair backup index
  to: deps.jobQueue.run('gc_manual' | 'retention_manual' | 'repair', …) — invalidate() in finally for the first two
- not queued: BackupService's in-run index self-heal (appendToIndexWithSelfHeal → rebuild) — it runs inside the backup job; queuing it would deadlock. "Clear GC lock" and the retention dry run (no deletes) stay unqueued.
- from: BackupService
  to: BlobInventory.plan / recheck / recordCommitted

# External System Integration
- service: Dropbox (files/list_folder, snapshot_index.json)
  integration: through DropboxClient only (CON-2)
```

### Implementation Examples

#### Example: FULL step 1 with reuse (BackupService.executeFull)

**Why this example:** shows the only change to the FULL upload path; everything after `buildFullManifest` stays.

```typescript
const unique = this.collectNewBlobs(fileData);                 // Map<hash, bytes>, vault-level dedup (unchanged)
const plan = this.blobInventory
  ? await this.blobInventory.plan('full', new Set(unique.keys()))
  : { toUpload: new Set(unique.keys()), reused: new Set<string>(), fallback: false };
const toUpload = new Map([...unique].filter(([h]) => plan.toUpload.has(h)));
this.logger.debug('backup_blobs_planned', {
  kind: 'full', planned: unique.size, reused: plan.reused.size, upload: toUpload.size,
});
enterPhase('uploading', toUpload.size);                        // progress counts real uploads (Could-have)
await this.uploadBlobs(toUpload, parallelism, onProgress);
// … buildFullManifest unchanged …
await this.commitSnapshot({ manifest, fileBytes: fileData, parallelism, queueCursorAdvanceTo, reusedHashes: plan.reused });
```

#### Example: commitSnapshot re-check (between step 1 and step 2)

```typescript
// Step 1 (INC only): candidates = hashes of manifest.files, not all of fileBytes (ADR-5)
// Step 1b: re-check (ADR-4) — all hashes the snapshot refers to, not only the reused ones
const needsRecheck = reusedHashes.size > 0 || this.now() - runStartedAtMs >= GC_AGE_GATE_MS;
if (needsRecheck && this.blobInventory) {
  const missing = await this.blobInventory.recheck(new Set(uniqueHashes(manifest)));  // throws → nothing committed
  if (missing.size > 0) await this.uploadBlobs(pick(fileBytes, missing), parallelism);
}
// Step 2: second verifyNoConflict (unchanged — still the last call before the manifest)
// Step 3: manifest upload (unchanged) … Step 4: index append (unchanged)
this.blobInventory?.recordCommitted(entry.blob_hashes);
```

Traced walkthrough (Privat-Test-like data, 10 files, FULL):

| Step | Data | Result |
|---|---|---|
| vault hashes | {a,b,c,d,e,f,g,h,i,j} (10 unique) | candidates = 10 |
| index union | {a,b,c,d,e,f,g,h,x} | referenced |
| listing | {a,b,c,d,e,f,g,y} (h deleted by hand, y orphan) | stored |
| reusable = referenced ∩ stored | {a,b,c,d,e,f,g} | |
| planUploads | toUpload {h,i,j}, reused {a..g} | 3 uploads instead of 10; h re-uploaded (PRD F1 AC3), y not reused-relevant |
| re-check before step 2 (all 10 hashes) | no fresh gc_lock; listing now lacks c (another device's GC finished) | missing {c} → uploaded, then step 2 and manifest |
| commit | manifest lists 10 files; index entry blob_hashes {a..j} | every hash exists |

#### Test Examples as Interface Documentation

```typescript
it('serialises a retention job behind a running backup', async () => {
  const q = new JobQueue({ logger });
  const order: string[] = [];
  const backup = q.run('backup', async () => { order.push('backup:start'); await tick(); order.push('backup:end'); });
  const retention = q.run('retention', async () => { order.push('retention'); });
  await Promise.all([backup, retention]);
  expect(order).toEqual(['backup:start', 'backup:end', 'retention']);
});

it('FULL uploads only blobs that are not referenced-and-stored', async () => {
  // fake Dropbox holds a..g, index references a..h → FULL of a..j uploads h, i, j
});
```

## Runtime View

### Primary Flow

#### Primary Flow: chain-limit FULL on an already backed-up vault

```mermaid
sequenceDiagram
    participant FSM as Scheduler FSM
    participant JQ as JobQueue
    participant BS as BackupService
    participant BI as BlobInventory
    participant DBX as Dropbox
    FSM->>JQ: run('backup')
    Note over JQ: waits if retention/GC is running (job_waited)
    JQ->>BS: runFull(reason)
    BS->>BS: read + hash vault
    BS->>BI: plan('full', candidates)
    BI->>DBX: snapshot_index.json, list content/ (≈1 + N/2000 requests)
    BI-->>BS: toUpload (new content), reused (rest)
    BS->>DBX: upload toUpload (step 1)
    BS->>BI: recheck(all snapshot hashes)
    BI->>DBX: gc_lock state, list content/
    BI-->>BS: missing (usually ∅) or GC_IN_PROGRESS
    BS->>DBX: upload missing
    BS->>DBX: verifyNoConflict (step 2)
    BS->>DBX: manifest, index append, HEAD (steps 3–5)
    BS->>BI: recordCommitted(hashes)
    BS-->>JQ: done
    JQ->>JQ: next queued job (e.g. retention)
```

### Error Handling

| Error | Where | Behaviour |
|---|---|---|
| Index missing / corrupt / download error while planning | `BlobInventory.plan` | Fallback: upload all candidates (today's behaviour); `info blob_inventory_unavailable { code }`; backup continues |
| `content/` listing error while planning | `BlobInventory.plan` | Same fallback |
| `content/` folder does not exist (fresh vault folder) | `listStoredBlobs` | Empty stored set → upload all; not an error |
| Listing error during re-check | `commitSnapshot` | Error propagates before step 2 → run fails as a retryable Dropbox error (NetworkError/RateLimitError as mapped today); uploads become orphans, GC collects them (crash-matrix row "step 1 done, before step 2") |
| Fresh foreign `gc_lock` during re-check | `BlobInventory.recheck` | `GcInProgressError` (code `GC_IN_PROGRESS`, retryable) before step 2; nothing committed; FSM retries on its normal back-off. The main.ts backup handler classifies it on its own: info log with the code, no error banner, no toast (another device cleaning up is expected, not a failure) |
| Upload of a missing blob fails during re-check | `commitSnapshot` | Same as any step-1 upload failure |
| A hash to upload has no bytes from this run | `BackupService.pickBlobs` | `CorruptionError('BLOB_BYTES_MISSING', not retryable)` before step 2; nothing committed. Unreachable by construction (guard against a plan/bytes mismatch) |
| Snapshot index missing while planning | `BlobInventory.plan` | Fallback as above; logged as `blob_inventory_unavailable { code: 'INDEX_MISSING' }` (expected once on a fresh vault folder) |
| A queued job's predecessor fails | `JobQueue` | Next job still runs |
| Plugin unload with queued or running jobs | `JobQueue.close` | Running GC/retention stop before their next delete (signal); queued jobs do not run and settle with `JOB_QUEUE_CLOSED`, which every caller ignores silently (the backup handler books no failure); retention becomes due again next start. A backup already running is not aborted (out of scope) |
| Deadlock (job awaits a job) | design rule | Prevented by wiring: GC trigger is fire-and-forget; no service holds a JobQueue reference |

### Complex Logic (if applicable)

```
ALGORITHM: BlobInventory.plan(kind, candidates)
1. IF kind = 'full' OR cache is null:
     TRY  index ← snapshotIndexStore.read();  IF index = null → THROW NoIndex
          listing ← listStoredBlobs(content/)
          cache ← { referenced: referencedHashes(index), stored: hashes(listing) }
          debug blob_inventory_built { referenced, stored, reusable, list_requests, ms }
     CATCH e → info blob_inventory_unavailable { code: errCode(e) }; RETURN { toUpload: candidates, reused: ∅, fallback: true }
2. reusable ← cache.referenced ∩ cache.stored
3. RETURN planUploads(candidates, reusable) with fallback = false

ALGORITHM: BlobInventory.recheck(hashes)     # hashes = every hash the snapshot refers to
1. IF readGcLockState(...) = 'fresh' → debug blob_recheck_done { …, foreign_gc_lock: true }; THROW GcInProgressError
2. listing ← listStoredBlobs(content/)        # errors propagate
3. cache.stored ← hashes(listing)  (if cache exists)
4. missing ← hashes \ cache.stored
5. debug blob_recheck_done { checked: |hashes|, missing: |missing|, foreign_gc_lock: false, list_requests, ms }
6. RETURN missing

TRIGGER (commitSnapshot): run the re-check when reused ≠ ∅ OR the run is older than GC's age gate (5 min).
A short INC that reused nothing skips it: everything it refers to was either uploaded < 5 min ago
(protected by GC's age gate) or was already referenced by the previous snapshot.
```

## Deployment View

### Single Application Deployment

Ships in the plugin bundle (`main.js`) with the next release; no server component. Settings migrate on first load (1.2 → 1.3). Downgrading to 0.16.x reads every snapshot (format unchanged), but 0.16.x refuses the newer settings schema with `ConfigError('SCHEMA_INCOMPATIBLE')` and an upgrade hint (`Settings.ts` parseSettings) — the same behaviour every earlier settings bump (1.1, 1.2) had.

### Multi-Component Coordination (if applicable)

Not applicable. Other devices on an older version keep re-uploading on FULL; mixed versions are safe because the format is unchanged.

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
# Existing patterns used in this feature
- pattern: Pure core + thin I/O wrapper (spec 004 ChainCheck)
  relevance: HIGH
  why: "planUploads / referencedHashes are pure; BlobInventory owns I/O"
- pattern: Measured download (DropboxClient.downloadJsonMeasured, spec 004)
  relevance: MEDIUM
  why: "listFolderMeasured follows the same shape"
- pattern: Late-bound wiring in main.ts (indexRebuilder)
  relevance: MEDIUM
  why: "JobQueue and inventory invalidation are wired the same way"

# New patterns created for this feature
- pattern: Device-local job queue (JobQueue)
  relevance: HIGH
  why: "single place that defines which jobs may not overlap"
```

### User Interface & UX (if applicable)

No new UI. Visible changes: FULLs finish faster; the progress total during a FULL is the number of blobs actually uploaded; manual retention/GC commands may take longer to report while a backup finishes (their "running" notice is shown immediately as today).

#### UI Visualization Guide

Not applicable.

### System-Wide Patterns

- **Logging** (CON-3), all `debug` unless noted:
  - `blob_inventory_built { referenced, stored, reusable, list_requests, ms }`
  - `blob_inventory_unavailable { code }` — `info` (fallback is worth knowing at default level; code only)
  - `backup_blobs_planned { kind, planned, reused, upload }`
  - `blob_recheck_done { checked, missing, foreign_gc_lock, list_requests, ms }` (missing = re-uploaded)
  - `job_waited { job, behind, ms }` — `info` from 10 minutes of waiting
  - `full_committed` gains `reused_count`; `blob_count` now counts uploaded blobs (from the plan; blobs re-uploaded by the re-check are not counted)
  - `gc_aborted { deleted_count }`, `retention_aborted { pruned_count }` — `info`, only when unload aborts a clean-up job
  - `backup_deferred { code, kind, reason }` — `info`, a backup refused by a foreign `gc_lock` (`GC_IN_PROGRESS`); kind/reason are run enums
  - closed-queue family, `debug`, one per caller: `backup_dropped_queue_closed { code }`, `gc_sweep_dropped_queue_closed { code }`, `job_dropped_queue_closed { job }` (Commands), `maintenance_retention_dropped { code }`
  - `maintenance_retention_aborted` — `debug`, scheduler companion of `retention_aborted`
- **Error codes:** errors from listing/index reach logs only via the Logger's `error` reduction (#180).
- **Performance:** set intersections are O(n) over hashes; no extra vault reads.

### Multi-Component Patterns (if applicable)

Not applicable.

## Architecture Decisions

- [x] ADR-1 Reuse rule: a blob is reused only if the snapshot index references it **and** the `content/` listing contains it.
  - Rationale: index alone trusts referenced-but-missing blobs; listing alone reuses orphans GC is about to delete; intersection costs ~1 + N/2000 requests.
  - Trade-offs: a FULL refresh costs one index download (~3 MB on Privat-Test) plus the listing.
  - User confirmed: 2026-12-03 (README)

- [x] ADR-2 Inventory cache in memory: refreshed by every FULL, built lazily by the first INC after start, extended by local commits, invalidated after every local retention/GC job.
  - Rationale: INCs reuse without extra requests; staleness against other devices only loses reuse (additions) or is caught by the re-check (deletions).
  - Trade-offs: a few MB of hashes in memory; first INC after start pays one build.
  - User confirmed: 2026-12-03

- [x] ADR-3 `JobQueue` (FIFO, device-local) in its own module, wired in main.ts around: backup run, background retention (incl. its `last_retention_at` save), GC trigger, "Run retention now", "GC orphan content", "Repair backup index". Services stay unaware of it; a job never awaits another job; inventory invalidation runs inside the retention/GC jobs; `close()` on unload aborts the running job and drops queued ones, which settle silently. No timeout; waits of ≥ 10 min are logged at info level.
  - Rationale: one place defines exclusivity; no nested locking inside services, so retention → GC cannot deadlock. The index repair is queued because a rebuild overlapping a backup's index append can drop the new row (validation 2026-12-03).
  - Trade-offs: retention waits behind long backups and vice versa; the FSM shows "backing up" while a backup waits; a hung GC blocks backups until it settles or the plugin reloads (visible at info level).
  - User confirmed: 2026-12-03

- [x] ADR-4 Pre-commit re-check between step 1 and step 2: refuse (retryable `GC_IN_PROGRESS`) while another device holds a fresh `gc_lock`; otherwise list `content/` and upload every hash of the snapshot (reused or uploaded this run) that is missing. Runs when anything was reused or the run is older than GC's 5-minute age gate.
  - Rationale: covers blobs this run uploaded early as well as reused ones (a long or fallback FULL is exposed too); keeping the second conflict check as the last call before the manifest preserves ROB-001; a failure equals the crash-matrix row "step 1 done, before step 2". A running foreign sweep is the real cross-device window, so the lock check closes it; a foreign sweep that starts after the re-check and before our index append remains a documented residual risk.
  - Trade-offs: one vault-root listing plus a `content/` listing per FULL (~5–15 requests on Privat-Test); short INCs without reuse skip it.
  - User confirmed: 2026-12-03 (batch); revised after validation 2026-12-03 (scope, position, gc_lock — user confirmed)

- [x] ADR-5 INC upload candidates are the hashes of `manifest.files` (changed/new paths), not every file read from the queue; the inventory then filters them.
  - Rationale: today a formatter-only save of an unchanged file re-uploads its blob whenever another file changed in the same INC; this costs nothing to fix and is the base for PRD F3.
  - Trade-offs: none known; pure renames already carry no blob.
  - User confirmed: 2026-12-03 (batch)

- [x] ADR-6 Chain-limit default 150 (range 50–500 unchanged); settings schema 1.3 migrates a stored 200 to 150; other values kept.
  - Rationale: cheaper FULLs allow shorter chains; 150 is a cautious step given index growth per retained FULL (~0.8 MB index, ~2 MB manifest on Privat-Test).
  - Trade-offs: a user who deliberately chose 200 is moved to 150 (indistinguishable from the old default; accepted in the PRD).
  - User confirmed: 2026-12-03 (value 150)

- [x] ADR-7 Fallbacks: any failure while building the inventory (missing/corrupt index, listing error) falls back to uploading all candidates and logs `info blob_inventory_unavailable { code }`; a missing `content/` folder is an empty stored set, not an error.
  - Rationale: the feature is an optimisation; it must never make a backup fail that succeeds today.
  - Trade-offs: a broken index silently keeps FULLs slow (visible as an info line).
  - User confirmed: 2026-12-03 (batch)

- [x] ADR-8 Diagnostics: `listFolderMeasured` returns the request count (forwarded by `LazyDropboxProxy`); four new debug lines, one info line (`blob_inventory_unavailable`), `job_waited` at info from 10 min, and the `full_committed` extension listed under System-Wide Patterns; progress total = uploaded blobs (PRD Could-have, included because it is a one-line change).
  - Rationale: PRD F5 tracking table; mirrors spec 004's measured-download approach.
  - Trade-offs: `blob_count` in `full_committed` changes meaning (documented in troubleshooting.md). INC progress total becomes the number of blobs actually uploaded too.
  - User confirmed: 2026-12-03 (batch)

- [x] ADR-9 Spec 001 is corrected: ADR-5 states that protection against GC comes from the device-local JobQueue plus the pre-commit re-check (link to spec 005), and the crash matrix notes that a FULL's step 1 uploads only blobs not already reusable.
  - Rationale: PRD F6; the old wording claims a guarantee the code never had.
  - Trade-offs: none.
  - User confirmed: 2026-12-03 (batch)

- [x] ADR-10 GC and retention are abortable: `sweep(signal)` and `runIfDue/runNow(…, signal)` check the signal before each delete; `JobQueue.close()` aborts the running job on unload.
  - Rationale: without it a GC running at plugin reload keeps deleting while the new instance already backs up, breaking the device-local guarantee (validation 2026-12-03).
  - Trade-offs: small changes to GCService/RetentionService loops; an aborted GC leaves orphans for the next sweep (harmless). A backup running at unload is not aborted (unchanged). An aborted retention does not write `last_retention_at`, so it is due again at the next start.
  - User confirmed: 2026-12-03

## Quality Requirements

- **Performance:** On a vault with N stored blobs, building the inventory costs 1 index download + ⌈N/2000⌉ + 1 list requests; the re-check costs ⌈N/2000⌉ + 1. On Privat-Test (~6k blobs) a FULL with ≤ 5 % new content completes in < 5 min (PRD KPI). INCs without reuse issue zero extra requests once the cache is built.
- **Reliability:** No committed snapshot references a hash that was absent from the re-check listing; no snapshot is committed while a foreign `gc_lock` is fresh. Backup, retention, GC and the index repair never overlap on one device, also across a plugin reload (verified by JobQueue tests and integration tests for retention during a FULL, repair during a backup, and unload during GC).
- **Compatibility:** Snapshots written with reuse restore identically with 0.16.x code paths (unchanged format).
- **Privacy:** No new default-level log content except `blob_inventory_unavailable { code }`.

## Acceptance Criteria

**PRD F1 — FULL uploads only missing content**
- [ ] WHEN a FULL runs and every vault hash is referenced and stored, THE SYSTEM SHALL upload zero blobs and commit a manifest listing every vault file (F1 AC1)
- [ ] WHEN a FULL runs, THE SYSTEM SHALL upload exactly the candidate hashes outside `referenced ∩ stored` (F1 AC2, AC3, AC4)
- [ ] IF building the inventory fails, THEN THE SYSTEM SHALL upload every candidate and complete the FULL (F1 AC5)
- [ ] WHEN a file from a FULL with reused blobs is restored, THE SYSTEM SHALL produce bytes whose SHA-256 equals the manifest hash (F1 AC6)

**PRD F2 — no snapshot refers to deleted content**
- [ ] WHILE a backup job runs, THE SYSTEM SHALL start a retention, GC, "Run retention now", "GC orphan content" or "Repair backup index" job only after the backup job has settled (F2 AC1, AC2, AC9)
- [ ] WHILE a retention or GC job runs, THE SYSTEM SHALL start a backup job only after it has settled (F2 AC3)
- [ ] WHEN a FULL longer than the GC age gate is committed, THE SYSTEM SHALL have run no GC sweep on this device since the FULL started (F2 AC4)
- [ ] WHEN a hash the snapshot refers to is absent from the re-check listing, THE SYSTEM SHALL upload it before the second conflict check (F2 AC5)
- [ ] IF another device holds a fresh `gc_lock` at the re-check, THEN THE SYSTEM SHALL fail the run with retryable `GC_IN_PROGRESS` and commit nothing (F2 AC7)
- [ ] WHEN the plugin unloads during a GC or retention job, THE SYSTEM SHALL stop that job before its next delete and not start queued jobs (F2 AC8)
- [ ] IF the re-check listing fails, THEN THE SYSTEM SHALL write no manifest, index entry or HEAD and report a retryable failure (F2 AC6)

**PRD F3 — INC reuse**
- [ ] WHEN an INC's changed paths (copies, reverts) have hashes in `referenced ∩ stored`, THE SYSTEM SHALL record them without uploading those blobs (F3 AC1, AC2)
- [ ] THE SYSTEM SHALL use only the hashes of `manifest.files` as INC upload candidates (F3 AC3, ADR-5)
- [ ] WHEN an INC reused any blob or ran longer than the GC age gate, THE SYSTEM SHALL run the same re-check as a FULL before step 2 (F3 AC4)

**PRD F4 — chain-limit default**
- [ ] THE SYSTEM SHALL use 150 as `CHAIN_LIMIT_DEFAULT` for new settings (F4 AC1)
- [ ] WHEN settings with schema 1.2 and `chain_limit_incs = 200` load, THE SYSTEM SHALL migrate to 1.3 with 150 (F4 AC2)
- [ ] WHEN settings with schema 1.2 and any other valid limit load, THE SYSTEM SHALL keep the value (F4 AC3)
- [ ] THE SYSTEM SHALL keep the existing chain-limit description, which does not mention whole-vault uploads (F4 AC4 — already satisfied by `SETTINGS_CHAIN_LIMIT_DESC`)

**PRD F5 — diagnostics**
- [ ] WHERE Diagnostic logging is on, THE SYSTEM SHALL log `backup_blobs_planned`, `blob_inventory_built`, `blob_recheck_done` and `job_waited` with counts and durations only (F5 AC1–AC4)
- [ ] WHEN a job waited 10 minutes or longer, THE SYSTEM SHALL log `job_waited` at info level with kind and duration only (F5 AC5)
- [ ] WHERE Diagnostic logging is off, THE SYSTEM SHALL emit none of the debug lines; default level shows at most `blob_inventory_unavailable { code }` and long `job_waited` (F5 AC6)

**PRD F6 — design record**
- [ ] THE SYSTEM's spec 001 `solution.md` ADR-5 SHALL describe the JobQueue + re-check guarantee and link spec 005 (F6 AC1)

## Risks and Technical Debt

### Known Technical Issues

- Snapshot index rows can be lost when two devices append at the same time (read-modify-write); such a snapshot's blobs are not "referenced" in the inventory → they are re-uploaded rather than reused (safe).
- Other devices' retention/GC are not serialised with this device's backup. The re-check refuses to commit during a foreign sweep; a sweep that starts after the re-check remains a residual risk (PRD Won't Have, Risks).
- A backup running at plugin unload is not aborted (unchanged from today); the new instance's queue does not know it.

### Technical Debt

- `BackupService.ts` grows by roughly 30 lines; the split is tracked in #181.
- `SnapshotIndexStore.read()` has no cache; the inventory adds one more full index download per FULL. A shared index cache is out of scope.

### Implementation Gotchas

- `listFolder` on `content/` returns up to 256 folder entries (`<hh>/`); the inventory filters `tag === 'file'` and a 64-hex name. GC does **not** filter on hex (`GCService.ts:208-210`) and its tests use non-hex names (`tests/services/gc-service.test.ts:36-38`) — keep GC's own listing and filter.
- GC fails today when `content/` is missing (`PATH_NOT_FOUND` from `listFolder`); keep that. Only the inventory maps it to an empty set.
- Test fakes implement only `listFolder` (`tests/services/gc-service.test.ts:107`, `tests/services/repair-service.test.ts:89`, `tests/integration/_harness.ts:117`); add `listFolderMeasured` to the harness fake used by BackupService/inventory tests.
- `LazyDropboxProxy` (`src/main.ts:84-129`) needs a `listFolderMeasured` forwarder; the `as unknown as DropboxClient` cast hides a missing one until runtime.
- `listFolder` retries restart the pagination from the first page; `requests` must count the pages of the successful attempt.
- `commitSnapshot` must call `recordCommitted` only after step 4 succeeded, otherwise a failed commit would mark blobs as referenced.
- The BACKUP_RUNNING handler calls `scheduleRetentionIfDue()` after the backup job has settled; the enqueued retention therefore runs after the backup (FIFO) — keep that call outside the backup job so it cannot wait for itself.
- `MaintenanceScheduler`'s abort-on-unload stays; `JobQueue.close()` additionally aborts the running job's signal and drops jobs not yet started.
- The BACKUP_RUNNING handler's catch must check `JOB_QUEUE_CLOSED` first and return silently (no failure booking, no banner, no FSM call on an unloaded plugin).

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| Blob | File content stored once on Dropbox under its SHA-256 | `content/<hh>/<hash>` |
| Referenced | A blob hash listed in some retained snapshot's `blob_hashes` | snapshot index |
| Stored | A blob present in the `content/` listing | Dropbox |
| Reusable | Referenced and stored | upload skipped |
| Clean-up job | Retention (deletes snapshots) or GC (deletes unreferenced blobs) | JobQueue |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| Inventory | In-memory referenced/stored sets held by `BlobInventory` | ADR-2 |
| Re-check | Fresh listing of `content/` before manifest upload | ADR-4 |
| Age gate | GC rule that spares blobs modified within ±5 min of the sweep start | GCService |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| `list_folder` / `list_folder/continue` | Dropbox paginated folder listing | DropboxClient.listFolderMeasured |
| `JobKind` | `'backup' \| 'retention' \| 'retention_manual' \| 'gc' \| 'gc_manual' \| 'repair'` | JobQueue |
