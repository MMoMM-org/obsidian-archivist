---
title: "Phase 1: Building blocks"
status: pending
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
- `src/services/RestoreService.ts` (listVersionsForPath, l.184-253), `src/infra/PluginStore.ts` (sidecar pattern, l.90-108)

**Key Decisions**:
- ADR-1: disk I/O lives in its own module with its own serialized write queue.
- ADR-2: one compact JSON file per snapshot plus `meta.json` identity stamp; mismatch clears the folder.
- ADR-5: one rename implementation — `listVersionsForPath` delegates to `VersionWalker`.

**Dependencies**:
- None. T1.1 and T1.2 touch disjoint files and can run in parallel.

---

## Tasks

Establishes the two leaf modules every later task builds on: local manifest files and the incremental version walk.

- [ ] **T1.1 ManifestDiskStore** `[activity: backend-infra]` `[parallel: true]`

  1. Prime: `[ref: SDD/Interface Specifications; ManifestDiskStore]` `[ref: SDD/Error Handling]`; DataAdapter API in `node_modules/obsidian/obsidian.d.ts` (interface DataAdapter, l.3181-3344)
  2. Test (`tests/infra/manifest-disk-store.test.ts`, fake adapter backed by a Map):
     - `ensureIdentity` on an empty folder creates the folder and `meta.json` → `'reset'`; a second call with the same identity → `'kept'` and writes nothing
     - `ensureIdentity` with a different `vault_prefix` or `vault_id`, or a missing/corrupt/old-schema `meta.json` → removes all `<id>.json` files, writes a new stamp → `'reset'`
     - `ensureIdentity` throws when `mkdir`, a removal during the reset, or the `meta.json` write fails
     - `write` then `read` round-trips the exact text; `read` of a missing id → `null`; `read` when the adapter throws → `null`
     - writes are serialized: two writes issued together complete in order; a failing write is logged (`manifest_cache_write_failed {id, code}`) and does not block the next write or throw
     - `listIds` returns only names matching `<snapshot-id>.json` (ignores `meta.json` and foreign files); a missing folder → `[]`; `adapter.list` throwing → rejects (the caller handles it)
     - `remove` of a missing file does not throw; any other adapter error is logged by code and not thrown
     - a write queued before `clear()` is not persisted (epoch); a write queued after `clear()` is
     - `clear` removes the folder; when some removals fail it returns `{failed: n}` with n > 0
     - `stats` returns count and summed bytes of manifest files only; a file whose `stat` throws is skipped, not fatal
     - log events contain ids and codes only: the logged payload has no `error`, `message` or `path` keys
  3. Implement: `src/infra/ManifestDiskStore.ts` per the SDD interface (deps: adapter subset, dir, logger). Why-comment header. Compact JSON is supplied by the caller; the store only stores text.
  4. Validate: unit tests pass; lint clean; `npm run typecheck`; file stays well under 300 lines
  5. Success:
     - [ ] Identity stamp guards against mixing vaults `[ref: PRD/F5.4]` `[ref: PRD/F5.5]`
     - [ ] Write failures never surface as errors `[ref: PRD/F1.4]`
     - [ ] Clear reports partial failure `[ref: PRD/F6.6]`
     - [ ] Size and count available for diagnostics `[ref: PRD/F7.1]`

- [ ] **T1.2 VersionWalker and listVersionsForPath delegation** `[activity: domain-modeling]` `[parallel: true]`

  1. Prime: `[ref: SDD/Implementation Examples; VersionWalker equals listVersionsForPath]`; `src/services/RestoreService.ts` l.184-253; existing rename tests in `tests/services/` (search `listVersionsForPath`)
  2. Test (`tests/services/version-walker.test.ts`):
     - feeding manifests one by one yields the same entries, in the same order, as `listVersionsForPath` over the same array — for every existing rename/path-reuse fixture (ROB-004 case included)
     - each `add()` returns only the entries that manifest contributes, newest first within the manifest
     - a manifest without the path contributes nothing; an empty feed yields nothing
     - the traced example (B.md renamed from A.md, older unrelated B.md) yields exactly the three expected entries with `priorPath`/`renamedAt`
  3. Implement: `src/services/VersionWalker.ts` with alias state; start value `Infinity` instead of `manifests.length - 1`, position = count of manifests fed. Rewrite `RestoreService.listVersionsForPath` to walk with `VersionWalker`, then apply the existing final `created_at` sort. Why-comment header.
  4. Validate: new tests and all existing `listVersionsForPath` / restore tests pass unchanged; lint; typecheck
  5. Success:
     - [ ] Rename attribution identical to today `[ref: PRD/F3.8]` `[ref: SDD/Acceptance Criteria; Feature 3]`
     - [ ] Single implementation of the rename walk `[ref: SDD/ADR-5]`

- [ ] **T1.3 Phase Validation** `[activity: validate]`

  - Run `npm test`, `npm run lint`, `npm run typecheck`. Confirm no production code outside `ManifestDiskStore.ts`, `VersionWalker.ts` and `RestoreService.listVersionsForPath` changed. Commit per task. `[ref: SDD/Acceptance Criteria; Features 1, 5]` `[ref: SDD/Implementation Examples; VersionWalker equals listVersionsForPath]`
