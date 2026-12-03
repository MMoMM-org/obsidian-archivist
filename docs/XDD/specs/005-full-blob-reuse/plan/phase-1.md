---
title: "Phase 1: Building blocks"
status: in_progress
version: "1.0"
phase: 1
---

# Phase 1: Building blocks

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Internal API Changes]` — JobQueue, blob-inventory helpers, `listFolderMeasured`
- `[ref: SDD/Data Storage Changes]` — settings schema 1.3
- `[ref: SDD/Error Handling]` — closed queue
- `[ref: SDD/Implementation Gotchas]` — GC keeps its own listing/filter/missing-folder error; fakes; proxy forwarder
- `src/services/GCService.ts` (runSweep L189-236, buildReferencedSet L238-255)
- `src/infra/DropboxClient.ts` (ListFolderEntry L137-144, PATH_NOT_FOUND mapping L325, listFolder L491-511, `downloadJsonMeasured` as the measured-call pattern)
- `src/main.ts` (`LazyDropboxProxy` L84-129 and its forwarder test in `tests/lifecycle/main.test.ts` ~L217)
- `src/model/Settings.ts` (schema union L7-8, CHAIN_LIMIT_* L13-15, SETTINGS_MIGRATIONS L90-124, KNOWN_VERSIONS L272)

**Key Decisions**:
- ADR-3: JobQueue is a standalone FIFO; jobs receive an AbortSignal; `close()` aborts the running job and drops queued ones; failures of one job never block the next; `job_waited` at info from 10 min.
- ADR-1/ADR-7: `listStoredBlobs` is inventory-only (64-hex filter, missing folder = empty). GC shares only `referencedHashes` and keeps its listing, filter and missing-folder error.
- ADR-6: default 150, migration 1.2 → 1.3 maps exactly 200 → 150.
- ADR-8: `listFolderMeasured` counts the pages of the successful attempt; `listFolder` keeps its signature; `LazyDropboxProxy` forwards it.

**Dependencies**:
- None. T1.1, T1.2 and T1.3 touch disjoint source and test files.

---

## Tasks

Creates the job queue, the measured listing and inventory helpers, and the new chain-limit default.

- [ ] **T1.1 JobQueue module** `[activity: backend-domain]` `[parallel: true]`

  1. Prime: `[ref: SDD/Internal API Changes — JobQueue]` `[ref: SDD/ADR-3]` `[ref: SDD/Error Handling]`; `src/services/MaintenanceScheduler.ts` (abort-on-unload pattern)
  2. Test (`tests/services/job-queue.test.ts`):
     - two jobs enqueued back to back run strictly one after the other (start/end order), FIFO across all six kinds
     - `run` resolves with the job's value and rejects with the job's error; a rejected job does not prevent the next one from running
     - each job receives an `AbortSignal`; `close()` aborts the running job's signal; jobs not yet started settle with `JobQueueClosedError` (`code: 'JOB_QUEUE_CLOSED'`) and never run; `run` after `close` rejects the same way
     - a job that had to wait logs `job_waited { job, behind, ms }` at debug below 10 min and at info from 10 min (injected clock); a job that started immediately logs nothing
     - no payload contains paths or error messages (logger sink assertion)
  3. Implement: `src/services/JobQueue.ts` — `JobKind`, `JobQueue.run/close`, `JobQueueClosedError` (extends `ArchivistError`, not retryable), `WAIT_INFO_THRESHOLD_MS`; file-level comment explaining why the queue exists (spec 005, ADR-3), the "never await a job from a job" rule and the no-timeout choice
  4. Validate: unit tests green; typecheck; lint
  5. Success:
     - [ ] Jobs never overlap and keep FIFO order `[ref: PRD/F2 AC1, AC2, AC3]`
     - [ ] Close aborts and drops `[ref: PRD/F2 AC8]`
     - [ ] Waits are logged as specified `[ref: PRD/F5 AC4, AC5, AC6]`

- [ ] **T1.2 Measured listing, proxy forwarder, inventory helpers** `[activity: backend-integration]` `[parallel: true]`

  1. Prime: `[ref: SDD/Internal API Changes — blob-inventory helpers, DropboxClient]` `[ref: SDD/Implementation Gotchas]`; `tests/services/gc-service.test.ts`, `tests/integration/dropbox-client.pagination.test.ts`, `tests/integration/_harness.ts` (fake Dropbox L117)
  2. Test:
     - `tests/integration/dropbox-client.pagination.test.ts` (or `tests/infra/dropbox-client.test.ts`): `listFolderMeasured` returns all entries over N pages and `requests = N`; after a retried first attempt only the successful attempt's pages count; `listFolder` returns the same entries as before
     - `tests/lifecycle/main.test.ts`: `LazyDropboxProxy` forwards `listFolderMeasured` (same style as the `downloadJsonMeasured` forwarder test)
     - `tests/services/blob-inventory.test.ts` (helpers part): `referencedHashes` = union of every entry's `blob_hashes` (FULL full set + INC deltas); `listStoredBlobs` keeps only `tag: 'file'` entries with a 64-hex name, ignores `<hh>/` folders and stray files, maps `PATH_NOT_FOUND` to `{ blobs: [], requests: 1 }`, rethrows other errors; `planUploads` splits candidates into `toUpload` / `reused` (incl. empty sets)
     - `tests/services/gc-service.test.ts`: existing tests stay green unchanged (GC only swaps `buildReferencedSet`'s loop for `referencedHashes`)
  3. Implement: `src/infra/DropboxClient.ts` — `listFolderMeasured`, `listFolder` delegates; `src/main.ts` — forwarder in `LazyDropboxProxy`; `tests/integration/_harness.ts` fake gains `listFolderMeasured`; `src/services/BlobInventory.ts` — exported `referencedHashes`, `listStoredBlobs`, `planUploads`, `StoredBlob` (class follows in T2.2); `src/services/GCService.ts` — use `referencedHashes` (no other change)
  4. Validate: GC, Dropbox client, lifecycle and helper tests green; typecheck; lint
  5. Success:
     - [ ] One definition of "referenced" shared by GC and the inventory `[ref: SDD/Components]`
     - [ ] Listing cost is measurable and reachable through the proxy `[ref: PRD/F5 AC2]`

- [ ] **T1.3 Chain-limit default 150 (settings schema 1.3)** `[activity: domain-modeling]` `[parallel: true]`

  1. Prime: `[ref: SDD/Data Storage Changes]` `[ref: SDD/ADR-6]`; spec 004 T1.1 (same migration pattern); tests that assert the default or schema `1.2`: `tests/model/settings.test.ts` (incl. the simulated-bump engine test with `known = ['1.0','1.1','1.2']` L87-104 and the `'1.2'` assertions L258-287), `tests/ui/settings-tab.integration.test.ts`, `tests/ui/settings-backup-schedule.test.ts`, `tests/infra/plugin-store.test.ts`, `tests/integration/chain-limit.test.ts`; `tests/services/backup-service.test.ts` only has a comment mentioning 200 (L267)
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
