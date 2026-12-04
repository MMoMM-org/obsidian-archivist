<p align="center">
  <img src="https://raw.githubusercontent.com/MMoMM-org/obsidian-archivist/main/assets/Obsidian-Archivist-Logo.png" alt="Obsidian Archivist" width="320">
</p>

# Archivist

Versioned vault backups to Dropbox with content-addressed storage, hierarchical retention and file-level restore.

Archivist backs up your vault in the background to your own Dropbox, on a schedule you control, and lets you go back
to any version of any note. Unchanged content is stored only once, old backups are thinned out automatically, and a
single file comes back with one click. It works on desktop and talks to no service other than Dropbox.

**Status: pre-1.0.** Backup and restore are too important to call done early. Archivist works well in daily use on a
vault with 6000+ files, but it needs broader real-world use before 1.0. Until then, keep a second, independent backup of
your vault (a periodic zip is enough), and **never trust a backup you haven't restored**: try a restore now and then.

![The Backup Browser with the snapshots grouped by day on the left, the files of the selected snapshot in the middle and a Markdown preview with restore buttons on the right](https://raw.githubusercontent.com/MMoMM-org/obsidian-archivist/main/assets/Backup%20Browser.png)

*The Backup Browser: pick a snapshot, pick a file, preview it and restore it.*

![The File Versions tab for one note, listing its versions with rename markers, a preview of the selected version and restore buttons](https://raw.githubusercontent.com/MMoMM-org/obsidian-archivist/main/assets/File%20Versions.png)

*Show history of current file: every version of the open note, across renames, with one-click restore.*

![The Schedule section of the Archivist settings with the designated-device toggle, full and incremental backup cadence and the active window](https://raw.githubusercontent.com/MMoMM-org/obsidian-archivist/main/assets/Settings%20-%20Schedule.png)

*The schedule: one designated device backs up, with weekly full and frequent incremental backups.*

## Features

- **Scheduled backups.** Incremental backups run every 15 minutes when something changed, full backups weekly; both
  are configurable, with an optional active window and a pre-flight notice before a full backup. Only one designated
  device per vault backs up. See [Getting started](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/getting-started.md).
- **Content-addressed storage.** Files are stored by their SHA-256 hash, so identical content is uploaded once across
  all snapshots. Renaming a 50 MB attachment costs no new bytes, and a full backup uploads only content that is not on
  Dropbox yet. See [Architecture overview](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/architecture-overview.md).
- **Hierarchical retention.** Every snapshot of the last 24 hours, one per day for a month, one per month for years,
  plus a never-prune window and a safety floor that always keeps the newest snapshots. Unreferenced content is removed
  by garbage collection. See [Retention guide](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/operations/retention-guide.md).
- **File-level restore.** The **Backup Browser** shows any snapshot of the vault; **Show history of current file** lists
  every version of one note, also from the file menu. **Restore to new location** never overwrites the live file.
  See [Usage](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/usage.md).
- **Standalone restore CLI.** `scripts/restore.mjs` is a zero-dependency Node script that rebuilds any snapshot from
  your local Dropbox folder, without Obsidian, the plugin or a network connection.
  See [Usage](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/usage.md#standalone-cli--scriptsrestoremjs).
- **Several vaults, several devices.** Each vault gets its own folder under `Apps/Archivist/`; a device can connect to
  an existing backup and adopt it. See [Connecting to an existing backup](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/operations/connecting-existing-backup.md).
- **Repair and diagnostics.** Commands to show backup and scheduler state, rebuild the backup index from Dropbox,
  remove unused content, and preview or run retention on demand. See [Commands reference](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/commands-reference.md)
  and [Troubleshooting](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/troubleshooting.md).

Backups are **not** a plain copy of your files on Dropbox: they are content blobs and per-snapshot manifests, so you
restore through Archivist or the CLI, not by opening the Dropbox folder.

## Coming from Aut-O-Backups

[Aut-O-Backups](https://github.com/ryanpcmcquen/obsidian-dropbox-backups) also backs up to Dropbox. The two plugins do
not share anything, so running both is safe but backs up the vault twice; Archivist shows a one-time notice when it
detects Aut-O-Backups. How the two differ and how to switch: [Migrating from Aut-O-Backups](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/migrating-from-aut-o-backups.md).

## Privacy

Archivist uploads your vault only to your own Dropbox, into `Apps/Archivist/`, the app folder Dropbox restricts it to.
No telemetry, no analytics, no other services. It connects only to these hosts:

- `api.dropboxapi.com`: sign-in token exchange and metadata.
- `content.dropboxapi.com`: uploads and downloads.
- `www.dropbox.com`: the Dropbox sign-in page, opened in your browser.

Your Dropbox tokens are kept in Obsidian's encrypted secret store, not in `data.json`, and are not synced. Details on
Dropbox scopes, token storage per OS and the files Archivist keeps on your device in [PRIVACY.md](PRIVACY.md); security
reporting in [SECURITY.md](SECURITY.md).

## Installation

Archivist requires Obsidian 1.14.4 or later (desktop only) and a Dropbox account. In Obsidian, open **Settings →
Community plugins → Browse**, search for **Archivist**, install and enable it, then follow
[Getting started](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/getting-started.md). Manual install,
BRAT and updates: [Installation](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/installation.md).

## Documentation

All pages are listed in the [documentation index](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/README.md).

- [Installation](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/installation.md): install Archivist, verify it and keep it updated.
- [Getting started](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/getting-started.md): from installing to the first backup and a test restore.
- [Usage](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/usage.md): restore a file, browse snapshots, and the standalone restore CLI.
- [Settings](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/configuration.md): every setting, section by section.
- [Commands reference](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/commands-reference.md): every command Archivist adds to the command palette.
- [Retention guide](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/operations/retention-guide.md): how the retention tiers work and how to tune them.
- [Architecture overview](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/architecture-overview.md): how backups are stored on Dropbox and why.
- [Migrating from Aut-O-Backups](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/migrating-from-aut-o-backups.md): differences and how to switch.
- [Troubleshooting](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/troubleshooting.md): common problems by symptom, and what to include in a bug report.

Changes per version are in [CHANGELOG.md](CHANGELOG.md). Building Archivist from source and the test setup:
[Development](https://github.com/MMoMM-org/obsidian-archivist/blob/main/docs/development.md).

## License

MIT - see [LICENSE](LICENSE)
