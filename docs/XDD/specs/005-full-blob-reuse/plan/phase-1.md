---
title: "Phase 1: Building blocks"
status: pending
version: "1.0"
phase: 1
---

# Phase 1: Building blocks

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Internal API Changes]` — JobQueue, blob-inventory helpers, `listFolderMeasured`
- `[ref: SDD/Data Storage Changes]` — settings schema 1.3
- `[ref: SDD/Error Handling]` — `PATH_NOT_FOUND` on `content/`, closed queue
- `src/services/GCService.ts` (runSweep L189-236, buildReferencedSet L238-255)
- `src/infra/DropboxClient.ts` (ListFolderEntry L137-144, PATH_NOT_FOUND mapping L325, listFolder L491-511, `downloadJsonMeasured` as the measured-call pattern)
- `src/model/Settings.ts` (schema union L7-8, CHAIN_LIMIT_* L13-15, SETTINGS_MIGRATIONS L87-124, KNOWN_VERSIONS L272)

**Key Decisions**:
- ADR-3: JobQueue is a standalone FIFO; failures of one job never block the next; `close()` drops jobs not yet started.
- ADR-1/ADR-7: helpers are pure or thin I/O; a missing `content/` folder is an empty set.
- ADR-6: default 150, migration 1.2 → 1.3 maps exactly 200 → 150.
- ADR-8: `listFolderMeasured` counts the pages of the successful attempt; `listFolder` keeps its signature.

**Dependencies**:
- None. T1.1, T1.2 and T1.3 touch disjoint source and test files.

---

## Tasks

Creates the job queue, the shared blob-inventory helpers (used by GC now and by BlobInventory in Phase 2) and the new chain-limit default.

- [ ] **T1.1 JobQueue module** `[activity: backend-domain]` `[parallel: true]`

  1. Prime: `[ref: SDD/Internal API Changes — JobQueue]` `[ref: SDD/ADR-3]` `[ref: SDD/Error Handling]`; `src/services/MaintenanceScheduler.ts` (abort-on-unload pattern)
  2. Test (`tests/services/job-queue.test.ts`):
     - two jobs enqueued back to back run strictly one after the other (start/end order), FIFO across five kinds
     - `run` resolves with the job's value and rejects with the job's error; a rejected job does not prevent the next one from running
     - a job that had to wait logs `debug job_waited { job, behind, ms }` (injected clock); a job that started immediately logs nothing
     - `close()`: jobs not yet started settle with `JobQueueClosedError` (`code: 'JOB_QUEUE_CLOSED'`) and never run; the running job finishes; `run` after `close` rejects the same way
     - no payload contains paths or error messages (logger sink assertion)
  3. Implement: `src/services/JobQueue.ts` — `JobKind`, `JobQueue.run/close`, `JobQueueClosedError` (extends `ArchivistError`, not retryable); file-level comment explaining why the queue exists (spec 005, ADR-3) and the "never await a job from a job" rule
  4. Validate: unit tests green; typecheck; lint
  5. Success:
     - [ ] Jobs never overlap and keep FIFO order `[ref: PRD/F2 AC1, AC2, AC3]`
     - [ ] Waits are visible in the diagnostic log only `[ref: PRD/F5 AC4, AC5]`

- [ ] **T1.2 Blob-inventory helpers, measured listing, GC on shared helpers** `[activity: backend-integration]` `[parallel: true]`

  1. Prime: `[ref: SDD/Internal API Changes — blob-inventory helpers, DropboxClient]` `[ref: SDD/Implementation Gotchas]`; `tests/services/gc-service.test.ts`, `tests/integration/dropbox-client.pagination.test.ts`
  2. Test:
     - `tests/infra/dropbox-client.test.ts` (or the pagination test): `listFolderMeasured` returns all entries over N pages and `requests = N`; after a retried first attempt only the successful attempt's pages count; `listFolder` still returns the same entries
     - `tests/services/blob-inventory.test.ts` (helpers part): `referencedHashes` = union of every entry's `blob_hashes` (FULL full set + INC deltas); `listStoredBlobs` keeps only `tag: 'file'` entries with a 64-hex name, ignores `<hh>/` folders and stray files, maps `PATH_NOT_FOUND` to `{ blobs: [], requests: 1 }`, rethrows other errors; `planUploads` splits candidates into `toUpload` / `reused` (incl. empty sets)
     - `tests/services/gc-service.test.ts`: existing tests stay green unchanged (behaviour-preserving refactor)
  3. Implement: `src/infra/DropboxClient.ts` — `listFolderMeasured`, `listFolder` delegates; `src/services/BlobInventory.ts` — exported `referencedHashes`, `listStoredBlobs`, `planUploads`, `StoredBlob` (class follows in T2.1); `src/services/GCService.ts` — `buildReferencedSet` uses `referencedHashes`, `runSweep` uses `listStoredBlobs` (keeps age gate, order and results)
  4. Validate: GC, Dropbox client and new helper tests green; typecheck; lint
  5. Success:
     - [ ] One definition of "referenced" and "stored" shared by GC and the inventory `[ref: SDD/Components]`
     - [ ] Listing cost is measurable `[ref: PRD/F5 AC2]`

- [ ] **T1.3 Chain-limit default 150 (settings schema 1.3)** `[activity: domain-modeling]` `[parallel: true]`

  1. Prime: `[ref: SDD/Data Storage Changes]` `[ref: SDD/ADR-6]`; spec 004 T1.1 (same migration pattern); `tests/model/settings.test.ts`, `tests/ui/settings-tab.integration.test.ts`, `tests/ui/settings-backup-schedule.test.ts`, `tests/infra/plugin-store.test.ts`, `tests/services/backup-service.test.ts`, `tests/integration/chain-limit.test.ts` (all reference 200 or schema 1.2)
  2. Test (`tests/model/settings.test.ts`):
     - defaults: `chain_limit_incs = 150`, `CURRENT_SETTINGS_SCHEMA === '1.3'`
     - 1.2 blob with 200 → 1.3 with 150, every other field unchanged; 1.2 blob with 50 / 120 / 500 → value kept; 1.1 and 1.0 blobs migrate through to 1.3 with 150
     - invalid stored values still normalise to the default (now 150)
     - `SETTINGS_CHAIN_LIMIT_DESC(50, 500)` text pinned (it does not mention uploading the whole vault)
     - update the other listed tests deliberately where they assert 200 as the default or schema `1.2` (tests that set 200 explicitly keep it)
  3. Implement: `src/model/Settings.ts` — `'1.3'` in the schema union and `KNOWN_VERSIONS`, `CHAIN_LIMIT_DEFAULT = 150`, migration 1.2 → 1.3
  4. Validate: full suite green (other tests may assume the old default); typecheck
  5. Success:
     - [ ] New installs get 150 `[ref: PRD/F4 AC1]`
     - [ ] Old default moves to 150, custom values stay `[ref: PRD/F4 AC2, AC3]`
     - [ ] Description unchanged and pinned `[ref: PRD/F4 AC4]`

- [ ] **T1.4 Phase validation** `[activity: validate]`

  - `npm test`, `npm run typecheck`, `npm run lint` green; no behaviour change outside the settings default (GC tests unchanged).
