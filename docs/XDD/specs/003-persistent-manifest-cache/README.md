# Specification: 003-persistent-manifest-cache

## Status

| Field | Value |
|-------|-------|
| **Created** | 2026-11-29 |
| **Current Phase** | SDD |
| **Decomposition tier** | {{DECOMPOSITION_TIER}} |
| **Model tier** | {{MODEL_TIER}} |
| **Last Updated** | 2026-11-29 |

## Documents

| Document | Status | Notes |
|----------|--------|-------|
| requirements.md | completed | 8 features, 37 acceptance criteria; approved 2026-11-29 |
| solution.md | completed | 7 ADRs confirmed; 33 EARS criteria mapped to PRD features 1–8 |
| plan/ | pending | |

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
| 2026-11-29 | Reset only via a settings button (Advanced, with confirm), no command | User choice. Diagnostics shows count and size. |

## Context

GitHub issue #134. Measured on the Privat-Test vault (plugin 0.14.6, 264 snapshots: 8 full, 256 inc):

- "Restore…" from the file menu opens File versions, which loads every manifest via `ManifestCache.loadManifestsForHistory`.
- First open: 264 misses, ~53 s. Second open on the same file: 50 hits, 214 misses, ~42 s.
- Throughput ~5 manifests/s; manifest size does not matter (a 6000-file full loads as fast as a 1-file inc).
- The two manifests needed for the auto-selected newest version are evicted by the LRU (cap 50) during the history load and downloaded again for `materialize_done`.

Manifests are immutable per snapshot id.

---
*This file is managed by the xdd-meta skill.*
