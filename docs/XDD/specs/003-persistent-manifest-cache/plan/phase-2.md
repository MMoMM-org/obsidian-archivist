---
title: "Phase 2: Tiered cache and history loader"
status: in_progress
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
- `[ref: SDD/Runtime View — Primary Flow, Clear, Backup commits on this device, Error Handling]`
- `[ref: SDD/Architecture Decisions — ADR-3, ADR-4, ADR-5, ADR-6, ADR-10]`
- `src/services/ManifestCache.ts`, `tests/services/manifest-cache.test.ts`, `src/model/Manifest.ts`, `src/model/SnapshotIndex.ts`, `src/services/SnapshotIndexStore.ts` (`uniqueHashes`, l.135)

**Key Decisions**:
- ADR-3: every served manifest (memory, disk, or a persisted download) matches its index entry: id, type, parent_id, created_at, device_id, vault_prefix, and file-hash set = `blob_hashes`.
- ADR-4: `invalidateIndex()` runs for retention, repair and vault id changes; `applyCommittedSnapshot()` runs after local backups. Memory is reconciled synchronously, disk in the background.
- ADR-5: ordered window 8, reorder buffer 24, item timeout 30 s, abort support, unconditional time slicing (~12 ms).
- ADR-6: weighted LRU with a budget of 150,000 weight units.
- ADR-10: one cache `generation`, captured at load start; in-flight entries are cleaned up by promise identity.

**Dependencies**:
- Phase 1 complete.
- T2.1 → T2.2 (same file). T2.3 needs `loadManifestWithSource` from T2.1. T2.4 needs T2.1–T2.3.

---

## Tasks

Turns `ManifestCache` into a three-tier, self-validating cache with a safe lifecycle, and adds the streaming history load.

- [x] **T2.1 Tiered load, validation, request sharing, memory budget** `[activity: backend-service]`

  1. Prime: `[ref: SDD/Implementation Examples; Tiered load]` `[ref: SDD/ADR-3]` `[ref: SDD/ADR-6]` `[ref: SDD/ADR-10]`; confirm that `blob_hashes` = `uniqueHashes(manifest)` (`SnapshotIndexStore.ts:135`, `BackupService.ts:757`)
  2. Test (`tests/services/manifest-cache.test.ts`):
     - **Fixtures:** one builder creates a matching manifest and index entry by construction, prefix included.
     - **Tier order:** a matching disk copy is served with source `disk` and no download. Downloads are counted by `snapshots/` path.
     - **Rejected disk copies (`it.each`):**
       - flip one of `id`, `type`, `parent_id`, `created_at`, `device_id`, `vault_prefix`, or one file hash; or use unparsable or schema-invalid text;
       - each case is rejected (`rejected`++, debug log with the reason only), removed, re-downloaded and re-written;
       - a positive control uses the same fixture.
     - **Memory hits:**
       - a memory entry for an id absent from the current index is not served (the download attempt fails with `PATH_NOT_FOUND`);
       - a memory entry that fails `matchesEntry` is not served.
     - **Downloads:**
       - a matching download is persisted;
       - a #164-style mismatching download is returned but not persisted;
       - with the real `ManifestDiskStore` over the fake adapter, ENOSPC plus a truncated file leaves the load result unchanged with no unhandled rejection; the next load rejects the truncated copy and re-downloads;
       - an id with no index entry never touches the disk.
     - **Request sharing:**
       - two concurrent `loadManifest(id)` calls make one download and resolve to the same manifest;
       - a failure clears the in-flight entry, so a retry downloads again;
       - load A, `clearAll`, load B for the same id, then A settles: a third call C shares B's promise (cleanup by promise identity).
     - **Weighted LRU:**
       - weight equal to the budget is kept;
       - a single manifest heavier than the budget is kept (`size > 1` guard);
       - an empty `files` manifest has weight 1;
       - touching an entry changes the eviction order;
       - with the budget just below a 264-manifest working set, the second scan has `from_dropbox = 0` (evicted entries come back from disk).
     - **No persistence configured:** behaviour is memory, then Dropbox, as today.
     - **Privacy sentinel:** a manifest whose path, `deleted` and `renames` contain `/SECRET/vault/Notes/diary.md`, and parse errors embedding it, never reach any logger call.
  3. Implement:
     - in `src/services/ManifestCache.ts`: `loadManifestWithSource(id, entry?)`, the `byId` map, `matchesEntry`, the disk tier via `persistence`, the in-flight map with identity cleanup, generation capture, and the weighted LRU (`memoryBudgetWeight`, default 150,000);
     - use `errCode` for all logging;
     - if the file would exceed 400 lines, extract the LRU into `src/services/WeightedLru.ts` (pure, own tests, why-comment header).
  4. Validate: unit tests; lint; typecheck
  5. Success:
     - [ ] Saved manifests reused across restarts `[ref: PRD/F1.1]` `[ref: PRD/F1.2]`
     - [ ] One download per id under concurrent callers `[ref: PRD/F2.2]`
     - [ ] Memory bounded, overflow read from disk `[ref: PRD/F2.4]`
     - [ ] Damaged, tampered or mismatched copies replaced silently `[ref: PRD/F5.2]` `[ref: PRD/F5.3]`

- [x] **T2.2 Index lifecycle: identity, reconcile, invalidate, commit, clear, stats** `[activity: backend-service]`

  1. Prime: `[ref: SDD/ADR-4]` `[ref: SDD/ADR-10]` `[ref: SDD/Complex Logic; Reconcile]` `[ref: SDD/Runtime View; Clear; Backup commits on this device]` `[ref: SDD/Interface Specifications; ManifestCacheStats]`
  2. Test:
     - **Identity:**
       - concurrent `ensureIndexLoaded` callers run `getIdentity()`, `ensureIdentity()` and reconciliation exactly once, before any disk read;
       - an identity `'reset'` clears memory and bumps the generation;
       - when `ensureIdentity` throws, the disk tier is disabled for the session (`manifest_cache_disabled {code}`).
     - **Reconciliation:**
       - memory entries not in the fresh index are dropped synchronously, before the index promise resolves;
       - disk ids not in the index are removed in the background (`await cache.whenIdle()`), logged as `manifest_cache_evicted` with a count only;
       - an empty index skips disk eviction;
       - a reconcile overtaken by a newer generation stops;
       - a failing `listIds`/`remove` is logged as `manifest_cache_reconcile_failed {code}`, with no unhandled rejection.
     - **Prune regression:** warm memory and disk, prune P, `invalidateIndex()`, then call `loadManifest(P)` immediately without reloading the index. P is not served locally; the download attempt fails with `PATH_NOT_FOUND`.
     - **Generation (ADR-10):**
       - `invalidateIndex()` during an in-flight index download: the stale result is not cached;
       - `clearAll()` during a held manifest download, then release: the manifest is not remembered or persisted, and the folder holds only `meta.json`;
       - an identity change between two loads (adoption): old memory entries are not served and are re-downloaded.
     - **Local commit:**
       - `applyCommittedSnapshot(entry, manifest)` appends the entry to a loaded index (no index download), updates `byId`, and seeds memory and disk; it does not bump the generation;
       - an id already in the index is not appended twice;
       - with no index loaded, the index is left alone;
       - with an index download in flight (held deferred) that predates the append: the commit invalidates instead, and after release the snapshot is listed on the next load and its seeded manifest is not evicted by reconciliation.
     - **Hash memo:** repeated memory hits on the same full do not rebuild the hash Set (count `Set` constructions or spy on the helper).
     - **Stats and logs:**
       - `getStats()` and `getDiskStats()` return the documented shapes;
       - `manifest_loaded` logs `source`;
       - `manifest_cache_invalidated` stays.
     - **Removed API:** `invalidate()` no longer exists; its tests move to `invalidateIndex()` and `clearAll()`.
  3. Implement:
     - in `ManifestCache`: identity check, sync memory reconcile, background disk reconcile (tracked for `whenIdle`), `invalidateIndex`, `clearAll`, `applyCommittedSnapshot`, generation and stats;
     - remove `invalidate()` and migrate every call site in this task, so build and tests stay green:
       - `src/main.ts:513` (late-bound invalidator) → `invalidateIndex()`;
       - `src/main.ts:698` (after backup) → `invalidateIndex()` for now; T3.1 switches it to `applyCommittedSnapshot`;
       - `tests/integration/_harness.ts:491`, `:497` → `invalidateIndex()`;
       - `tests/integration/retention-chain-break.test.ts:133` → `invalidateIndex()`, and strengthen the test: run a history load before retention so memory and disk hold the pruned chain, then assert those manifests are gone from memory and disk afterwards;
       - `tests/services/manifest-cache.test.ts:185-205`.
     - `loadManifestsForHistory` stays until T3.3 removes it.
  4. Validate: unit tests; lint; typecheck; build
  5. Success:
     - [ ] Pruned snapshots never served from memory or disk `[ref: PRD/F5.1]`
     - [ ] Vault identity change discards old copies in memory and on disk `[ref: PRD/F5.4]`
     - [ ] Local backups keep everything and need no index download `[ref: PRD/F2.3]` `[ref: PRD/F2.5]`
     - [ ] Clear drops everything; concurrent loads survive without re-caching `[ref: PRD/F6.3]` `[ref: PRD/F6.5]`
     - [ ] Stats for diagnostics `[ref: PRD/F7.2]`

- [x] **T2.3 HistoryLoader** `[activity: backend-service]`

  1. Prime: `[ref: SDD/Interface Specifications; HistoryLoader]` `[ref: SDD/Implementation Examples; Ordered window]` `[ref: SDD/ADR-5]`
  2. Test (`tests/services/history-loader.test.ts`; fake `HistorySource` with per-id deferreds; injected `now` and `yieldToHost`):
     - **Traced table:** window 3, completion order C, A, B, E, D. The start order and the delivery order after each step match the SDD table exactly.
     - **Window and buffer:**
       - started-but-not-settled ≤ window;
       - outstanding (started, not delivered) ≤ window + reorder buffer, so settled-but-not-delivered ≤ window + reorder buffer − 1;
       - a slow head does not stop new starts until `window + reorderBuffer` items are outstanding;
       - an item exceeding `itemTimeoutMs` counts as failed and the load continues.
     - **Events:**
       - `onSnapshots` fires once, before any version;
       - `onVersions` batches arrive newest first, are never reordered, and are flushed per time slice;
       - `onProgress` ends at `(total, total)`.
     - **Edge cases:**
       - empty index gives `onProgress(0, 0)` with no division by zero;
       - single snapshot;
       - a failure at the window head;
       - two entries with equal `created_at` keep the index order.
     - **Time slicing:** with 264 pre-resolved manifests, `yieldToHost` is called at least once per ~12 ms of work (injected clock).
     - **Abort, four cases:**
       - abort while awaiting a held item, then resolve it: no further events;
       - abort with a never-settling item: `load()` resolves `{aborted: true}` immediately;
       - pre-aborted signal: no loads start;
       - in-flight items rejecting after abort: no unhandled rejection.
     - **Pinned entries:** each manifest is requested with its entry from `listSnapshotsNewestFirst()`; an `invalidateIndex()` mid-load does not change what is delivered.
     - **Result:**
       - `result.snapshots` equals the index entries used;
       - `result.versions` equals the frozen oracle over the delivered manifests, for fixtures without a #164 mismatch.
     - **Log:** `history_loaded` carries all documented fields, no paths, and failures by count only.
  3. Implement: `src/services/HistoryLoader.ts` against `HistorySource` (why-comment header).
  4. Validate: unit tests; lint; typecheck
  5. Success:
     - [ ] Strict newest-first delivery independent of completion order `[ref: PRD/F3.1]` `[ref: SDD/Acceptance Criteria; Feature 3]`
     - [ ] Failed or hung manifests counted, not fatal `[ref: PRD/F3.7]`
     - [ ] Leaving the note stops the load immediately `[ref: PRD/F3.9]`

- [ ] **T2.4 Concurrency integration: history load + preview** `[activity: testing]`

  1. Prime: `[ref: SDD/Runtime View; Primary Flow step 4]` `[ref: PRD/F2.2]`
  2. Test (`tests/services/history-preview-concurrency.test.ts`): uses the real `ManifestCache` (with `ManifestDiskStore` on the fake adapter), the real `HistoryLoader` and the real `RestoreService`; Dropbox downloads are held on per-path deferreds.
     - **History first:** start `load()`, then call `fetchContent(newestInc, path)` while the full is still pending. Expect exactly one download per manifest id, and `fromDropbox` equal to the number of distinct ids.
     - **Preview first:** start the preview, then `load()`. Same expectation.
     - **Ordering:** downloads completing out of order through the real cache still deliver versions newest first.
  3. Implement: test only; fix production code if it fails.
  4. Validate: test passes deterministically, with no wall-clock waits
  5. Success:
     - [ ] The measured triple download cannot recur `[ref: PRD/F2.2]`

- [ ] **T2.5 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`. Check every EARS criterion of SDD Features 1, 2 and 5 against a test. `ManifestCache.ts` stays at or below 400 lines. `[ref: SDD/Acceptance Criteria; Features 1, 2, 5]` `[ref: SDD/Quality Requirements]`
