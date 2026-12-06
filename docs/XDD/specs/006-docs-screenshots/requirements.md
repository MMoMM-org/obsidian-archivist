---
title: "Automated docs screenshots and live tests in real Obsidian"
status: approved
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

Every picture of Archivist in the README and the docs is taken by one command in real Obsidian, from the same demo
vault and the same backup history, so the images always show the current UI and never show private data.

### Problem Statement

The seven plugin screenshots in `assets/` were taken by hand on 2026-04-28 (issue #73). Since then 47 releases shipped
(0.7.4 → 0.17.0): the Backup Browser shot shows a single "Today" snapshot, the Dropbox settings shot
shows outdated `tokens.json` wording and a blurred account email, and the settings shots are crops of a layout that no
longer exists. Retaking them by hand needs a vault with a believable months-long backup history, a connected Dropbox
account whose email must then be hidden, and about an hour of cropping per round, so it does not happen. Users who read
the README on community.obsidian.md therefore see a UI that differs from what they install.

A second gap: Archivist has no test that runs in real Obsidian. All ~2,100 tests run against a fake of the Obsidian
API, so layout, settings rendering and view wiring in the real app are only checked by hand before a release.

### Value Proposition

- For readers of the README and docs: images that match the installed version.
- For the maintainer: one command retakes all images in minutes instead of an hour by hand; images are reproducible,
  contain only demo data, and a failed shot never destroys a good image.
- The same launcher gives the checks of DS-6.1 plus a quiet-start check in real Obsidian and a way to open the demo setup by hand, so UI
  regressions show up before a release instead of after it.

## User Personas

### Primary Persona: Maintainer

- **Demographics:** The sole maintainer of Archivist (and of the sibling plugin Manabi, which already has this
  pipeline); expert TypeScript and Obsidian plugin developer; works on macOS with Obsidian installed; works with an AI
  coding assistant in a container that cannot run Obsidian.
- **Goals:** Retake all docs images after a UI change with one command; check the real-app behaviour of the main views
  before a release; inspect the demo setup by hand when something looks off.
- **Pain Points:** Taking, cropping and anonymising screenshots by hand; no believable backup history in the test
  vault; no real-app checks; the AI assistant cannot see the real app.

### Secondary Personas

#### Docs reader (prospective or current Archivist user)

- **Demographics:** Obsidian user evaluating or using Archivist; reads the README in the community plugin browser or
  on GitHub, and the docs pages on GitHub; non-developer to power user.
- **Goals:** Understand what Archivist looks like and how to use a screen before installing or while setting it up.
- **Pain Points:** Images that do not match the installed UI; images that are too small to read or crop away context.

#### AI coding assistant (works for the maintainer)

- **Demographics:** Claude Code session in the Docker container; can build, run unit tests and read files, cannot
  launch Obsidian.
- **Goals:** Change scenes, the demo vault or the runner and judge the result from the images, the run report and the
  failure diagnosis the maintainer's run leaves behind.
- **Pain Points:** Cannot reproduce a failed shot itself; needs everything about a failure written to files.

## User Journey Maps

### Primary User Journey: Maintainer retakes the docs images

1. **Awareness:** A release changed a view or settings section, or the docs check reports an image that is missing or
   unreferenced.
2. **Consideration:** Retake all images, or only the affected ones by name.
3. **Adoption:** The command is documented in `docs/development.md` and needs only a production build and Obsidian on
   the Mac.
4. **Usage:** Build the plugin, run the command (optionally with shot names), read the per-shot progress and the
   summary, review the changed images in the git diff, commit the ones that changed in content.
5. **Retention:** The run is quick and leaves the machine clean, so it is repeated before every release with UI changes.

### Secondary User Journeys

#### Maintainer runs the live tests before a release

1. Build, run the live test command, read pass/fail per check; on a failure read the run log and the screen the test
   left.

#### Maintainer opens the demo setup by hand

1. Run the open command; Obsidian starts with a copy of the demo vault and the fake backup history; look around; quit
   Obsidian; the copy is removed.

#### AI assistant iterates on a failing shot

1. The maintainer runs the command; a shot fails; the assistant reads the report, the failure screenshot and the
   window-state file, changes the scene, and asks for a run of that shot only.

#### Docs reader views the README

1. Opens Archivist in the community plugin browser or on GitHub; the images load and show the current UI with demo
   data only.

## Feature Requirements

### Must Have Features

#### Feature 1: One command takes every docs image (DS-1)

- **User Story:** As the maintainer, I want one command that takes every docs image in real Obsidian, so that the
  images match the current UI without manual work.
- **Acceptance Criteria:**
  - [ ] DS-1.1 Given a production build and Obsidian on the Mac, When the maintainer runs the screenshot command, Then
    every image in the shot list is written to the docs image folder under its name.
  - [ ] DS-1.2 Given a run, When each shot finishes, Then one progress line names the shot and says taken or failed
    (with the reason), And the run ends with a summary of taken, failed and skipped counts, And the command exits with
    an error when any shot failed.
  - [ ] DS-1.3 Given one or more shot names, When the command is run with them, Then only those shots are taken and the
    others are reported as skipped.
  - [ ] DS-1.4 Given a shot name that does not exist, When the command is run with it, Then it fails before Obsidian
    starts and lists the valid names.
  - [ ] DS-1.5 Given no production build, When the command is run, Then it fails before Obsidian starts and says to
    build first.
  - [ ] DS-1.6 Given a run that finishes, fails or is stopped with Ctrl-C, When it ends, Then no Obsidian process
    started by it is left running and its temporary vault and profile are removed.
  - [ ] DS-1.7 Given a run, When it starts Obsidian, Then the maintainer's own Obsidian profile, vaults and running
    Obsidian are not touched.

#### Feature 2: A failed shot never destroys a good image (DS-2)

- **User Story:** As the maintainer, I want a failed shot to keep the previous image and leave a diagnosis, so that a
  bad run cannot break the docs and the AI assistant can fix the scene without seeing the app.
- **Acceptance Criteria:**
  - [ ] DS-2.1 Given a shot that fails, When the run continues, Then the remaining shots are still taken.
  - [ ] DS-2.2 Given a shot that fails, When the run ends, Then the existing image of that shot is unchanged.
  - [ ] DS-2.3 Given a shot that fails, When the run ends, Then a picture of the whole window and a file describing the
    reason, the wanted region and the open dialogs, views and notices exist for it in the run output folder.
  - [ ] DS-2.4 Given a shot that failed in an earlier run, When it is taken successfully, Then its old diagnosis files
    are removed.
  - [ ] DS-2.5 Given a run, When it ends, Then a machine-readable report lists every shot with its status, reason,
    size in pixels, file size and brightness.

#### Feature 3: Images show a believable backup history from demo data only (DS-3)

- **User Story:** As the maintainer, I want the images to show a connected Dropbox and a backup history spread over
  months, built from a committed demo vault, so that they look like real use without any real account or private data.
- **Acceptance Criteria:**
  - [ ] DS-3.1 Given a run, When the Backup Browser is shown, Then each of the groups Today, Yesterday, This week,
    This month and Older holds at least one snapshot, the list holds at least 8 snapshots with the oldest at least 60
    days before the run, and it contains at least one full and one incremental backup.
  - [ ] DS-3.2 Given a run, When the file history of the demo note with several versions is shown, Then it lists at
    least four versions, including one before a rename.
  - [ ] DS-3.3 Given a run, When a version is previewed, Then the preview shows that version's content.
  - [ ] DS-3.4 Given a run, When the Dropbox settings are shown, Then they show a connected account with the address
    `demo@example.com`.
  - [ ] DS-3.5 Given a run, When it uses Dropbox, Then no request leaves the machine and no real Dropbox credentials
    are read or required.
  - [ ] DS-3.6 Given a run, When it starts and before each shot's scene, Then no backup, catch-up full backup, retention
    run, adopt dialog, ownership warning, pre-flight notice, other notice or advisory banner is present; one that is
    fails the run.
  - [ ] DS-3.7 Given any image, When it is inspected, Then it shows no host user name, no `/Users/` path, no
    `archivist-app-` temporary folder name and no address other than `demo@example.com`; the vault name shown is
    "Archivist demo".
  - [ ] DS-3.8 Given a run, When it ends, Then the committed demo vault is unchanged.
  - [ ] DS-3.9 Given the plugin as shipped to users, When it runs, Then it contains no code or setting added for the
    screenshots or the live tests.

#### Feature 4: Images follow fixed rules (DS-4)

- **User Story:** As a docs reader, I want legible, consistent images, so that I can recognise each screen.
- **Acceptance Criteria:**
  - [ ] DS-4.1 Given any image, When it is taken, Then it comes from real Obsidian on desktop in the light theme.
  - [ ] DS-4.2 Given a README image, When it is taken, Then it shows the whole Obsidian window at 1200 × 800 pixels;
    Given any other image, Then it shows only the screen region it documents (for settings: one section).
  - [ ] DS-4.3 Given any image, When it is taken, Then it shows no text cursor, tooltip, hover popover, notice or
    leftover dialog from an earlier shot.
  - [ ] DS-4.4 Given two runs on the same machine, When the maintainer or the AI assistant compares their images
    visually, Then they differ at most in snapshot times and dates, relative "last backup" labels and the order of
    recently changed items.
  - [ ] DS-4.5 Given a shot whose image comes out in the wrong theme, When it is still wrong after 3 attempts, Then the
    shot fails instead of writing a wrong image.

#### Feature 5: Docs checks in the unit test run (DS-5)

- **User Story:** As the maintainer, I want `npm test` to check the docs images and links, so that a broken reference
  fails before it is merged.
- **Acceptance Criteria:**
  - [ ] DS-5.1 Given `README.md`, `PRIVACY.md`, `SECURITY.md` and the pages under `docs/` (without `docs/XDD/` and
    `docs/ai/`), When `npm test` runs, Then every relative link and anchor resolves.
  - [ ] DS-5.2 Given the shot list and the docs image folder, When `npm test` runs, Then every image referenced by the
    docs exists, every image in the folder is referenced, and every shot in the list has an image.
  - [ ] DS-5.3 Given any image reference, When `npm test` runs, Then it has alt text.
  - [ ] DS-5.4 Given any docs image, When `npm test` runs, Then it is a PNG of at most 500 KB, And README images are
    1200 × 800 and use absolute addresses on the default branch (the README logo is exempt from the size rule).

#### Feature 6: Live tests in real Obsidian (DS-6)

- **User Story:** As the maintainer, I want a small set of checks that run in real Obsidian, so that the main views
  are verified in the real app before a release.
- **Acceptance Criteria:**
  - [ ] DS-6.1 Given a build and Obsidian on the Mac, When the live test command runs, Then it checks that the plugin
    loads, the settings tab shows its five sections, the Backup Browser lists the fake snapshots and previews a file,
    the file history lists a note's versions, and a restore to a new location writes the version's bytes into a
    timestamped copy while the live note stays unchanged.
  - [ ] DS-6.2 Given a machine without Obsidian (such as the container or CI), When the live test command or `npm test`
    runs, Then the live checks are skipped, not failed.
  - [ ] DS-6.3 Given a live run, When it ends, Then a log file holds every result, error and console line of the run.
  - [ ] DS-6.4 Given a check that waits for a screen state, When the wait times out, Then the failure names what was
    expected, the last value seen and the open dialogs and views.

#### Feature 7: Images in the docs come from the pipeline (DS-7)

- **User Story:** As a docs reader, I want the README and docs pages to use the generated images, so that what I see is
  current.
- **Acceptance Criteria:**
  - [ ] DS-7.1 Given the README, `docs/getting-started.md` and `docs/configuration.md`, When the pipeline is in place,
    Then every plugin screenshot they show is a generated image, And the hand-made plugin screenshots are removed.
  - [ ] DS-7.2 Given the Dropbox "app not verified" image, When the docs are checked, Then it stays a hand-made image of
    the Dropbox website, outside the shot list and allowed by the docs check.
  - [ ] DS-7.3 Given the commands, When a developer reads `docs/development.md`, Then it names the screenshot command,
    the live tests and the open command and links a page that describes how to run them, what they need and what they
    write.

### Should Have Features

#### Feature 8: Open the demo setup by hand (DS-8)

- **User Story:** As the maintainer, I want one command that opens Obsidian with a copy of the demo vault and the fake
  backup history, so that I can inspect a scene or a bug by hand.
- **Acceptance Criteria:**
  - [ ] DS-8.1 Given a build, When the open command runs, Then Obsidian opens the demo copy with the plugin loaded and
    the fake history in place, and stays open until the maintainer quits it.
  - [ ] DS-8.2 Given the maintainer quits Obsidian or stops the command, When it ends, Then the copy and the temporary
    profile are removed.

### Could Have Features

#### Feature 9: Pick the Obsidian version (DS-9)

- **User Story:** As the maintainer, I want to pin which Obsidian version a run must use, so that images and live
  checks are taken on a known version.
- **Acceptance Criteria:**
  - [ ] DS-9.1 Given an expected version, When the running Obsidian reports another version, Then the run fails before
    the first shot or check and names both versions.
  - [ ] DS-9.2 Given an Obsidian older than the plugin's minimum app version, When a run starts, Then it fails and says
    so.

### Won't Have (This Phase)

- Dark-theme or mobile images.
- Running in CI or in the container (Obsidian runs only on the maintainer's Mac).
- Live checks against a real Dropbox account (the existing `live-dropbox` suite covers the Dropbox API).
- Fixing the hard-coded zeros in the retention estimate and storage usage (issue #187); images show them until then.
- New docs pages or rewritten docs text (done in PR #185) beyond swapping image references.
- A shared harness package for Archivist and Manabi.
- Automatic comparison of new images against the old ones.

## Detailed Feature Specifications

### Feature: Images show a believable backup history from demo data only (DS-3)

**Description:** The run gives the plugin, inside a temporary copy of a committed demo vault, a stand-in for Dropbox
that already holds a backup history of that vault: at least 8 full and incremental snapshots over at least 60 days,
with earlier versions of some notes, a rename and a deleted file. The history is generated at the start of each run
relative to the current time, so the Backup Browser's day groups are always filled. The settings show a connected
account with a placeholder address. Nothing reaches the network, and nothing in the shipped plugin exists for this.

**User Flow:**
1. Maintainer starts the screenshot command.
2. System copies the demo vault, generates the backup history relative to now, starts Obsidian and gives the plugin the
   stand-in before any backup activity can begin.
3. System takes each shot; the views read the history from the stand-in.
4. System quits Obsidian and removes the copy.

**Business Rules:**
- Rule 1: The history is consistent with the demo vault: the newest snapshot matches the vault's current files, and
  every earlier version shown is a real earlier state of a demo note.
- Rule 2: Snapshot times are relative to the run time; the day groups (Today, Yesterday, This week, This month, Older)
  all have entries in every run.
- Rule 3: The plugin's local state in the copy says the latest full backup is recent and the vault belongs to the
  stand-in's backup folder, so no catch-up backup, adopt dialog or ownership warning appears.
- Rule 4: All demo content is invented, in English, and free of personal data; the account address is a reserved
  example address.
- Rule 5: The stand-in exists only in the screenshot and live-test tooling; the shipped plugin is unchanged.

**Edge Cases:**
- The run starts close to midnight → Expected: the groups are still filled (times are spread with margin to day
  boundaries).
- A view asks for a file that is not in the history → Expected: the same "not found" behaviour as real Dropbox, and
  the shot fails visibly rather than showing an empty view.
- The plugin starts its own Dropbox connection before the stand-in is in place → Expected: it cannot, because the copy
  holds no credentials; the run fails if a view shows no snapshots.
- The plugin's scheduler becomes due during a long run → Expected: prevented by the local state (Rule 3) for the run's
  duration.

## Success Metrics

### Key Performance Indicators

- **Adoption:** The images are retaken with the command before every release that changes a view or a settings
  section; no plugin screenshot in the docs is older than the last release that changed its screen.
- **Engagement:** The live tests run before every release with UI changes.
- **Quality:** A full run takes every shot on the first attempt; two consecutive runs produce images that differ only
  in time labels (as DS-4.4); zero leftover Obsidian processes or temp folders after runs.
- **Business Impact:** A full screenshot run takes under 5 minutes of wall time and no manual editing (versus about an
  hour by hand); issue #73 closes.

### Tracking Requirements

| Event | Properties | Purpose |
|-------|------------|---------|
| Shot finished (run report) | name, status, reason, width, height, file size, brightness | Quality of each shot; first-attempt success rate |
| Run finished (run report / summary line) | Obsidian version, taken, failed, skipped, duration | Wall-time KPI; which version the images show |
| Live check finished (live log) | check name, result, error, console lines | Live-test pass rate before releases |

All tracking stays in local files of the run output folder; nothing is sent anywhere.

---

## Constraints and Assumptions

### Constraints

- Obsidian runs only on the maintainer's Mac; the AI assistant in the container works from the files a run leaves
  behind.
- No new runtime dependency; no new dev dependency beyond what the existing test tooling already brings; no image
  library.
- The shipped plugin must not change for this feature (DS-3.9).
- README images must render in the Obsidian community plugin browser (absolute addresses, plain images).
- Constitution: local-first and no network (L1), metadata-only logs (L2), tests for file-writing code paths including a
  failure case (L1).

### Assumptions

- The maintainer has Obsidian at or above the plugin's minimum app version installed at the default location.
- The sibling plugin Manabi's pipeline works on the same Obsidian version, so its approach carries over.
- The plugin's internals that hold the Dropbox connection, settings context and local state stay reachable from the
  tooling without code changes (verified at HEAD 2ce1407; see `research.md`).
- Node 22 or newer on the Mac.

## Risks and Mitigations

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| A plugin refactor (e.g. #181) moves the internals the tooling uses | Medium | Medium | Live tests fail loudly on a missing internal; one place in the tooling knows those internals. |
| An Obsidian update changes the settings window or dialog behaviour | Medium | Medium | Optional version pin (DS-9); failure diagnosis files; Manabi hits the same changes first. |
| Wrong-theme or half-rendered frames | Medium | Medium | Brightness check with retries (DS-4.5); settle before capture. |
| The stand-in and real Dropbox drift apart in "not found" behaviour | Low | Low | Unit tests of the stand-in against the same expectations the services rely on. |
| Plugin background work (scheduler, retention) disturbs shots | Medium | Low | Local state seeded so nothing is due (DS-3.6); live check for no backup during a run. |
| Time labels make every run look changed in git | Low | High | Only images changed in content are committed (DS-4.4). |

## Open Questions

None. Decisions are in the README Decisions Log (2026-12-04).

---

## Supporting Research

### Competitive Analysis

The sibling plugin Manabi (MMoMM-org/obsidian-manabi, spec 004) takes 30 docs images this way: real Obsidian over the
Chrome DevTools Protocol, an isolated profile, a committed demo vault, a shot registry with regions and scenes, a
brightness check, a run report and failure diagnosis; its second run produced 27 of 30 byte-identical images. Other
Obsidian plugins mostly use hand-made screenshots.

### User Research

The maintainer asked for "the approach Manabi uses to create screenshots automatically" for Archivist (2026-12-04).
Issue #73 records that the README screenshots drifted from the UI. Research at HEAD 2ce1407 (`research.md`) found that
the Dropbox connection, the settings context and the local state can be supplied from outside the plugin.

### Market Data

Not applicable (maintainer tooling).
