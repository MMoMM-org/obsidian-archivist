---
title: "Persistent local manifest cache"
status: draft
version: "1.0"
---

# Product Requirements Document

## Validation Checklist

### CRITICAL GATES (Must Pass)

- [x] All required sections are complete
- [x] No [NEEDS CLARIFICATION] markers remain
- [x] Problem statement is specific and measurable
- [x] Every feature has testable acceptance criteria (Gherkin format)
- [x] No contradictions between sections

### QUALITY CHECKS (Should Pass)

- [x] Problem is validated by evidence (not assumptions)
- [x] Context → Problem → Solution flow makes sense
- [x] Every persona has at least one user journey
- [x] All MoSCoW categories addressed (Must/Should/Could/Won't)
- [x] Every metric has corresponding tracking events
- [x] No feature redundancy (check for duplicates)
- [x] No technical implementation details included
- [x] A new team member could understand this PRD

---

## Output Schema

### PRD Status Report

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| specId | string | Yes | Spec identifier (NNN-name format) |
| title | string | Yes | Feature title |
| status | enum: `DRAFT`, `IN_REVIEW`, `COMPLETE` | Yes | Document readiness |
| sections | SectionStatus[] | Yes | Status of each PRD section |
| clarificationsRemaining | number | Yes | Count of `[NEEDS CLARIFICATION]` markers |
| acceptanceCriteria | number | Yes | Total testable acceptance criteria defined |
| openQuestions | string[] | No | Unresolved items requiring stakeholder input |

### SectionStatus

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| name | string | Yes | Section name |
| status | enum: `COMPLETE`, `NEEDS_CLARIFICATION`, `IN_PROGRESS` | Yes | Current state |
| detail | string | No | What clarification is needed or what's in progress |

---

## Product Overview

### Vision
Opening the version history of a note takes seconds, not a minute, however long the backup history has grown.

### Problem Statement
To restore one note, the user right-clicks it and picks "Restore…". Archivist then shows the note's versions. To find them, it reads the description ("manifest") of **every** snapshot from Dropbox. A manifest is the list of files and their fingerprints that one snapshot contains.

Measured on a real vault (264 snapshots: 8 full, 256 incremental):

- **First "Restore…" after a plugin load: about 53 seconds.** All 264 manifests are downloaded, at about 5 per second (Dropbox rate limit of the plugin).
- **Second "Restore…" on the same note, same session: about 42 seconds.** The in-memory cache holds only 50 manifests, so 214 are downloaded again.
- **The preview of the newest version downloads its two manifests a third time.** They were loaded seconds earlier and then pushed out of the cache.
- **The list stays empty for the whole wait.** There is a static "Loading versions from Dropbox…" line and no sign of progress.
- **The "Show history" command has the same cost and shows nothing at all while it loads.**
- **A routine backup every 15 minutes empties the in-memory cache**, even when nothing changed. Any warm-up is lost quickly.

The cost grows with every snapshot. Retention keeps hundreds of incremental snapshots, because each kept incremental needs its whole chain back to the last full. A user who needs a file back, often under stress, waits close to a minute without knowing whether anything is happening. Some will assume the plugin hangs and give up on restoring.

### Value Proposition
Manifests never change once written, so each one only needs to be downloaded once per device. Archivist keeps them on the device, separate per vault. From then on, opening a note's history needs only the snapshots that are new since the last visit. The user sees the newest versions within seconds and watches the list grow, instead of staring at an empty panel. The saved copy is per device and is never synced to other devices. It can be cleared at any time, and the user can see in Diagnostics how big it is.

## User Personas

### Primary Persona: The restorer
- **Demographics:** Individual Obsidian user, 25–60, knowledge worker. Comfortable with Obsidian, not necessarily technical. Uses Archivist as a safety net and opens it rarely.
- **Goals:** Get an earlier version of one note back quickly and with confidence that it is the right one.
- **Pain Points:** "Restore…" takes close to a minute with no visible progress. Opening it again is barely faster. It feels broken exactly when the user needs it most.

### Secondary Personas

#### The multi-device user
- **Demographics:** Same profile; uses the vault on two or more desktops (synced with Obsidian Sync). Only one device is "designated" to run backups and retention.
- **Goals:** Restore from whichever device they are sitting at, with the same speed and the same, correct list of versions.
- **Pain Points:** The other device never runs backups, so it never benefits from warm-up on the designated device. Snapshots pruned elsewhere must not show up as restorable.

#### The maintainer
- **Demographics:** The same user in a troubleshooting role, or the plugin maintainer reading a user's diagnostics report. Moderately technical.
- **Goals:** Know how much local space the saved manifests take. Throw them away when something looks wrong, or before handing the device on.
- **Pain Points:** Today nothing is stored, so there is nothing to inspect. After this change, data is stored on disk, and it needs to be visible and removable.

## User Journey Maps

### Primary User Journey: Restore a note
1. **Awareness:** The user notices a note lost content or was overwritten.
2. **Consideration:** They can dig through Dropbox by hand, or use Archivist's "Restore…" in the file menu. Speed and certainty matter most.
3. **Adoption:** They pick "Restore…" on the note.
4. **Usage:** The File versions view opens. Within a few seconds the newest versions appear, and the newest is already selected and previewed. A progress line shows how many snapshots have been checked. Older versions keep appearing below without moving the user's selection or focus. The user selects a version, compares, and restores.
5. **Retention:** The next "Restore…", in the same session or after a restart, completes within 3 seconds. The user trusts the safety net.

### Secondary User Journeys

#### Show history from the command palette
The user runs "Show history" on the active note. A loading notice appears at once. The history modal opens as soon as the versions are collected; with the saved manifests that takes a few seconds at most, not a minute.

#### Restore on the second device
The user opens "Restore…" on a device that is not designated. The list only contains snapshots that still exist on Dropbox, according to the snapshot list that device last loaded. Manifests of snapshots that no longer exist are dropped from the local copy, not shown.

#### Clear the saved manifests
The maintainer opens Settings → Advanced and sees the "Clear local manifest cache" button. After confirming, the saved manifests are deleted, and the next "Restore…" downloads them again. Diagnostics shows the count and size before and after.

#### Recovery after a damaged or outdated local copy
A saved manifest is damaged (for example Obsidian closed mid-write), or it does not match the snapshot that Dropbox lists under that name. Archivist silently ignores the local copy, downloads the manifest again, and replaces it. The user only notices the slightly longer load.

## Feature Requirements

### Must Have Features

#### Feature 1: Saved manifests survive a restart
- **User Story:** As the restorer, I want manifests I already downloaded to stay on my device, so that "Restore…" is fast after I restart Obsidian.
- **Acceptance Criteria:**
  - [ ] Given all manifests of the vault were downloaded once on this device, When Obsidian restarts and the user opens "Restore…" on a note, Then no manifest is downloaded from Dropbox. Only the snapshot list is.
  - [ ] Given a new snapshot was created since the last visit, When the user opens "Restore…", Then only the manifests of snapshots not yet saved are downloaded.
  - [ ] Given the vault is synced with Obsidian Sync, When another device opens the vault, Then the saved manifests are not transferred to it.
  - [ ] Given the device's free disk space runs out while a manifest is being saved, When saving fails, Then the version list still loads from the downloaded manifest and the user sees no error.

#### Feature 2: No repeated downloads within a session
- **User Story:** As the restorer, I want a manifest to be fetched at most once per session, so that opening history again or previewing a version does not wait on downloads it already did.
- **Acceptance Criteria:**
  - [ ] Given "Restore…" was opened once in this session, When the user opens "Restore…" on the same or another note, Then no manifest is downloaded again.
  - [ ] Given the newest version is auto-selected while the history is still loading, When its preview is built, Then manifests already loaded or being loaded are reused, not downloaded a second time.
  - [ ] Given a backup runs and commits nothing (no changes), When the user opens "Restore…" afterwards, Then no manifest is downloaded again.
  - [ ] Given the vault has many large full snapshots, When manifests are held for reuse, Then the memory they use stays within a fixed budget, and manifests pushed out of memory are read back from the device, not from Dropbox.
  - [ ] Given a backup on this device committed a new snapshot, When the user opens "Restore…" afterwards, Then the new snapshot is listed without downloading the snapshot list or its manifest again.

#### Feature 3: Version list grows while loading, newest first
- **User Story:** As the restorer, I want to see the newest versions within seconds and watch the list grow, so that I know the plugin is working and can often act before loading finishes.
- **Acceptance Criteria:**
  - [ ] Given no manifest is saved yet (first use) and the note changed within the newest ~10 snapshots, When the user opens "Restore…", Then the first versions are listed within 5 seconds and the newest version is selected and previewed (verified in the live check on the baseline vault).
  - [ ] Given the list is still loading, When more versions arrive, Then they are added below the existing rows. The user's current selection, keyboard focus and scroll position do not change.
  - [ ] Given the list is still loading, When the user moves through the rows with the arrow keys, Then navigation reaches every row shown so far, including rows added after the list first appeared.
  - [ ] Given the list is loading, When snapshots are checked, Then a progress line shows how many snapshots have been checked out of how many, updated and announced to screen readers at most once per second.
  - [ ] Given loading is still running, When no version of the note has been found yet, Then the view shows the progress line, not "No versions".
  - [ ] Given the note appears in no snapshot, When loading finishes, Then the view shows "No versions".
  - [ ] Given some manifests could not be read, When loading finishes, Then the view says how many snapshots could not be read, and the versions from the others are shown.
  - [ ] Given a note was renamed in the past, When versions under its old name arrive later in loading, Then they are labelled with the old name, exactly as in a full load.
  - [ ] Given loading is running, When the user switches to another note or closes the view, Then loading for the old note stops and no rows for it appear.

#### Feature 4: Show history reports progress and opens promptly
- **User Story:** As the restorer, I want the "Show history" command to show that it is working, so that I do not run it twice or assume it failed.
- **Acceptance Criteria:**
  - [ ] Given the user runs "Show history", When collecting versions takes longer than half a second, Then a notice says that versions are being collected.
  - [ ] Given the manifests are saved on the device, When the user runs "Show history", Then the modal opens without downloading any manifest.
  - [ ] Given "Show history" is collecting versions, When collecting fails, Then the notice is replaced by an error message and no empty modal opens.

#### Feature 5: The saved copy can always be trusted
- **User Story:** As the multi-device user, I want the version list to reflect what is actually on Dropbox, so that I never pick a version that no longer exists or belongs to another vault.
- **Acceptance Criteria:**
  - [ ] Given a snapshot is no longer in the vault's snapshot list (for example pruned by retention), When the history is loaded, Then that snapshot is not shown and its saved manifest is deleted from the device.
  - [ ] Given a saved manifest does not match the snapshot listed under the same name (creation time, type, parent), When it is needed, Then it is ignored, downloaded again and replaced. If the downloaded manifest does not match its listing either (a same-minute name clash, #164), it is used for this load but not saved, so it is downloaded again on each open.
  - [ ] Given a saved manifest is damaged or incomplete, When it is read, Then it is ignored, downloaded again and replaced, without an error shown to the user.
  - [ ] Given the plugin is now connected to a different Dropbox vault (other vault prefix or vault identity, for example after adoption), When the history is loaded, Then no manifest saved for the previous vault is used, and those saved manifests are deleted.
  - [ ] Given a plugin folder was copied from another vault together with its settings, When the history is loaded, Then saved manifests are used only if the copied settings point at the same Dropbox vault (same vault prefix and identity), and are discarded otherwise.

#### Feature 6: Clear the saved manifests from settings
- **User Story:** As the maintainer, I want a button to delete the saved manifests, so that I can reclaim space or rule out the local copy when troubleshooting.
- **Acceptance Criteria:**
  - [ ] Given any connection state (connected or not), When the user opens Settings → Advanced, Then a "Clear local manifest cache" button is shown with a short explanation that it only removes a local copy and no backups.
  - [ ] Given the settings are open, When the user clicks the button, Then a confirmation dialog appears with Cancel as the default action.
  - [ ] Given the confirmation dialog is open, When the user confirms, Then all saved manifests of this device are deleted, the in-memory copies are dropped, and a notice confirms it.
  - [ ] Given the confirmation dialog is open, When the user cancels, Then nothing is deleted.
  - [ ] Given a version list is loading, When the cache is cleared, Then that load completes, downloading what it still needs, without an error or a half-empty list.
  - [ ] Given the user confirmed, When deletion of some files fails, Then the notice says the cache could not be fully cleared and names the folder.
  - [ ] Given manifests are saved on the device, When the user disconnects Dropbox, Then the saved manifests are deleted.

### Should Have Features

#### Feature 7: Saved manifests visible in Diagnostics
- **User Story:** As the maintainer, I want the diagnostics report to show the saved manifests, so that I can judge size and cache behaviour without opening the plugin folder.
- **Acceptance Criteria:**
  - [ ] Given manifests are saved on the device, When the user opens Diagnostics, Then the report shows how many manifests are saved on the device and their total size.
  - [ ] Given history was loaded this session, When the user opens Diagnostics, Then the report shows how many manifest requests this session were served from memory, from the device, and from Dropbox.
  - [ ] Given the report is generated, When it includes these lines, Then they contain counts and sizes only, never file paths or note names.

#### Feature 8: Local data documented
- **User Story:** As the maintainer, I want the privacy documentation to list what Archivist stores on the device, so that users can judge it and know what is safe to delete.
- **Acceptance Criteria:**
  - [ ] Given the release is published, When a user reads PRIVACY.md, Then a "Local data" section lists every file Archivist keeps in its plugin folder, what it contains and whether it is synced by Obsidian Sync.
  - [ ] Given the "Local data" section, When a user reads it, Then it states that saved manifests contain paths of current and deleted notes, rename history and device identifiers, and that they can be deleted safely.
  - [ ] Given a user syncs their vault folder with a tool other than Obsidian Sync (iCloud, Syncthing, Dropbox desktop), When they read the documentation, Then the documentation explains that the saved manifests would travel with the vault and how to exclude them.

### Could Have Features

- **Size of the saved manifests in the button description.** Settings → Advanced shows the current size next to the "Clear local manifest cache" button. This depends on the size being cheaply available when settings open.

### Won't Have (This Phase)

- **Refreshing the snapshot list from the Backup Browser** (#163). Separate bug; this spec relies on the snapshot list as it is loaded today.
- **Same-minute snapshot id collisions** (#164). Separate bug; this spec only protects itself by checking each saved manifest against its snapshot entry (Feature 5).
- **Syncing saved manifests between devices.** Each device downloads its own copy. Revisit if multi-device users report the first open on a second device as too slow.
- **Pre-loading manifests in the background after startup.** Revisit if the first "Restore…" after installing or clearing stays painful in practice.
- **A command-palette command to clear the cache.** The user chose the settings button only.
- **Encrypting the saved manifests.** They hold the same kind of data as the existing local index and as the unencrypted manifests on Dropbox.

## Detailed Feature Specifications

### Feature: Version list grows while loading, newest first (Feature 3)
**Description:** "Restore…" opens the File versions view for the note. Instead of waiting for every snapshot, the view checks snapshots from newest to oldest and adds the note's versions as they are found. Saved manifests are used first, and only missing ones are downloaded.

**User Flow:**
1. User picks "Restore…" on a note.
2. System opens File versions, shows the note's details and a progress line ("Checked 0 of 264 snapshots…").
3. System checks snapshots newest first. As soon as the newest version of the note is found, it appears and is selected, and its preview loads.
4. User reads the preview or moves through the rows that are already there.
5. System keeps adding older versions below, updating the progress line at a calm pace.
6. System finishes: the progress line disappears. If some snapshots could not be read, a short note says how many.
7. User selects a version and restores it.

**Business Rules:**
- Rule 1: Versions are always shown newest first. A row, once shown, never moves.
- Rule 2: The automatic selection happens only once, on the newest version. It never jumps to a later-arriving row, and it never takes keyboard focus away from where the user is.
- Rule 3: "No versions" may only be shown after every snapshot was checked.
- Rule 4: Which snapshots exist always comes from the vault's snapshot list on Dropbox. A saved manifest alone never makes a snapshot appear.
- Rule 5: A version found under an older name of the note is labelled with that name ("renamed from …"), the same as today.
- Rule 6: Leaving the note (switching note, closing the view) stops its loading. Nothing from the old note is shown afterwards.

**Edge Cases:**
- The note exists only in very old snapshots → Expected: the progress line runs most of the way; versions appear late. No "No versions" before the end.
- The user selects a row while older rows keep arriving → Expected: the selection and its preview stay.
- A manifest fails to download → Expected: it is skipped, loading continues, the final note counts it.
- A backup finishes while the list is loading → Expected: the open list is unaffected. The new snapshot appears on the next open.
- The cache is cleared while the list is loading → Expected: the load finishes or restarts cleanly. No error.
- The view is open on a device that does not run backups → Expected: same behaviour; the snapshot list is the one this device loaded.

## Success Metrics

### Key Performance Indicators

Baseline: the Privat-Test vault, 264 snapshots (8 full, 256 incremental).

- **Adoption:** Every "Restore…" and "Show history" uses the saved manifests automatically; there is nothing to switch on. Target: 100% of history loads after the first one on a device read most manifests from the device or memory.
- **Engagement:** Not a goal of this change. Restores are rare by nature; the aim is that each one is fast.
- **Quality:**
  - Second "Restore…" in the same session: complete in under 2 s (baseline 42 s).
  - First "Restore…" after a restart, all manifests saved: complete in under 3 s (baseline 53 s).
  - First "Restore…" with nothing saved: first versions visible in under 5 s (baseline: nothing visible for 53 s). The total time may stay close to today's, since it is bound by the Dropbox rate limit.
  - Manifests downloaded more than once per device: 0, except after a clear, a vault change or a damaged copy.
- **Business Impact:** Archivist's core promise is that getting a file back is easy. A restore that feels broken undermines trust in the backup itself. Target: no user-facing reports of "Restore… hangs" after release.

### Tracking Requirements

All tracking stays on the device: the debug log (only with diagnostic logging on) and the Diagnostics report. No paths or note names are recorded.

| Event | Properties | Purpose |
|-------|------------|---------|
| History load finished | snapshot count, versions found, manifests from memory / device / Dropbox, failed count, time to first version, total time | Measure the quality targets above |
| Saved manifest rejected | reason (damaged, mismatched, other vault) | Detect damaged copies or id clashes (#164) |
| Saved manifests removed | count removed, reason (snapshot gone, vault change, user cleared) | Confirm cleanup works |
| Diagnostics report | saved manifest count and size; session counts from memory / device / Dropbox | Judge size and cache behaviour on a user's device |

---

## Constraints and Assumptions

### Constraints
- **Dropbox rate limit.** The plugin shares about 5 requests per second (burst 8) between backups and browsing. The first load with nothing saved cannot be much faster in total; only its visibility can improve.
- **Obsidian plugin platform.** Data is stored only through Obsidian's file access in the plugin folder. Long work must not freeze the editor.
- **Privacy rules of the MiYo constitution.** Local-first; logs and diagnostics record metadata only (no paths, content or credentials). Filesystem code needs tests for the success path and at least one failure path.
- **Desktop only.** Archivist is desktop-only; no mobile behaviour is required.

### Assumptions
- Obsidian Sync does not transfer extra files in a plugin's folder (only its code, styles and settings). Confirmed by the user, who uses only Obsidian Sync.
- A manifest stored on Dropbox under a snapshot name does not change afterwards, apart from the rare same-minute clash tracked in #164. Feature 5 guards against it.
- Disk space for the saved manifests is acceptable: about 8–10 MB for the measured vault, growing with the number of full snapshots kept.
- Users rarely look at the plugin folder. Discoverability of the size comes through Diagnostics.

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| A saved manifest belongs to another vault or an older snapshot with the same name, and a wrong version is restored | High | Low | Separate saved copies per vault identity; check each against its snapshot entry; restore still verifies every file's fingerprint |
| Saved manifests show snapshots pruned on another device | Medium | Medium | Existence always comes from the snapshot list; stale saved copies are deleted when found |
| Obsidian closes while a manifest is being saved, leaving a damaged file | Low | Medium | Damaged files are ignored and downloaded again (Feature 5) |
| Appending rows breaks keyboard navigation or loses focus, as before #137 | Medium | Medium | Acceptance criteria in Feature 3; tests for focus and arrow keys while loading |
| Holding many large manifests in memory slows Obsidian | Medium | Low | Fixed memory budget; the rest is read back from the device |
| Users who sync the vault folder with iCloud or Syncthing carry 10+ MB of saved manifests around | Low | Medium | Documentation (Feature 8) explains how to exclude them; the clear button reclaims the space |
| Saved manifests reveal deleted note names to someone with access to the device | Low | Low | Documented in PRIVACY.md; same exposure as the manifests on Dropbox; clear button; cleared on Dropbox disconnect |
| A local process edits a saved manifest so a restore picks a different file version | Medium | Low | Each saved copy must match its snapshot listing including all file fingerprints; restore still verifies every file |
| A manipulated snapshot name points outside the cache folder | High | Low | Snapshot names are checked against the fixed name pattern before any file access |

## Open Questions

None. All scope questions were decided with the user on 2026-11-29 (see the spec README Decisions Log).

---

## Supporting Research

### Competitive Analysis
Backup and versioning tools that browse history (Time Machine, restic, Borg, Obsidian's own File recovery) keep a local copy of their snapshot metadata. Listing versions of one file never re-reads the whole history from remote storage each time. Archivist already keeps a local index of the current vault state; saving manifests extends the same idea to history.

### User Research
- Measurements by the maintainer on the Privat-Test vault, 2026-11-29, plugin 0.14.6: 53 s first "Restore…", 42 s second, preview manifests downloaded three times, about 5 manifests per second.
- Earlier observation (#146, 2026-11-27): the Backup Browser and restores were slow while the snapshot chain was long, and fast again right after a full snapshot.
- Code research (three research passes, 2026-11-29): the in-memory cache is emptied after every backup run; "Show history" has no loading state; the File versions loading line has no progress and no screen-reader announcement.

### Market Data
Not applicable. Archivist is a free community plugin; the relevant data is the snapshot growth of real vaults. With weekly fulls and a 15-minute incremental interval, a vault reaches several hundred snapshots within months under the default retention.
