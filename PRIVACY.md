# Privacy Policy — Archivist for Obsidian

_Last updated: 2026-12-04. Corrected the Dropbox scopes to the four Archivist requests (`account_info.read` was missing) and added the "Network hosts" section. On 2026-11-29 added the "Local data" section, which lists the files Archivist keeps on your device, including the local manifest cache (`manifest-cache/`, issue #134). On 2026-05-13 the "Security of local credentials" section was rewritten for ADR-21: Archivist now uses Obsidian's encrypted secret store (Electron `safeStorage`) instead of an on-disk `tokens.json`. Earlier versions of this policy (covering Archivist 0.7.x and earlier) described the plaintext-file behavior._

## TL;DR

Archivist is an offline-first, zero-telemetry Obsidian community plugin. Your vault content is uploaded **only** to **your own** Dropbox account, into a dedicated folder Dropbox sandboxes to Archivist alone. Archivist does not send your data anywhere else, does not phone home, and does not collect usage analytics.

## What Archivist does with your data

- **Your vault content** (Markdown files, attachments, etc.) is hashed with SHA-256 and uploaded via the Dropbox API to `/Apps/Archivist/<your-vault-prefix>/` in **your** Dropbox account. Nothing leaves your device other than to reach your Dropbox.
- **Backup metadata** (file paths, sizes, modification timestamps, snapshot manifests) is stored in the same folder in JSON form.
- **Local state and copies of snapshot manifests** are kept in the plugin folder on your device. See "Local data" below.
- **Authentication tokens** (Dropbox OAuth access and refresh tokens) are stored in Obsidian's encrypted secret store (`app.secretStorage`, introduced in Obsidian 1.11.4 and backed by Electron's `safeStorage`). They are **not** written to `data.json`, **not** written to disk as plaintext, and **not** synced by Obsidian Sync. See "Security of local credentials" below for platform-specific encryption guarantees.

## What Archivist does NOT do

- **No telemetry.** No usage events, crash reports, or analytics are sent anywhere. The plugin does not call any domain other than Dropbox.
- **No third-party tracking.** No advertising IDs, cookies, or fingerprinting.
- **No sharing.** Archivist never invites anyone to anything. The Dropbox scopes requested do not include `sharing.*`.
- **No access to the rest of your Dropbox.** The Dropbox app is registered in "App folder" mode, which restricts it to `/Apps/Archivist/` regardless of what our code does. Archivist cannot read or modify any other file in your Dropbox account.

## Dropbox permissions requested

When you connect Archivist to Dropbox, the OAuth consent screen asks you to grant four scopes. The three `files.*` scopes are limited to the `/Apps/Archivist/` folder:

| Scope | Why |
|---|---|
| `files.content.write` | Upload backups; delete them during retention/garbage-collection |
| `files.content.read` | Download files when you restore |
| `files.metadata.read` | List which backups exist, and find unused content during garbage collection |
| `account_info.read` | Show the connected account's email address in Settings, so you can confirm which account is connected |

`files.metadata.write` is not requested: Archivist never moves, copies or creates folders through the API.

## Network hosts

Archivist connects to these hosts and only these.

| Host | Purpose |
|---|---|
| `api.dropboxapi.com` | OAuth token exchange and the JSON metadata API |
| `content.dropboxapi.com` | Uploads and downloads |
| `www.dropbox.com` | The OAuth sign-in page, opened in your browser |

If you see Archivist contacting any other host, that is a bug: please report it.

You can revoke access at any time via Dropbox's own app settings page (https://www.dropbox.com/account/connected_apps) or by clicking Disconnect in the plugin's Settings.

## Security of local credentials

Archivist stores your Dropbox tokens via Obsidian's `SecretStorage` API (`app.secretStorage`, since Obsidian 1.11.4), under the id `archivist-dropbox-tokens`. Obsidian delegates the actual encryption to Electron's `safeStorage`, and the at-rest guarantee varies by platform:

- **macOS**: A long-lived master key is created in your login Keychain under the entry **"Obsidian Safe Storage"** (kind: `application password`) the first time you launch Obsidian. The encrypted credential blob lives in Obsidian's app-support directory (`~/Library/Application Support/obsidian/`). Decryption requires the master key, which only the Obsidian application bundle has ACL access to; a casual read of the blob from another process or a backup yields ciphertext.
- **Windows**: The master key is encrypted via the user-scoped Windows Data Protection API (DPAPI). The blob is unreadable from a different Windows user account and from a different machine, even with administrative rights, without the original account's login credentials.
- **Linux**: Encryption depends on a working freedesktop secret service (libsecret / GNOME Keyring / KWallet). When that's available, your tokens are encrypted at rest the same way. **When it's not available, Electron's `safeStorage` falls back to basic obfuscation — NOT real encryption.** Linux users without a configured secret service should rely on full-disk encryption to compensate, or be aware that their token is recoverable from disk by anyone who can read their Obsidian app-support directory.

Two important caveats:

- **In-Obsidian process boundary**: Any other plugin running inside the same Obsidian instance can read your token by calling `app.secretStorage.getSecret('archivist-dropbox-tokens')`. Obsidian does not isolate secrets per plugin. Only install plugins from sources you trust, and review the source of plugins that handle sensitive data.
- **Upgrading from 0.7.x and earlier**: those versions stored the tokens in `tokens.json` in the plugin folder (plaintext, `chmod 0o600` on desktop). On the first start with 0.8.0 or later Archivist moves them into the secret store and deletes the file; no new sign-in is needed.
- **Sustained local attacker**: Malware running as your user can in principle extract both the master key (via the keychain API or DPAPI as your user) and the encrypted blob, then decrypt offline. If you suspect a compromise, click **Disconnect Dropbox** in Settings to revoke the refresh token server-side — that immediately renders any leaked copy useless.

## Local data

Archivist keeps the following files in its plugin folder, `<vault>/.obsidian/plugins/archivist/` (`.obsidian` is your vault's configuration folder). None of them holds note content or credentials, and Archivist does not upload them anywhere.

| File | What it contains | Synced by Obsidian Sync? | Safe to delete? |
|---|---|---|---|
| `data.json` | Settings, the vault id (`vault_id`) that ties this vault to its Dropbox folder, and UI state. | Yes, when Obsidian Sync syncs your community plugins. | No. Archivist falls back to default settings and creates a new vault id, so backups stop until you adopt the existing Dropbox folder again. |
| `data.json.bak` | Only present if `data.json` could not be read once: a copy of the unreadable settings. | No. | Yes. |
| `index.json` | The local backup index: path, content hash, size and modification time of every backed-up file, plus the ids and times of the last full and incremental backup. | No. | Yes, but the next backup on this device becomes a full backup (unchanged files are not uploaded again). |
| `pending_changes.json` | The queue of file changes, deletions and renames (paths only) recorded since the last backup. | No. | Not recommended. Pending renames are lost, and with **Enable reconcile scan on startup** (Settings → Advanced) turned off, changes made since the last backup are missed until the next full backup. |
| `device.json` | This device's id, its label and whether it is the designated backup device. | No. | Not recommended. Archivist creates a new device id, and this device stops backing up until you turn on **This device backs up the vault** (Settings → Schedule) again. |
| `manifest-cache/` | The local manifest cache: copies of snapshot manifests (`<snapshot-id>.json`, one per snapshot) and `meta.json`, which records the vault prefix and vault id the copies belong to. | No. | Yes. Missing copies are downloaded again when needed. |

Of the plugin's own data, Obsidian Sync carries only `data.json`. Archivist writes the other files directly (`adapter.write`), so Obsidian Sync does not carry them to your other devices. Your Dropbox tokens are not in this folder; see "Security of local credentials".

### The local manifest cache

The Backup Browser, the **File versions** view (*Restore…*) and **Show history of current file** read snapshot manifests. To avoid downloading the same manifests again after every restart, Archivist saves a copy of each manifest it loads, and of each snapshot this device backs up, in `manifest-cache/`. The cache is per device and is never stored in `data.json`.

What you should know about it:

- **Content.** A manifest lists the paths of the files in a snapshot, including notes you have since deleted or renamed, their content hashes, sizes and modification times, the rename history, the vault name and the id of the device that made the snapshot. It does not contain note content. The same manifests are already stored unencrypted in your Dropbox folder (spec 001, ADR-15).
- **Storage.** The copies are plain, unencrypted JSON, written with your system's default file permissions, like your notes. Anyone who can read your vault folder can read them. Backup tools that copy your vault or home folder, such as Time Machine, include them.
- **Size.** The folder grows with the number of snapshots you have opened history for and, on the backing-up device, with each new snapshot. Copies of snapshots that retention deleted are removed the next time the snapshot list is loaded.
- **Checks.** Before a local copy is used, Archivist compares it with that snapshot's entry in the snapshot list on Dropbox: id, type, parent snapshot, creation time, device id, vault prefix and the full set of file hashes. A copy that is damaged or does not match is discarded and downloaded again. The lists of deleted paths and renames in a copy are not covered by this check, so a local process that edits a copy can change which deletions and renames Archivist shows. Restores still verify the content hash of every file they download.
- **Clearing.** The cache is cleared when you:
  - click **Disconnect** in Settings → Dropbox account;
  - connect a different Dropbox account. Archivist tells accounts apart by Dropbox's account id, not the email address, because one email address can belong to several Dropbox accounts. Reconnecting the same account keeps the cache; when the account cannot be confirmed (such as the first reconnect after this change), the cache is cleared and rebuilt;
  - adopt another Dropbox folder for this vault, which changes the vault id;
  - click **Clear local manifest cache** in Settings → Advanced and confirm.

  If some files cannot be removed, Archivist shows *"Some files in the manifest-cache folder could not be removed. Delete the manifest-cache folder in the Archivist plugin folder manually."* You can delete the folder yourself at any time; Archivist rebuilds it as needed.

### Excluding local data from other sync tools

Obsidian Sync leaves the cache and the other per-device files alone. Tools that sync or back up the whole vault folder (iCloud Drive, Syncthing, the Dropbox desktop app) copy everything in it, including `manifest-cache/`, `index.json`, `pending_changes.json` and `device.json`. To keep this data on one device, exclude the plugin folder, or at least `manifest-cache/`, on each device. The steps depend on the tool and its version; check its documentation. As a general guide:

- **Syncthing:** add the path, relative to the shared folder, to its `.stignore` file, for example `.obsidian/plugins/archivist/manifest-cache`.
- **Dropbox desktop app:** mark the folder as ignored. On macOS: `xattr -w com.dropbox.ignored 1 "<vault>/.obsidian/plugins/archivist/manifest-cache"`. Dropbox documents the equivalent commands for Windows and Linux.
- **iCloud Drive:** iCloud has no exclusion list. Files and folders whose name ends in `.nosync` are not synced, but Archivist expects the folder to be called `manifest-cache`, so that does not apply here. The reliable option is to keep the vault outside iCloud Drive.

Excluding `device.json` is recommended when the vault is synced this way: otherwise every device shares one device id and one designated flag.

## Disconnect and data retention

- Clicking **Disconnect** in Archivist Settings:
  1. Calls Dropbox's `oauth2/token/revoke` endpoint to invalidate the token server-side.
  2. Clears the credentials from Obsidian's secret store by overwriting them with an empty value. (Obsidian's `SecretStorage` API has no per-secret delete operation as of version 1.11.4. The id `archivist-dropbox-tokens` therefore remains visible in **Settings → Secrets** until you remove it from there; the value is empty.)
  3. Clears the local manifest cache (`manifest-cache/`, see "Local data").
  4. Does **NOT** delete any backup data in your Dropbox — that is your data and your decision.
- If you want to delete your backup history, go to `/Apps/Archivist/` in Dropbox and delete it yourself. Archivist does not do this automatically.
- Uninstalling the plugin does not delete your Dropbox backups.

## Dependencies and supply chain

Archivist uses the official `dropbox` npm SDK. The full list of bundled dependencies is visible in the plugin's `package-lock.json` in the repository. We run `npm audit` on every release; security issues in dependencies are tracked as part of the release checklist.

## Open source

- Source code: https://github.com/MMoMM-org/obsidian-archivist
- Issue tracker: https://github.com/MMoMM-org/obsidian-archivist/issues
- License: MIT

## Contact

Privacy-relevant bug reports: open an issue at the tracker above, or email `marcus@mmomm.org`.

## Changes to this policy

Any changes to this policy will be announced in the release notes and in the project CHANGELOG.md. The Dropbox OAuth Privacy Policy URL points at this file in the `main` branch of the repository — readers can view history via GitHub's blame/history UI.
