# Troubleshooting

> Top-level troubleshooting index. Specific failure modes have their
> own deep guides linked below; this page is the entry point so you
> can find the right one quickly.

## Common issues

The most-covered failure modes today:

- **Dropbox-side corruption** — broken backup chain, vault id mismatch,
  stale orphan content, GC lock cleanup. See
  [Dropbox-side corruption](troubleshooting/dropbox-corruption.md) for
  the repair commands and the bug-report capture flow.

### Plugin doesn't appear in Settings after install

- **Check the Obsidian version.** Archivist needs Obsidian **1.14.4
  or newer** (`manifest.json` `minAppVersion`). On older Obsidian,
  Community Plugins offers only the last 0.11.x release, and that
  install receives no further updates. If Archivist does appear but
  stays on 0.11.x, this is the reason: update Obsidian to get 0.12.0
  and later.
- **Check the platform.** Archivist is desktop-only
  (`isDesktopOnly: true`). On iOS or Android, it will not appear in the
  community-plugins list.
- **Cycle the plugin.** **Settings → Community plugins →
  Installed plugins → Archivist** toggle off, then back on. Manual
  installs in particular need this after the files change.
- **Check the developer console.** **Cmd/Ctrl + Shift + I → Console**.
  An error mentioning `archivist` typically points at a malformed
  manifest or a missing build artifact in
  `.obsidian/plugins/archivist/`.

### Backup commands missing from the command palette

The most common cause is that Archivist isn't enabled. Check
**Settings → Community plugins → Installed plugins → Archivist** —
the toggle on the right must be on. If it is on and commands are
still missing, restart Obsidian (or disable + re-enable the plugin)
so commands re-register.

### Dropbox authorization lost (AUTH_LOST banner)

The persistent banner *"Archivist lost access to your Dropbox account.
Open settings to reconnect"* means Dropbox rejected the stored token.
Common causes: the user removed the app from
[Dropbox → Settings → Connected apps](https://www.dropbox.com/account/connected_apps),
changed their Dropbox password, or the token aged out without a
refresh.

Fix: **Settings → Archivist → Dropbox account → Connect Dropbox** and
complete the OAuth flow. Backups resume automatically on the next
scheduler tick. The banner disappears as soon as the first
post-reconnect backup commits successfully.

### "Archivist backups are using N% of the configured storage cap"

Archivist defaults to a 200 GB hard limit on Dropbox usage, with a
warning at 80 % of it. When the measured size of this vault's backup
folder reaches the warn percentage, the Retention section in settings
shows this warning. The limit is informational: backups keep running
even past the cap, and existing snapshots are **not** auto-deleted —
the cap is a signal, neither a brake nor a pruner.

Fix: either **raise the cap** under **Settings → Archivist → Retention
→ Hard storage limit (GB)**, or **shrink retention windows** (lower
`daily_days` / `monthly_years`) so the next retention pass frees up
space. The *Preview retention (dry run)* command lets you check the
effect of new tier values before applying them. See
[docs/operations/retention-guide.md](operations/retention-guide.md).

### "Two devices are designated as the backup owner"

You have two installs of Archivist both flagged as the designated
backup device for the same vault. Both can *read* from the shared
Dropbox folder safely, but only one should *write* — otherwise the
manifests interleave and the chain gets confused.

Fix: pick one device in **Settings → Archivist → Schedule → This
device backs up the vault** and toggle the other off. Archivist will
not lose data while this is unresolved — the warning is preventive.

### A settings field "won't save" / silently reverts

Most fields in the Advanced section validate on input. If a value
fails validation, the change handler aborts and the field reverts to
the previous valid value — without a UI hint in older versions.

- **Vault folder name (`vault_prefix`)** is strictly lowercase
  alphanumerics, hyphens, and underscores. `Test-Vault` is rejected;
  `test-vault` is accepted. The validation error now surfaces as an
  inline red message under the field — if you don't see one and the
  value keeps reverting, you're on an older build; update.
- **Exclusion globs** must each be valid glob patterns. Check the help
  text below the field for the supported syntax.
- **Concurrent uploads** is bounded to `1`–`8`; values outside the
  range revert.
- **Upload chunk size (MB)** is bounded to `4`–`64`.

### Backup Browser or a restore takes a long time

The Backup Browser and File versions read the snapshot list and the
backup chain from Dropbox. On a large vault with many incremental
backups since the last full backup this can take a while. The loading
message says what is being loaded and adds *"Still working — large
vaults take longer"* after a few seconds. A restore shows
*"Restoring …"* until the result notice replaces it.

If the snapshot list cannot be loaded (Dropbox not connected, snapshot
index missing or damaged), the snapshots column shows the error and a
**Retry** button. With diagnostic logging on, **Archivist: Show
diagnostics** shows the chain
length since the last full backup, which is the main cause of slow
loads. The chain length is capped by **Settings → Archivist → Backup
schedule → Full backup after incremental backups** (default 150); lower
it if loads and restores stay slow. See
[Settings reference → Backup schedule](settings-reference.md#backup-schedule).

File versions (*Restore…*) and **Show history of current file** read
one manifest per snapshot. Archivist keeps a copy of each manifest on
the device, the local manifest cache (see
[PRIVACY.md → Local data](../PRIVACY.md#local-data)), so after the first
load they read it from the device instead of Dropbox, also after a
restart. File versions lists versions as they are found and shows
*"Checked N of M snapshots…"*. If some snapshots cannot be read, it
keeps the versions it found and shows *"N snapshots could not be
read."* Show history shows *"Collecting versions…"* when collecting
takes longer than half a second, and stops after 60 seconds without
opening the list.

If history stays slow, or a version list looks wrong, open
**Settings → Archivist → Advanced** and click **Clear local manifest
cache**. This deletes the copies on this device only; your backups in
Dropbox are not affected, and the copies are downloaded again on the
next load. With diagnostic logging on, **Show diagnostics** shows the
cache: `manifest cache on device` (number of saved copies and their
size), `manifest cache in memory` and `manifest requests this session`
(how many manifests came from memory, from the device and from
Dropbox, and how many local copies were rejected).

### Archivist settings don't appear in Obsidian's settings search

Obsidian's settings search finds Archivist's settings only with
Archivist **0.12.0 or later**, which needs Obsidian **1.14.4 or newer**.
If a search for an Archivist setting (for example *retention* or
*Dropbox*) returns nothing:

- **Check that Archivist is enabled** under **Settings → Community
  plugins**. A disabled plugin has no settings to find.
- **Check the Archivist version** in the same list. Version 0.11.x
  doesn't support settings search. If an update is offered, install it.
- **No update offered?** Your Obsidian is most likely older than 1.14.4,
  so Community Plugins only offers the last 0.11.x release. Update
  Obsidian to 1.14.4 or newer, then check for plugin updates again.

On 0.11.x the settings still work as before under
**Settings → Archivist**; only the search doesn't find them.

## Debug information

Archivist logs to Obsidian's developer console. To open it:

- **macOS**: **Cmd + Option + I** (or **View → Toggle Developer Tools**).
- **Windows / Linux**: **Ctrl + Shift + I**.

Filter the console for `[archivist]` to drop unrelated Obsidian noise.
Default-mode logs are minimal and contain no path data: a failed
operation logs only the error's name and code (for example
`{ name: 'Error', code: 'ENOENT' }`), never its message, because error
messages often quote file paths. For a fuller trace, toggle
**Settings → Archivist → Advanced → Diagnostic logging** on before
reproducing the issue, then turn it back off afterward — the toggle
exposes per-file paths, full error messages and FSM/cache transitions,
which is exactly the kind of detail a maintainer needs to follow what
happened.

With diagnostic logging on, the command palette also offers
**Archivist: Show diagnostics** — a one-page summary of backup, chain
and scheduler state (last full backup, chain depth, next scheduled
full, last error code, cache statistics). **Copy report** puts it on the
clipboard; it holds metadata only, no file contents or paths.

Useful log prefixes:

- `backup_` — backup lifecycle (start, files written, done).
- `fsm_transition` — scheduler state changes (only visible with
  diagnostic logging on).
- `manifest_cache_*` — the local manifest cache (diagnostic logging
  only; ids and error codes, never paths):
  - `manifest_cache_invalidated` — the cached snapshot list was dropped
    (after a retention prune, a repair, a failed backup, a rebuilt
    snapshot list or a vault id change).
  - `manifest_cache_committed` (`id`) — a snapshot this device backed up
    was added to the cache.
  - `manifest_cache_rejected` (`id`, `reason`: `corrupt` or `mismatch`)
    — a local copy was damaged or did not match the snapshot list; it is
    deleted and downloaded again.
  - `manifest_cache_evicted` (`count`, `reason`) — local copies of
    snapshots no longer in the snapshot list were deleted.
  - `manifest_cache_identity_reset` — the folder belonged to another
    vault prefix or vault id and was cleared.
  - `manifest_cache_cleared` (`failed`, `code` if the clear itself
    failed) — the cache was cleared (disconnect, account switch or the
    **Clear local manifest cache** button).
  - `manifest_cache_disabled` (`code`) — the folder could not be
    checked or prepared; for the rest of the session manifests are read
    from Dropbox only.
  - `manifest_cache_write_failed` / `manifest_cache_remove_failed`
    (`id`, `code`), `manifest_cache_reconcile_failed` (`code`),
    `manifest_cache_commit_failed` (`code`) and
    `manifest_cache_account_switch_clear_failed` (`code`) — a cache file
    operation failed. Archivist falls back to Dropbox; backups are not
    affected.
- `manifest_cache_invalidate_failed` (`code`) — dropping the cached
  snapshot list after a retention prune failed (warning, always logged).
- `gc_sweep_trigger_failed` (`code`) — starting the blob clean-up after
  a retention prune failed; it runs again after the next prune
  (warning, always logged).
- Timing lines for slow loads and restores (diagnostic logging only):
  `snapshot_index_loaded` (`snapshot_count`, `blob_hash_count`, `bytes`
  — the size of `snapshot_index.json`, `download_ms` — transfer only,
  `parse_ms` — parse and validation; without `bytes` the parse time is
  included in `download_ms`),
  `browser_snapshots_rendered` (`rows`, `ms`, `trigger`: `initial` or
  `refresh`) — time from requesting the snapshot list to the rendered
  Backup Browser snapshot column,
  `manifest_loaded` (`source`: `memory`, `disk` or `dropbox`; snapshot
  type, file count and load time),
  `materialize_done` (how many snapshots a restore had to replay),
  `restore_blob_fetched`, `history_loaded` (File versions and Show
  history: snapshot count, versions found, manifests from memory, disk
  and Dropbox, failed count, time to the first version, longest parse
  and longest task, total time) and `backup_run_started` /
  `backup_run_done` (backup kind, reason and duration; for a backup
  that started as incremental but ran as a full backup, the kind is
  `full`).
- Backup chain lines (diagnostic logging only unless noted). A chain is
  one full backup plus the incremental backups after it; see
  [Settings reference → Backup schedule](settings-reference.md#backup-schedule).
  - `chain_check_done` (`start_id`, `status`, `length`, `list_calls`,
    `manifest_downloads`, `ms`) — the chain check before the first
    backup of a session. `status` is `intact`, `damaged` or `too_long`
    (10 000 or more incremental backups; handled as a long chain, not
    as damage).
    `length` is the number of incremental backups since the full
    backup. Expect `list_calls` 1 and `manifest_downloads` 0; a stale
    snapshot index makes the check download the manifests it does not
    know yet.
    Replaces `chain_walk_done` from earlier versions, and
    `dropbox_chain_walk_depth_high` no longer exists.
  - `chain_limit_reached` (`chain_length`, `limit`) — the chain reached
    **Full backup after incremental backups**; this backup runs as a
    full backup instead of an incremental.
  - `dropbox_chain_broken_falling_back_to_full` (`missing_id`,
    `referrer_id`, `walked_depth`, `reason`, `local_last_full`,
    `local_last_inc`; warning, always logged) — the chain check found
    real damage and a recovery full backup starts. `reason` is
    `missing_manifest`, `cycle` (a parent link loops back) or
    `invalid_schema` (an incremental without a parent). This is the
    only case that shows the *Backup chain incomplete* banner.
- Full backup lines (diagnostic logging only unless noted). Every full
  backup carries a `reason`: `scheduled`, `catchup` (a missed scheduled
  full, or no backup yet), `manual` (the *Force full backup now*
  command), `chain_limit` or `chain_repair`. *Start now* in the
  pre-flight notice runs the scheduled full backup early, so its reason
  is `scheduled`.
  - `full_decision` (`decision`: `full_due` or `full_not_due`,
    `reason`, `last_full_at`, `next_scheduled_at`; times in epoch
    milliseconds) — the scheduler's view of whether a full backup is
    due. Written only when the decision, reason or last full backup
    changes, not on every tick. For `full_not_due` the reason is
    `no_last_full`, `not_yet_due`, `skipped_cycle`,
    `served_by_preflight_start` or `overdue`. A chain-limit full backup
    does not appear here; look for `chain_limit_reached`.
  - `full_started` (`reason`, `chain_length`) — a full backup began.
    `chain_length` is `null` before the first chain check of the
    session.
  - `full_phase` (`phase`: `reading`, `uploading` or `committing`,
    `total`, `ms`) — the full backup entered a phase; `ms` counts from
    `full_started`. The last phase before a stall or failure shows
    where the time went. For `uploading`, `total` is the number of
    blobs this backup uploads, not the number of blobs in the snapshot.
  - `full_committed` (`snapshot_id`, `file_count`, `blob_count`,
    `reused_count`, `ms`) — the full backup was committed. `blob_count`
    is the number of blobs this backup uploaded, `reused_count` the
    number it found on Dropbox and did not upload again; the snapshot
    holds `blob_count` + `reused_count` blobs. In earlier versions a
    full backup uploaded every blob, so `blob_count` was the total of
    the snapshot — compare old and new log lines with that in mind.
    Blobs uploaded again by the check before the commit
    (`blob_recheck_done`, `missing`) are not counted in `blob_count`.
  - `full_failed` (`reason`, `code`, `ms`) — the full backup failed;
    `backup_failed` follows.
  - `vault_meta_claim_failed` (`code`; warning, always logged) — the
    first full backup on a new Dropbox folder committed, but recording
    this vault as the folder's owner failed. The backup itself is fine;
    the next backup retries the claim.
- Content reuse lines (diagnostic logging only unless noted). A backup
  uploads only content that is not on Dropbox yet; see
  [Architecture overview → Snapshots: full and incremental](architecture-overview.md#snapshots-full-and-incremental).
  - `blob_inventory_built` (`referenced`, `stored`, `reusable`,
    `list_requests`, `ms`) — Archivist worked out which content is
    already on Dropbox. `referenced` is the number of blobs the
    snapshot list refers to, `stored` the number of blobs in
    `content/`, `reusable` the number that are both. `list_requests` is
    the number of Dropbox list requests for `content/`. Written at
    every full backup, and at the first incremental backup after start
    or after a retention or clean-up run.
  - `blob_inventory_unavailable` (`code`; info, always logged) — the
    snapshot list or the `content/` listing could not be read, so this
    backup uploads all of its content without reuse. The backup itself
    is not affected, it only takes longer. `INDEX_MISSING` is expected
    once on a new Dropbox folder. If the line repeats on every full
    backup, run **Archivist: Repair backup index (rebuild from Dropbox
    manifests)**.
  - `backup_blobs_planned` (`kind`: `full` or `inc`, `planned`,
    `reused`, `upload`) — what a backup does with its content:
    `planned` is the number of blobs it needs, `reused` the number
    already on Dropbox, `upload` the number it uploads
    (`planned` = `reused` + `upload`). A full backup of an unchanged
    vault shows `upload` 0.
  - `blob_recheck_done` (`checked`, `missing`, `foreign_gc_lock`,
    `list_requests`, `ms`) — the check right before a backup is
    committed: every blob the snapshot refers to must still be in
    `content/`. `checked` is the number of blobs checked, `missing` the
    number that were gone and are uploaded again (expect 0).
    `foreign_gc_lock` is `true` when another device is cleaning up
    `content/`; the backup then stops before the commit, `missing` and
    `list_requests` are 0 and `backup_deferred` follows. A short
    incremental backup that reused nothing skips the check and writes
    no line.
  - `backup_deferred` (`code`, `kind`, `reason`; info, always logged)
    — a backup stopped before its commit because another device was
    cleaning up `content/` (`code` is `GC_IN_PROGRESS`). Nothing was
    committed and nothing is lost: Archivist retries at the next due
    backup. No notice and no banner are shown; the status bar shows
    the warning icon until the next attempt. `kind` and `reason` are
    as in `backup_failed`.
- Job queue lines. On one device, backups, retention, the blob
  clean-up and the index repair run one at a time; whatever starts
  while another is running waits for it.
  - `job_waited` (`job`, `behind`, `ms`) — a job waited `ms`
    milliseconds for the job before it. `job` and `behind` are
    `backup`, `retention`, `retention_manual`, `gc`, `gc_manual` or
    `repair` (`gc` is the blob clean-up; `_manual` marks a run started
    from the command palette). Diagnostic logging only for waits under
    10 minutes; always logged (info) from 10 minutes. A long wait
    behind `gc` or `retention` means a clean-up is slow, not that the
    backup failed.
  - `gc_aborted` (`deleted_count`) and `retention_aborted`
    (`pruned_count`) (info, always logged) — Obsidian closed or the
    plugin was disabled while a clean-up was running; it stopped before
    its next delete. The counts are what it had deleted so far. The
    next run does the rest. `maintenance_retention_aborted` (no fields,
    diagnostic logging only) follows `retention_aborted` for the
    scheduled retention run.
  - `backup_dropped_queue_closed` (`code`),
    `gc_sweep_dropped_queue_closed` (`code`),
    `job_dropped_queue_closed` (`job`) and
    `maintenance_retention_dropped` (`code`) (diagnostic logging only)
    — a job that was still waiting when the plugin was unloaded did
    not start: a backup, the clean-up after retention, a command from
    the palette (`job` as in `job_waited`) or the scheduled retention.
    `code` is `JOB_QUEUE_CLOSED`. Not an error; scheduled work is due
    again at the next start.
- `backup_failed` (`code`, `kind`, `reason`, `ms`, `permanent`; error,
  always logged) — a backup run failed. `kind` is the kind the run had
  settled on when it failed (`full` or `inc`; a run that fails before
  Archivist decides keeps the scheduler's planned kind), `reason` the
  full backup reason or `null`, `permanent` is `true` for errors that block backups until you
  act (for example a vault id mismatch). Holds codes only — no error
  message, since messages can quote vault paths. With diagnostic
  logging on, `backup_failed_detail` (`code`, `message`, `stack`)
  follows with the raw error; redact paths before sharing it. The same
  detail is in the error details window opened from the status bar.
- `full_schedule_check` — at startup: when the last full backup ran,
  when the next one is due, and whether one is overdue (diagnostic
  logging only).
- `show_history_command` / `show_history_command_failed` (`code`,
  `ms`) — the *Show history of current file* command started or failed
  (no path is logged).
- `snapshot_id_collision_wait` (`type`, `wait_ms`) — a backup of the
  same type already ran this minute; snapshot ids only go down to the
  minute, so the new backup waits for the next minute instead of
  overwriting the first one (always logged).
- `retention_pruned` — one line per snapshot retention deleted.
- `repair_` / `gc_` — repair commands and garbage-collection sweeps.

For deep Dropbox-side corruption scenarios, the full bug-report
capture flow is in
[troubleshooting/dropbox-corruption.md](troubleshooting/dropbox-corruption.md#what-to-capture-for-a-bug-report).

## Getting help

File issues at
[github.com/MMoMM-org/obsidian-archivist/issues](https://github.com/MMoMM-org/obsidian-archivist/issues).

To make the issue actionable, include:

1. **Plugin version** — from **Settings → Community plugins →
   Installed plugins → Archivist** (or `manifest.json` in
   `.obsidian/plugins/archivist/`).
2. **Obsidian version** — from **Settings → About**.
3. **Operating system** — macOS / Windows / Linux + version.
4. **Symptom** — one sentence describing what you observed.
5. **Steps to reproduce** — even rough ones help.
6. **Console output** — with **Diagnostic logging** enabled and the
   `[archivist]` filter applied. See **Debug information** above.

Do not paste your `data.json`: it contains your vault id and settings.
Your Dropbox tokens are not in any file in the plugin folder (they are in
Obsidian's encrypted secret store).

Security issues: do not file a public issue; see
[SECURITY.md](../SECURITY.md).

Sensitive data note: turning Diagnostic logging on emits per-file
paths. If your vault contains paths you don't want to share, redact
them before pasting the log — or describe the issue without the full
trace and let the maintainer ask for the specific lines they need.
