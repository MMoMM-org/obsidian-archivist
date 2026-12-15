# Settings reference

> Hand-authored companion to [Configuration](configuration.md). Configuration
> is the field-level table (name, type, default, description); this page is
> the *why and when to change* — grouped per section as the settings tab
> presents them.

For the canonical list of fields, defaults, and one-line descriptions, see
[Configuration](configuration.md). This page assumes you already know
*what* a setting is and need to decide *whether to change it*.

## Backup schedule

Controls when backups run. Defaults are tuned for "a vault that gets edited
during typical working hours and should have a daily full + frequent
incrementals overnight".

- The **Designated device toggle** is the on/off switch for backups on
  *this* device. Exactly one device per vault should be designated; multiple
  devices designated for the same vault folder is a misconfiguration that
  the plugin detects and warns about, but doesn't prevent.
- **Full backup cadence + day + time** schedule the next full backup. A
  weekly full + 15-minute incrementals is a reasonable starting point.
  The schedule alone does not bound the chain: a busy week at 15-minute
  incrementals can produce several hundred incremental backups before
  the next scheduled full. **Full backup after incremental backups**
  (below) is what keeps the chain short.
- **Incremental backup interval** is how often the scheduler considers
  running an incremental. Real backups only happen if the change detector
  has observed at least one vault edit since the last commit — quiet
  intervals are skipped without touching Dropbox.
- **Full backup after incremental backups** (default 150, range 50–500,
  whole numbers only) caps the length of a backup chain. A chain is one
  full backup plus the incremental backups that follow it. Once the
  current chain holds this many incremental backups, the next backup
  that would have been incremental runs as a full backup instead and
  starts a new chain. Scheduled full backups still run as before; a
  full backup for either reason resets the count.

  The trade-off is restore speed against the cost of full backups. To
  restore a version, Archivist reads every manifest from that version
  back to its full backup — at most limit + 1 manifests. A lower value
  keeps restores and the Backup Browser fast; a higher value means fewer
  full backups. A full backup uploads only content that is not on
  Dropbox yet: on a vault that is already backed up it reads and hashes
  every file, checks what is stored and writes a new manifest, but
  uploads little or nothing. Full backups are therefore cheap enough
  for a default of 150. Lower it if restores feel slow on a large vault
  with frequent edits; raise it if full backups still take too long,
  for example on a very large vault where reading every file is slow.

  Earlier versions used a default of 200 because a full backup then
  uploaded every file again. On update a stored value of 200 is changed
  to 150 once; any other value is kept. If you chose 200 on purpose,
  set it again.

  A change applies from the next backup on. If the current chain is
  already longer than the new value, the next backup is a full backup.
  Snapshots in chains made before the change keep their length until
  retention prunes them.
- The **Active window** (off by default) restricts both fulls and
  incrementals to a daily time range. Turn it on if you don't want backups
  running during work hours (e.g. limited bandwidth) or want to suppress
  overnight activity.
- **Startup grace** and **Quiet period after edits** are jitter buffers.
  Startup grace delays the first scheduled backup after Obsidian launches
  (default 10 minutes); the quiet period waits for the vault to settle
  after the last edit before running an incremental (default 2 minutes).
  Raise either if you see "backups firing during interactive use".

### Tuning by vault profile

Defaults work for most vaults. Reach for these only if your situation
matches one of the profiles below.

- **Small vault (under ~1 000 files).** Defaults are fine. If you almost
  never touch the vault, lower `inc_interval_minutes` is wasted effort —
  consider raising it to 30 or 60 so the scheduler doesn't wake the
  change detector as often.
- **Large vault (5 000+ files, lots of attachments).** Raise
  `chunk_size_mb` to 16 or 32 if you have generous upload bandwidth —
  fewer round-trips per large file. A full backup uploads only content
  that is not on Dropbox yet, but it still reads and hashes every file,
  so keep `full_cadence` weekly and leave `chain_limit_incs` at the
  default unless restores are slow. Watch the *Storage in use* row in
  the Retention section; tune retention windows if it climbs faster
  than expected.
- **Bandwidth-constrained (slow upload, metered connection).** Turn
  **Active window enabled** on and set the window to off-peak hours.
  Drop `upload_parallelism` to `1`. Leave `chunk_size_mb` at the
  default — smaller chunks fail faster and retry cheaper on flaky
  links.
- **High-frequency editing (you type continuously through the
  workday).** Raise `quiet_after_event_minutes` to `5`–`10` so the
  scheduler doesn't fire an incremental in the middle of an editing
  session. The default 2 minutes is tuned for "edit, pause, edit" —
  not "edit for an hour straight". You can also raise
  `inc_interval_minutes` to `30` or `60` to reduce idle-tick cost
  without losing protection (the change detector still runs and the
  next incremental will pick up everything since the last one).

## Retention

Controls how many snapshots survive retention sweeps. See
[Operations: Retention](operations/retention-guide.md) for the full tier
model.

- **Always keep most-recent snapshots** is the safety floor. Defaults to 3.
  Raise it if you set `Daily retention (days)` to a low number (1 or 2),
  or if you make small infrequent changes and want extra known-good states
  on hand. Setting it to 0 disables the floor — almost never what you
  want.
- **Recent high-frequency window** and **Never-prune window** are the two
  blanket-keep rules. Everything inside the recent hours window stays
  unconditionally; everything inside the never-prune days window stays
  unconditionally. They overlap — that's fine.
- **Daily retention (days)** and **Monthly retention (years)** are the
  thinning rules. Past the never-prune window, only the newest snapshot
  per calendar day survives, then past the daily window only the newest
  per calendar month, up to the configured year horizon.
- **Hard storage limit (GB)** and **Warn at percent of cap** are
  informational only. When the measured usage reaches the warn percentage
  of the cap, the Retention section shows a warning ("Archivist backups
  are using N% of the configured storage cap…"). Setting either value to
  0 turns the warning off. The limits never throttle or stop a backup —
  incremental and full backups run regardless of usage versus the limit.
  The warning is the operational signal; act on it by raising the cap or
  lowering retention windows.

Below the limits, two read-only rows show live values:

- **Storage in use** is the size of this vault's backup folder on
  Dropbox — only this vault's folder, not the whole Dropbox account and
  not other vaults that back up to the same account. It reads "Storage in
  use: 4.2 GB of 200 GB (2 %), measured 5 minutes ago." (without the cap
  part when the cap is 0). Archivist measures it when you open settings
  and reuses the result for 15 minutes. After a successful backup the
  value counts as out of date: if the settings tab is open it measures
  again right away, otherwise the next time you open settings. Settings
  open without waiting, and the row updates in place when the
  measurement finishes.
  If a measurement fails (offline, rate limit, Dropbox error), the last
  successful value stays, with its age. Before you connect Dropbox the
  row says "available after you connect Dropbox."; until the first
  measurement succeeds it says "not measured yet." — never 0. The
  storage warning only ever uses a measured value, so it never appears
  while usage is unknown.
- **Estimate** projects how many snapshots and how much storage your
  current retention settings will keep once they reach steady state, for
  example "Estimate: about 529 snapshots kept, about 3.1 GB. Based on
  this vault's size and its backups over the last 7 days." Its inputs are
  this vault's size from the local index on this device and its backups
  over the last 7 days (fewer while the history is shorter). It updates
  as you change any retention setting or the full-backup cadence, without
  contacting Dropbox. It is a projection, not the current keep-set: to see
  which snapshots retention would keep and prune today, run
  [*Preview retention (dry run)*](operations/retention-guide.md#preview-retention-dry-run).
  Until a day has passed since this vault's first backup, the row says
  "not enough backup history yet."

The interaction to watch out for: a "no-changes" incremental doesn't
create a new snapshot, so today's daily-tier bucket can stay empty even
after a successful backup. That's the failure mode `Always keep most-recent
snapshots` exists to backstop. See
[Operations: Retention](operations/retention-guide.md#the-no-changes-footgun)
for the full explanation.

## Notifications

Controls which toasts appear after backup events. All toggles default to
sensible values for "watch what's happening initially, quiet down later".

- **Show pre-flight notice before full backups** is the postpone/skip
  prompt that appears a few minutes before a scheduled full. Useful if
  you want a chance to defer the bandwidth hit before it starts. Off only
  if the prompt becomes a habit-broken click — but then you lose the
  postpone path.
- **Show toast after incremental backup** is off by default because
  incrementals run every 15 minutes and the toast quickly turns into
  noise. Turn it on temporarily while validating that backups are
  actually running.
- **Show toast after full backup** is on because fulls are rare (weekly
  by default) and the confirmation is reassuring.
- **Show toast on error** is on because errors should be visible.
  Turning it off means failures only surface in the developer console.

## Advanced

Power-user knobs. Default values are correct for typical use; reach for
these only when you have a specific reason.

- **Enable reconcile scan on startup** rebuilds the change queue from a
  vault-wide diff against the last manifest. It catches edits that
  happened while Obsidian was closed. Turning it off speeds up plugin
  startup at the cost of missing offline edits until the next manual
  trigger.
- **Exclusion globs** is a one-pattern-per-line list of vault paths to
  skip in backups. Use this to exclude transient or sensitive folders.
  Patterns support `*`, `**`, `?`, and `[abc]` character classes.
  Example: `.trash/**` to skip the Obsidian trash folder.
- **Dropbox vault folder** is the folder name under `Apps/Archivist/`.
  Defaults to a slug of the vault name. Change it if you back up several
  vaults from one Dropbox account and want them in distinct folders. If
  the new folder already has backups from another install, the next
  launch shows the **Adopt** dialog. See
  [docs/operations/connecting-existing-backup.md](operations/connecting-existing-backup.md).
- **Diagnostic logging** makes the plugin emit per-file paths, full
  error messages and FSM/cache transitions to the developer console. Off by default because
  the logs disclose vault contents. Turn it on temporarily when
  preparing a bug report, then turn it off again.
- **Concurrent uploads** sets how many uploads run in parallel.
  Defaults to 2. Range: 1–8. Higher values speed up backups on
  accounts with generous Dropbox API budgets but risk rate-limit
  cycles on Plus-tier accounts.
- **Upload chunk size (MB)** sets the chunk size for large file
  uploads. Defaults to 8. Range: 4–64. Smaller chunks reduce
  memory use; larger chunks reduce round-trips on big files.
- **Clear local manifest cache** deletes the manifest copies kept on
  this device for a faster *Restore…* and *Show history*. It asks for
  confirmation and removes no backups; the copies are downloaded again
  when needed.

## Dropbox account

The Dropbox section of the settings tab is connection state, not
configuration. It shows the connected account email, used storage, and
the **Connect Dropbox** / **Disconnect** button.

The setup flow (OAuth, scope rationale, vault folder name) is documented
in the **Setup** and **Dropbox scopes** sections of the
[root README](../README.md). The mechanics of pointing this device at a
folder that already has backups live in
[docs/operations/connecting-existing-backup.md](operations/connecting-existing-backup.md).

### Switching to a different Dropbox account

1. **Settings → Archivist → Dropbox account → Disconnect.** A
   confirmation modal explains that this revokes the plugin's access
   token and removes local credentials; **existing backups in Dropbox
   are NOT deleted**.
2. After disconnect, click **Connect Dropbox** again. The browser
   opens to Dropbox's authorization page — log in with the *other*
   account.
3. Once you're returned to Obsidian, the **Connected as &lt;email&gt;**
   line under the Dropbox section confirms the new account. If both
   accounts use the same email address, the line looks the same;
   Archivist still tells them apart by their Dropbox account id.

The previous account's `Apps/Archivist/<vault-prefix>/` folder stays
where it is — Archivist's disconnect does not touch remote data. If
you want to clean it up, do so manually in the Dropbox web UI.

Disconnecting, or reconnecting with a different Dropbox account, also
clears the local manifest cache; reconnecting the same account keeps it.

### Where credentials are stored

Tokens live in Obsidian's **SecretStorage** API, which is backed by
Electron's `safeStorage` (an encrypted blob in the platform keychain
on macOS / DPAPI on Windows / libsecret on Linux). They are
**per-device** and never propagated by Obsidian Sync. Earlier plugin
versions wrote `tokens.json` into the vault's `.obsidian/plugins/archivist/`
directory; Archivist performs a one-shot migration from that legacy
file into SecretStorage on first launch (the migration is logged at
INFO level).

`data.json` in the plugin's directory holds non-secret settings only —
it is safe for Obsidian Sync to replicate.

### When OAuth fails

- **"Authorization failed — the state parameter did not match"** —
  the OAuth flow timed out or the browser cancelled it. Click
  **Connect Dropbox** again and complete the flow in one browser
  session.
- **"Too many pending authorization flows"** — you started a Connect
  flow, didn't finish it, and clicked Connect again. Cancel the
  pending one (close the browser tab or dismiss the in-app notice)
  and retry.
- **AUTH_LOST banner: "Archivist lost access to your Dropbox account.
  Open settings to reconnect"** — Dropbox revoked the token, usually
  because the user removed the app from the Dropbox security page,
  changed their account password, or the token expired without a
  refresh. Click through to settings and reconnect.
- **"This app is not yet verified by Dropbox"** during the browser
  authorization — this is Dropbox's standard new-third-party-app
  warning, not an Archivist error. Click through (the warning
  disappears as the plugin accumulates Dropbox-wide usage).
