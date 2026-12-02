---
title: "Bounded backup chains and backup diagnostics"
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

- **CON-1 Privacy (MiYo constitution L1/L2, spec 001 solution.md:1267-1273):** default-mode logs carry no paths, hashes, content, fingerprinting counts or verbatim error messages. New log lines are `debug` only (emitted only with **Advanced → Diagnostic logging** on); existing `info`/`warn`/`error` lines may gain only codes, kind, reason, ids and durations, never new detail (troubleshooting.md:24 two-level rule for new lines). Logs stay console-only.
- **CON-2 Main thread (constitution L1 Performance):** counting the chain and checking it must not download manifests per link; chain arithmetic is O(chain length) in memory.
- **CON-3 Backward compatibility:** existing remote layouts, `snapshot_index.json`, local `index.json` and `data.json` keep working. Settings change goes through the registered migration chain (`SETTINGS_MIGRATIONS`, ROB-006).
- **CON-4 FULL cost unchanged in this spec:** a FULL re-uploads every unique blob (`collectNewBlobs` + `uploadBlob` with `mode: 'overwrite'`, BackupService.ts:1014-1048). Making FULLs skip blobs already on Dropbox is a separate issue (decided 2026-12-02); the default chain limit is chosen with today's FULL cost.
- **CON-5 Dropbox rate limits are shared** between backup, browser and restore (single rate-limit gate in DropboxClient).
- **CON-6 Lint/type rules:** `eslint-plugin-obsidianmd` + type-aware `@typescript-eslint` (bot parity), `obsidianmd/prefer-window-timers`, zero warnings.

## Implementation Context

### Required Context Sources

#### Documentation Context

```yaml
# Internal documentation and patterns
- doc: docs/XDD/specs/004-chain-depth-cap/requirements.md
  relevance: CRITICAL
  why: "PRD — features F1–F8 and their acceptance criteria"

- doc: docs/XDD/specs/001-archivist-plugin/solution.md
  relevance: HIGH
  why: "Logging rules (L1164, L1267-1273), chain model, crash-safe commit protocol"

- doc: docs/XDD/specs/003-persistent-manifest-cache/solution.md
  relevance: MEDIUM
  why: "ManifestCache index ownership (ADR-4: commits append to the cached index)"

- doc: docs/troubleshooting.md
  relevance: HIGH
  why: "User-facing catalogue of log lines (L164-230); new events must be added"

- doc: docs/settings-reference.md
  relevance: HIGH
  why: "L22-24 claims chain length stays manageable; new setting must be documented"

- doc: docs/ai/memory/troubleshooting.md
  relevance: MEDIUM
  why: "Two-level logging rule; diagnostic flag must be read through cachedRef.settings"
```

#### Code Context

```yaml
- file: src/services/BackupService.ts
  relevance: CRITICAL
  why: "runFull (L392-497), runIncremental chain check (L515-575), walkChainToFull (L892-980), constants (L78-95)"

- file: src/services/SchedulerFSM.ts
  relevance: HIGH
  why: "PendingBackup (L80-82), triggerBackupNow (L270-283), tick (L350-408), isScheduledFullOverdue (L472-494)"

- file: src/main.ts
  relevance: HIGH
  why: "FSM wiring (L660-700), backup run + success/failure handling (L705-860), BackupBrowserView construction (L1377)"

- file: src/model/Settings.ts
  relevance: HIGH
  why: "ScheduleSettings, DEFAULT_SETTINGS, guards, SETTINGS_MIGRATIONS (schema 1.1 → 1.2)"

- file: src/ui/settings/sections/BackupSchedule.ts
  relevance: MEDIUM
  why: "Declarative number field pattern (startup_grace_minutes, L125-138)"

- file: src/services/ManifestCache.ts
  relevance: MEDIUM
  why: "listSnapshotsNewestFirst (L177) — session-cached snapshot index entries"

- file: src/services/ManifestFetch.ts
  relevance: MEDIUM
  why: "fetchSnapshotIndex + snapshot_index_loaded line (L18-30)"

- file: src/infra/DropboxClient.ts
  relevance: MEDIUM
  why: "downloadJson (L446-463), listFolder with pagination (L466-485)"

- file: src/ui/BackupBrowserView.ts
  relevance: MEDIUM
  why: "BackupBrowserDeps (L71-95), _loadInitialSnapshots (L835-854), _refreshSnapshots (L937-981)"

- file: src/ui/DiagnosticsModal.ts
  relevance: LOW
  why: "chainDepthFromIndex (L66-85) — existing index-only chain arithmetic, reused"

- file: tests/services/backup-service.test.ts
  relevance: HIGH
  why: "seedChain / makeCapturingLogger / chain-walk tests (L2187-2398)"
```

#### External APIs (if applicable)

```yaml
- service: Dropbox API v2
  doc: https://www.dropbox.com/developers/documentation/http/documentation#files-list_folder
  relevance: MEDIUM
  why: "files/list_folder(+continue) replaces per-link files/download in the start-up chain check; already wrapped by DropboxClient.listFolder"
```

### Implementation Boundaries

- **Must Preserve:** crash-safe commit protocol; damage detection for missing / looping / schema-invalid links (banner + recovery FULL); FSM states and the scheduled/catch-up/preflight logic; existing log event names and fields added by PR #147 (only additive changes); `lastErrorRef` content for the ErrorDetailsModal (local UI, user-opened).
- **Can Modify:** `walkChainToFull` internals and its constants; `runFull`/`runIncremental` options and result; `PendingBackup` reason union; `isScheduledFullOverdue` return type; `backup_failed` payloads; `BackupBrowserDeps`; `fetchSnapshotIndex`.
- **Must Not Touch:** blob upload strategy of FULL (CON-4); retention/GC; ManifestCache tiers; restore algorithm.

### External Interfaces

#### System Context Diagram

```mermaid
graph TB
    User[Vault owner] -->|settings, Force full backup| Plugin[Archivist plugin]
    Maintainer[Maintainer] -->|reads console with Diagnostic logging| Console[Dev console]
    Plugin -->|list_folder snapshots/, download manifests and index, upload blobs| Dropbox[(Dropbox app folder)]
    Plugin -->|debug / info / error lines| Console
    Plugin -->|data.json, index.json| Local[(Plugin data dir)]
```

#### Interface Specifications

```yaml
# Inbound Interfaces (what calls this system)
inbound:
  - name: "Settings tab — Backup schedule section"
    type: Obsidian settings UI
    format: number field
    authentication: none (local)
    data_flow: "User sets schedule.chain_limit_incs (50–500)"

  - name: "Command: Force full backup now"
    type: Obsidian command
    data_flow: "FSM.triggerBackupNow('full') → reason 'manual'"

# Outbound Interfaces (what this system calls)
outbound:
  - name: "Dropbox files/list_folder (+continue)"
    type: HTTPS via DropboxClient.listFolder
    format: JSON
    authentication: OAuth2 (existing)
    data_flow: "List <prefix>/snapshots/ once per session for the chain check"
    criticality: MEDIUM

  - name: "Dropbox files/download (snapshot_index.json)"
    type: HTTPS via DropboxClient
    data_flow: "Existing; now also reports byte size and separate parse time"
    criticality: LOW

# Data Interfaces
data:
  - name: "data.json settings"
    type: Obsidian plugin data
    connection: PluginStore.loadSettings / saveSettings
    data_flow: "New field schedule.chain_limit_incs; schema 1.1 → 1.2"
```

### Cross-Component Boundaries (if applicable)

None — single repository, no cross-repo contract affected. No handoff needed.

### Project Commands

```bash
# Core Commands (discovered from package.json)
Install: npm ci
Typecheck: npm run typecheck   # tsc --noEmit
Build:   npm run build         # tsc --noEmit && node esbuild.config.mjs
Test:    npm test              # vitest run
Lint:    npm run lint          # eslint --max-warnings 0 src/ manifest.json LICENSE package.json && stylelint styles.css
Dev:     npm run dev           # esbuild watch
```

## Solution Strategy

- **Architecture pattern:** existing layered plugin (UI → services → infra). No new layer; behaviour is added inside the services that already own each decision.
- **Integration approach:**
  1. **BackupService owns the chain.** It already decides when an incremental run is promoted to a FULL (no index, broken chain). It gains a third promotion — chain length ≥ limit — and tracks the chain length in memory, seeded by the once-per-session chain check.
  2. **The chain check becomes listing-based** (ADR-2): one paginated `list_folder` of `snapshots/` plus parent links from the session-cached snapshot index, instead of one download per link. Length alone is never damage.
  3. **Every run reports what actually ran.** `runIncremental` may run a FULL; the effective kind and reason flow back to `main.ts` so notices, scheduler state and log lines are right (ADR-4).
  4. **Diagnostics are additive `debug` lines** at the points that already own the data (FSM, BackupService, BackupBrowserView, ManifestFetch).
- **Justification:** keeps each decision where its data lives (CON-2), touches no persisted remote format (CON-3), and leaves FULL cost for its own issue (CON-4).
- **Key decisions:** ADR-1 … ADR-8 below.

## Building Block View

### Components

```mermaid
graph LR
    Settings[Settings model + migration 1.2] --> BSS[BackupSchedule settings section]
    Settings --> BS[BackupService]
    FSM[SchedulerFSM] -->|pending kind + reason| Main[main.ts run wiring]
    Main -->|runFull reason / runIncremental| BS
    BS -->|chain check| CC[ChainCheck]
    CC -->|list_folder| DBX[DropboxClient]
    CC -->|index entries| MC[ManifestCache]
    BS -->|BackupRunResult kind+reason| Main
    Main -->|lastCommitRef, notices, backup_failed| Logger
    FSM -->|full_decision| Logger
    BS -->|full_started / full_phase / full_committed / full_failed / chain_limit_reached| Logger
    BBV[BackupBrowserView] -->|browser_snapshots_rendered| Logger
    MF[ManifestFetch] -->|snapshot_index_loaded + bytes| Logger
    DBX -->|downloadJsonMeasured| MF
```

| Component | Responsibility in this spec | PRD features owned |
|---|---|---|
| FullReason types (`src/model/FullReason.ts`, new) | Single definition of FULL reasons | F7 (vocabulary) |
| Settings model (`src/model/Settings.ts`) | `schedule.chain_limit_incs` field, default, guard, migration 1.1 → 1.2 | F2 (storage, validation of persisted value) |
| BackupSchedule section (`src/ui/settings/sections/BackupSchedule.ts`) | Number field with range 50–500 and description | F2 (UI, rejection of out-of-range input) |
| ChainCheck (`src/services/ChainCheck.ts`, new) | Listing-based, length-agnostic chain verification; pure walk over index entries + existing-id set | F3 |
| BackupService | Chain length tracking, chain-limit promotion, FULL reason, FULL lifecycle lines, effective kind in result | F1, F7 |
| SchedulerFSM | `'manual'` reason; overdue reason codes; `full_decision` line on change | F6, F7 (manual reason source) |
| main.ts run wiring | Book effective kind (lastCommitRef, toast, banner), privacy-safe `backup_failed` | F4, F5 |
| BackupBrowserView | `browser_snapshots_rendered` timing | F8 |
| ManifestFetch + DropboxClient | Index bytes, true download vs parse time | F8 |

### Directory Map

**Component**: obsidian-archivist (single plugin)

```
src/
├── model/
│   ├── FullReason.ts               # NEW: FullReason / FsmFullReason types (ADR-7)
│   └── Settings.ts                 # MODIFY: ScheduleSettings.chain_limit_incs, default 200, guard, migration 1.1→1.2, CHAIN_LIMIT_MIN/MAX
├── services/
│   ├── ChainCheck.ts               # NEW: checkChain() — listing + index based chain verification (pure core + thin I/O wrapper)
│   ├── BackupService.ts            # MODIFY: use ChainCheck; chainLength tracking; chain_limit promotion; runFull reason; lifecycle lines; result kind/reason
│   ├── SchedulerFSM.ts             # MODIFY: PendingBackup reason 'manual'; overdueStatus() reason codes; full_decision on change
│   └── ManifestFetch.ts            # MODIFY: snapshot_index_loaded gains bytes; download/parse split
├── infra/
│   └── DropboxClient.ts            # MODIFY: downloadJsonMeasured() (bytes + download/parse ms, same error classification)
├── ui/
│   ├── BackupBrowserView.ts        # MODIFY: optional logger + clock in deps; browser_snapshots_rendered
│   ├── settings/sections/BackupSchedule.ts  # MODIFY: chain limit number field
│   └── strings.ts                  # MODIFY: setting label + description
└── main.ts                         # MODIFY: wire listSnapshotEntries + logger (BackupService, BackupBrowserView); book effective kind; backup_failed payloads; LazyDropboxProxy forwarder
docs/
├── settings-reference.md           # MODIFY: chain limit setting; fix L22-24 claim
├── configuration.md                # MODIFY: Backup schedule table (L22-34) gains the setting
├── architecture-overview.md        # MODIFY: L72-73 — corrupt manifest content is caught on read, not at start-up
├── troubleshooting.md              # MODIFY: new log lines; banner now means real damage only
├── troubleshooting/dropbox-corruption.md  # MODIFY: L45-50 backup_failed example without message
└── CHANGELOG via semantic-release  # (automatic)
tests/
├── services/chain-check.test.ts    # NEW
├── services/backup-service.test.ts # MODIFY
├── services/scheduler-fsm.test.ts  # MODIFY
├── model/settings*.test.ts         # MODIFY (migration + guard)
├── services/manifest-fetch / manifest-cache tests  # MODIFY (bytes field)
├── ui/backup-browser*.test.ts      # MODIFY (rendered line)
└── main-level wiring test where one exists for backup_failed / booking  # MODIFY or NEW
```

### Interface Specifications

#### Interface Documentation References

```yaml
interfaces:
  - name: "Logger"
    doc: src/infra/Logger.ts
    relevance: HIGH
    sections: [debug gate L96-99, redaction L24-58, error normalisation L60-70]
  - name: "Log line catalogue"
    doc: docs/troubleshooting.md
    relevance: HIGH
    sections: [L164-230]
```

#### Data Storage Changes

No remote or database change. One local settings change:

```yaml
data.json (settings):
  schema_version: '1.1' → '1.2'
  schedule:
    ADD chain_limit_incs: integer, 50 ≤ n ≤ 500, default 200
  migration '1.1' → '1.2': schedule = { chain_limit_incs: 200, ...old.schedule }, schema_version = '1.2'
  guard: isScheduleSettings requires Number.isInteger(chain_limit_incs) && 50 ≤ n ≤ 500
  normalisation: parseSettings today falls back to DEFAULT_SETTINGS (whole blob, with .bak) when the
    post-migration shape fails the guard. To avoid resetting all user settings for one bad field,
    parseSettings applies normalizeChainLimit() after migrations and before the guard: a missing,
    non-integer or out-of-range schedule.chain_limit_incs is replaced by 200 (PRD edge case
    "invalid limit → default"). Pure function in Settings.ts, unit-tested.
```

No change to `index.json` (LocalIndex) or `snapshot_index.json`: chain length lives in memory only (ADR-3).

#### Internal API Changes

```yaml
BackupService:
  runFull(opts?: { exclusionsApplied?: string[] | null; reason?: FullReason }): Promise<BackupRunResult>
    reason default: 'scheduled' (keeps existing callers/tests valid)
  runIncremental(opts?): Promise<BackupRunResult>   # unchanged signature
  BackupRunResult:
    filesWritten: number
    committed?: CommittedSnapshot
    ADD kind: 'full' | 'inc'           # what actually ran
    ADD fullReason: FullReason | null  # set when kind === 'full'
  BackupServiceDeps:
    ADD listSnapshotEntries?: () => Promise<SnapshotIndexEntry[]>   # session-cached index (ManifestCache)
    ADD onRunKindResolved?: (kind: 'full' | 'inc', reason: FullReason | null) => void
        # fired once per run, before work starts, so main.ts can attribute a failure correctly
    CHANGE onChainCorruptionDetected info: ADD reason: ChainDamageReason

# src/model/FullReason.ts (new, Phase 1) — single definition shared by FSM and BackupService
FullReason = 'scheduled' | 'catchup' | 'manual' | 'chain_limit' | 'chain_repair'
FsmFullReason = Extract<FullReason, 'scheduled' | 'catchup' | 'manual'>
ChainDamageReason = 'missing_manifest' | 'cycle' | 'invalid_schema'   # exported from ChainCheck.ts

ChainCheck (new module):
  checkChainCore(input: {
    startId: string
    entries: ReadonlyMap<string, { type: 'full' | 'inc'; parent_id: string | null }>
    existingIds: ReadonlySet<string>
    maxDepth: number                     # loop guard, CHAIN_CHECK_MAX_DEPTH = 10_000
  }): ChainCheckStep   # pure
  ChainCheckStep = ChainCheckResult | { status: 'needs_manifest'; id: string; incsSoFar: number }
  checkChain(deps: { dropbox, vaultPrefix, listSnapshotEntries? }, startId): Promise<{ result: ChainCheckResult; stats: ChainCheckStats }>
  ChainCheckStats = { list_calls: number; manifest_downloads: number }   # list_calls counts DropboxClient.listFolder calls (it paginates internally)
  ChainCheckResult =
    | { status: 'intact'; length: number }          # length = INCs from startId to its FULL
    | { status: 'too_long'; lengthAtLeast: number }  # loop guard hit; NOT damage
    | { status: 'damaged'; reason: ChainDamageReason; missingId: string | null; referrerId: string; walkedDepth: number }

SchedulerFSM:
  PendingBackup = { type: 'inc' } | { type: 'full'; reason: 'scheduled' | 'catchup' | 'manual' }
  triggerBackupNow('full') → reason 'manual'
  private overdueStatus(): { overdue: boolean; reason: OverdueReason }
  OverdueReason = 'no_last_full' | 'not_yet_due' | 'skipped_cycle' | 'served_by_preflight_start' | 'overdue'
  isScheduledFullOverdue() kept as overdueStatus().overdue

DropboxClient:
  ADD downloadJsonMeasured<T>(path, opts?): Promise<{ value: T; bytes: number; downloadMs: number; parseMs: number }>
    # same runOp + error classification as downloadJson; downloadJson becomes a thin wrapper
```

#### Application Data Models

```pseudocode
ENTITY: ScheduleSettings (MODIFIED)
  FIELDS: ... existing ..., chain_limit_incs: number  // 50–500, default 200

ENTITY: BackupService runtime state (MODIFIED, in memory only)
  FIELDS:
    chainLength: number | null   // INCs since the FULL of the newest snapshot; null = unknown (before first check)
  BEHAVIOURS:
    after chain check intact → chainLength = result.length
    after chain check too_long → chainLength = result.lengthAtLeast
    after committed FULL → chainLength = 0
    after committed INC → chainLength = chainLength + 1 (if known)
    no-change INC → unchanged

ENTITY: SchedulerFSM runtime state (MODIFIED, in memory only)
  FIELDS:
    lastFullDecision: string | null  // `${decision}:${reason}:${last_full_at}` of the last logged decision.
                                     // last_full_at in the key means any FULL booked by main.ts (incl.
                                     // chain_limit / chain_repair, which the FSM never sees as pending)
                                     // changes the key, so the next decision is logged without a reset hook.
```

#### Integration Points

```yaml
# Inter-Component Communication
- from: main.ts
  to: BackupService
  protocol: method call
  data_flow: "runFull({reason}) for FSM FULLs; runIncremental() for INCs; onRunKindResolved callback records effective kind/reason"

- from: BackupService
  to: ChainCheck → ManifestCache.listSnapshotsNewestFirst / DropboxClient.listFolder
  protocol: method call
  data_flow: "Index entries (session-cached, no extra download when the cache is warm) + one paginated listing"

# External System Integration
Dropbox:
  - integration: "files/list_folder on <prefix>/snapshots/ (flat folder of <id>.json)"
  - critical_data: [manifest file names]
```

### Implementation Examples

#### Example: Chain check core (pure)

**Why this example**: the core decides damage vs length; it is the security-relevant logic of F3.

```typescript
// src/services/ChainCheck.ts — pure core, no I/O
export function checkChainCore(input: ChainCheckInput): ChainCheckStep {
  const { startId, entries, existingIds, maxDepth } = input;
  const seen = new Set<string>();
  let cursor: string | null = startId;
  let referrer = startId;
  let incs = 0;
  while (cursor !== null) {
    if (incs >= maxDepth) return { status: 'too_long', lengthAtLeast: incs };
    if (seen.has(cursor)) return damaged('cycle', cursor, referrer, incs);
    seen.add(cursor);
    if (!existingIds.has(cursor)) return damaged('missing_manifest', cursor, referrer, incs);
    const entry = entries.get(cursor);
    if (!entry) return { status: 'needs_manifest', id: cursor, incsSoFar: incs }; // index stale → caller downloads this one manifest
    if (entry.type === 'full') return { status: 'intact', length: incs };
    if (entry.parent_id === null) return damaged('invalid_schema', null, cursor, incs);
    incs += 1;
    referrer = cursor;
    cursor = entry.parent_id;
  }
  return damaged('invalid_schema', null, referrer, incs);
}
```

The I/O wrapper `checkChain`:

- **With `listSnapshotEntries`** (production): lists `snapshots/` once via `DropboxClient.listFolder` (filter `tag === 'file' && path.endsWith('.json')`; ids = base names without `.json`, compared **case-insensitively** because `listFolder` returns `path_display`), loads the index entries, runs the core, and resolves each `needs_manifest` step by downloading that single manifest and inserting it into the entry map before resuming. A downloaded manifest that is `PATH_NOT_FOUND` → `damaged missing_manifest`.
- **Without `listSnapshotEntries`** (tests, wiring absent): does **not** list; walks link by link with downloads exactly as today (existence = download succeeds), minus the length cap. Existing test fakes without `listFolder` keep working.
- Listing `PATH_NOT_FOUND` → empty id set → the start id is missing → `damaged missing_manifest` (banner + `chain_repair` FULL): a missing `snapshots/` folder with a local index is real damage. Any other listing or download error propagates (run fails as transient; the check is retried on the next INC — same as today).
- Damage located beyond the 10 000-link loop guard is reported as `too_long`, not detected at start-up; it is caught when that manifest is read (ManifestCache validation). Unreachable in practice: the highest limit is 500.

**Traced walkthrough** (limit 200, ids shortened):

| Case | entries (id → type, parent) | existingIds | Result |
|---|---|---|---|
| Normal | i3→inc,i2; i2→inc,i1; i1→inc,F; F→full | {i3,i2,i1,F} | intact, length 3 |
| Long, intact (Privat-Test) | 670 INCs → F | all present | intact, length 670 → next run is a chain-limit FULL, no banner |
| Missing manifest | i3→i2→i1→F | {i3,i1,F} | damaged missing_manifest, missingId i2, referrer i3 → banner + chain_repair FULL |
| Cycle | i2→inc,i1; i1→inc,i2 | {i2,i1} | damaged cycle |
| Stale index | i4 absent from entries; i4 exists | {i4,i3,…} | needs_manifest i4 → download → parent i3 → continue |
| Damage inside a long chain | 670 INCs → F, link at depth 400 absent | all but that link | damaged missing_manifest → damage wins: banner + chain_repair FULL |
| Boundary | exactly 10 000 INCs → F | all present | too_long, lengthAtLeast 10 000 (guard checked before the FULL test; harmless) |

#### Example: Chain-limit promotion in runIncremental

```typescript
// after the empty-queue and empty-after-reconcile short-circuits (BackupService.ts ~L620-630),
// before progress.start({ kind: 'inc' }) (~L640)
const limit = settings.schedule.chain_limit_incs;
if (this.chainLength !== null && this.chainLength >= limit) {
  this.logger.debug('chain_limit_reached', { chain_length: this.chainLength, limit });
  return this.runFull({ ...opts, reason: 'chain_limit' });
}
```

Placement detail: the promotion sits **after** the two "nothing to back up" short-circuits, so an empty queue never starts a chain-limit FULL — including a manual "Back up now" (`triggerBackupNow('inc')` enters BACKUP_RUNNING without a queue check). It sits **before** `progress.start({kind:'inc'})` so `runFull` owns progress start/end alone.

**Kind resolution order in `runIncremental`** (each FULL path calls `onRunKindResolved` exactly once, before any progress/upload):
1. Local index `null`, **or** index present with both `last_inc_snapshot_id` and `last_full_snapshot_id` null (today's `parentId === null` delegation at ~L690-695, moved up here) → FULL, reason `catchup` (first backup; matches the FSM's `catchup_flagged_fresh_install`).
2. Once-per-session chain check → `damaged` → banner + FULL, reason `chain_repair`.
3. Empty-queue / empty-after-reconcile short-circuits → return `{kind:'inc', filesWritten:0}` (no `onRunKindResolved` needed: nothing can fail after it).
4. `chainLength ≥ limit` → FULL, reason `chain_limit`.
5. Otherwise `onRunKindResolved('inc', null)` and the INC proceeds. A failed chain-limit FULL leaves `chainLength` unchanged, so the next INC attempt is again a FULL (F1 AC5). A lowered limit applies on the next run because settings are re-read per run (F2 AC4).

#### Test Examples as Interface Documentation

```typescript
it('treats an intact 670-INC chain as length, not damage', async () => {
  const h = makeHarness({ onChainCorruptionDetected: spy, chainLimit: 200 });
  seedChain(h.dropbox, 670);           // id scheme must stay valid > 99 INCs (see Gotchas)
  const result = await h.service.runIncremental();
  expect(spy).not.toHaveBeenCalled();
  expect(result.kind).toBe('full');
  expect(result.fullReason).toBe('chain_limit');
  expect(h.logger.warn).not.toHaveBeenCalledWith('dropbox_chain_broken_falling_back_to_full', expect.anything());
});
```

## Runtime View

### Primary Flow

#### Primary Flow: INC due while the chain is at the limit

1. FSM `tick()` sees pending changes and an elapsed batch window → `pendingBackup = { type: 'inc' }` → BACKUP_RUNNING.
2. `main.ts` logs `backup_run_started {kind:'inc', reason:null}` and calls `runIncremental()` through `runBackupWithCache`.
3. First run of the session: `checkChain` → intact, length 200 → `chainLength = 200`.
4. `chainLength ≥ chain_limit_incs` → `debug chain_limit_reached` → `onRunKindResolved('full','chain_limit')` → `runFull({reason:'chain_limit'})`.
5. `runFull` logs `full_started`, `full_phase` ×3, commits, logs `full_committed`; `chainLength = 0`; returns `{kind:'full', fullReason:'chain_limit', …}`.
6. `main.ts` books `lastCommitRef.full = now; inc = null`, shows the FULL toast, logs `backup_run_done {kind:'full', reason:'chain_limit', …}`, calls `fsm.onBackupSuccess()`.

```mermaid
sequenceDiagram
    participant FSM as SchedulerFSM
    participant Main as main.ts
    participant BS as BackupService
    participant CC as ChainCheck
    participant DBX as Dropbox
    FSM->>Main: BACKUP_RUNNING {inc}
    Main->>BS: runIncremental()
    BS->>CC: checkChain(startId) [once per session]
    CC->>DBX: list_folder snapshots/
    CC-->>BS: intact, length 200
    BS->>Main: onRunKindResolved(full, chain_limit)
    BS->>BS: runFull({reason: chain_limit})
    BS->>DBX: upload blobs, commit
    BS-->>Main: {kind: full, fullReason: chain_limit}
    Main->>FSM: onBackupSuccess()
```

**Scheduled FULL due when the limit is reached:** the FSM's tick picks the scheduled FULL first (step 2 before step 4), so `main.ts` calls `runFull({reason:'scheduled'})` directly — one FULL, reason `scheduled`; `chainLength` resets to 0, no chain-limit FULL follows.

### Error Handling

| Situation | Behaviour | Log |
|---|---|---|
| Chain damaged (missing / cycle / invalid_schema) | Banner `CHAIN_RECOVERY` (unchanged copy) + `runFull({reason:'chain_repair'})` | `warn dropbox_chain_broken_falling_back_to_full` — existing fields, `reason` now only ever a damage reason |
| `snapshots/` folder missing (listing `PATH_NOT_FOUND`) | Treated as `damaged missing_manifest` | as above |
| Chain `too_long` (loop guard 10 000) | No banner, no warn; `chainLength = lengthAtLeast` → chain-limit FULL | `debug chain_check_done` |
| Listing / download network error during check | Propagates before `onRunKindResolved`; `main.ts` attributes the failure to the FSM's pending kind and reason (`inc`, `null`); check retried next INC | `error backup_failed {kind:'inc', reason:null, …}` (privacy-safe) |
| FULL fails (any reason) | Existing failure handling; kind/reason from `onRunKindResolved` | `error backup_failed {code, kind, reason, ms, permanent}` + `debug backup_failed_detail {code, message, stack}` + `debug full_failed {reason, code, ms}` |
| Permanent ConfigError | Unchanged (BLOCKED), now without message/stack at `error` | as above, `permanent: true` |
| Invalid stored `chain_limit_incs` | Default 200 | none |

### Complex Logic (if applicable)

**FSM decision logging (F6).** On each `tick()` (and in `recoverOnStartup`) the FSM derives a `(decision, reason)` pair and logs only when it differs from the last one:

| Situation | decision | reason |
|---|---|---|
| `now >= scheduled` | `full_due` | `scheduled` |
| catch-up pending | `full_due` | `catchup` |
| otherwise | `full_not_due` | `overdueStatus().reason` ∈ `not_yet_due`, `skipped_cycle`, `served_by_preflight_start`, `no_last_full` |

Payload: `full_decision {decision, reason, last_full_at, next_scheduled_at}`. The chain-limit decision is logged by BackupService (`chain_limit_reached`) because that is where it is taken (ADR-3). With a tick every 60 s and no change, nothing is written.

## Deployment View

### Single Application Deployment

- **Environment:** Obsidian desktop plugin (`isDesktopOnly`), released via semantic-release as a minor version (new setting → `feat:`).
- **Configuration:** new setting `schedule.chain_limit_incs` (default 200); settings migration 1.1 → 1.2 runs on first load.
- **Dependencies:** none added.
- **Performance:** start-up chain check drops from N downloads to ⌈snapshots/2000⌉ list calls (+ the session index load that the Backup Browser already needs).

### Multi-Component Coordination (if applicable)

Not applicable — no other MiYo component reads Archivist's settings or logs.

## Cross-Cutting Concepts

### Pattern Documentation

```yaml
# Existing patterns used in this feature
- pattern: "Diagnostic-gated debug logging, snake_case events, units in field names"
  relevance: CRITICAL
  why: "All new lines (CON-1)"
- pattern: "Injected deps + optional callbacks (onChainCorruptionDetected)"
  relevance: HIGH
  why: "listSnapshotEntries, onRunKindResolved, BackupBrowserDeps.logger"
- pattern: "Settings migration chain (SETTINGS_MIGRATIONS, ROB-006)"
  relevance: HIGH
  why: "schema 1.2"
- pattern: "Declarative settings number field"
  relevance: MEDIUM
  why: "chain limit UI"

# New patterns created for this feature
- pattern: "Pure core + thin I/O wrapper (ChainCheck)"
  relevance: MEDIUM
  why: "Damage-vs-length rule testable without Dropbox fakes (constitution: domain logic testable without I/O)"
```

### User Interface & UX (if applicable)

One new row in **Settings → Backup schedule**, after the incremental interval:

```
┌──────────────────────────────────────────────────────────────┐
│ Full backup after incremental backups            [   200   ] │
│ Start a new chain with a full backup after this many          │
│ incremental backups. Lower values keep restores fast, higher  │
│ values mean fewer full backups. 50–500.                       │
└──────────────────────────────────────────────────────────────┘
```

- Sentence case (obsidianmd rule); strings in `src/ui/strings.ts`.
- Out-of-range or non-numeric input: the declarative host rejects NaN and values outside `min`/`max` (DefinitionBuilderHost.ts:120-131) but **not** non-integers, so the field also passes `validate: (n) => Number.isInteger(n) ? null : S.SETTINGS_CHAIN_LIMIT_INTEGER` (sentence-case message in `strings.ts`). The stored value stays unchanged (F2 AC3).
- No new banner. Existing `CHAIN_RECOVERY` copy is unchanged and now only appears for real damage.
- Success toast for any FULL uses the existing `{ type: 'full' }` copy.

#### UI Visualization Guide

Not needed beyond the field mock-up above.

### System-Wide Patterns

- **Security / privacy:** see CON-1. `backup_failed` at `error` level carries only `{code, kind, reason, ms, permanent}`; message and stack go to `debug backup_failed_detail`. `debug` lines contain ids, counts, durations and codes — no paths (ids are timestamps, not vault data).
- **Error handling:** see Runtime View.
- **Performance:** no per-link downloads at start-up; chain arithmetic in memory.
- **Logging/Auditing:** new events documented in `docs/troubleshooting.md`.

### Multi-Component Patterns (if applicable)

Not applicable.

## Architecture Decisions

- [x] **ADR-1 Proactive chain-limit FULL; length is never damage**
  - Choice: when INCs since the FULL reach `chain_limit_incs`, the next INC run becomes a FULL with reason `chain_limit`; `depth_exceeded` is removed as a damage reason.
  - Rationale: bounds restore chains as well as the start-up check (issue #146 comment); banner regains meaning.
  - Trade-offs: extra FULLs for heavy writers (each a full re-upload until the separate FULL-cost issue lands).
  - User confirmed: **Yes (2026-12-02, PRD phase)**

- [x] **ADR-2 Start-up chain check via one folder listing + index parent links**
  - Choice: `ChainCheck` lists `snapshots/` once and walks parent links from the session-cached snapshot index; downloads a manifest only when the index lacks the entry.
  - Rationale: cost independent of chain length (500 links ≈ 1–2 list calls instead of ~100 s of downloads); still detects missing and looping links.
  - Trade-offs: a manifest whose *content* is corrupt but whose file exists is no longer caught at start-up; it is caught when read (ManifestCache validates against its index entry). Relies on index parent links (index is a validated, rebuildable cache, spec 001 ADR-20).
  - User confirmed: **Yes (2026-12-02)**

- [x] **ADR-3 Chain length lives in BackupService memory, seeded by the chain check**
  - Choice: no persisted counter; `chainLength` is set by the once-per-session check and updated on each commit. The chain-limit decision is taken in `runIncremental`, not in the FSM.
  - Rationale: the check already runs before the first INC of every session and yields the exact length; BackupService already owns the other two INC→FULL promotions. No schema change to `index.json`, no FSM dependency on chain state. "No changes → no FULL" falls out for free.
  - Trade-offs: the chain-limit decision is not visible in the FSM's `full_decision` line (logged separately as `chain_limit_reached`).
  - User confirmed: **Yes (2026-12-02)**

- [x] **ADR-4 Effective run kind flows back to main.ts**
  - Choice: `BackupRunResult` gains `kind` + `fullReason`; `onRunKindResolved` fires before work so failures are attributed too. `main.ts` books `lastCommitRef`, toast, and log lines from the effective kind.
  - Rationale: fixes the fallback FULL being booked as INC (F4) without making the FSM aware of BackupService promotions.
  - Trade-offs: two channels (result + callback) for one fact; callback needed only for the failure path.
  - User confirmed: **Yes (2026-12-02)**

- [x] **ADR-5 Chain limit default 200, range 50–500, as a schedule setting (schema 1.2)**
  - Choice: `schedule.chain_limit_incs`, integer 50–500, default 200.
  - Rationale: ~32 INCs per 8-hour writing day at 15 min → 200 covers a normal week between weekly FULLs, so the limit rarely fires with today's expensive FULL (CON-4); a restore reads ≤ 201 manifests (local when cached, ~40 s cold worst case).
  - Trade-offs: a cold restore from a 200-link chain still costs ≈ 40 s of sequential downloads; revisit default when FULLs become cheap.
  - User confirmed: **Yes (2026-12-02)**

- [x] **ADR-6 Scheduled FULL slots unaffected by chain-limit FULLs**
  - Choice: the schedule (slot computation, catch-up, preflight) ignores chain-limit and chain-repair FULLs except that `lastCommitRef.full` is updated (ADR-4).
  - Rationale: predictable schedule; no new scheduler rule.
  - Trade-offs: a chain-limit FULL shortly before a slot means two FULLs close together (rare). A chain-limit FULL that lands after a missed slot counts as the last FULL for the overdue check, so it can absorb a pending catch-up only if it ran before the catch-up flag was set — accepted.
  - User confirmed: **Yes (2026-12-02)**

- [x] **ADR-7 FULL reasons: `scheduled | catchup | manual | chain_limit | chain_repair`**
  - Choice: FSM owns `scheduled`, `catchup`, `manual` (`triggerBackupNow('full')` → `manual`); BackupService owns `chain_limit`, `chain_repair`, and uses `catchup` for its first-backup bootstrap (no local index / no parent), matching the FSM's fresh-install catch-up.
  - Rationale: each reason is set where the decision is taken; F7 needs all five.
  - Trade-offs: the type is shared — defined once in `src/model/FullReason.ts` (Phase 1), FSM uses the `FsmFullReason` subset.
  - User confirmed: **Yes (2026-12-02)**

- [x] **ADR-8 Diagnostics placement and privacy-safe failures**
  - Choice: `full_decision` (FSM, on change only); `full_started` / `full_phase` / `full_committed` / `full_failed` / `chain_limit_reached` / `chain_check_done` (BackupService); `browser_snapshots_rendered` (BackupBrowserView, optional logger dep); `snapshot_index_loaded` gains `bytes` with true `download_ms`/`parse_ms` via `DropboxClient.downloadJsonMeasured`; `backup_failed` drops `message`/`stack` (moved to `debug backup_failed_detail`) and the transient branch gains `reason` + `ms`. The existing `chain_walk_done` line is replaced by `chain_check_done {start_id, status, length, list_calls, manifest_downloads, ms}` because the mechanism changed; troubleshooting.md documents the replacement.
  - Rationale: each line where its data lives; CON-1 compliance.
  - Trade-offs: one renamed debug event (`chain_walk_done` → `chain_check_done`) since the mechanism changed.
  - User confirmed: **Yes (2026-12-02)**

**Deferred:** PRD Could-have "chain limit in Diagnostics" is not implemented in this spec (no task); revisit with #178.

## Quality Requirements

- **Performance:** start-up chain check for a 500-INC chain makes exactly 1 `listFolder` call and 0 manifest downloads when the index is complete (unit test counts calls on the fake). Chain arithmetic is a single pass over the entries with no I/O (structural, verified by the pure core's signature; no timing assertion — perf tests never gate).
- **Correctness:** after a chain-limit FULL, a restore of any later version reads at most `chain_limit_incs + 1` manifests (integration test, parameterised over limits 50 and 200).
- **Privacy:** with Diagnostic logging off, no `error`/`warn`/`info` line produced by a failed backup contains `message`, `stack` or a value matching a vault path (test with a path-bearing error).
- **Reliability:** damage detection unchanged — tests for missing, cycle, invalid_schema still raise the banner and run a `chain_repair` FULL.
- **Usability:** setting rejects values outside 50–500 and non-integers.

## Acceptance Criteria

**F1 Proactive FULL**
- [ ] WHEN `runIncremental` runs AND `chainLength ≥ chain_limit_incs`, THE SYSTEM SHALL run a FULL with reason `chain_limit` instead of an INC (PRD F1 AC1)
- [ ] WHEN `chainLength < chain_limit_incs`, THE SYSTEM SHALL run the INC unchanged (F1 AC2)
- [ ] WHEN a chain-limit FULL commits, THE SYSTEM SHALL set `chainLength = 0`, set `lastCommitRef.full`, clear `lastCommitRef.inc` and show the FULL toast (F1 AC3)
- [ ] WHILE the event queue is empty, THE SYSTEM SHALL NOT start a chain-limit FULL (F1 AC4)
- [ ] IF a chain-limit FULL fails, THEN THE SYSTEM SHALL leave `chainLength` unchanged so the next run is again a FULL (F1 AC5)

**F2 Setting**
- [ ] WHEN settings at schema 1.1 are loaded, THE SYSTEM SHALL migrate to 1.2 with `chain_limit_incs = 200` (F2 AC1)
- [ ] WHEN the user enters an integer 50–500, THE SYSTEM SHALL save it and use it on the next run (F2 AC2)
- [ ] IF the user enters a value outside 50–500 or a non-integer, THEN THE SYSTEM SHALL keep the previous value (F2 AC3)
- [ ] WHEN the limit is lowered below the current `chainLength`, THE SYSTEM SHALL run a chain-limit FULL on the next run (F2 AC4)
- [ ] IF the stored value is invalid, THEN THE SYSTEM SHALL use 200 (PRD edge case)

**F3 Length is not damage**
- [ ] WHEN the chain check finds an intact chain of any length ≤ 10 000, THE SYSTEM SHALL NOT call `onChainCorruptionDetected` nor log a `warn` (F3 AC1)
- [ ] WHEN the check hits the 10 000 loop guard, THE SYSTEM SHALL treat it as `too_long` (no banner, no warn) and run a chain-limit FULL next (F3 AC2)
- [ ] WHEN a link is missing, looping or has a null parent on an INC, THE SYSTEM SHALL raise the banner and run a FULL with reason `chain_repair` (F3 AC3)

**F4 Booking**
- [ ] WHEN `runIncremental` runs a FULL (chain_limit or chain_repair) successfully, THE SYSTEM SHALL book it as FULL in `lastCommitRef` and the toast without restart (F4 AC1)
- [ ] IF such a FULL fails, THEN THE SYSTEM SHALL record `kind: 'full'` with its reason in `lastErrorRef` and `backup_failed` (F4 AC2)

**F5 Privacy-safe failures**
- [ ] WHEN a backup fails with Diagnostic logging off, THE SYSTEM SHALL emit `backup_failed` with only `code, kind, reason, ms, permanent` (F5 AC1, AC3)
- [ ] WHEN a backup fails with Diagnostic logging on, THE SYSTEM SHALL additionally emit `debug backup_failed_detail {code, message, stack}` (F5 AC2)

**F6 Scheduler decisions**
- [ ] WHEN the FSM's `(decision, reason)` changes, THE SYSTEM SHALL emit one `debug full_decision` line (F6 AC1)
- [ ] WHILE the pair is unchanged, THE SYSTEM SHALL NOT emit further lines (F6 AC2); with the flag off nothing is emitted (F6 AC3, via Logger gate)

**F7 FULL lifecycle**
- [ ] WHEN a FULL starts, THE SYSTEM SHALL emit `debug full_started {reason, chain_length}` with reason ∈ the five FullReasons; "Force full backup now" yields `manual` (F7 AC1)
- [ ] WHEN a FULL enters reading / uploading / committing, THE SYSTEM SHALL emit `debug full_phase {phase, total, ms}` where `total` is the item count of that phase (files to read, blobs to upload, 1 commit) and `ms` the time since the FULL started (F7 AC2)
- [ ] WHEN a FULL commits or fails, THE SYSTEM SHALL emit `debug full_committed {snapshot_id, file_count, blob_count, ms}` or `debug full_failed {reason, code, ms}` (F7 AC3)

**F8 Browser + index**
- [ ] WHEN the Backup Browser renders or refreshes its snapshot list, THE SYSTEM SHALL emit `debug browser_snapshots_rendered {rows, ms, trigger: 'initial' | 'refresh'}` where `ms` spans the index request to render end (F8 AC1)
- [ ] WHEN the snapshot index is fetched, THE SYSTEM SHALL emit `snapshot_index_loaded` with `bytes`, `download_ms` (transfer only) and `parse_ms` (JSON.parse + validation) (F8 AC2); nothing with the flag off (F8 AC3)

## Risks and Technical Debt

### Known Technical Issues

- A FULL re-uploads all blobs (CON-4) — tracked separately in #178.
- `seedChain` test helper (backup-service.test.ts:2194-2220) builds ids with day = 25 + ⌊i/60⌋, hour = ⌊i/60⌋: hours ≥ 24 are semantically wrong from i ≥ 1 440 and ids fail `SNAPSHOT_ID_RE` from i ≥ 4 500 — rewrite it for long-chain and loop-guard tests.
- `lastCommitRef` is only hydrated from `index.json` at load; the booking fix covers the in-session gap.

### Technical Debt

- `CHAIN_WALK_MAX_DEPTH` / `CHAIN_WALK_DEPTH_WARN` and their comments become obsolete; remove them together with the old walk and its `warn dropbox_chain_walk_depth_high` line (required for F3 AC1 "no warn"); keep the per-link download only as the `needs_manifest` / no-`listSnapshotEntries` fallback.
- `docs/settings-reference.md:22-24` claim is corrected.
- `PendingBackup` reason for manual runs was mislabeled `scheduled` — fixed by ADR-7.

### Implementation Gotchas

- Read the diagnostic flag through the live `cachedRef.settings` (troubleshooting.md:29), never a captured copy.
- `runFull` is called from inside `runIncremental` — `progress.start/end` and the `finally` must still pair correctly; `onRunKindResolved` must fire exactly once per run (before the promotion branch returns).
- `downloadJson` parses inside `runOp` so a JSON `SyntaxError` is classified as corruption; `downloadJsonMeasured` must keep parsing inside `runOp`.
- `listSnapshotEntries` comes from ManifestCache, which `main.ts` constructs after BackupService (L529 vs L426) — wire it as a lazy closure over a `let` / ref.
- A `snapshots/` listing may include non-`.json` files or folders — filter `tag === 'file' && path.endsWith('.json')` as StartupRecovery does.
- FSM `full_decision` must not fire on every tick: compare against the last logged key, which includes `last_full_at` (see Application Data Models) — no reset hook needed.
- Existing tests asserting `chain_walk_done`, `depth_exceeded` and `dropbox_chain_walk_depth_high` (backup-service.test.ts:2238-2313) must be rewritten, not deleted: their intent (long chain → FULL, missing → banner) carries over.
- **`LazyDropboxProxy` (main.ts:75-114)** forwards DropboxClient methods one by one and is cast `as unknown as DropboxClient` — a missing `downloadJsonMeasured` forwarder passes typecheck and every fake but throws "not a function" in production. Add the forwarder. `DropboxReader.downloadJsonMeasured` is **optional**; `fetchSnapshotIndex` falls back to `downloadJson` (and omits `bytes`) when it is absent, so the many reader fakes in tests stay valid.
- `normalizeChainLimit` must be a no-op when `schedule` is absent (tests run `parseSettings` on bare blobs with custom guards).
- `tests/ui/settings-tab.integration.test.ts` pins the 0.11.x upgrade (loaded == fixture, exact control keys, schema unchanged): update deliberately to "fixture + migrated `chain_limit_incs`, schema 1.2, one new control key".
- `tests/ui/commands.test.ts:140` asserts `reason:'scheduled'` for "Force full backup now" — becomes `manual`.

## Glossary

### Domain Terms

| Term | Definition | Context |
|------|------------|---------|
| FULL | Snapshot that lists every file; starts a chain | Backup |
| INC | Incremental snapshot listing changes since its parent | Backup |
| Chain | A FULL and the INCs that descend from it via `parent_id` | Restore reads back to the FULL |
| Chain length | Number of INCs between the newest snapshot and its FULL | Compared against the limit |
| Chain limit | `schedule.chain_limit_incs`; chain length at which the next INC becomes a FULL | F1, F2 |
| Chain damage | Missing, looping or schema-invalid link | Only case for the recovery banner |

### Technical Terms

| Term | Definition | Context |
|------|------------|---------|
| Diagnostic logging | `settings.advanced.diagnostic_logging`; gates all `debug` lines | CON-1 |
| Snapshot index | `snapshot_index.json`; one entry per snapshot incl. `parent_id` | ChainCheck input |
| Loop guard | `CHAIN_CHECK_MAX_DEPTH = 10 000` | Ends pathological walks without calling them damage |

### API/Interface Terms

| Term | Definition | Context |
|------|------------|---------|
| `list_folder` | Dropbox endpoint listing a folder, paginated via `list_folder/continue` | ChainCheck |
| `onRunKindResolved` | BackupService callback announcing the effective run kind before work starts | ADR-4 |
| `FullReason` | `scheduled \| catchup \| manual \| chain_limit \| chain_repair` | ADR-7 |
