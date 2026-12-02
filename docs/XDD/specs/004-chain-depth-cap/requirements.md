---
title: "Bounded backup chains and backup diagnostics"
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

A backup chain never grows so long that it slows down restores or gets mistaken for damage, and when something takes long, the diagnostic log says where the time went.

### Problem Statement

Archivist stores a vault as a **chain**: one full backup (FULL) followed by incremental backups (INC), each pointing to the one before. To restore a version, Archivist reads every link from that version back to its FULL. On every plugin start it also checks the chain by walking it back to the FULL.

That start-up check gives up after 100 links and then reports the chain as **damaged**: it shows the banner "Backup chain incomplete on Dropbox. Running a fresh full backup to recover" and runs an unplanned FULL. Nothing is damaged; the chain is only long. With the default schedule (weekly FULL, INC every 15 minutes) a busy week produces up to ~670 INCs, so the false alarm fires after about 25 hours of steady editing. With a monthly FULL and 5-minute INCs the chain can reach ~8,900 links.

Evidence from the Privat-Test vault (~12.8k files, 2026-11-27, issues #146 and #141):

- The false "damaged chain" banner appeared on an intact chain (`missing_id: null`, reason `depth_exceeded`).
- The unplanned FULL of ~6k files took ~40 minutes and competed with browsing and restoring for Dropbox capacity.
- Backup Browser and restore were slow while the chain was long and fast again right after the FULL, because a restore reads every link back to the FULL, one after another.
- The fallback FULL is recorded as an incremental backup: the success notice says "incremental", and the scheduler does not know a FULL ran until Obsidian restarts.

Diagnosing this took longer than necessary because the diagnostic log does not say why a FULL ran or did not run, how far a FULL has progressed, or how long the Backup Browser took to show its list. Separately, a failed backup writes the raw error message and stack trace to the console even with diagnostic logging off; such messages can contain vault paths, which the plugin's logging rule forbids (solution.md of spec 001, "no paths, no SDK messages verbatim" in default mode).

### Value Proposition

- Restores and the Backup Browser stay fast because no chain grows past a limit the user controls.
- The "damaged chain" banner means real damage again, so users can trust it.
- FULLs happen at predictable moments the user can reason about, not as a surprise 40-minute recovery.
- When a user reports "it was slow" or "it ran a full backup", the diagnostic log answers why and where the time went, without exposing vault content.

## User Personas

### Primary Persona: The everyday vault owner
- **Demographics:** Obsidian user, any age, writes notes daily; moderate technical expertise; installed Archivist to have versioned backups and does not want to think about it.
- **Goals:** Backups run quietly; restoring an older version of a note is quick; warnings only appear when something is actually wrong.
- **Pain Points:** A scary "backup chain incomplete" banner after a normal day of writing; a long unexplained full backup that slows down the Backup Browser; restores that get slower over the week.

### Secondary Personas

#### The maintainer / troubleshooting user
- **Demographics:** The plugin maintainer, or a technically confident user helping with a bug report; turns on **Advanced → Diagnostic logging** and reads the developer console.
- **Goals:** See from the log why the scheduler did or did not start a FULL, why a FULL ran, how far it got, and where the time goes when the browser or a restore is slow.
- **Pain Points:** Silent scheduler decisions; a chain-fallback FULL that appears as an incremental backup; no timing for the Backup Browser list; error lines that may leak paths.

## User Journey Maps

### Primary User Journey: A long week of writing
1. **Awareness:** The user edits notes all week. Today they would see the false "chain incomplete" banner after about a day and wonder whether their backups are broken.
2. **Consideration:** The user wants backups to keep up with their edits without making restores slow; they keep the default schedule or adjust the incremental interval.
3. **Adoption:** Nothing to adopt: the chain limit has a default (200 INCs, see solution.md ADR-5). A user who edits heavily or wants fewer FULLs can change it in the backup schedule settings.
4. **Usage:** When the chain reaches the limit, Archivist runs a full backup at the next backup opportunity instead of another incremental one. The success notice says "full backup". No warning banner appears.
5. **Retention:** Restores and the Backup Browser stay as fast on Friday as on Monday; the banner only appears for real damage.

### Secondary User Journeys

#### Adjusting the chain limit
The user opens the backup schedule settings, reads what the chain limit does (fewer full backups versus slower restores), and changes it. Values outside the allowed range are rejected. The new limit applies from the next backup on; if the current chain is already longer, the next backup is a FULL.

#### Diagnosing a slow or surprising backup
The maintainer turns on Diagnostic logging and reproduces the issue. The console shows, with timing and without paths: each scheduler decision when it changes (FULL due, not due and why), why each FULL started (scheduled, catch-up, manual, chain limit, chain repair), its progress through reading, uploading and committing, and how long the snapshot list and the snapshot index took to load and how large the index is.

#### Real chain damage (recovery path)
A manifest is missing on Dropbox or a link is unreadable. Archivist still shows the "Backup chain incomplete" banner and runs a recovery FULL, as today. The diagnostic log names the cause, and the recovery FULL is recorded and reported as a full backup.

## Feature Requirements

### Must Have Features

#### Feature 1: Proactive full backup at the chain limit
- **User Story:** As an everyday vault owner, I want Archivist to start a new chain with a full backup once the current chain reaches a set length, so that restores and the Backup Browser stay fast.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given the chain holds as many INCs since its FULL as the configured limit, When the next backup is due, Then Archivist runs a full backup instead of an incremental one
  - [ ] Given the chain holds fewer INCs than the configured limit, When the next backup is due, Then Archivist runs an incremental backup as today
  - [ ] Given a chain-limit full backup has just completed, When the scheduler plans the next backups, Then it treats that backup as the most recent FULL (the chain length starts again from zero and the success notice says "full backup")
  - [ ] Given the user's edits stop before the chain reaches the limit, When time passes, Then no chain-limit full backup runs (the limit counts backups, not time)
  - [ ] Given a chain-limit full backup fails, When the next backup is due, Then Archivist tries the full backup again rather than adding another incremental link

#### Feature 2: The chain limit is a setting
- **User Story:** As an everyday vault owner, I want to set how long a chain may grow, so that I can trade fewer full backups against faster restores.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given a fresh install or an upgrade from an older version, When the user opens the backup schedule settings, Then the chain limit shows its default value and a description of the trade-off
  - [ ] Given the user enters a value inside the allowed range, When they leave the field, Then the value is saved and used from the next backup on
  - [ ] Given the user enters a value outside the allowed range or a non-number, When they leave the field, Then the value is not saved and the previous value stays in effect
  - [ ] Given the user lowers the limit below the current chain length, When the next backup is due, Then that backup is a full backup

#### Feature 3: A long chain is not reported as damage
- **User Story:** As an everyday vault owner, I want the "Backup chain incomplete" banner to appear only for real damage, so that I can trust it.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given an intact chain of any length up to the highest allowed limit, When Archivist checks the chain at plugin start, Then no banner appears and no warning is logged
  - [ ] Given a chain longer than the start-up check can walk (for example created before this change), When Archivist checks it at plugin start, Then no banner appears, no warning is logged, and the next backup is a full backup
  - [ ] Given a manifest in the chain is missing, unreadable or forms a loop, When Archivist checks the chain at plugin start, Then the "Backup chain incomplete" banner appears and a recovery full backup runs, as today

#### Feature 4: Every full backup is recorded as a full backup
- **User Story:** As an everyday vault owner, I want every full backup, whatever triggered it, to be reported and scheduled as a full backup, so that notices and the schedule match what happened.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given an incremental backup was due but Archivist ran a recovery full backup instead, When it completes, Then the success notice says "full backup" and the scheduler treats it as the most recent FULL without a restart
  - [ ] Given an incremental backup was due but Archivist ran a recovery full backup instead, When it fails, Then the failure is reported as a failed full backup

#### Feature 5: Failed backups never log paths or raw error text by default
- **User Story:** As an everyday vault owner, I want error lines in the console to carry only an error code and the kind of backup, so that vault paths never appear in logs I did not ask for.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given Diagnostic logging is off, When a backup fails (temporarily or permanently), Then the console line contains the error code, backup kind, trigger reason and duration, and no error message, stack trace or path
  - [ ] Given Diagnostic logging is on, When a backup fails, Then the full error message and stack trace are additionally available as a diagnostic line
  - [ ] Given a backup fails temporarily, When the failure is logged, Then the line carries the same trigger reason and duration fields as a permanent failure

### Should Have Features

#### Feature 6: Scheduler decisions in the diagnostic log
- **User Story:** As the maintainer, I want the diagnostic log to state why the scheduler did or did not start a full backup, so that I can explain missed or surprising FULLs.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given Diagnostic logging is on, When the scheduler's FULL decision changes (for example from "not yet due" to "due"), Then one line records the decision, the reason (not yet due, skipped cycle, inside the preflight lead, due, catch-up), the last FULL time and the next planned slot; reaching the chain limit is logged as its own line where that decision is taken (solution.md ADR-3)
  - [ ] Given Diagnostic logging is on and nothing changes, When the scheduler checks again a minute later, Then no new line is written
  - [ ] Given Diagnostic logging is off, When the scheduler decides, Then nothing is written

#### Feature 7: Full backup lifecycle in the diagnostic log
- **User Story:** As the maintainer, I want to see why each full backup started, how far it got and how it ended, so that I can tell a 40-minute FULL from a stuck one.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given Diagnostic logging is on, When a full backup starts, Then one line names its reason: scheduled, catch-up, manual, chain limit or chain repair
  - [ ] Given Diagnostic logging is on, When a full backup moves from reading to uploading to committing, Then one line per phase records the phase, the counts known so far and the elapsed time
  - [ ] Given Diagnostic logging is on, When a full backup is committed or fails, Then one line records the outcome, the snapshot identifier (on success) or the error code (on failure), and the total duration

#### Feature 8: Backup Browser and snapshot index timing
- **User Story:** As the maintainer, I want to know how long the Backup Browser took to show its list and how large the snapshot index is, so that I can confirm or rule out the index as the cause of slow loading.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given Diagnostic logging is on, When the Backup Browser shows or refreshes its snapshot list, Then one line records the number of rows and the time from request to display
  - [ ] Given Diagnostic logging is on, When the snapshot index is loaded, Then the existing line additionally records its size in bytes and reports download time and parse time separately
  - [ ] Given Diagnostic logging is off, When either happens, Then nothing is written

### Could Have Features

- **Chain length in Diagnostics:** The Diagnostics view (which already shows chain depth) also shows the configured limit, so a user can see how close the next chain-limit FULL is. Only if it fits in the existing view without new layout.

### Won't Have (This Phase)

- **Remembering which links were already checked** (a persisted "verified up to here" marker). The start-up check no longer downloads per link (solution.md ADR-2: one folder listing), so its cost does not grow with chain length.
- **Deriving the limit automatically from the schedule.** The user sets it directly.
- **Reading several chain links in parallel during restore.** Bounded chains address the latency; parallel reads are a separate performance topic.
- **A persistent log file or log export.** Logs stay console-only by design (privacy).
- **Changes to retention or garbage collection.** Chain-limit FULLs are ordinary FULLs for retention.
- **Per-tick scheduler logging.** Only decision changes are logged.

## Detailed Feature Specifications

### Feature: Proactive full backup at the chain limit (Feature 1, with Features 2 and 3)

**Description:** Archivist counts the INCs in the current chain since its FULL. When that count reaches the configured limit, the next backup that would have been incremental becomes a full backup. This keeps every chain, and therefore every restore and the start-up check, bounded by the limit. A chain that is long but intact is never treated as damage.

**User Flow:**
1. User edits notes; Archivist runs INCs on the configured interval.
2. System counts the chain length after each committed backup.
3. Chain reaches the limit; system marks the next backup as a full backup with reason "chain limit".
4. Next backup slot arrives; system runs a full backup, reports "full backup" on success and starts a new chain.
5. User restores a version; Archivist reads at most "limit + 1" manifests for any version in the new chain.

**Business Rules:**
- Rule 1: The chain length is the number of INCs between the newest backup and its FULL. A FULL has length 0.
- Rule 2: When the chain length reaches the configured limit, the next backup that would be an INC runs as a FULL with reason "chain limit".
- Rule 3: A chain-limit FULL is a full backup in every respect: notices, scheduler state, retention, and Diagnostics treat it like any other FULL.
- Rule 4: A chain-limit FULL does not move or cancel the regular scheduled FULL slot. (Whether the next scheduled FULL is skipped when a chain-limit FULL ran shortly before is decided in the SDD; see Open Questions.)
- Rule 5: Only missing, unreadable or looping links count as chain damage. Length alone never triggers the damage banner or a warning.
- Rule 6: The limit has a default and an allowed range; both are set in the SDD from the cost of a FULL versus the cost of reading a long chain. The highest allowed value must be walkable by the start-up check without hitting its own safety cap.
- Rule 7: Changing the limit takes effect at the next backup; it never deletes or rewrites existing backups.

**Edge Cases:**
- Chain is already longer than a newly lowered limit → Expected: the next backup is a FULL (reason chain limit), once.
- Chain was created before this change and is longer than the start-up check can walk → Expected: no banner, no warning; next backup is a FULL.
- Chain-limit FULL fails (network, quota) → Expected: normal failure handling; the next attempt is again a FULL, not an INC.
- No changes in the vault when the limit is reached → Expected: no backup runs (no empty FULL); the FULL runs when the next backup would otherwise run.
- Scheduled FULL is due at the same moment the chain limit is reached → Expected: one FULL runs, reason "scheduled".
- Real damage and a long chain at the same time → Expected: damage wins: banner and recovery FULL with reason "chain repair".
- Settings file contains an invalid limit (manual edit) → Expected: the default is used.

## Success Metrics

### Key Performance Indicators

- **Adoption:** 100% of installs get the default limit after updating; no action required.
- **Engagement:** Not applicable (background behaviour); the setting is expected to stay at its default for most users.
- **Quality:**
  - Zero "Backup chain incomplete" banners on intact chains (Privat-Test, two weeks of normal use).
  - Zero chain-repair FULLs caused by chain length.
  - No restore reads more than "limit + 1" manifests.
  - Zero error lines containing a path or raw error message with Diagnostic logging off.
- **Business Impact:** Fewer support questions about the chain banner and slow restores; the next "it was slow" report can be diagnosed from one console capture.

### Tracking Requirements

All tracking is local diagnostic logging only (console, gated by **Advanced → Diagnostic logging**, metadata only, no paths, no content). Nothing leaves the device.

| Event | Properties | Purpose |
|-------|------------|---------|
| FULL decision changed | decision, reason, last FULL time, next planned slot | Explain why a FULL did or did not start (Feature 6) |
| FULL started | reason (scheduled / catch-up / manual / chain limit / chain repair), chain length at start | Verify chain-limit FULLs fire at the limit and damage FULLs only on damage (Features 1, 3, 7) |
| FULL phase reached | phase, item count of the phase, elapsed time | Tell slow from stuck (Feature 7) |
| FULL committed / failed | snapshot id or error code, total duration | Measure FULL cost to tune the default limit (Features 2, 7) |
| Chain check done (renamed from `chain_walk_done`) | length, result, duration | Confirm no false damage (Feature 3) |
| Restore chain loaded (exists) | chain length, duration | Confirm restore reads stay bounded (Feature 1) |
| Snapshot list shown | row count, duration | Browser responsiveness (Feature 8) |
| Snapshot index loaded (extended) | size in bytes, download time, parse time, snapshot count | Confirm or rule out index size as a cause (Feature 8) |
| Backup failed (changed) | error code, kind, reason, duration | Privacy-safe failure record (Feature 5) |

---

## Constraints and Assumptions

### Constraints
- Single maintainer; this ships as one minor release.
- Privacy (MiYo constitution and spec 001 logging rule): default logs carry no paths, hashes, content or verbatim error messages; new detail goes to the diagnostic level only; logs stay on the device.
- Obsidian main-thread responsiveness: counting the chain must not require downloading manifests.
- Existing backups and existing users' settings must keep working without migration steps by the user.
- Dropbox rate limits are shared between backup, browsing and restore; a FULL competes with them.

### Assumptions
- Most users keep the default schedule (weekly FULL, 15-minute INCs).
- A FULL of a large vault costs tens of minutes (~40 minutes for ~6k files observed), so the default limit must not cause FULLs many times a day.
- Reading one chain link during restore costs roughly a local read plus parse when cached, or one Dropbox round-trip (~200 ms) when not; restore cost grows linearly with chain length.
- The snapshot index (already loaded per session for the Backup Browser) holds the parent link of every snapshot, so the chain can be walked without downloading manifests; whether each manifest exists is still confirmed against Dropbox with one folder listing (solution.md ADR-2).

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Default limit too low → many FULLs, heavy Dropbox use on large vaults | High | Medium | SDD sets the default from measured FULL cost; FULL lifecycle timing (Feature 7) lets us tune it; user can raise it |
| Default limit too high → restores stay slow | Medium | Medium | Restore-chain timing (existing) plus Feature 8 timing; user can lower it |
| Real damage missed because length and damage are now handled differently | High | Low | Feature 3 keeps damage detection unchanged; tests cover missing, unreadable and looping links |
| Chain-limit FULL and scheduled FULL run back-to-back | Low | Medium | Rule 4 / Open Question 1 resolved in SDD |
| More diagnostic lines make the console noisy | Low | Medium | Scheduler logs only on change; all new lines are diagnostic-only |
| Upgrading users with very long chains get an immediate FULL | Low | Medium | Expected, one-time; documented in the changelog |

## Open Questions

- [x] Should length be treated as damage? → No (decided 2026-12-02).
- [x] Fixed constant or user setting? → User setting; default and range in the SDD (decided 2026-12-02).
- [x] When a chain-limit FULL ran shortly before the regular scheduled FULL slot, does the scheduled FULL still run? → Yes, schedule unchanged (solution.md ADR-6).
- [x] Default value and allowed range of the chain limit → 200, 50–500 (solution.md ADR-5).

---

## Supporting Research

### Competitive Analysis

Incremental-chain backup tools bound chain length rather than letting it grow with activity. Classic full/incremental rotation (for example tape-style weekly full plus daily incrementals) caps the chain by calendar; content-addressed tools such as restic and Borg avoid chains altogether by making every snapshot self-contained. Archivist keeps its chain model (ADRs in spec 001) and adds a count-based cap on top of the calendar schedule, because its INC cadence depends on how much the user edits.

### User Research

- Privat-Test vault (~12.8k files), 2026-11-27: false chain-damage banner on an intact chain at depth 100; ~40-minute fallback FULL of ~6k files; Backup Browser and restore slow while the chain was long and fast right after the FULL (issue #146 and its comment).
- Same session: no weekly FULL since 2026-10-25 because of a scheduler bug (#144, fixed), which let the chain grow; diagnosing it required the timing lines added in PR #147 and showed the remaining gaps listed in #141.
- Code review during this spec: the start-up chain check runs once per plugin start and downloads each link from Dropbox; the fallback FULL is booked as an incremental backup; failed-backup log lines include raw message and stack.

### Market Data

Not applicable: this is a correctness and diagnostics fix for existing users of a free community plugin.
