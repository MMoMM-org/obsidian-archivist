---
title: "Automated docs screenshots and live tests in real Obsidian"
status: approved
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

**Recorded deviations:** none yet. If the T1.4 gate fails, ADR-1 switches to its documented fallback (client-level fake
via `LazyDropboxProxy.set()`); that switch is a deviation and needs approval before Phase 2.

## Metadata Reference

- `[parallel: true]` - Tasks that can run concurrently
- `[component: component-name]` - For multi-component features
- `[ref: document/section; lines: 1, 2-3]` - Links to specifications, patterns, or interfaces and (if applicable) line(s)
- `[activity: type]` - Activity hint for specialist agent selection
- `[model: routine|hard|frontier]` - Overrides the spec's model tier for this task
- `[maintainer-run]` - The step needs real Obsidian on the maintainer's Mac; the assistant prepares it, the maintainer
  runs the given command, and the assistant continues from the files the run leaves in `tests/app/output/`

### Success Criteria

**Validate** = Process verification ("did we follow TDD?")
**Success** = Outcome verification ("does it work correctly?")

---

## Context Priming

*GATE: Read all files in this section before starting any implementation.*

**Specification**:

- `docs/XDD/specs/006-docs-screenshots/requirements.md` - Product Requirements (DS-1..DS-9)
- `docs/XDD/specs/006-docs-screenshots/solution.md` - Solution Design (ADR-1..ADR-10, components, Fake Dropbox API)
- `docs/XDD/specs/006-docs-screenshots/research.md` - Manabi harness facts (§A) and Archivist seams (§B)
- Manabi reference sources: `MMoMM-org/obsidian-manabi` — `test/live/*.ts`, `test/live-unit/*.ts`,
  `scripts/docs-screenshots.ts`, `docs/live-testing.md` (fetch with `gh api repos/MMoMM-org/obsidian-manabi/contents/<path>`)

**Key Design Decisions**:

- **ADR-1**: Fake Dropbox at the HTTP level — a test-only helper plugin replaces `requestUrl` on the shared `obsidian`
  module; Archivist runs unchanged. Gate in T1.4; fallback: client-level fake.
- **ADR-2**: Copy Manabi's generic harness modules with renamed env vars (`ARCHIVIST_*`), temp prefixes
  (`archivist-app-*`) and plugin id; drop mockup-only parts.
- **ADR-3**: `tests/app/` (needs Obsidian), `tests/app-unit/` (in `npm test`), `npm run test:app`, `npm run app:open`.
- **ADR-4**: TypeScript scripts run through `scripts/run-ts.mjs` (esbuild bundle-and-run); no new dependency.
- **ADR-5**: History generated per run from a script relative to `now`; the demo vault holds only the current state.
- **ADR-6**: Quiet start by seeded state with default settings; newest FULL is "today"; `data.json` in the nested
  layout `{ schema_version, settings, vault_id }`.
- **ADR-7**: 8 images in `docs/images/<kebab>.png`; README absolute raw URLs; old plugin screenshots removed.
- **ADR-8**: Manabi's capture rules; the settings window also gets the 1200×800 override; notices/modals/banners are
  checked before each scene.
- **ADR-9**: Docs run is a script; app checks are a vitest suite that skips without Obsidian.
- **ADR-10**: Docs check in `npm test` (logo and Dropbox warning image exempt as specified).

**Implementation Context**:

```bash
# Testing
npm test                         # unit + integration (adds tests/app-unit/**, tests/docs/**)
npm run test:app                 # real-Obsidian checks (maintainer's Mac; skips without Obsidian)

# Quality
npm run lint                     # eslint (src/) + stylelint
npm run typecheck                # tsc --noEmit (src only)

# Build and new commands
npm run build                    # production build into build/ (required by the harness)
npm run docs:screenshots         # all 8 docs images  (-- --only <names>)
npm run app:open                 # demo copy + fake history, until Obsidian quits
```

---

## Implementation Phases

Each phase is defined in a separate file. Tasks follow red-green-refactor: **Prime** (understand context), **Test** (red), **Implement** (green), **Validate** (refactor + verify).

> **Tracking Principle**: Track logical units that produce verifiable outcomes. The TDD cycle is the method, not separate tracked items.

- [ ] [Phase 1: Harness foundation and seam gate](phase-1.md)
- [ ] [Phase 2: Demo vault, fake history and Fake Dropbox API](phase-2.md)
- [ ] [Phase 3: Driver, capture, docs-shot runner and app tests](phase-3.md)
- [ ] [Phase 4: Generated images in the docs and final validation](phase-4.md)

---

## Plan Verification

Before this plan is ready for implementation, verify:

| Criterion | Status |
|-----------|--------|
| A developer can follow this plan without additional clarification | ✅ |
| Every task produces a verifiable deliverable | ✅ |
| All PRD acceptance criteria map to specific tasks | ✅ (see traceability below) |
| All SDD components have implementation tasks | ✅ |
| Dependencies are explicit with no circular references | ✅ |
| Parallel opportunities are marked with `[parallel: true]` | ✅ |
| Each task has specification references `[ref: ...]` | ✅ |
| Project commands in Context Priming are accurate | ✅ |
| All phase files exist and are linked from this manifest as `[Phase N: Title](phase-N.md)` | ✅ |

### Traceability (PRD criterion → task)

| PRD | Task(s) |
|---|---|
| DS-1.1 | T3.3, T3.4, T4.1 |
| DS-1.2, DS-1.3, DS-1.4 | T3.3 |
| DS-1.5 | T1.1, T3.3 |
| DS-1.6, DS-1.7 | T1.1 |
| DS-2.1..DS-2.5 | T3.3 |
| DS-3.1, DS-3.2, DS-3.3 | T2.2, T3.5 |
| DS-3.4, DS-3.5 | T2.3, T3.5 |
| DS-3.6 | T2.4, T3.3, T3.5 |
| DS-3.7 | T1.1, T2.1, T4.1 |
| DS-3.8 | T2.4 |
| DS-3.9 | T4.4 |
| DS-4.1..DS-4.3, DS-4.5 | T3.2 |
| DS-4.4 | T4.1 |
| DS-5.1..DS-5.4 | T4.3 |
| DS-6.1, DS-6.4 | T3.1, T3.5 |
| DS-6.2, DS-6.3 | T1.1, T1.2 |
| DS-7.1, DS-7.2 | T4.2, T4.3 |
| DS-7.3 | T4.2 |
| DS-8.1, DS-8.2 | T3.5 |
| DS-9.1, DS-9.2 | T1.1 |
