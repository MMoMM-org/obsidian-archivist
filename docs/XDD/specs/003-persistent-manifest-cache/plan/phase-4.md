---
title: "Phase 4: Documentation and end-to-end validation"
status: pending
version: "1.0"
phase: 4
---

# Phase 4: Documentation and end-to-end validation

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Acceptance Criteria; Feature 8]`
- `[ref: SDD/Quality Requirements]`
- `[ref: PRD/Success Metrics]`
- `PRIVACY.md`, `docs/architecture-overview.md` (l.127-131, l.161-173), `docs/installation.md` (l.66-73), `README.md`, `docs/ai/memory/context.md`
- `tests/integration/_harness.ts`, `tests/integration/retention-chain-break.test.ts` (multi-day pattern)

**Key Decisions**:
- No perf test gates the build; live timing is done by the user on the real vault.

**Dependencies**:
- Phase 3 complete. T4.1 and T4.2 are independent.

---

## Tasks

Documents the new local data and proves the whole flow end to end.

- [ ] **T4.1 Local data documentation** `[activity: documentation]` `[parallel: true]`

  1. Prime: `[ref: PRD/F8]`; the files listed above; spec 001 ADR-11, ADR-15
  2. Test: review checklist (documentation task):
     - PRIVACY.md "Local data" lists `index.json`, `pending_changes.json`, `device.json`, `data.json` and `manifest-cache/`, with content, Obsidian Sync status, and what is safe to delete
     - it states that manifests hold current and deleted paths, renames and device ids
     - it explains exclusion for iCloud/Syncthing/Dropbox desktop
     - the architecture-overview table gains a `manifest-cache/` row
     - the installation BRAT note marks the cache as safe to delete
     - the stale token mention in `README.md:25` is corrected if touched
  3. Implement: the doc edits; a `docs/ai/memory/context.md` entry for #134 / spec 003.
  4. Validate: links resolve; wording matches the shipped strings; lint (markdown is not linted, so proofread)
  5. Success:
     - [ ] Local files documented with sync status `[ref: PRD/F8.1]`
     - [ ] Sensitive content and safe deletion stated `[ref: PRD/F8.2]`
     - [ ] Guidance for other sync tools `[ref: PRD/F8.3]`

- [ ] **T4.2 End-to-end integration tests** `[activity: testing]` `[parallel: true]`

  1. Prime: `[ref: SDD/Quality Requirements]`; `tests/integration/_harness.ts`
  2. Test (new `tests/integration/manifest-cache-e2e.test.ts`; the harness gets an in-memory DataAdapter for the plugin folder):
     - **Second open:** after real backups (one full, several incs), a first history load downloads N manifests; a second load for another path downloads 0 manifests.
     - **Restart:** build a new fixture on the same in-memory plugin folder and Dropbox store (simulated restart); a history load downloads only the index, 0 manifests.
     - **Prune:** run retention that prunes snapshots, reload the index; the pruned ids' files are gone from `manifest-cache/` and absent from the version list.
     - **Identity change:** change `vault_id`; the next load clears the folder and downloads again.
     - **Clear:** `clearAll()` leaves the folder empty, and the next load downloads again.
     - **Corrupt file:** truncate one cached file; the next load re-downloads exactly that one.
     - **Early first version (clock-free proxy for the 5 s target):** for a note present in the newest snapshot, `onVersions` first fires after the first delivered manifest.
  3. Implement: harness extension + the test file.
  4. Validate: `npm test` green; no flaky timing assumptions (no wall-clock thresholds)
  5. Success:
     - [ ] Restart reuse proven end to end `[ref: PRD/F1.1]`
     - [ ] Zero repeat downloads in a session `[ref: PRD/F2.1]`
     - [ ] Prune, identity and corruption handling proven `[ref: PRD/F5.1]` `[ref: PRD/F5.2]` `[ref: PRD/F5.4]`

- [ ] **T4.3 Final validation and live check handoff** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`.
  - Walk the PRD criteria table in `plan/README.md` and tick each against a test or doc.
  - Prepare a short live-check list for the user, who runs it on Privat-Test with diagnostic logging on and the dev build installed (announced, not run by the agent):
    - first "Restore…" after the update;
    - second "Restore…";
    - "Restore…" after an Obsidian restart;
    - compare the `history_loaded` lines with the targets (< 2 s second open, < 3 s after restart, first rows < 5 s cold) and check `parse_ms_max` ≤ ~50 ms;
    - Diagnostics shows count and size.
  - Update the spec README phase to Ready. `[ref: SDD/Quality Requirements]` `[ref: PRD/Success Metrics]`
