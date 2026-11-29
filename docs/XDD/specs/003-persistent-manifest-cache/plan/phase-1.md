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
- `[ref: SDD/Building Block View — Components, Directory Map]`
- `[ref: SDD/Interface Specifications — ManifestDiskStore, VersionWalker]`
- `[ref: SDD/Data Storage Changes]`
- `[ref: SDD/Implementation Examples — VersionWalker equals listVersionsForPath]`
- `[ref: SDD/Architecture Decisions — ADR-1, ADR-2, ADR-8, ADR-10]`
- `src/services/RestoreService.ts` (listVersionsForPath, l.184-253), `src/infra/PluginStore.ts` (sidecar pattern, l.90-108), `src/util/paths.ts` (id regex, l.93-101), `node_modules/obsidian/obsidian.d.ts` (interface DataAdapter, l.3181-3344)

**Key Decisions**:
- ADR-1/2: disk I/O lives in its own module with one serialized queue for write, remove and clear; one compact JSON file per snapshot plus `meta.json`.
- ADR-8: every id is checked against the shared `SNAPSHOT_ID_RE` before a path is built.
- ADR-5: one rename implementation — `listVersionsForPath` delegates to `VersionWalker`; a frozen copy of today's algorithm is the test oracle.

**Dependencies**:
- None for the phase. T1.2 needs T1.1's fake adapter. T1.3 is independent of both.

---

## Tasks

Establishes the shared test adapter, the local manifest store and the incremental version walk that every later task builds on.

- [x] **T1.1 Fake DataAdapter with Obsidian semantics** `[activity: testing]` `[parallel: true]`

  1. Prime: `[ref: SDD/Implementation Gotchas; DataAdapter semantics]`; `tests/fixtures/obsidian-mock.ts` (existing adapter stub, l.106-160)
  2. Test (`tests/fixtures/fake-data-adapter.test.ts`, contract tests for the fake itself):
     - `list(dir)` returns `{files, folders}` with full vault-relative paths, including foreign files such as `.DS_Store`; a missing dir throws an ENOENT-style error whose `.message`/`.path` contain an absolute path
     - `write` into a missing parent folder throws ENOENT (no implicit mkdir); `read`/`remove` of a missing file throw; `stat` of a missing path returns `null`, of a folder `{type: 'folder'}`
     - `rmdir(p, false)` on a non-empty folder throws; `rmdir(p, true)` removes recursively
     - hooks: hold `read`/`write`/`list`/`remove` on deferreds; inject ENOSPC with a truncated file left behind; inject permission errors carrying absolute paths
  3. Implement: `tests/fixtures/fake-data-adapter.ts`. Then run a short probe in the dev vault (`test/Archivist/`) with a dev build or the developer console, confirming `list` shape, `write` into a missing folder, and `stat` of a missing path; record the result in the fake's header comment and adjust the fake if Obsidian differs.
  4. Validate: contract tests pass; lint
  5. Success:
     - [ ] One shared fake with documented, probe-confirmed semantics `[ref: SDD/Implementation Gotchas]`

- [ ] **T1.2 ManifestDiskStore** `[activity: backend-infra]`

  1. Prime: `[ref: SDD/Interface Specifications; ManifestDiskStore]` `[ref: SDD/Error Handling]` `[ref: SDD/ADR-8]`
  2. Test (`tests/infra/manifest-disk-store.test.ts`, on the T1.1 fake):
     - **Identity:**
       - `ensureIdentity` on an empty folder creates the folder and `meta.json` → `'reset'`;
       - the same identity again → `'kept'` and nothing written;
       - a different `vault_prefix`/`vault_id`, or a missing/corrupt/old-schema `meta.json` → manifest files removed, new stamp → `'reset'`;
       - throws when `mkdir`, a removal during reset, or the stamp write fails.
     - **Read and write:**
       - `write` then `read` round-trips the exact text;
       - `write` recreates a missing folder;
       - `read` of a missing id → `null`.
       - `read` returns `null` when: the adapter throws; the path is not a regular file; the file is over 32 MB; the read takes longer than 3 s (held deferred).
     - **Id validation (ADR-8):** `read`, `write` and `remove` with `../data`, `../../x`, `a/b`, `a\\b`, `%2e%2e`, a NUL, or an empty string never call the adapter with any path, and `data.json` next to the folder stays intact.
     - **Queue:**
       - `write`, `remove` and `clear` run in call order;
       - a failing write is logged (`manifest_cache_write_failed {id, code}`) and neither blocks the next operation nor throws;
       - write A held, write B queued, then `clear(identity)`, then release A: the final folder contains only `meta.json`; a later write C persists.
     - **Listing and removal:**
       - `listIds` returns only basenames matching `<snapshot-id>.json`, ignoring `meta.json` and foreign files;
       - a missing folder → `[]`;
       - any other `list` error rejects;
       - `remove` of a missing file does not throw; other adapter errors are logged by code and not thrown.
     - **Clear:**
       - `clear(identity)` deletes manifests first and `meta.json` last, keeps the folder and writes a fresh stamp;
       - with some removals failing it returns `{failed: n}` (n > 0).
     - **Stats:** `stats` sums count and bytes of manifest files only; a file whose `stat` throws is skipped.
     - **Privacy (sentinel):** errors carrying `/SECRET/vault/Notes/diary.md` in `.message`/`.path` never reach any logger call (deep scan of all levels); payloads hold ids and codes only.
  3. Implement:
     - `src/infra/ManifestDiskStore.ts` per the SDD interface, with a why-comment header.
     - Export `SNAPSHOT_ID_RE` from `src/util/paths.ts` and reuse it.
     - Add the shared `errCode(err: unknown): string` helper in `src/util/errCode.ts`.
  4. Validate: unit tests; lint; `npm run typecheck`; file ≤ 300 lines
  5. Success:
     - [ ] Ids outside the pattern never become paths `[ref: SDD/ADR-8]`
     - [ ] Identity stamp guards against mixing vaults `[ref: PRD/F5.4]` `[ref: PRD/F5.5]`
     - [ ] Write failures never surface as errors `[ref: PRD/F1.4]`
     - [ ] Clear reports partial failure and leaves a usable folder `[ref: PRD/F6.6]` `[ref: PRD/F6.3]`
     - [ ] Size and count for diagnostics `[ref: PRD/F7.1]`

- [x] **T1.3 VersionWalker with frozen oracle** `[activity: domain-modeling]` `[parallel: true]`

  1. Prime: `[ref: SDD/Implementation Examples; VersionWalker equals listVersionsForPath]`; `src/services/RestoreService.ts` l.184-253; existing tests: `tests/services/restore-service.test.ts` (l.183-310), `tests/integration/rename-history.test.ts`, `tests/lifecycle/phase-8-integration.test.ts` (l.307-321)
  2. Test (`tests/services/version-walker.test.ts`):
     - **Oracle first:** copy today's algorithm unchanged into `tests/services/_legacy-list-versions.ts` before touching `RestoreService`.
     - **Seeded generator:** a deterministic generator (fixed seed, ≥ 500 cases) compares the walker (fed one by one, concatenated), the delegating `listVersionsForPath`, and the oracle. Cases cover:
       - 2–3 renames in one manifest, in order and reversed;
       - a swap (A→B, B→A) and a self-rename;
       - both aliases present (the skip case);
       - path reuse (ROB-004), several times in one chain;
       - all-equal and partly-equal `created_at`;
       - chains of length 0, 1 and ~50;
       - empty `files` with non-empty `renames`.
     - **Pinned outputs:** 3–4 literal expected outputs (the traced B.md/A.md example, two path-reuse chains) so the oracle is not the only truth.
     - **Feed order:** within one manifest the walker keeps the alias-map insertion order (no secondary sort).
  3. Implement:
     - `src/services/VersionWalker.ts`: start value `Infinity`, position = manifests fed so far, why-comment header.
     - `RestoreService.listVersionsForPath` walks with `VersionWalker`, then applies the existing final sort.
  4. Validate: new tests and all existing `listVersionsForPath`/rename tests pass unchanged; lint; typecheck
  5. Success:
     - [ ] Rename attribution identical to today `[ref: PRD/F3.8]` `[ref: SDD/Acceptance Criteria; Feature 3]`
     - [ ] Single implementation of the rename walk `[ref: SDD/ADR-5]`

- [ ] **T1.4 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`. Confirm that the only production changes are `ManifestDiskStore.ts`, `VersionWalker.ts`, `errCode.ts`, the `SNAPSHOT_ID_RE` export, and `RestoreService.listVersionsForPath`. Commit per task. `[ref: SDD/Acceptance Criteria; Features 1, 5]` `[ref: SDD/ADR-8]`
