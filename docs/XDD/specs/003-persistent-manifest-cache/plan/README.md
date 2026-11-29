---
title: "Persistent local manifest cache"
status: draft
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

PRD acceptance criteria are referenced as `PRD/F<feature>.<n>`, where n is the criterion's position in that feature's list in requirements.md.

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/XDD/specs/003-persistent-manifest-cache/requirements.md` - Product Requirements (features 1–8, 37 criteria)
- `docs/XDD/specs/003-persistent-manifest-cache/solution.md` - Solution Design (components, interfaces, ADR-1–7, 33 EARS criteria)
- `docs/XDD/specs/003-persistent-manifest-cache/README.md` - Decisions log, measurements, out-of-scope #163/#164

**Key Design Decisions**:

- **ADR-1/2**: `ManifestDiskStore` (src/infra) owns `manifest-cache/<id>.json` + `meta.json {schema, vault_prefix, vault_id}`; identity mismatch clears the folder; own write queue.
- **ADR-3**: direct `adapter.write`; on read parse + schema + match against the index entry (id, type, parent_id, created_at, vault_prefix); mismatching downloads are used but not persisted (#164).
- **ADR-4**: backup/retention/repair/adoption call `invalidateIndex()` (index only); each fresh index load runs identity check + background reconciliation; `clearAll()` only for the settings button.
- **ADR-5**: `HistoryLoader` uses an ordered window of 8 feeding `VersionWalker` newest first; `listVersionsForPath` delegates to `VersionWalker`; abort via `AbortSignal`.
- **ADR-6/7**: weighted LRU (1 + file count, budget 50,000 weight units); show history opens its modal on completion with a notice after 500 ms.

**Implementation Context**:

```bash
# Testing
npm test                    # vitest unit + integration (tests/integration)

# Quality
npm run lint                # eslint + stylelint
npm run typecheck           # src only; check new test files with a temp tsconfig that includes tests/

# Full validation
npm run build               # tsc --noEmit + esbuild production bundle
```

Notes for implementers:
- `MockEl` exposes `attrs` (no `getAttribute`), `_focusCalled` and `dispatchEvent`.
- `tests/ui/diagnostics-modal.test.ts:85` pins the current cache line and must change with T3.5.
- Never log manifest parse error messages, paths, `deleted`/`renames` entries or `vault_name`. Errors are logged as `code = err.code ?? err.name ?? 'unknown'`; never pass the Error object to the logger.
- Sizes in UI and diagnostics use the existing `formatBytes` (`src/ui/FileHistoryModal.ts`).
- Perf tests never gate a build. Live timing on the user's vault is announced to and run by the user (T4.3).

---

## Implementation Phases

Each phase is defined in a separate file. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [ ] [Phase 1: Building blocks](phase-1.md)
- [ ] [Phase 2: Tiered cache and history loader](phase-2.md)
- [ ] [Phase 3: UI and wiring](phase-3.md)
- [ ] [Phase 4: Documentation and end-to-end validation](phase-4.md)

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

### PRD criteria → tasks

| PRD feature | Criteria | Task(s) |
|---|---|---|
| F1 survives restart | F1.1–F1.4 | T2.1 (disk tier), T1.1 (store), T3.1 (wiring), T4.2 (restart e2e) |
| F2 no repeated downloads | F2.1–F2.4 | T2.1 (sharing, budget), T2.2 (invalidateIndex), T3.1 (backup call site), T4.2 |
| F3 progressive list | F3.1–F3.9 | T1.2 (walker), T2.3 (ordered loader, abort), T3.2 (view) |
| F4 show history | F4.1–F4.3 | T3.3 |
| F5 trustworthy copy | F5.1–F5.5 | T2.1 (entry match), T2.2 (identity, reconcile), T1.1 (identity stamp) |
| F6 clear | F6.1–F6.6 | T2.2 (clearAll, generation), T3.4 (button) |
| F7 diagnostics | F7.1–F7.3 | T2.2 (stats), T3.5 |
| F8 documentation | F8.1–F8.3 | T4.1 |
