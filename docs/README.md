# Archivist documentation

This index is for everyone using or building Archivist: it lists every page of the documentation, so you can go
straight to the one you need.

## Start here

- [Installation](installation.md): install Archivist, verify it and keep it updated.
- [Getting started](getting-started.md): from installing to the first backup and a test restore.

## Guides

- [Usage](usage.md): restore a file, browse snapshots, find a file across renames, and the standalone restore CLI.
- [Retention guide](operations/retention-guide.md): how the retention tiers work and how to tune them.
- [Connecting to an existing backup](operations/connecting-existing-backup.md): point a vault or a new device at a
  Dropbox folder that already holds backups.
- [Migrating from Aut-O-Backups](migrating-from-aut-o-backups.md): how the two plugins differ and how to switch.
- [Architecture overview](architecture-overview.md): how backups are stored on Dropbox and why they are not plain files.

## Reference

- [Settings](configuration.md): every setting, section by section.
- [Settings reference](settings-reference.md): companion to Settings with details per field.
- [Commands reference](commands-reference.md): every command Archivist adds to the command palette.
- [Troubleshooting](troubleshooting.md): common problems by symptom, and what to include in a bug report.
- [Dropbox-side corruption](troubleshooting/dropbox-corruption.md): broken chains, repair commands and the GC lock.

## For developers

- [Development](development.md): building and testing Archivist, the test vault, CI and releases.
- [Future features](future-features.md): deferred enhancements with their motivating use case.

Back to the [project README](../README.md).
