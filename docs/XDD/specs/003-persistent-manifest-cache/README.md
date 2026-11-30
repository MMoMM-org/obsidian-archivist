# Specification: 003-persistent-manifest-cache

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-11-29 |
| **Current Phase** | Implemented |
| **Decomposition tier** | Incremental |
| **Model tier** | hard |
| **Last Updated** | 2026-11-29 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | 8 features, 39 acceptance criteria; approved 2026-11-29, revised after review |
| solution.md | completed | 10 ADRs confirmed; 42 EARS criteria mapped to PRD features 1–8 |
| plan/ | completed | 4 phases, 18 tasks (4 parallel: T1.1, T1.3, T4.1, T4.2); revised after review |

## Unverified acceptance gates

Implementation is complete and every PRD criterion is traced in `plan/README.md`. These gates cannot be closed by automated tests:

| Gate | How it closes |
|------|---------------|
| ~~Timing targets~~ — closed 2026-11-30 (0.15.0, Privat-Test): from memory 1048 ms, from disk after restart 1145 ms, `parse_ms_max` ≤ 6 ms, `longest_task_ms` 1 ms, `failed` 0; cold open (cache cleared, 264 downloads): first rows after 1518 ms, all rows after 53 s with rows appearing progressively | Live check by the user on Privat-Test (T4.3 list in `plan/phase-4.md`) |
| Obsidian Sync does not sync `manifest-cache/` | User-confirmed; not testable here |
| ~~Real `DataAdapter` semantics behind the shared fake~~ — closed 2026-11-30: console probe on Privat-Test matched the fake except `rmdir(p, false)` on a non-empty folder (`ERR_FS_EISDIR` / `SystemError`, not ENOTEMPTY); fake and its test aligned, production code does not call rmdir | Console probe from T1.1 |

**Status values**: `pending` | `in_progress` | `completed` | `skipped`

**Decomposition tier**: `Direct` (no plan) | `Incremental` (phase plan). Set by the classifier at the decomposition step and confirmed by the user; leave the placeholder until then. Read back by `spec.py --read`, which treats anything it does not recognise as absent.

**Model tier**: `routine` | `hard` | `frontier`. The classifier recommends it at the decomposition step and the user confirms it; leave the placeholder until then. `spec.py --read` treats anything it does not recognise as absent.

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-11-29 | Persist manifests locally (variant 2 of three offered), not just a bigger in-memory cache | User choice after measuring 53 s cold / 42 s warm for "Restore…" on one file at 264 snapshots; only a persistent store makes the first open after an Obsidian restart fast. |
| 2026-11-29 | Store in the plugin folder (`.obsidian/plugins/<id>/`), no IndexedDB | User: only Obsidian Sync matters, and it does not sync extra files from the plugin folder (only main.js, manifest.json, styles.css, data.json). No cross-device sync of the cache. |
| 2026-11-29 | Cleanup and reset are required | User: the local manifests must be cleanable (drop pruned snapshots) and resettable (manual clear). |
| 2026-11-29 | Research mode: Standard; start with PRD | User choice. Three parallel research agents (technical, UX, privacy/robustness). |
| 2026-11-29 | Include the "Show history" command (FileHistoryModal) | It loads every manifest the same way and shows nothing during the load. |
| 2026-11-29 | Add a "Local data" section to PRIVACY.md | Cached manifests hold deleted paths, renames and device ids for the whole retention window; PRIVACY.md documents no local data today. |
| 2026-11-29 | Out of scope, filed separately: Backup Browser refresh does not reload the index; same-minute snapshot id collision | User: separate issues (#163, #164). Spec 003 only protects itself by checking each local manifest against its index entry. |
| 2026-11-29 | PRD approved, continue to SDD | User approval. |
| 2026-11-29 | SDD ADR-1–7 confirmed | DiskStore + one file per snapshot with identity stamp; direct write + strict read check; invalidate drops only the index + reconcile; ordered window 8 + VersionWalker; weighted LRU 50k entries; show history opens modal on completion. |
| 2026-11-29 | Decomposition tier: Incremental | Classifier recommended Incremental (3 new components: ManifestDiskStore, VersionWalker, HistoryLoader; 6 must-have features; 37 acceptance criteria; no parallel markers). Accepted. |
| 2026-11-29 | Model tier: hard | Classifier recommended hard (adr_count=7; novel_pattern=true; high_risks=1). Accepted. |
| 2026-11-29 | Plan written; parallel markers on T1.1, T1.2, T4.1, T4.2 | The classifier saw no parallel markers in the SDD; the plan added them where tasks touch disjoint files. Phase 3 runs sequentially (shared main.ts / strings.ts). |
| 2026-11-29 | Validation (3 perspectives) — all findings fixed | 1 FAIL fixed: reconciliation now also drops pruned ids from memory (a pruned parent was still servable from memory). WARNs fixed: store-owned write epoch for clear vs write; HistoryLoader order exception for #164; T2.2 migrates all invalidate() call sites incl. integration tests; failure-case tests for every disk operation (L1); log `code` rule (no Error objects); historyProgress.ts extraction, FileVersionsView ≤ 571 lines; ~50 ms sync-step budget with parse_ms_max; F5.5 copied folder = same vault; button label; memoryBudgetWeight; optional SettingsContext field; PRD wording made numeric. Ambiguity score 24/100 before fixes. |
| 2026-11-29 | Review (security, performance/concurrency, patterns/simplification, tests): REQUEST CHANGES → all findings incorporated | Critical fixes: snapshot ids validated at the disk boundary (ADR-8, path traversal could delete data.json); memory hits validated against the index (found by all four reviewers); one cache generation + in-flight cleanup by promise identity, store epoch dropped (ADR-10); frozen legacy oracle for VersionWalker; real-cache preview concurrency test; shared fake DataAdapter with probe. Also: hash-set + device_id in matchesEntry; HistoryLoader pins entries, reorder buffer, timeouts, immediate abort, unconditional time slicing; required SettingsContext field with notice in main.ts; troubleshooting.md log events; resolvePluginDir; onVaultIdChanged hook. |
| 2026-11-29 | After a local backup: append the committed entry instead of dropping the index | User choice (review C4). BackupService returns an additive `committed` field; saves the ~3 MB index download after every backup. |
| 2026-11-29 | Memory budget 150,000 weight units (~45 MB) | User choice (review ROB-005); the measured working set is ~50,000, so 50,000 thrashed on every scan. |
| 2026-11-29 | Disconnect clears the local cache; clear button always visible | User choice (review SEC-003, COMPAT-003). New PRD criterion F6.7; F6.1 changed to any connection state. |
| 2026-11-29 | Second validation after review → fixes applied | Design gaps closed: a commit racing an in-flight index load now invalidates instead of appending (was lost until retention/restart); duplicate-id guard on append; failed backups invalidate the index; onVaultIdChanged fires on every saveVaultId (incl. regeneration in checkConsistency); hash-set check memoized per manifest/entry pair. Doc drift fixed: counts (39 PRD / 42 EARS / ADR-1–10), stale EARS wording (clear, field list), backup arrows, show-history abort + 60 s deadline, directory map and boundaries, BackupProgress path. |
| 2026-11-29 | Reset only via a settings button (Advanced, with confirm), no command | User choice. Diagnostics shows count and size. |
| 2026-11-29 | Re-authentication with a different Dropbox account clears the local manifest cache | User choice at phase 3 validation (drift D2): compare the account email in the OAuth callback and call clearAll() when it changes; same account keeps the cache. Extends ADR-9 beyond disconnect. |
| 2026-11-29 | Partial-clear notice is count-free | A failed listing reports failed=1 as an unknown count, so the notice names the folder without a number (T3.5). |
| 2026-11-29 | Implementation complete | Branch feat/134-persistent-manifest-cache, 4 phases / 18 tasks, 2112 tests green (baseline 1730); PR pending, release version set by semantic-release on merge. New: ManifestDiskStore, tiered ManifestCache (+DiskTier/Reconciler/Match/Fetch/WeightedLru), VersionWalker, HistoryLoader, progressive FileVersionsView, fileHistoryOpener, clear button, diagnostics lines, PRIVACY Local data. Open gates: live timing check, T1.1 adapter probe. |
| 2026-11-30 | Timing gate closed after the live check on 0.15.0 | Privat-Test, 264–266 snapshots: second open 1048 ms from memory, after restart 1145 ms from disk (was 42 s / 53 s); `parse_ms_max` ≤ 6 ms, `longest_task_ms` 1 ms. After backup + retention: committed entry appended, 3 pruned ids evicted (`not_in_index`), rest served from memory. About 1 s of each open is spent before the first manifest (likely the index download). Cold open: first rows after 1.5 s, full list after 53 s (Dropbox throughput, unchanged by design). |
| 2026-11-30 | T1.1 adapter probe closed | Console probe on Privat-Test (list shape, write into a missing folder → ENOENT, stat of a missing path → null, read/remove/list/mkdir error codes) matched the fake. One difference: non-recursive rmdir on a non-empty folder raises `ERR_FS_EISDIR` (SystemError); the fake now does the same. All spec 003 gates are closed. |

## Context

GitHub issue #134. Measured on the Privat-Test vault (plugin 0.14.6, 264 snapshots: 8 full, 256 inc):

- "Restore…" from the file menu opens File versions, which loads every manifest via `ManifestCache.loadManifestsForHistory`.
- First open: 264 misses, ~53 s. Second open on the same file: 50 hits, 214 misses, ~42 s.
- Throughput ~5 manifests/s; manifest size does not matter (a 6000-file full loads as fast as a 1-file inc).
- The two manifests needed for the auto-selected newest version are evicted by the LRU (cap 50) during the history load and downloaded again for `materialize_done`.

Manifests are immutable per snapshot id.

---
*This file is managed by the xdd-meta skill.*
