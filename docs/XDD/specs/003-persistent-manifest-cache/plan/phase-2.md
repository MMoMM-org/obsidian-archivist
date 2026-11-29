---
title: "Phase 2: Tiered cache and history loader"
status: pending
version: "1.0"
phase: 2
---

# Phase 2: Tiered cache and history loader

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Interface Specifications — ManifestCache (MODIFIED), HistoryLoader]`
- `[ref: SDD/Implementation Examples — Tiered load with validation and request sharing; Ordered window, newest first]`
- `[ref: SDD/Complex Logic — Reconcile, Memory budget]`
- `[ref: SDD/Runtime View — Primary Flow, Clear flow, Error Handling]`
- `src/services/ManifestCache.ts`, `tests/services/manifest-cache.test.ts`, `src/model/Manifest.ts`, `src/model/SnapshotIndex.ts`

**Key Decisions**:
- ADR-3: strict read check against the index entry; mismatching downloads used, not persisted.
- ADR-4: `invalidateIndex()` keeps manifests; identity check + reconciliation once per fresh index load; `clearAll()`; the disk store drops writes queued before a clear (epoch).
- ADR-5: ordered window of 8, abort via `AbortSignal`, in-flight loads still cache.
- ADR-6: weighted LRU, weight = 1 + file count, budget 50,000 weight units.

**Dependencies**:
- Phase 1 (T1.1 ManifestDiskStore, T1.2 VersionWalker).
- T2.1 → T2.2 (same file). T2.3 needs T2.1's `loadManifestWithSource`.

---

## Tasks

Turns `ManifestCache` into a three-tier, self-validating cache and adds the streaming history load that both history surfaces use.

- [ ] **T2.1 Tiered load, request sharing, entry validation, memory budget** `[activity: backend-service]`

  1. Prime: `[ref: SDD/Implementation Examples; Tiered load]` `[ref: SDD/ADR-3]` `[ref: SDD/ADR-6]`
  2. Test (`tests/services/manifest-cache.test.ts`, fake DropboxReader + fake disk store):
     - a matching disk copy is served with source `disk` and no manifest download
     - a disk copy that fails parsing, fails schema, or differs in `id`/`type`/`parent_id`/`created_at`/`vault_prefix` from its index entry is rejected (counter `rejected`, debug log with reason only), removed, re-downloaded and re-written
     - a download matching its entry is written to disk (compact JSON); a download not matching its entry is returned but not written
     - an id absent from the index is never served from disk; a download attempt still happens and `PATH_NOT_FOUND` propagates unchanged
     - two concurrent `loadManifest(id)` calls trigger exactly one download and resolve to the same manifest; a failure clears the in-flight entry so a retry downloads again
     - weighted LRU: with a small budget, loading a heavy manifest evicts least-recently-used ones; an evicted manifest is next served from disk, not Dropbox
     - without a disk store (`disk` omitted) behaviour is memory → Dropbox, as today
     - a disk write that fails (fake store rejects / logs failure) still returns the downloaded manifest; the load is unaffected
     - parse error messages never reach the logger
     - existing tests pinning the cap of 50 and `cache_max` are replaced by budget tests
  3. Implement: extend `src/services/ManifestCache.ts` with `loadManifestWithSource`, the in-flight map, `matchesEntry`, the disk tier and the weighted LRU (`memoryBudgetWeight`, default 50,000). If the file would exceed 400 lines, extract the LRU into `src/services/WeightedLru.ts` (pure, own tests, why-comment header).
  4. Validate: unit tests pass; lint; typecheck
  5. Success:
     - [ ] Saved manifests are reused across restarts `[ref: PRD/F1.1]` `[ref: PRD/F1.2]`
     - [ ] One download per id even under concurrent callers `[ref: PRD/F2.2]`
     - [ ] Memory bounded, overflow read from disk `[ref: PRD/F2.4]`
     - [ ] Damaged or mismatched copies replaced silently `[ref: PRD/F5.2]` `[ref: PRD/F5.3]`

- [ ] **T2.2 Identity, reconciliation, invalidateIndex, clearAll, stats** `[activity: backend-service]`

  1. Prime: `[ref: SDD/ADR-4]` `[ref: SDD/Complex Logic; Reconcile]` `[ref: SDD/Runtime View; Clear local manifest cache]` `[ref: SDD/Interface Specifications; ManifestCacheStats]`
  2. Test:
     - on each fresh index load, `getIdentity()` is read and `disk.ensureIdentity()` runs before any disk read; a `'reset'` result means no earlier disk copy is served
     - if `ensureIdentity` throws, the disk tier is disabled for the session and loads fall back to Dropbox (`manifest_cache_disabled {code}`)
     - after an index load, disk ids not in the index are removed in the background and in-memory manifests not in the index are dropped (`manifest_cache_evicted {count, reason:'not_in_index'}`, count only, no id list); ids in the index are kept
     - regression: prune a snapshot, reload the index, `loadManifest(prunedId)` is not served from memory or disk (download attempt → `PATH_NOT_FOUND`)
     - reconciliation failure (`listIds` or `remove` rejects) is logged as `manifest_cache_reconcile_failed {code}`, does not affect the load and produces no unhandled rejection
     - `invalidateIndex()` drops only the index: the next `listSnapshotsNewestFirst` re-downloads the index, while manifests come from memory with zero manifest downloads
     - `clearAll()` drops index, memory, in-flight references and disk; returns `{failed}` from the store
     - a load running across `clearAll()` still resolves (from Dropbox) without throwing
     - `getStats()` returns `memoryEntries`, `memoryWeight`, `memoryBudget`, `fromMemory`, `fromDisk`, `fromDropbox`, `rejected`; `getDiskStats()` returns the store's stats or `null` without a disk
     - `invalidate()` no longer exists (compile-time); its tests move to `invalidateIndex()`
  3. Implement: in `ManifestCache`: identity + reconcile hook in `ensureIndexLoaded` (disk and memory), `invalidateIndex`, `clearAll`, new stats. Remove `invalidate` and migrate every call site in this task so the build and all tests stay green:
     - `src/main.ts:513` (late-bound invalidator) and `src/main.ts:698` (after backup) → `invalidateIndex()`
     - `tests/integration/_harness.ts:491` and `:497` → `invalidateIndex()`
     - `tests/integration/retention-chain-break.test.ts:133` → `invalidateIndex()` (the test then relies on index reconciliation, not on the wipe)
     - `tests/services/manifest-cache.test.ts:185-205`
     `loadManifestsForHistory` stays until its last callers move to `HistoryLoader` (T3.2, T3.3) and is removed in T3.3.
  4. Validate: unit tests; lint; typecheck; build
  5. Success:
     - [ ] Backups no longer wipe cached manifests `[ref: PRD/F2.3]`
     - [ ] Pruned snapshots disappear from disk `[ref: PRD/F5.1]`
     - [ ] Vault identity change discards old copies `[ref: PRD/F5.4]`
     - [ ] Clear drops everything; concurrent loads survive `[ref: PRD/F6.3]` `[ref: PRD/F6.5]`
     - [ ] Stats available for diagnostics `[ref: PRD/F7.2]`

- [ ] **T2.3 HistoryLoader** `[activity: backend-service]`

  1. Prime: `[ref: SDD/Interface Specifications; HistoryLoader]` `[ref: SDD/Implementation Examples; Ordered window]` `[ref: SDD/ADR-5]`; `src/util/concurrency.ts`
  2. Test (`tests/services/history-loader.test.ts`, fake cache with controllable per-id deferreds):
     - manifests completing out of order (C, A, E, B, D) are delivered to the walker as A, B, C, D, E; `onVersions` batches arrive newest first and are never re-ordered
     - never more than `window` loads in flight; a slot is refilled after each in-order delivery
     - `onSnapshots` fires once with the index before any manifest; `onProgress(checked, total)` fires after each delivered snapshot, ending at `(total, total)`
     - a failing manifest increments `failed`, is skipped, and loading continues
     - index load failure rejects `load()`
     - abort: after `signal.abort()` no new loads start, no further events fire, and the result has `aborted: true`; already started loads are not cancelled
     - `result.versions` equals `listVersionsForPath` over the successfully loaded manifests (fixtures without a #164 created_at mismatch)
     - debug log `history_loaded {snapshot_count, versions, from_memory, from_disk, from_dropbox, failed, first_version_ms, parse_ms_max, ms}` with no paths
  3. Implement: `src/services/HistoryLoader.ts` (deps: manifestCache, logger, window = 8). Why-comment header.
  4. Validate: unit tests; lint; typecheck
  5. Success:
     - [ ] Strict newest-first delivery independent of completion order `[ref: PRD/F3.1]` `[ref: SDD/Acceptance Criteria; Feature 3]`
     - [ ] Failed manifests counted, not fatal `[ref: PRD/F3.7]`
     - [ ] Leaving the note stops the load `[ref: PRD/F3.9]`

- [ ] **T2.4 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`. Check every EARS criterion of SDD Features 1, 2, 5 against a test. `ManifestCache.ts` stays at or below 400 lines. `[ref: SDD/Acceptance Criteria; Features 1, 2, 5]` `[ref: SDD/Quality Requirements]`
