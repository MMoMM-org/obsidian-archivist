---
title: "Full backups reuse content already on Dropbox"
status: complete
version: "1.0"
---

# Implementation Plan

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All `[NEEDS CLARIFICATION: ...]` markers have been addressed
- [x] All specification file paths are correct and exist
- [x] Each phase follows TDD: Prime → Test → Implement → Validate
- [x] Every task has verifiable success criteria
- [x] A developer could follow this plan independently

### QUALITY CHECKS (Should Pass)

- [x] Context priming section is complete
- [x] All implementation phases are defined with linked phase files
- [x] Dependencies between phases are clear (no circular dependencies)
- [x] Parallel work is properly tagged with `[parallel: true]`
- [x] Activity hints provided for specialist selection `[activity: type]`
- [x] Every phase references relevant SDD sections
- [x] Every test references PRD acceptance criteria
- [x] Integration & E2E tests defined in final phase
- [x] Project commands match actual project setup

---

## Output Schema

### PLAN Status Report

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| specId | string | Yes | Spec identifier (NNN-name format) |
| title | string | Yes | Feature title |
| status | enum: `DRAFT`, `IN_REVIEW`, `COMPLETE` | Yes | Document readiness |
| phases | PhaseStatus[] | Yes | Status of each implementation phase |
| totalTasks | number | Yes | Total tasks across all phases |
| parallelTasks | number | Yes | Tasks marked `[parallel: true]` |
| specReferences | number | Yes | Count of `[ref: ...]` specification links |
| clarificationsRemaining | number | Yes | Count of `[NEEDS CLARIFICATION]` markers |

### PhaseStatus

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| phase | number | Yes | Phase number |
| name | string | Yes | Phase name |
| status | enum: `COMPLETE`, `NEEDS_CLARIFICATION`, `IN_PROGRESS` | Yes | Current state |
| tasks | number | Yes | Task count in this phase |
| file | string | Yes | Path to phase file (phase-N.md) |
| detail | string | No | What needs clarification or what's in progress |

---

## Specification Compliance Guidelines

### How to Ensure Specification Adherence

1. **Before Each Phase**: Complete the Pre-Implementation Specification Gate
2. **During Implementation**: Reference specific SDD sections in each task
3. **After Each Task**: Run Specification Compliance checks
4. **Phase Completion**: Verify all specification requirements are met

### Deviation Protocol

When implementation requires changes from the specification:
1. Document the deviation with clear rationale
2. Obtain approval before proceeding
3. Update SDD when the deviation improves the design
4. Record all deviations in this plan for traceability

## Metadata Reference

- `[parallel: true]` - Tasks that can run concurrently
- `[component: component-name]` - For multi-component features
- `[ref: document/section; lines: 1, 2-3]` - Links to specifications, patterns, or interfaces and (if applicable) line(s)
- `[activity: type]` - Activity hint for specialist agent selection
- `[model: routine|hard|frontier]` - Overrides the spec's model tier for this task

### Success Criteria

**Validate** = Process verification ("did we follow TDD?")
**Success** = Outcome verification ("does it work correctly?")

```markdown
# Single-line format
- Success: [Criterion] `[ref: PRD/AC-X.Y]`

# Multi-line format
- Success:
  - [ ] [Criterion 1] `[ref: PRD/AC-X.Y]`
  - [ ] [Criterion 2] `[ref: SDD/Section]`
```

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/XDD/specs/005-full-blob-reuse/requirements.md` - Product Requirements (F1–F6; AC ids below are `PRD/F<n> AC<m>`)
- `docs/XDD/specs/005-full-blob-reuse/solution.md` - Solution Design (ADR-1 … ADR-9)
- `docs/XDD/specs/001-archivist-plugin/solution.md` L852-905 (commit protocol + crash matrix), L1304 (ADR-5)
- `docs/ai/memory/troubleshooting.md` - two-level logging rule

**Key Design Decisions**:

- **ADR-1**: reuse a blob only if the snapshot index references it AND the `content/` listing contains it.
- **ADR-2**: `BlobInventory` keeps that set in memory: refreshed by every FULL, built lazily by the first INC, extended by local commits, invalidated after local retention/GC.
- **ADR-3**: `JobQueue` (FIFO, device-local) wired in `main.ts` around backup, background retention (incl. its LocalIndex save), GC trigger, "Run retention now", "GC orphan content", "Repair backup index". No job awaits another job; `close()` aborts the running job; waits ≥ 10 min logged at info.
- **ADR-4**: re-check between step 1 and step 2: refuse while a foreign `gc_lock` is fresh (`GC_IN_PROGRESS`, retryable), then list `content/` and upload every missing hash of the snapshot; runs when anything was reused or the run is older than 5 min.
- **ADR-5**: INC upload candidates = hashes of `manifest.files` only.
- **ADR-6**: chain-limit default 150; settings schema 1.3 migrates a stored 200 to 150.
- **ADR-7**: any inventory failure → upload everything (today's behaviour) + `info blob_inventory_unavailable {code}`; missing `content/` = empty.
- **ADR-8/9**: `listFolderMeasured` (+ `LazyDropboxProxy` forwarder); debug lines `blob_inventory_built`, `backup_blobs_planned`, `blob_recheck_done`, `job_waited`; spec 001 ADR-5 corrected.
- **ADR-10**: GC and retention take an abort signal and stop before the next delete.

**Implementation Context**:

```bash
# Testing
npm test                    # vitest run (unit + integration under tests/)
npx vitest run tests/services/backup-service.test.ts   # single file

# Quality
npm run lint               # eslint --max-warnings 0 src/ … && stylelint styles.css
npm run typecheck          # tsc --noEmit

# Full validation
npm run build              # tsc --noEmit && esbuild production build
```

Worktree agents start on `main`: run `git merge --ff-only spec/178-full-blob-reuse` first.

---

## Implementation Phases

Each phase is defined in a separate file. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [x] [Phase 1: Building blocks](phase-1.md)
- [x] [Phase 2: Abortable clean-up, blob inventory and backup reuse](phase-2.md)
- [x] [Phase 3: Job queue wiring](phase-3.md)
- [ ] [Phase 4: Docs, integration tests and release check](phase-4.md)

---

## Plan Verification

Before this plan is ready for implementation, verify:

| Criterion | Status |
|-----------|--------|
| A developer can follow this plan without additional clarification | ✅ |
| Every task produces a verifiable deliverable | ✅ |
| All PRD acceptance criteria map to specific tasks | ✅ |
| All SDD components have implementation tasks | ✅ |
| Dependencies are explicit with no circular references | ✅ |
| Parallel opportunities are marked with `[parallel: true]` | ✅ |
| Each task has specification references `[ref: ...]` | ✅ |
| Project commands in Context Priming are accurate | ✅ |
| All phase files exist and are linked from this manifest as `[Phase N: Title](phase-N.md)` | ✅ |

### AC → task map

| PRD AC | Task |
|---|---|
| F1 AC1, AC2, AC3, AC4 | T2.2 (reuse rule), T2.3 (FULL upload set) |
| F1 AC5 (fallback) | T2.2 |
| F1 AC6 (restore byte-identical) | T4.2 |
| F2 AC1, AC2, AC3 (no overlap) | T1.1 (queue), T3.1 (wiring) |
| F2 AC4 (long FULL, no GC on this device) | T3.1, T4.2 |
| F2 AC5 (missing blob re-uploaded) | T2.2 (recheck), T2.3 (commitSnapshot) |
| F2 AC6 (recheck failure aborts) | T2.3 |
| F2 AC7 (foreign GC running → not recorded) | T2.1 (`readGcLockState`), T2.2 (recheck), T4.2 |
| F2 AC8 (unload stops clean-up) | T1.1 (close aborts), T2.1 (abortable loops), T3.1, T4.2 |
| F2 AC9 (repair waits for backup) | T3.1, T4.2 |
| F3 AC1, AC2, AC3, AC4 | T2.3 |
| F4 AC1, AC2, AC3 | T1.3 |
| F4 AC4 (description) | T1.3 (pin existing text with a test) |
| F5 AC1 (`backup_blobs_planned`) | T2.3 |
| F5 AC2 (`blob_inventory_built` / `_unavailable`) | T2.2 (+ `listFolderMeasured` T1.2) |
| F5 AC3 (`blob_recheck_done`) | T2.2 |
| F5 AC4, AC5 (`job_waited`, info from 10 min) | T1.1 |
| F5 AC6 (default level silent except code/long-wait lines) | T1.1, T2.2, T2.3 |
| F6 AC1 | T4.1 |
| PRD Could-have (progress counts uploads, FULL and INC) | T2.3 |
| End-to-end (FULL reuse, retention during FULL, repair during backup, unload during GC, foreign gc_lock, copy reuse, fallback) | T4.2 |
