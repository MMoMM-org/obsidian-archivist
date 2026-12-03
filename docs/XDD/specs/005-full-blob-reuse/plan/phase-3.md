---
title: "Phase 3: Job queue wiring"
status: pending
version: "1.0"
phase: 3
---

# Phase 3: Job queue wiring

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Integration Points]` — the five entry points and inventory invalidation
- `[ref: SDD/ADR-2, ADR-3]`
- `[ref: SDD/Implementation Gotchas]` — `scheduleRetentionIfDue` stays outside the backup job
- `src/main.ts` (GCService/RetentionService/RepairService/MaintenanceScheduler wiring L487-543, BACKUP_RUNNING handler L737-800, `registerRepairCommands` / `registerRetentionCommands` L1239-1250, `onunload` L1590-1601)
- `src/ui/Commands.ts` (`RepairCommandsDeps` L130-135, `runGcOrphanContent` L195-225, retention commands deps and "Run retention now" L288-325)
- `tests/lifecycle/main.test.ts`, `tests/ui/commands.test.ts`

**Key Decisions**:
- ADR-3: queue lives in main.ts wiring; services stay unaware; GC trigger is fire-and-forget; no job awaits another job.
- ADR-2: `blobInventory.invalidate()` after every retention or GC job (success or failure).

**Dependencies**:
- Phase 1 (JobQueue) and Phase 2 (BlobInventory, BackupService dep).

---

## Tasks

Routes every backup and clean-up entry point through one queue and hands the inventory to BackupService.

- [ ] **T3.1 Wire JobQueue and BlobInventory** `[activity: backend-integration]`

  1. Prime: `[ref: SDD/Integration Points]` `[ref: SDD/System Context Diagram]`
  2. Test:
     - `tests/ui/commands.test.ts`: "GC orphan content" and "Run retention now" run through the injected `jobQueue` (kinds `gc_manual`, `retention_manual`); while a fake backup job holds the queue the command does not call the service; afterwards it does and shows the usual notice; the "running" notice still appears immediately; dry run is not queued
     - `tests/lifecycle/main.test.ts` (wiring): the BACKUP_RUNNING handler runs the backup inside `jobQueue.run('backup', …)`; `MaintenanceScheduler.runRetention` and `triggerGcSweep` enqueue `retention` / `gc`; `scheduleRetentionIfDue` is called after the backup job settled (retention starts after the backup, FIFO); `blobInventory.invalidate` is called after retention and GC jobs; `BackupService` receives the inventory; `onunload` calls `jobQueue.close()` and a queued GC does not run
     - a GC triggered by retention never awaits inside the retention job (no deadlock: retention job settles while GC is still queued)
  3. Implement: `src/main.ts` — construct `JobQueue` and `BlobInventory` (vault prefix scoped), wrap the five entry points, invalidate after retention/GC, pass inventory to BackupService, close on unload; `src/ui/Commands.ts` — `jobQueue` in `RepairCommandsDeps` and the retention commands deps; swallow `JOB_QUEUE_CLOSED` silently (debug only)
  4. Validate: lifecycle, commands and full suite green; typecheck; lint
  5. Success:
     - [ ] Backup and clean-up never overlap on one device `[ref: PRD/F2 AC1, AC2, AC3, AC4]`
     - [ ] Manual commands wait instead of failing `[ref: PRD/F2 AC2]`
     - [ ] Waiting jobs do not run after unload `[ref: PRD/Detailed Feature Specifications — edge case unload]`

- [ ] **T3.2 Phase validation** `[activity: validate]`

  - `npm test`, `npm run typecheck`, `npm run lint`, `npm run build` green.
