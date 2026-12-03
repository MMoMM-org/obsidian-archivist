---
title: "Full backups reuse content already on Dropbox"
status: complete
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

A full backup costs only what has actually changed, so Archivist can run full backups often enough to keep restores fast without making the user wait for a vault-sized upload.

### Problem Statement

Archivist stores each file's content once on Dropbox, under a name derived from the content itself (a **blob**). A full backup (FULL) records every file of the vault; an incremental backup (INC) records only what changed since the previous backup.

Today a FULL uploads **every** blob of the vault again, even though nearly all of them are already on Dropbox from earlier backups. Evidence from the Privat-Test vault (~12.8k files, 2026-11-27, issues #146 and #178):

- A FULL of ~6k unique blobs took ~40 minutes.
- During those 40 minutes it competed with the Backup Browser and with restores for the shared Dropbox request budget, so both were slow.
- Because FULLs are this expensive, spec 004 set the chain limit (INCs before an automatic FULL) to a high default of 200. A long chain makes restores slower, because a restore reads every link back to the FULL.

INC has a smaller version of the same waste: a renamed file, a copied file or a file reverted to older content is uploaded again although its content is already stored.

The research for this spec also found an existing safety gap. Background clean-up (retention, which deletes old backups, and garbage collection, which deletes content no backup refers to any more) can run at the same time as a backup on the same device. Clean-up only spares content uploaded in the last 5 minutes. A FULL that runs longer than 5 minutes can therefore lose content it uploaded early, and the snapshot it then records points at content that no longer exists. Spec 001 (ADR-5) states that this cannot happen; the code does not guarantee it. Reusing stored content makes the gap wider, because reused content is old by definition.

### Value Proposition

- A FULL on a vault that is already backed up finishes in minutes instead of tens of minutes, and uses a small part of the Dropbox request budget.
- The Backup Browser and restores stay responsive while a FULL runs.
- The chain limit can default to a lower value, so restores read fewer links.
- A recorded backup never points at content that clean-up has deleted, on this device, regardless of how long the backup takes.

## User Personas

### Primary Persona: The everyday vault owner
- **Demographics:** Obsidian user who writes notes daily; moderate technical expertise; uses Archivist for versioned backups and does not want to think about it.
- **Goals:** Backups run quietly in the background; restoring an older version is quick; Obsidian and the Backup Browser stay responsive.
- **Pain Points:** A full backup that runs for most of an hour after a normal week; a Backup Browser that is slow while it runs; restores that get slower as the chain grows.

### Secondary Personas

#### The maintainer / troubleshooting user
- **Demographics:** The plugin maintainer, or a technically confident user helping with a bug report; turns on **Advanced → Diagnostic logging** and reads the developer console.
- **Goals:** See from the log how much of a FULL or INC was uploaded and how much was reused, how long the check for stored content took, and whether any reused content had to be uploaded again before the backup was recorded.
- **Pain Points:** No way to tell from the log whether a slow FULL was uploading or waiting; no signal when clean-up and a backup overlap.

## User Journey Maps

### Primary User Journey: A scheduled or chain-limit full backup
1. **Awareness:** The user does nothing; a FULL starts because the schedule or the chain limit (spec 004) calls for one.
2. **Consideration:** Not applicable — the user does not choose how a FULL uploads.
3. **Adoption:** Automatic after the update; no setting to turn on.
4. **Usage:** Archivist checks which content Dropbox already holds for retained backups, uploads only the rest, and records the FULL. The success notice says "full backup" as today. The Backup Browser and restores remain usable during the run.
5. **Retention:** FULLs become short and unremarkable, so the user keeps the default schedule and chain limit, and restores stay fast.

### Secondary User Journeys

#### Clean-up while a backup runs
Retention becomes due after a backup, or the user runs **Run retention now** or **GC orphan content** from the command palette while a backup is in progress. The clean-up waits until the backup has finished and been recorded, then runs. A backup that becomes due while clean-up runs waits until clean-up has finished. The user sees no error; the waiting is visible in the diagnostic log only.

#### Content went missing on Dropbox
Content that a retained backup refers to has disappeared from Dropbox (deleted by hand, or by clean-up on another device sharing the folder). The next FULL does not count it as stored and uploads it again. If it disappears while a FULL is running, the FULL notices before recording the backup and uploads it again.

#### Diagnosing a slow backup
The maintainer turns on Diagnostic logging and reproduces the issue. The console shows, without paths: how many blobs the backup planned, how many it reused and how many it uploaded; how long the stored-content check took and how many Dropbox requests it needed; the result of the re-check before recording; and when clean-up or a backup waited for the other, and for how long.

#### Fewer incremental links after the update
A user who never changed the chain limit gets the new, lower default. A user who chose their own value keeps it.

## Feature Requirements

### Must Have Features

#### Feature 1: A full backup uploads only content Dropbox does not already hold
- **User Story:** As a vault owner, I want a full backup to upload only content that is not already stored for my retained backups, so that full backups finish quickly and do not slow down browsing and restoring.
- **Acceptance Criteria:**
  - [ ] Given a vault whose content is all referenced by retained backups and present on Dropbox, When a FULL runs, Then it uploads no content and records a FULL that lists every file of the vault
  - [ ] Given a vault where N files have content that no retained backup refers to, When a FULL runs, Then it uploads exactly those N blobs (fewer if files share content) and reuses the rest
  - [ ] Given content that a retained backup refers to but that is missing on Dropbox, When a FULL runs, Then that content is uploaded
  - [ ] Given content that is present on Dropbox but referred to by no retained backup, When a FULL runs, Then that content is uploaded again rather than reused
  - [ ] Given the check for stored content fails (Dropbox error, unreadable backup list), When a FULL runs, Then it uploads every blob as today and the backup still succeeds
  - [ ] Given a FULL that reused content, When any of its files is restored, Then the restored file is byte-identical to the backed-up version

#### Feature 2: A recorded backup never refers to deleted content
- **User Story:** As a vault owner, I want every recorded backup to refer only to content that exists, so that every version I see in the Backup Browser can be restored.
- **Acceptance Criteria:**
  - [ ] Given a backup is running on this device, When retention becomes due, Then retention and the clean-up it triggers start only after the backup has been recorded or has failed
  - [ ] Given a backup is running on this device, When the user runs **Run retention now** or **GC orphan content**, Then the command waits for the backup to end and then runs, without an error
  - [ ] Given retention or clean-up is running on this device, When a backup becomes due or is started by the user, Then the backup starts after the clean-up has finished
  - [ ] Given a FULL longer than 5 minutes that uploaded content early in the run, When it is recorded, Then that content still exists on Dropbox
  - [ ] Given content the backup refers to (reused, or uploaded earlier in the same run) disappears from Dropbox before the backup is recorded, When the backup is about to be recorded, Then it uploads that content again first and the recorded backup refers only to existing content
  - [ ] Given the re-check before recording fails (Dropbox error), When the FULL is about to be recorded, Then the backup fails with a retryable error and no FULL is recorded
  - [ ] Given another device's clean-up is running on the same Dropbox folder, When a backup is about to be recorded, Then the backup is not recorded and is retried later like any retryable failure
  - [ ] Given retention or clean-up is running, When the plugin is unloaded (update, disable, reload), Then it stops before its next deletion
  - [ ] Given **Repair backup index** is run while a backup is in progress, When both finish, Then the rebuilt index contains the backup's snapshot (the repair waits for the backup)

#### Feature 3: An incremental backup reuses stored content too
- **User Story:** As a vault owner, I want renamed, copied or reverted files not to be uploaded again, so that incremental backups after a reorganisation stay quick.
- **Acceptance Criteria:**
  - [ ] Given a new file whose content equals content stored for a retained backup (a copy, or a rename combined with a copy), When the next INC runs, Then the INC records the file and uploads no content for it
  - [ ] Given a file is reverted to content that a retained backup refers to, When the next INC runs, Then the INC uploads no content for it
  - [ ] Given a changed file with content that is new, When the next INC runs, Then the INC uploads that content as today
  - [ ] Given content the INC refers to disappears before the INC is recorded, When the INC is about to be recorded, Then it uploads that content again first (same guarantee as Feature 2)

### Should Have Features

#### Feature 4: Lower chain-limit default
- **User Story:** As a vault owner, I want the automatic full backup to come sooner by default now that it is cheap, so that restores read fewer links.
- **Acceptance Criteria:**
  - [ ] Given a new installation, When the settings are created, Then the chain limit has the new default (150, SDD ADR-6; allowed range stays 50–500)
  - [ ] Given an existing installation whose stored chain limit equals the old default of 200, When the plugin updates, Then the chain limit becomes the new default
  - [ ] Given an existing installation whose stored chain limit is any other valid value, When the plugin updates, Then the value is kept
  - [ ] Given the settings tab, When the user reads the chain-limit description, Then it does not describe full backups as uploading the whole vault (the existing text already meets this; it is pinned by a test)

#### Feature 5: Diagnostic log shows upload versus reuse
- **User Story:** As a maintainer, I want the diagnostic log to show how much of a backup was uploaded and how much was reused, so that I can tell whether a slow backup was uploading, checking or waiting.
- **Acceptance Criteria:**
  - [ ] Given Diagnostic logging is on, When a FULL or INC runs, Then the log shows the number of planned, reused and uploaded blobs, without paths or hashes
  - [ ] Given Diagnostic logging is on, When the stored-content check runs, Then the log shows its duration, the number of Dropbox requests and whether it fell back to uploading everything (with an error code only)
  - [ ] Given Diagnostic logging is on, When the re-check before recording runs, Then the log shows how many blobs were checked, how many had to be uploaded again and whether another device's clean-up was running
  - [ ] Given Diagnostic logging is on, When a backup or clean-up waits for the other, Then the log shows which job waited and for how long
  - [ ] Given a job waited 10 minutes or longer, When it starts, Then the wait is logged at default level with job kind and duration only
  - [ ] Given Diagnostic logging is off, When any of the above happens, Then none of these lines appears, and a fallback or re-upload is visible at most as a code without paths

#### Feature 6: The design record states the real guarantee
- **User Story:** As a maintainer, I want spec 001's commit-order decision (ADR-5) to describe what actually protects a backup from clean-up, so that future changes do not rely on a guarantee that does not exist.
- **Acceptance Criteria:**
  - [ ] Given spec 001 `solution.md` ADR-5, When it is read after this spec ships, Then it states that the protection against clean-up comes from backups and clean-up not overlapping on one device plus the re-check before recording, and links to spec 005

### Could Have Features

- Progress reporting during a FULL counts only the blobs that are actually uploaded, so the progress bar reflects real work. (Included if the SDD finds it cheap; otherwise the current progress display stays.)

### Won't Have (This Phase)

- A lock on Dropbox that stops clean-up on **another** device from starting while this device backs up. The re-check refuses to record while another device's clean-up is running; a clean-up that starts after the re-check remains a residual risk (see Risks).
- Checking each blob individually on Dropbox (too many requests) or relying on the upload itself to report existing content (saves no upload traffic).
- Changes to how content is laid out on Dropbox, to retention tiers, or to what clean-up deletes.
- Reusing content across different vaults or Dropbox folders.
- Changing when FULLs are scheduled (spec 004 owns that).

## Detailed Feature Specifications

### Feature: A recorded backup never refers to deleted content (Feature 2)

**Description:** Reusing stored content makes a backup depend on content that earlier backups uploaded. That content is only safe while some retained backup refers to it. This feature makes sure nothing deletes it between the moment a backup decides to reuse it and the moment the backup is recorded, and catches the case where it disappears anyway.

**User Flow:**
1. System starts a backup (schedule, chain limit, manual trigger).
2. System makes any clean-up that becomes due or is requested wait until the backup ends.
3. System decides which content to reuse and which to upload, and uploads.
4. System checks, right before recording, that the reused content still exists; uploads whatever is missing.
5. System records the backup, then lets waiting clean-up run.

**Business Rules:**
- Rule 1: On one device, a backup, clean-up (retention, the clean-up it triggers, the two manual clean-up commands) and the manual index repair never run at the same time. Whichever starts second waits.
- Rule 2: Waiting never turns into an error or a lost job: a waiting clean-up or backup runs once the other has ended, whether it succeeded or failed.
- Rule 3: Content counts as reusable only if a retained backup refers to it and Dropbox holds it at the time of the check.
- Rule 4: Before a backup is recorded, the content it refers to is checked again against Dropbox; any missing blob is uploaded before recording. A backup is not recorded while another device's clean-up is running.
- Rule 5: If the re-check cannot be done, the backup is not recorded and is retried like any other retryable failure.

**Edge Cases:**
- Clean-up becomes due while a long FULL runs → Expected: it waits; the FULL is recorded first.
- The user runs **GC orphan content** during a backup → Expected: the command waits and then runs; no error notice.
- The plugin is unloaded while clean-up waits → Expected: the waiting job does not run; it becomes due again at the next start.
- The plugin is unloaded while clean-up runs → Expected: clean-up stops before its next deletion.
- Another device's clean-up deletes reused content during this device's FULL → Expected: the re-check finds it missing and uploads it; if that clean-up is still running, the backup is retried later.
- Another device's clean-up deletes reused content after this FULL was recorded → Expected: out of scope (Won't Have: no cross-device lock); the same is true today for every backup.
- A backup fails mid-run → Expected: waiting clean-up runs afterwards as normal.

## Success Metrics

### Key Performance Indicators

- **Speed:** On Privat-Test (~12.8k files), a chain-limit or scheduled FULL with at most 5% new content finishes in under 5 minutes (today ~40 minutes).
- **Request budget:** The stored-content check needs at most 1 request per 2,000 stored blobs plus a small constant.
- **Quality:** Zero recorded backups that refer to missing content, measured by a full repair/verify run after the Privat-Test soak period.
- **Restore length:** The default chain limit drops below 200, so a restore at the default reads fewer links.

### Tracking Requirements

All tracking is local diagnostic logging (no telemetry), visible only with Diagnostic logging on, without paths or content hashes.

| Event | Properties | Purpose |
|-------|------------|---------|
| Stored-content check done | duration, Dropbox requests, referenced count, present count, fallback code (if any) | Speed and request-budget KPIs; detect fallbacks |
| Backup blobs planned | backup kind, planned, reused, to upload | Speed KPI; show how much a FULL/INC reused |
| Re-check before recording | checked, missing (= re-uploaded), foreign clean-up running, duration | Quality KPI; detect cross-device deletions |
| Job waited for another job | waiting job (backup / retention / clean-up / manual command / repair), waited duration; default level from 10 minutes | Verify the no-overlap rule; explain delays |
| Full backup done (existing, spec 004) | add uploaded and reused counts | Compare FULL cost before and after |

---

## Constraints and Assumptions

### Constraints
- Obsidian plugin, desktop and mobile; all Dropbox access goes through the existing shared request budget and rate-limit back-off.
- No change to the backup format on Dropbox: older plugin versions must still read every backup recorded by this version.
- Logging rule (spec 001, #180): no paths, file names or error messages at default level.
- Spec 004's chain-limit setting, schedule and FULL reasons stay as they are, except for the default value (Feature 4).

### Assumptions
- Retained backups refer to the large majority of a vault's content, so most of a FULL can be reused.
- Dropbox's folder listing of the content area reflects deletions made before the listing started.
- The snapshot index lists every retained backup; when it is missing or unreadable, the fallback is to upload everything.
- Users with several devices on one Dropbox folder are rare; the cross-device case only needs content correctness (re-check), not a shared lock.

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Another device starts clean-up after this device's re-check and deletes content before or after recording | High | Low | The re-check refuses to record while another device's clean-up runs; a clean-up starting later can only delete content that its own index read shows as unreferenced. Documented residual risk; a shared lock is out of scope |
| Serialising clean-up behind backups delays retention for a long time on busy vaults | Low | Medium | Backups become short with this spec; clean-up only needs to run once a day |
| The stored-content check itself is slow on very large vaults | Medium | Low | Listing cost grows ~1 request per 2,000 blobs; fallback is today's behaviour; duration logged |
| A deadlock between a waiting clean-up and a waiting backup | High | Low | One ordered queue on the device; covered by acceptance criteria and tests |
| Lowering the default surprises users who relied on 200 | Low | Low | Only users still on the old default are moved; custom values are kept |

## Open Questions

- [x] Source of "already stored" — snapshot index ∩ Dropbox listing (decided 2026-12-03, README)
- [x] Race guard — no-overlap on one device + re-check before recording (decided 2026-12-03, README)
- [x] New chain-limit default value — 150 (SDD ADR-6, decided 2026-12-03)

---

## Supporting Research

### Competitive Analysis
Content-addressed backup tools (restic, borg, Kopia) never re-upload content the repository already holds; a "full" snapshot there is a metadata operation. They protect in-flight snapshots from concurrent pruning with repository locks. Archivist adopts the reuse; for locking it uses a device-local guarantee plus a re-check, because Dropbox offers no lease primitive and multi-device folders are rare.

### User Research
- Privat-Test (2026-11-27): ~40-minute FULL of ~6k blobs, slow Backup Browser and restore during the run (issues #146, #178).
- Spec 005 research (2026-12-03): retention starts in the background right after a successful backup (`src/main.ts`), the manual clean-up commands do not check for a running backup, and clean-up spares only content uploaded in the last 5 minutes — so the overlap can already affect long FULLs today.

### Market Data
Not applicable — internal performance and correctness improvement for an existing plugin.
