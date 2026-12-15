# Migrating from Aut-O-Backups

This page is for users of [Aut-O-Backups](https://github.com/ryanpcmcquen/obsidian-dropbox-backups) (plugin id
`obsidian-dropbox-backups`), another community plugin that backs up to Dropbox: how it differs from Archivist and how to
switch.

The two plugins are independent: separate Dropbox apps, separate folders, no shared state. Running both is safe, but it
backs up the same vault twice and costs double the CPU and bandwidth. Archivist shows a one-time notice when it detects
Aut-O-Backups enabled.

## Differences

| | Aut-O-Backups | Archivist |
|---|---|---|
| **Storage layout** | A copy of every vault file written to Dropbox at every backup | Content-addressed blobs (SHA-256) and per-snapshot manifests |
| **Deduplication** | None: every backup uploads everything again | Identical content uploaded once across all snapshots |
| **Renames** | Treated as a new file, uploaded again | Recorded in the manifest, no new bytes |
| **Retention** | Manual: you delete old backups yourself | Hierarchical (recent, never-prune, daily, monthly, safety floor) with garbage collection |
| **Per-file restore** | Copy a file out of the latest backup folder | Backup Browser and **Show history of current file** |
| **Recovery without the plugin** | Plain copies on Dropbox: open the folder | Standalone Node CLI (`scripts/restore.mjs`) rebuilds any snapshot from a local Dropbox folder, see [Usage](usage.md) |
| **Storage growth** | Backup count × vault size | Grows with new unique content, bounded by retention |
| **Left unattended** | Fills the Dropbox account | Retention prunes old snapshots; settings warn as usage nears the storage limit |

## Switching

1. Disable Aut-O-Backups in **Settings → Community plugins**.
2. Set up Archivist: [Getting started](getting-started.md).
3. Once Archivist has backed up reliably for a while and you have tried a restore, uninstall Aut-O-Backups and delete
   its backup folder on Dropbox. Its backups are not migrated: the storage layouts are incompatible.

Whichever plugin you choose, never trust a backup you haven't restored.

Back to the [documentation index](README.md).
