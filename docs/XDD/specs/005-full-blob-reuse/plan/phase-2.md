---
title: "Phase 2: Abortable clean-up, blob inventory and backup reuse"
status: in_progress
version: "1.0"
phase: 2
---

# Phase 2: Abortable clean-up, blob inventory and backup reuse

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Internal API Changes — GCService, RetentionService, BlobInventory class]`
- `[ref: SDD/Application Data Models — InventoryCache]`
- `[ref: SDD/Complex Logic]` — `plan`, `recheck` and the re-check trigger
- `[ref: SDD/Implementation Examples]` — FULL step 1 with reuse, commitSnapshot re-check, traced walkthrough
- `[ref: SDD/Error Handling]` and `[ref: SDD/Implementation Gotchas]`
- `docs/XDD/specs/001-archivist-plugin/solution.md` L852-905 (commit protocol, crash matrix)
- `src/services/GCService.ts` (sweep L99-120, checkExistingLock/lockIsListed L122-183, runSweep L189-236)
- `src/services/RetentionService.ts` (runIfDue L115, runNow L135, pruneSnapshots L285-310)
- `src/services/BackupService.ts` (executeFull L444-560 with pre-upload L481-500, INC progress total L799, commitSnapshot L839-891, collectNewBlobs L997-1008, uploadBlobs/uploadBlob L1010-1031)
- `src/services/SnapshotIndexStore.ts` (`read()` downloads every call)

**Key Decisions**:
- ADR-10: GC and retention check an AbortSignal before each delete.
- ADR-2: cache semantics (FULL refreshes, first INC builds, `recordCommitted` after step 4, `invalidate`).
- ADR-4: re-check between step 1 and step 2 on all snapshot hashes; refused while a foreign `gc_lock` is fresh; runs when anything was reused or the run is older than 5 min.
- ADR-5: INC candidates = hashes of `manifest.files`.
- ADR-7: planning errors fall back to upload-all with `info blob_inventory_unavailable { code }`.
- `blobInventory` is an optional BackupService dep: absent → today's behaviour (existing tests keep passing).

**Dependencies**:
- Phase 1 (T1.2 helpers, `listFolderMeasured`).
- T2.2 depends on T2.1 (`readGcLockState`); T2.3 depends on T2.2.

---

## Tasks

Makes clean-up abortable, adds the inventory and makes FULL and INC upload only what is not reusable, with the re-check.

- [ ] **T2.1 Abortable GC and retention, gc_lock state export** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/ADR-10]` `[ref: SDD/Internal API Changes — GCService, RetentionService]`; `tests/services/gc-service.test.ts`, `tests/services/retention-service.test.ts`
  2. Test:
     - `gc-service.test.ts`: `sweep(signal)` aborted after the first delete performs no further delete, returns `state: 'aborted'` and still removes `gc_lock`; `sweep()` without a signal behaves as today; `readGcLockState` returns `none` / `fresh` / `stale` for no lock, a lock ≤ 65 min old, an older lock (same rule as `checkExistingLock`)
     - `retention-service.test.ts`: `runNow(now, signal)` aborted after the first snapshot delete deletes no more snapshots and does not trigger GC; without a signal unchanged
  3. Implement: `src/services/GCService.ts` — export `readGcLockState`, `checkExistingLock` uses it; abort check before each delete; `GCResult` state `'aborted'`; `src/services/RetentionService.ts` — optional signal on `runIfDue` / `runNow`, checked before each delete
  4. Validate: GC and retention suites green; typecheck; lint
  5. Success:
     - [ ] Clean-up stops before its next delete when aborted `[ref: PRD/F2 AC8]`
     - [ ] Foreign GC detectable `[ref: PRD/F2 AC7]`

- [ ] **T2.2 BlobInventory class** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/Internal API Changes — BlobInventory class]` `[ref: SDD/Complex Logic]` `[ref: SDD/ADR-1, ADR-2, ADR-4, ADR-7]`
  2. Test (`tests/services/blob-inventory.test.ts`, fake Dropbox + fake SnapshotIndexStore):
     - `plan('full')` always reads the index and lists `content/`; result = traced walkthrough rows (reusable = referenced ∩ stored; referenced-but-missing and stored-but-unreferenced are uploaded)
     - `plan('inc')` builds the cache on first use, then makes zero Dropbox calls; after `invalidate()` it builds again
     - `recordCommitted(h)` makes `h` reusable for the next `plan('inc')` without a call
     - fallback: index `null`, index `CorruptionError`, index download error, listing error → `{ toUpload: candidates, reused: ∅, fallback: true }` and `info blob_inventory_unavailable { code }` (no message); cache stays unset
     - `recheck(hashes)`: fresh foreign `gc_lock` → `GcInProgressError` (`GC_IN_PROGRESS`, retryable) without listing `content/`; stale lock is ignored; otherwise lists again, returns the hashes now absent, replaces the cached stored set; a listing error propagates
     - debug lines `blob_inventory_built { referenced, stored, reusable, list_requests, ms }` and `blob_recheck_done { checked, missing, foreign_gc_lock, list_requests, ms }`; no hashes or paths in any payload; nothing but the `info` fallback line at default level
  3. Implement: `BlobInventory` class and `GcInProgressError` in `src/services/BlobInventory.ts` (file-level "why" comment: spec 005, reuse rule, cache lifecycle)
  4. Validate: unit tests green; typecheck; lint
  5. Success:
     - [ ] Reuse decision follows ADR-1 `[ref: PRD/F1 AC2, AC3, AC4]`
     - [ ] Failures never fail a backup at planning time `[ref: PRD/F1 AC5]`
     - [ ] Missing blobs and foreign GC detected `[ref: PRD/F2 AC5, AC7]`
     - [ ] Diagnostics `[ref: PRD/F5 AC2, AC3, AC6]`

- [ ] **T2.3 BackupService: FULL/INC reuse and re-check** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/Implementation Examples]` `[ref: SDD/ADR-4, ADR-5, ADR-8]` `[ref: SDD/Implementation Gotchas]`; `tests/services/backup-service.test.ts` (existing FULL/INC/commit tests), `tests/integration/_harness.ts`
  2. Test (`tests/services/backup-service.test.ts`, BackupService with a real `BlobInventory` over the fake Dropbox):
     - FULL on a vault whose blobs are all reusable uploads 0 blobs and commits a manifest with every file; with 3 new hashes uploads exactly those 3 `[PRD F1 AC1, AC2]`
     - FULL without `blobInventory` dep behaves exactly as today (all unique blobs uploaded)
     - INC: a copied file / file reverted to a reusable hash → no upload; changed file with a new hash → uploaded; a file in the queue whose hash did not change is not uploaded even when another file changed (ADR-5) `[PRD F3 AC1–AC3]`
     - re-check: a hash removed from the fake listing between upload and commit (reused or uploaded this run) is uploaded before the second `verifyNoConflict` and the manifest `[PRD F2 AC5, F3 AC4]`
     - re-check order: after step 1 uploads, before the second `verifyNoConflict` (call order); skipped for a short INC that reused nothing; run for a run older than 5 min even without reuse (injected clock)
     - re-check listing error or `GC_IN_PROGRESS` → no manifest, no index append, no HEAD; error propagates as retryable `[PRD F2 AC6, AC7]`
     - `recordCommitted` is called with the entry's `blob_hashes` only after the index append succeeded; a failure at step 3 or 4 does not call it
     - logs: `debug backup_blobs_planned { kind, planned, reused, upload }` for FULL and INC; `full_committed` has `blob_count` = uploaded and `reused_count`; nothing new at default level
     - progress: `uploading` phase total = number of blobs actually uploaded, for FULL and INC (PRD Could-have)
  3. Implement: `src/services/BackupService.ts` — optional dep `blobInventory`; `executeFull` plans before upload; INC passes `manifest.files` hashes as candidates and sets the progress total from the plan; `commitSnapshot` gains `reusedHashes` and `runStartedAtMs`, runs the re-check between step 1 and step 2, uploads missing blobs from `fileBytes`, calls `recordCommitted` after step 4; keep additions small (CON-5) — helper logic belongs in BlobInventory
  4. Validate: backup-service tests and the whole suite green (existing integration tests without the dep unchanged); typecheck; lint
  5. Success:
     - [ ] FULL uploads only non-reusable content `[ref: PRD/F1 AC1, AC2, AC3, AC4]`
     - [ ] INC reuses and no longer re-uploads unchanged files `[ref: PRD/F3 AC1–AC4]`
     - [ ] No manifest refers to a blob absent from the re-check; none is written during a foreign sweep `[ref: PRD/F2 AC5, AC6, AC7]`
     - [ ] Counts in the log and progress `[ref: PRD/F5 AC1]`

- [ ] **T2.4 Phase validation** `[activity: validate]`

  - `npm test`, `npm run typecheck`, `npm run lint` green; crash-matrix rows of spec 001 still hold (re-check failure = "step 1 done, before step 2" row).
