---
title: "Settings show real storage use and a real retention estimate"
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

PRD criteria are referenced as `PRD/AC-F<feature>.<n>` in document order (e.g. `PRD/AC-F1.3` = Feature 1, third criterion).

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/XDD/specs/007-settings-live-values/requirements.md` - Product Requirements (5 features, 29 criteria)
- `docs/XDD/specs/007-settings-live-values/solution.md` - Solution Design (ADR-1..6, traced walkthrough)
- `docs/XDD/specs/007-settings-live-values/research.md` - Code facts with file:line references
- `docs/XDD/specs/002-declarative-settings/solution.md` - Declarative tab contract, row keys, async-field pattern
- `docs/ai/memory/troubleshooting.md` - line 12: pre-populate async ctx fields

**Key Design Decisions**:

- **ADR-1**: One recursive `list_folder` of the vault folder yields usage and the estimate's history inputs (snapshot times/types, manifest sizes, blob upload times); vault size from the local index.
- **ADR-2**: Storage model for content-addressed storage — vault once + churn/day × retained change days + manifests; count floored at `always_keep_n`.
- **ADR-3**: `SettingsLiveValues` owns state (TTL 15 min, single flight, generation discard, logs); `StorageProbe` is a stateless measurement.
- **ADR-4**: Tri-state usage (`disconnected` / `unmeasured` / `measured`) and nullable profile replace `dropboxUsedBytes`, `getUsedBytes`, `getRetentionProfile`.
- **ADR-5**: Triggers — settings opened (TTL), backup success, connect, disconnect; outside the `JobQueue`.
- **ADR-6**: Usage and estimate rows always rendered; `formatBytes` moves to `src/util/format.ts` with a GB tier.

**Implementation Context**:

```bash
# Testing
npm test                         # vitest unit + integration
npx vitest run <path>            # single file
npx vitest run -c vitest.live.config.ts   # live Dropbox (needs DROPBOX_TEST_CLIENT_ID / DROPBOX_TEST_REFRESH_TOKEN; CI label live-test)

# Quality
npm run lint                     # eslint (obsidianmd) + stylelint
npx tsc --noEmit -p .            # type checking

# Full validation
npm run build                    # tsc --noEmit + esbuild production bundle
```

---

## Implementation Phases

Each phase is defined in a separate file. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [x] [Phase 1: Measurement and derivation](phase-1.md)
- [x] [Phase 2: Live values service](phase-2.md)
- [ ] [Phase 3: Settings tab and Retention rows](phase-3.md)
- [ ] [Phase 4: Wiring, docs and end-to-end validation](phase-4.md)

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

### Traceability (PRD → task)

| PRD criteria | Task(s) |
|---|---|
| F1.1, F1.2 (usage text, age) | T1.1, T3.2 |
| F1.3 (disconnected) | T2.1, T3.2, T4.1 |
| F1.4 (not measured, no wait) | T2.1, T3.1, T3.2, T4.1 |
| F1.5 (update without disturbing input) | T3.1, T4.2 |
| F1.6 (after backup) | T2.1, T4.1, T4.2 |
| F1.7 (15-min reuse) | T2.1 |
| F1.8 (failure keeps last value) | T2.1 |
| F1.9 (account change / restart discards) | T2.1, T4.1 |
| F1.10 (this vault only) | T1.2 |
| F2.1–F2.5 (warning on real usage) | T1.2 (`percentOfCap`), T3.2 |
| F2.6 (backups unaffected) | T4.2 |
| F3.1 (estimate from profile) | T1.3, T1.4, T3.2 |
| F3.6 (basis stated) | T3.2 |
| F3.2, F3.7 (live, no request, no delay) | T3.2 |
| F3.3, F3.4 (monotonic, floor) | T1.4 |
| F3.5 (no history) | T1.3, T3.2 |
| F4.1–F4.3 (docs) | T4.3 |
| F5.1–F5.3 (logs) | T2.1 |
