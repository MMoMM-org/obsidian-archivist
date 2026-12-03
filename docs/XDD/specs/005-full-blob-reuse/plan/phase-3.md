---
title: "Phase 3: Job queue wiring"
status: in_progress
version: "1.0"
phase: 3
---

# Phase 3: Job queue wiring

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Integration Points]` — the six entry points, what stays unqueued, inventory invalidation
- `[ref: SDD/ADR-2, ADR-3, ADR-10]`
- `[ref: SDD/Implementation Gotchas]` — `scheduleRetentionIfDue` stays outside the backup job; `JOB_QUEUE_CLOSED` in the backup handler
- `src/main.ts` (GCService/RetentionService/RepairService/MaintenanceScheduler wiring L487-543, BACKUP_RUNNING handler L737-800, `registerRepairCommands` / `registerRetentionCommands` L1239-1250, `onunload` L1590-1601)
- `src/services/MaintenanceScheduler.ts` (scheduleRetentionIfDue L59-65, runJob L77-95)
- `src/ui/Commands.ts` (`RepairCommandsDeps` L130-135, Repair backup index L159-162, `runGcOrphanContent` L195-225, `RetentionCommandsDeps` L234-239, Run retention now L288-325)
- `tests/lifecycle/main.test.ts`, `tests/ui/commands.test.ts`, `tests/services/maintenance-scheduler.test.ts`

**Key Decisions**:
- ADR-3: queue lives in main.ts wiring; services stay unaware; GC trigger is fire-and-forget; no job awaits another job; the in-backup index self-heal stays unqueued.
- ADR-2: `blobInventory.invalidate()` in a `finally` inside every retention or GC job.
- ADR-10: `jobQueue.close()` in `onunload` aborts the running job.

**Dependencies**:
- Phase 1 (JobQueue) and Phase 2 (abortable clean-up, BlobInventory, BackupService dep).

---

## Tasks

Routes every backup, clean-up and repair entry point through one queue and hands the inventory to BackupService.

- [ ] **T3.1 Wire JobQueue and BlobInventory** `[activity: backend-integration]`

  1. Prime: `[ref: SDD/Integration Points]` `[ref: SDD/System Context Diagram]`
  2. Test:
     - `tests/services/maintenance-scheduler.test.ts`: with `runExclusive` injected, retention and the `last_retention_at` save run inside one exclusive call; the save uses an index loaded after retention finished (a LocalIndex change made meanwhile survives); without `runExclusive` behaviour unchanged
     - `tests/ui/commands.test.ts`: "GC orphan content", "Run retention now" and "Repair backup index" run through the injected `jobQueue` (kinds `gc_manual`, `retention_manual`, `repair`); while a fake backup job holds the queue the command does not call the service; afterwards it does and shows the usual notice; the "running" notice still appears immediately; dry run and "Clear GC lock" are not queued; `JOB_QUEUE_CLOSED` shows no notice
     - `tests/lifecycle/main.test.ts` (wiring): the BACKUP_RUNNING handler runs the backup inside `jobQueue.run('backup', …)`; a backup rejected with `JOB_QUEUE_CLOSED` books no failure and calls no FSM method; retention (via `runExclusive`) and `triggerGcSweep` enqueue `retention` / `gc`; `scheduleRetentionIfDue` is called after the backup job settled (retention starts after the backup, FIFO); `blobInventory.invalidate` runs inside retention and GC jobs; `BackupService` receives the inventory; `onunload` calls `jobQueue.close()`, a running GC sees its signal aborted and a queued GC does not run
     - a GC triggered by retention never awaits inside the retention job (no deadlock: the retention job settles while GC is still queued)
     - a backup rejected with `GC_IN_PROGRESS` is retried on the FSM's normal back-off, logged at info with the code only, and raises no error banner and no toast (decision 2026-12-03, phase 2 checkpoint)
     - `GCService` is constructed without `maxClockSkewMinutes` (keeps `GC_AGE_GATE_MS` valid)
  3. Implement: `src/main.ts` — construct `JobQueue` and `BlobInventory` (vault prefix scoped), wrap the six entry points, pass `runExclusive` to MaintenanceScheduler, invalidate inside retention/GC jobs, pass inventory to BackupService, handle `JOB_QUEUE_CLOSED` first in the backup handler, close on unload; `src/services/MaintenanceScheduler.ts` — optional `runExclusive`, reload index before save; `src/ui/Commands.ts` — `jobQueue` in `RepairCommandsDeps` and `RetentionCommandsDeps`; swallow `JOB_QUEUE_CLOSED` silently (debug only)
  4. Validate: lifecycle, commands, maintenance and full suite green; typecheck; lint
  5. Success:
     - [ ] Backup, clean-up and repair never overlap on one device `[ref: PRD/F2 AC1, AC2, AC3, AC4, AC9]`
     - [ ] Manual commands wait instead of failing `[ref: PRD/F2 AC2]`
     - [ ] Unload stops clean-up and runs no waiting job `[ref: PRD/F2 AC8]`

- [ ] **T3.2 Phase validation** `[activity: validate]`

  - `npm test`, `npm run typecheck`, `npm run lint`, `npm run build` green.
