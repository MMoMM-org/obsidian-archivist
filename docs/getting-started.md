# Getting started

This page is for first-time users: from an installed Archivist to the first backup and a test restore. To install the
plugin first, see [Installation](installation.md).

## 1. Choose the device that backs up

Open **Settings → Archivist → Schedule** and turn on **This device backs up the vault**. Only one device per vault
should back up. Archivist guards against several devices backing up the same vault, but one designated device is the
simplest setup.

![The Schedule section of the Archivist settings with the designated-device toggle, full and incremental cadence and the active window](../assets/Settings%20-%20Schedule.png)

## 2. Name the vault folder

Open **Settings → Archivist → Advanced** and set **Vault folder name**: the folder under `Apps/Archivist/` in your
Dropbox where this vault's backups live, so several vaults can back up into separate folders. The default is derived
from the vault name.

If you change it after Archivist has loaded, disable and re-enable Archivist (or restart Obsidian) so it uses the new
folder. To point a vault at a folder that already holds backups, see
[Connecting to an existing backup](operations/connecting-existing-backup.md).

## 3. Connect Dropbox

Open **Settings → Archivist → Dropbox** and click **Connect Dropbox**. Your browser opens; sign in, allow access, and
you are returned to Obsidian. The settings then show the connected account.

![The Dropbox section of the Archivist settings with the connect button, account info and vault folder](../assets/Settings%20-%20Dropbox.png)

Dropbox warns that the app is **not yet verified by Dropbox**. This is expected: Dropbox marks every new third-party app
this way until it has enough users. Archivist is open source and requests only the four scopes listed in
[PRIVACY.md](../PRIVACY.md#dropbox-permissions-requested), all limited to its app folder.

![Dropbox's warning that the app is not yet verified, shown during sign-in](../assets/setup/dropbox-unverified-app-warning.png)

## 4. The first backup

The first **full backup** starts after a 10-minute startup grace period and a 2-minute quiet period after your last
edit. After that, **incremental backups** run every 15 minutes when something changed, and **full backups** run
weekly. Every setting is described in [Settings](configuration.md).

## 5. Try a restore

Open a note, run **Show history of current file** from the command palette, pick a version and choose **Restore to new
location**. The copy gets a timestamp suffix and the live note is not touched, so you can compare both. Restoring
whole folders and snapshots is described in [Usage](usage.md).

Back to the [documentation index](README.md).
