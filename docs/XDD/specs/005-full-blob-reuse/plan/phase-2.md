---
title: "Phase 2: Blob inventory and backup reuse"
status: pending
version: "1.0"
phase: 2
---

# Phase 2: Blob inventory and backup reuse

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Application Data Models — InventoryCache]`
- `[ref: SDD/Complex Logic]` — `plan` and `recheck` algorithms
- `[ref: SDD/Implementation Examples]` — FULL step 1 with reuse, commitSnapshot re-check, traced walkthrough
- `[ref: SDD/Error Handling]` and `[ref: SDD/Implementation Gotchas]`
- `docs/XDD/specs/001-archivist-plugin/solution.md` L852-905 (commit protocol, crash matrix)
- `src/services/BackupService.ts` (executeFull L444-560, INC read/hash and manifest L722-800, commitSnapshot L839-891, collectNewBlobs L997-1008, uploadBlobs/uploadBlob L1010-1031)
- `src/services/SnapshotIndexStore.ts` (`read()` downloads every call)

**Key Decisions**:
- ADR-2: cache semantics (FULL refreshes, first INC builds, `recordCommitted` after step 4, `invalidate`).
- ADR-4: re-check after the 2nd `verifyNoConflict`, before the manifest upload; errors propagate.
- ADR-5: INC candidates = hashes of `manifest.files`.
- ADR-7: planning errors fall back to upload-all with `info blob_inventory_unavailable { code }`.
- `blobInventory` is an optional BackupService dep: absent → today's behaviour (existing tests keep passing).

**Dependencies**:
- Phase 1 (T1.2 helpers and `listFolderMeasured`).
- T2.2 depends on T2.1.

---

## Tasks

Adds the inventory and makes FULL and INC upload only what is not reusable, with the pre-commit re-check.

- [ ] **T2.1 BlobInventory class** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/Internal API Changes — BlobInventory class]` `[ref: SDD/Complex Logic]` `[ref: SDD/ADR-1, ADR-2, ADR-4, ADR-7]`
  2. Test (`tests/services/blob-inventory.test.ts`, fake Dropbox + fake SnapshotIndexStore):
     - `plan('full')` always reads the index and lists `content/`; result = traced walkthrough rows (reusable = referenced ∩ stored; referenced-but-missing and stored-but-unreferenced are uploaded)
     - `plan('inc')` builds the cache on first use, then makes zero Dropbox calls; after `invalidate()` it builds again
     - `recordCommitted(h)` makes `h` reusable for the next `plan('inc')` without a call
     - fallback: index `null`, index `CorruptionError`, index download error, listing error → `{ toUpload: candidates, reused: ∅, fallback: true }` and `info blob_inventory_unavailable { code }` (no message); cache stays unset
     - `recheck(reused)` lists again, returns the hashes now absent, replaces the cached stored set; a listing error propagates
     - debug lines `blob_inventory_built { referenced, stored, reusable, list_requests, ms }` and `blob_recheck_done { checked, missing, list_requests, ms }`; no hashes or paths in any payload
  3. Implement: `BlobInventory` class in `src/services/BlobInventory.ts` (file-level "why" comment: spec 005, reuse rule, cache lifecycle)
  4. Validate: unit tests green; typecheck; lint
  5. Success:
     - [ ] Reuse decision follows ADR-1 `[ref: PRD/F1 AC2, AC3, AC4]`
     - [ ] Failures never fail a backup at planning time `[ref: PRD/F1 AC5]`
     - [ ] Missing reused blobs are detected `[ref: PRD/F2 AC5]`
     - [ ] Diagnostics `[ref: PRD/F5 AC2, AC3, AC5]`

- [ ] **T2.2 BackupService: FULL/INC reuse and pre-commit re-check** `[activity: backend-domain]`

  1. Prime: `[ref: SDD/Implementation Examples]` `[ref: SDD/ADR-4, ADR-5, ADR-8]` `[ref: SDD/Implementation Gotchas]`; `tests/services/backup-service.test.ts` (existing FULL/INC/commit tests), `tests/integration/_harness.ts`
  2. Test (`tests/services/backup-service.test.ts`, BackupService with a real `BlobInventory` over the fake Dropbox):
     - FULL on a vault whose blobs are all reusable uploads 0 blobs and commits a manifest with every file; with 3 new hashes uploads exactly those 3 `[PRD F1 AC1, AC2]`
     - FULL without `blobInventory` dep behaves exactly as today (all unique blobs uploaded)
     - INC: renamed file / file reverted to a reusable hash → no upload; changed file with a new hash → uploaded; a file in the queue whose hash did not change is not uploaded even when another file changed (ADR-5) `[PRD F3 AC1–AC3]`
     - re-check: a reused hash removed from the fake listing between plan and commit is uploaded before the manifest (manifest written after that upload) `[PRD F2 AC5, F3 AC4]`
     - re-check listing error → no manifest, no index append, no HEAD; error propagates as the Dropbox client's retryable error `[PRD F2 AC6]`
     - `recordCommitted` is called with the entry's `blob_hashes` only after the index append succeeded; a failure at step 3 or 4 does not call it
     - re-check runs after the second `verifyNoConflict` (call order) and not at all when nothing was reused
     - logs: `debug backup_blobs_planned { kind, planned, reused, upload }` for FULL and INC; `full_committed` has `blob_count` = uploaded and `reused_count`
     - progress: FULL `uploading` phase total = number of blobs actually uploaded (PRD Could-have)
  3. Implement: `src/services/BackupService.ts` — optional dep `blobInventory`; `executeFull` plans before upload; INC passes `manifest.files` hashes as candidates; `commitSnapshot` gains `reusedHashes`, runs the re-check between step 2 and step 3, uploads missing blobs from `fileBytes`, calls `recordCommitted` after step 4; keep additions small (CON-5) — helper logic belongs in BlobInventory
  4. Validate: backup-service tests and the whole suite green (existing integration tests without the dep unchanged); typecheck; lint
  5. Success:
     - [ ] FULL uploads only non-reusable content `[ref: PRD/F1 AC1, AC2, AC3, AC4]`
     - [ ] INC reuses and no longer re-uploads unchanged files `[ref: PRD/F3 AC1–AC4]`
     - [ ] No manifest refers to a blob absent from the re-check `[ref: PRD/F2 AC5, AC6]`
     - [ ] Counts in the log and progress `[ref: PRD/F5 AC1]`

- [ ] **T2.3 Phase validation** `[activity: validate]`

  - `npm test`, `npm run typecheck`, `npm run lint` green; crash-matrix rows of spec 001 still hold (re-check failure = "step 2 throws" row).
