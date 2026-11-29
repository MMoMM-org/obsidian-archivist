---
title: "Phase 4: Documentation and end-to-end validation"
status: in_progress
version: "1.0"
phase: 4
---

# Phase 4: Documentation and end-to-end validation

## Phase Context

**GATE**: Read all referenced files before starting this phase.

**Specification References**:
- `[ref: SDD/Acceptance Criteria; Feature 8]`
- `[ref: SDD/Quality Requirements]` `[ref: SDD/System-Wide Patterns; Logging]`
- `[ref: PRD/Success Metrics]`
- `PRIVACY.md`, `docs/architecture-overview.md` (l.127-131, l.161-173), `docs/installation.md` (l.66-73), `docs/troubleshooting.md` (l.158-165), `README.md`, `docs/ai/memory/context.md`
- `tests/integration/_harness.ts` (extended in T3.1), `tests/integration/retention-chain-break.test.ts`

**Key Decisions**:
- No perf test gates the build; live timing is done by the user on the real vault.

**Dependencies**:
- Phase 3 complete. T4.1 and T4.2 are independent.

---

## Tasks

Documents the new local data and proves the whole flow end to end.

- [x] **T4.1 Documentation** `[activity: documentation]` `[parallel: true]`

  1. Prime: `[ref: PRD/F8]`; files above; spec 001 ADR-11, ADR-15
  2. Test (review checklist):
     - **PRIVACY.md "Local data":**
       - lists `data.json`, `index.json`, `pending_changes.json`, `device.json` and `manifest-cache/`, each with its content, Obsidian Sync status and whether it is safe to delete;
       - states that manifests hold current and deleted paths, renames and device ids, are unencrypted with default file permissions, and are picked up by backup tools such as Time Machine;
       - states that local copies are checked against the snapshot list but `deleted`/`renames` are not authenticated;
       - says the cache is cleared on disconnect;
       - explains how to exclude it from iCloud, Syncthing and Dropbox desktop.
     - **Other docs:**
       - the architecture-overview table gains a `manifest-cache/` row;
       - the BRAT note in `installation.md` marks the cache as safe to delete;
       - `troubleshooting.md` lists `history_loaded`, `manifest_loaded` (with `source`), `manifest_cache_*` events and the clear button;
       - the stale token mention at `README.md:25` is corrected.
  3. Implement: the doc edits, plus a `docs/ai/memory/context.md` entry for #134 / spec 003.
  4. Validate: links resolve; wording matches the shipped strings and event names
  5. Success:
     - [ ] Local files documented with sync status `[ref: PRD/F8.1]`
     - [ ] Sensitive content, limits and safe deletion stated `[ref: PRD/F8.2]`
     - [ ] Guidance for other sync tools `[ref: PRD/F8.3]`

- [ ] **T4.2 End-to-end integration tests** `[activity: testing]` `[parallel: true]`

  1. Prime: `[ref: SDD/Quality Requirements]`; the harness extension from T3.1
  2. Test (`tests/integration/manifest-cache-e2e.test.ts`; real backups through the harness; Dropbox store and plugin-folder adapter shared to simulate restarts; a deferred wrapper around the mock Dropbox where order matters):
     - **Second open:**
       - after a full plus several incs, the first history load downloads N manifests;
       - a second load for another path downloads 0.
     - **Restart:**
       - a new fixture on the same adapter and Dropbox store downloads only the index and 0 manifests;
       - the versions equal the pre-restart list (golden), and `fetchContent` still hash-verifies.
     - **Backup during a history load:**
       - no error, the open list is unaffected;
       - the new snapshot appears on the next open without an index download.
     - **Retention prune during a load:** the pruned id counts as failed, and afterwards it is gone from memory, disk and the list.
     - **Identity and access:**
       - adoption (`adoptVaultId`) clears disk and memory and causes re-downloads;
       - disconnect clears the cache.
     - **Non-designated device:**
       - the index is loaded once and not reloaded (#163);
       - a snapshot pruned elsewhere stays listed until the index is reloaded;
       - an id the index no longer lists is never served.
     - **Damaged local files:**
       - a truncated file, a wrong schema, a mismatched `created_at` and a tampered hash are each re-downloaded and replaced, and only that one;
       - a corrupt or schema-bumped `meta.json` at restart → reset.
     - **Clear:** after `clearAll()` the folder holds only `meta.json`, and the next load repopulates it.
     - **Clock-free proxy for the 5 s target:** for a note in the newest snapshot, `onVersions` first fires after the first delivered manifest.
  3. Implement: the test file (the harness exists from T3.1).
  4. Validate: `npm test` green; no wall-clock thresholds
  5. Success:
     - [ ] Restart reuse proven end to end `[ref: PRD/F1.1]`
     - [ ] Zero repeat downloads in a session, including after local backups `[ref: PRD/F2.1]` `[ref: PRD/F2.5]`
     - [ ] Prune, identity, disconnect and corruption handling proven `[ref: PRD/F5.1]` `[ref: PRD/F5.2]` `[ref: PRD/F5.4]` `[ref: PRD/F6.7]`
     - [ ] Show history warm path downloads nothing `[ref: PRD/F4.2]`

- [ ] **T4.3 Final validation and live check handoff** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`, `npm run build`.
  - Walk the PRD criteria table in `plan/README.md` and tick each against a test or doc.
  - Prepare the live-check list for the user. It is announced, not run by the agent. The user runs it on Privat-Test with diagnostic logging on and the dev build:
    - **Restore timing:**
      - first "Restore…" after the update;
      - second "Restore…";
      - "Restore…" after an Obsidian restart;
      - "Restore…" right after a backup.
    - **Old note:** "Restore…" on an old, unchanged note.
    - **Targets** in the `history_loaded` lines:
      - second open < 2 s;
      - after a restart < 3 s;
      - first rows < 5 s cold for a recently changed note;
      - `parse_ms_max` and `longest_task_ms` ≤ ~50 ms;
      - `first_preview_ms` recorded.
      - note: for Dropbox downloads `parse_ms_max` excludes the JSON text parse (done inside `DropboxClient.downloadJson`); disk loads are fully timed.
    - **Diagnostics:** shows the saved count and size.
  - Record unverified acceptance gates in the README: the timing targets (live run only), Obsidian Sync not syncing `manifest-cache/` (user-confirmed), and the real adapter semantics (T1.1 probe).
  - Update the spec README phase to Ready for implementation close-out. `[ref: SDD/Quality Requirements]` `[ref: PRD/Success Metrics]`
