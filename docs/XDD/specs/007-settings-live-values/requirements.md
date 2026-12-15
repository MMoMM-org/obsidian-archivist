---
title: "Settings show real storage use and a real retention estimate"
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

A vault owner can open Archivist's settings and see, for this vault, how much Dropbox storage the backups take today and roughly how much the chosen retention settings will take — and gets warned before the backups outgrow the cap they set.

### Problem Statement

The settings tab shows placeholder values instead of real ones (#187):

- **Storage in use is always 0.** No row shows it at all, although `docs/settings-reference.md` tells users to "watch *Estimated storage in use*". The storage warning ("Archivist backups are using N % of the configured storage cap") compares the cap against 0, so it **never appears in production**, whatever the real usage. The two storage settings — *Hard storage limit (GB)* and *Warn at percent of cap* — therefore have no visible effect.
- **The retention estimate always reads "Estimate: ~0 snapshots kept, ~0 GB. Based on last 7-day edit rate."** It does not react to the retention settings next to it, so a user tuning retention gets no feedback on what a change costs.

Consequences: a user can run into their Dropbox quota without warning (Dropbox then rejects uploads and backups fail), and a user choosing retention windows has to guess. Wrong numbers shown with confidence are worse than none — they erode trust in a backup tool. Evidence: the stubs are in the production wiring since the T10.1 wiring commit (2026-04-25) and are recorded as known debt in spec 002 ("Known Technical Issues"); see `research.md`. The docs-screenshot work (spec 006, #73) currently has to publish images showing the zeros.

### Value Proposition

The settings already have the right rows and settings; they only lack real numbers. Filling them makes the existing storage cap and warning work as documented, turns the estimate into feedback while editing retention, and needs no new permission, no new network host and no change to how backups run.

## User Personas

### Primary Persona: The everyday vault owner
- **Demographics:** Obsidian user of any age, non-technical to moderately technical, one or a few vaults backed up to their own Dropbox (often a free or Plus plan with limited space).
- **Goals:** Keep versioned backups without thinking about them; know the backups fit in their Dropbox; pick retention windows that keep enough history without wasting space.
- **Pain Points:** Cannot see what the backups cost in storage; the warning they configured never fires; the estimate shows zeros and ignores their changes, so retention tuning is guesswork.

### Secondary Personas

#### The maintainer / troubleshooting user
- **Demographics:** The plugin maintainer, or a technical user filing a bug report; comfortable with the developer console and Diagnostic logging.
- **Goals:** Verify that storage numbers and the estimate are plausible, see when and how usage was measured and what it cost, and produce documentation screenshots that show realistic values.
- **Pain Points:** Placeholder values hide whether measurement works at all; nothing in the logs says when usage was measured or why it failed.

## User Journey Maps

### Primary User Journey: Checking storage and tuning retention
1. **Awareness:** The user wonders whether the backups fit in their Dropbox, or wants to keep more (or less) history.
2. **Consideration:** They open Settings → Archivist instead of browsing Dropbox folders by hand.
3. **Adoption:** The Retention section shows the storage the vault's backups use now, against their cap, and an estimate for the current retention settings.
4. **Usage:** They change a retention window; the estimate updates right away. If usage is over the warn threshold, a warning names the percentage and suggests raising the cap or reducing retention.
5. **Retention:** After later backups the shown usage follows the real growth, so the warning appears in time without the user checking regularly.

### Secondary User Journeys

#### Not connected, offline, or no backups yet
The user opens settings before connecting Dropbox, while offline, or right after connecting. The rows say plainly that usage is not available (not connected / not measured yet) and that there is not enough backup history for an estimate, instead of showing 0. No storage warning appears on unknown usage.

#### Maintainer verifies the numbers
With Diagnostic logging on, the maintainer opens settings and runs a backup; the log shows when usage was measured, what triggered it, how long it took, how many Dropbox requests it needed and the total, and which inputs the estimate used. The screenshot harness (spec 006) supplies its own plausible values below the warn threshold.

## Feature Requirements

### Must Have Features

#### Feature 1: Settings show the storage this vault's backups use
- **User Story:** As a vault owner, I want to see how much Dropbox storage this vault's backups use, so that I know whether they fit within my cap and my Dropbox plan.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given Dropbox is connected and usage has been measured, When the user opens the Retention section, Then a row shows the measured usage of this vault's backup folder in human-readable units (e.g. "4.2 GB") together with the configured cap (e.g. "of 200 GB, 2 %")
  - [ ] Given usage has been measured, When the row is shown, Then it also says how old the measurement is (e.g. "measured 5 minutes ago")
  - [ ] Given Dropbox is not connected, When the user opens settings, Then the usage row says usage is unavailable until Dropbox is connected and shows no number
  - [ ] Given Dropbox is connected but usage has not been measured yet in this session, or the last measurement failed and none succeeded before, When the user opens settings, Then the row says usage is not measured yet (no 0), and settings open without waiting for the measurement
  - [ ] Given a measurement finishes while the settings tab is open, When the value changes, Then the row updates without the user reopening settings and without disturbing an input the user is typing in
  - [ ] Given a backup finished successfully, When the user next looks at the usage row, Then it reflects a measurement taken after that backup
  - [ ] Given usage was measured less than 15 minutes ago and no backup finished since, When the user reopens settings, Then no new measurement is made and the last value is shown
  - [ ] Given a measurement fails (offline, rate limit, Dropbox error) after an earlier success, When the row is shown, Then the last successful value stays, with its age
  - [ ] Given the user disconnects or connects another account, or changes the Dropbox vault folder and restarts Obsidian (a folder change takes effect only after restart), When the row is shown next, Then it never shows a value measured for the previous folder or account
  - [ ] Given several vaults back up to the same Dropbox account, When usage is measured, Then only this vault's backup folder is counted

#### Feature 2: The storage warning uses the real usage
- **User Story:** As a vault owner, I want the warning I configured to appear when my backups approach the cap, so that I can act before Dropbox runs out of space.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given measured usage is at or above *Warn at percent of cap* × *Hard storage limit*, When the user opens settings, Then the Retention section shows the storage warning with the current percentage
  - [ ] Given measured usage is below that threshold, When the user opens settings, Then no storage warning is shown
  - [ ] Given a measured usage, When the user changes the cap or the warn percentage, Then the warning appears or disappears on the next settings render (within the settings tab's 150 ms update delay) based on the last measured usage, without a new measurement
  - [ ] Given usage is unknown (not connected, not measured yet), When settings are shown, Then no storage warning is shown
  - [ ] Given the cap or the warn percentage is 0, When settings are shown, Then no storage warning is shown
  - [ ] Given usage is over the cap, When a backup is due, Then the backup runs as before (the limits stay informational; see Won't Have)

#### Feature 3: The retention estimate reflects this vault and the current settings
- **User Story:** As a vault owner, I want an estimate of how many snapshots and how much storage my retention settings will keep over time, so that I can tune retention without guessing.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given at least one day has passed since this vault's first recorded backup, When the user opens the Retention section, Then the estimate shows a snapshot count and a storage size derived from this vault's size and its recent backup rate (up to the last 7 days), not zeros
  - [ ] Given the estimate is shown, When the user changes any retention setting or the full-backup cadence, Then the estimate updates on the next settings render (within the 150 ms update delay), without a Dropbox request
  - [ ] Given a larger retention window than before, When the estimate updates, Then neither the snapshot count nor the storage size goes down
  - [ ] Given *Always keep the last N* is set, When the estimate is shown, Then the snapshot count is never below N
  - [ ] Given there is not enough backup history yet (no snapshot recorded, or less than one day since the first one), When the user opens the Retention section, Then the row says there is not enough backup history for an estimate instead of showing zeros
  - [ ] Given the estimate is shown, When the user reads it, Then it states it is an estimate and what it is based on (the vault size and the recent backup rate)
  - [ ] Given the settings tab is open, When the estimate is computed, Then the settings tab opens and accepts input without waiting for Dropbox or disk, and the estimate is recomputed without a network request in under 5 ms

### Should Have Features

#### Feature 4: Documentation matches the settings
- **User Story:** As a vault owner reading the docs, I want them to describe the usage row, the warning and the estimate as they behave, so that I know what the numbers mean and how fresh they are.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given the settings reference, When the user looks up the storage settings, Then it describes the usage row (what is counted — this vault's backup folder only, how often it is measured) and that the limits warn but do not stop backups
  - [ ] Given the settings reference, When the user looks up the Retention section, Then it describes the estimate row, its inputs and that it is a projection, not the current keep-set
  - [ ] Given the configuration reference, When the user reads the two storage settings, Then their descriptions match the behaviour in Features 1–2

#### Feature 5: Diagnostic log explains measurement and estimate
- **User Story:** As the maintainer, I want the diagnostic log to show when usage was measured, what it cost and what the estimate was based on, so that I can verify the numbers and diagnose failures.
- **Acceptance Criteria (Gherkin Format):**
  - [ ] Given usage is measured, When the measurement ends, Then the log records the trigger (settings opened / after backup), duration, Dropbox request count, total bytes and file count, or an error code on failure — without paths
  - [ ] Given a cached value is reused, When settings ask for usage, Then no measurement entry (measured or failed) is logged
  - [ ] Given the estimate inputs are refreshed, When the refresh ends, Then the log records the vault size, the recent backup rate and the number of history days used — without paths or file names

### Could Have Features

- **Manual re-measure:** a small "Measure now" action on the usage row that ignores the 15-minute reuse window. Not required: a backup already triggers a fresh measurement. Not designed in this spec (deferred).

### Won't Have (This Phase)

- **Designated-device toggle** ("This device backs up the vault") — still stubbed; wiring it changes backup behaviour and needs a migration (#203).
- **Storage warning in the ribbon tooltip** and **backup pause at 100 % of the cap with "continue anyway"** (spec 001 F2 AC-5/AC-6) — #204. The limits stay informational, as documented.
- **Whole-account Dropbox usage and quota** (the account's total space, not Archivist's folder).
- **Current keep-set** ("retention would keep N of M snapshots now") — the existing *Preview retention (dry run)* command covers today's state.
- **Usage of other vaults** sharing the Dropbox account.
- **Changes to the screenshot harness** — spec 006 supplies its own values; this spec only states the requirement it must meet (see Assumptions).

## Detailed Feature Specifications

### Feature: Settings show the storage this vault's backups use (Feature 1)

**Description:** Usage is the total size of all files in this vault's Archivist backup folder on Dropbox (backed-up content, snapshot records and bookkeeping files). It is measured in the background and kept for reuse; the settings show the latest successful value with its age. Measuring needs Dropbox requests proportional to the number of stored files, so it is never done on every render and never blocks the settings tab.

**User Flow:**
1. User opens Settings → Archivist.
2. System shows the tab immediately with the last known usage (or "not measured yet" / "not connected").
3. If no measurement is fresh (none yet, older than 15 minutes, or a backup finished since), system measures in the background.
4. System updates the usage row and re-evaluates the storage warning when the measurement completes.
5. User keeps editing settings; nothing they type is reset.

**Business Rules:**
- Rule 1: Usage counts only this vault's backup folder (the configured Dropbox vault folder), never other vaults or the rest of the account.
- Rule 2: A value is reused for up to 15 minutes; a successful backup makes it stale immediately.
- Rule 3: A failed measurement never replaces a successful one; with no successful value, usage is "not measured yet" — never 0.
- Rule 4: Disconnecting or connecting another account discards the previous value. A Dropbox vault folder change takes effect after restarting Obsidian (as today); the new session starts without a value.
- Rule 5: At most one measurement runs at a time; a request while one runs waits for its result instead of starting another.
- Rule 6: The storage warning is evaluated only against a known (measured) value.
- Rule 7: Measuring never delays or blocks a backup, retention or clean-up run; it shares the existing Dropbox request budget and runs at most one listing at a time.
- Rule 8: While the settings tab is closed, no measurement is made; a backup only marks the value stale.

**Edge Cases:**
- Very large vault (≥ 20 000 stored files, ≥ 10 list requests) → measurement may take up to ~30 s; the tab stays usable and shows the old value until it finishes.
- Dropbox rate-limits the measurement → the last value stays; the measurement is retried at the next trigger, not in a tight loop.
- User disconnects while a measurement runs → its result is discarded.
- User changes the vault folder → nothing changes until Obsidian restarts; after the restart the new folder is measured.
- First backup still uploading → usage counts the content uploaded so far; the estimate says there is not enough history.
- Plugin disabled or Obsidian closed during a measurement → the measurement's result is ignored.
- Connected but no backup yet (the vault folder does not exist on Dropbox) → usage shows 0 B as a real measured value (distinct from "not measured yet").
- Settings tab closed before the measurement finishes → the value is kept for the next open; no error is shown.

## Success Metrics

### Key Performance Indicators

- **Adoption:** On every connected install with backup history, the settings show a non-zero usage and estimate — 0 placeholder occurrences (today: 100 %).
- **Engagement:** Usage is measured at most once per 15 minutes plus once after each successful backup; opening settings repeatedly within 15 minutes causes no extra Dropbox requests.
- **Quality:** On Privat-Test (~12.8k files), the shown usage matches the size of the vault's Dropbox backup folder within 1 %; after 30 days with at least one backup per day on Privat-Test at default retention, the estimate is within a factor of 2 of the measured usage for the same retention settings. Zero reports of settings input being reset by a background update.
- **Business Impact:** The configured storage warning fires before the cap is reached on installs that exceed the warn threshold (today it never fires), verified from `percent_of_cap` in the diagnostic log.

### Tracking Requirements

All tracking is local diagnostic logging (no telemetry), visible only with Diagnostic logging on, without paths, file names or content hashes.

| Event | Properties | Purpose |
|-------|------------|---------|
| Storage measured | trigger (settings opened / after backup), duration, Dropbox requests, total bytes, file count | Engagement and quality KPIs; measurement cost |
| Storage measurement failed | trigger, error code, duration | Quality KPI; diagnose offline / rate-limit cases |
| Estimate inputs refreshed | vault bytes, recent backup rate (snapshots/day), history days used | Quality KPI (estimate vs. measured usage) |
| Storage measured — `percent of cap` field (≥ warn % means the warning is shown) | percentage of cap | Business-impact KPI; verify the warning fires (no separate event) |

---

## Constraints and Assumptions

### Constraints
- Local-first and default-deny (MiYo constitution): no new network host, no new Dropbox permission, no telemetry; any network use must fit the already documented Dropbox surface (PRIVACY.md).
- Obsidian responsiveness: no long work on the main thread; the settings tab must open and accept input without waiting for Dropbox.
- The settings tab is declarative (spec 002): values are read synchronously when rows are built; background results must not rebuild the tab in a way that resets an input being edited.
- Logs carry metadata only (counts, bytes, durations, codes).
- Public settings and their stored shape stay unchanged (no settings schema change).

### Assumptions
- Users care about Archivist's own share of their Dropbox more than about the whole account (spec 001 F2 AC-5, S3); whole-account quota is out of scope.
- Stored backup files are not compressed or encrypted, so the folder size reflects what the user pays for in Dropbox space.
- The backup rate and new-content volume of the last ≤ 7 days predict future growth within the factor-2 quality KPI; the estimate is labelled as an estimate.
- Spec 006 (docs screenshots) will supply plausible usage below the warn threshold and enough demo history for an estimate (its DS-3.6 forbids banners in shots).
- The existing Dropbox request budget and retry behaviour carry at most one listing per 15 minutes plus one per backup while settings are open.

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Measurement of a large folder is slow or costs many requests | Medium | Medium | Background only, 15-minute reuse, one at a time, shares the existing request budget; KPI tracks requests and duration |
| Background update rebuilds the tab and resets user input (known past bug) | High | Medium | Values available before the tab is built; updates must keep inputs intact (AC in Feature 1); regression test |
| Estimate is far off and users trust it too much | Medium | Medium | Label as estimate with its basis; never below *Always keep*; quality KPI compares it with measured usage |
| Warning appears in documentation screenshots | Low | Medium | Spec 006 supplies usage below the threshold (Assumptions) |
| Stale value shown for a different folder/account after a change | Medium | Low | Discard on disconnect and reconnect; folder change only after restart (Rule 4) |
| Users read the warning as a hard stop | Low | Low | Docs state the limits warn only (Feature 4); #204 tracks a real pause |

## Open Questions

- None. Scope decisions recorded in the spec README Decisions Log (2026-12-15).

---

## Supporting Research

### Competitive Analysis
Not researched for this spec: the problem is a missing wiring of a feature Archivist's own spec 001 already planned (F2 AC-5, S3), not a product-discovery question.

### User Research
Internal: the maintainer's Privat-Test vault (~12.8k files) and the spec 006 research found the zeros; spec 002 recorded them as debt. Code research (2026-12-15, `research.md`) found the measurement (`StorageProbe`) and the estimator already built but not wired.

### Market Data
Not applicable — a correctness fix for an existing settings surface of a free community plugin.
