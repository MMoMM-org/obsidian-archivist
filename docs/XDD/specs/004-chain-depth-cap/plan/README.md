---
title: "Bounded backup chains and backup diagnostics"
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

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/XDD/specs/004-chain-depth-cap/requirements.md` - Product Requirements (F1–F8; AC ids below are `PRD/F<n> AC<m>`)
- `docs/XDD/specs/004-chain-depth-cap/solution.md` - Solution Design (ADR-1 … ADR-8)
- `docs/XDD/specs/001-archivist-plugin/solution.md` L1164, L1267-1273 - logging/privacy rules
- `docs/ai/memory/troubleshooting.md` - two-level logging rule; read the diagnostic flag via `cachedRef.settings`

**Key Design Decisions**:

- **ADR-1**: Length is never damage; at `chain_limit_incs` INCs the next INC run becomes a FULL with reason `chain_limit`.
- **ADR-2**: Start-up chain check = one `snapshots/` listing + index parent links (`ChainCheck`); per-link download only when the index lacks an entry.
- **ADR-3**: Chain length is in-memory state of BackupService, seeded by the check, updated per commit; promotion decided in `runIncremental`.
- **ADR-4**: `BackupRunResult.kind/fullReason` + `onRunKindResolved` let `main.ts` book and log what actually ran.
- **ADR-5/8**: setting `schedule.chain_limit_incs` (200, 50–500, schema 1.2); all new log lines `debug`; `backup_failed` without message/stack.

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

Note: local `node_modules` in the Docker container may be stale (docs/ai/memory/context.md); if `build`/`lint` fail on untouched files, CI is the source of truth — do not reinstall under the sandbox.

---

## Implementation Phases

Each phase is defined in a separate file. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [ ] [Phase 1: Building blocks](phase-1.md)
- [ ] [Phase 2: BackupService chain logic and FULL reasons](phase-2.md)
- [ ] [Phase 3: Wiring, settings UI and browser timing](phase-3.md)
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
| F1 AC1, AC2, AC4, AC5 | T2.1 |
| F1 AC3 | T2.1 (chainLength reset), T3.1 (booking/toast) |
| F2 AC1, edge "invalid → default" | T1.1 |
| F2 AC1 (UI: default + description shown) | T3.2 |
| F2 AC2 | T3.2 (save), T2.1 (settings read per run) |
| F2 AC3 | T3.2 |
| F2 AC4 | T2.1 |
| F3 AC1, AC2, AC3 | T1.2 (core), T2.1 (banner / reason) |
| F4 AC1, AC2 | T2.2 (kind/reason), T3.1 (booking) |
| F5 AC1, AC2, AC3 | T3.1 |
| F6 AC1, AC2, AC3 | T1.4 (`chain_limit_reached`, the chain-limit part, in T2.1) |
| F7 AC1 | T1.4 (`manual`), T2.2 (`full_started`), T3.1 (`runFull({reason})` wiring) |
| F7 AC2, AC3 | T2.2 |
| F8 AC1, AC3 (browser line) | T3.3 |
| F8 AC2, AC3 (index line) | T1.3 |
| End-to-end (long chain → chain-limit FULL → bounded restore; damage path; scheduled + limit) | T4.2 |
| PRD Could-have "chain limit in Diagnostics" | deferred (solution.md, before Quality Requirements) |
