# Security Policy

## Reporting a Vulnerability

If you discover a security issue in Archivist, please **do not** open a public GitHub issue. Instead, email
**marcus@breiden.net** with:

- A clear description of the issue
- Steps to reproduce (or a proof-of-concept if applicable)
- The Archivist version + Obsidian version + OS

I aim to respond within 7 days. Coordinated disclosure is appreciated for issues that affect vault contents, backups on
Dropbox or credential handling.

---

## What ships to your vault

Archivist is an Obsidian plugin. Only the bundled `main.js` (built with esbuild) runs inside Obsidian. Build/test/CI
tooling **never executes in the user environment**.

### Production dependencies (bundled in `main.js`)

| Package | Purpose |
|---|---|
| `dropbox` | Official Dropbox SDK: OAuth, uploads, downloads and folder listing. |

These are the only packages whose vulnerabilities can affect users in their vaults. `npm run audit` checks them, and CI
runs the same audit on every pull request.

### Build/test/CI dependencies (never shipped)

`vitest`, `esbuild`, `typescript`, `semantic-release`, ESLint and stylelint plugins, etc. — these run only on the
maintainer's machine and in GitHub Actions. They never reach a user's Obsidian instance.

---

## Dependabot alert triage

GitHub Dependabot scans the full `package-lock.json` and may surface alerts for **transitive dependencies** that are not
part of the shipped bundle. Triage policy:

| Alert location | User-impact | Action |
|---|---|---|
| Direct production dep with exploitable surface | **HIGH** | Fix immediately, release patch |
| Direct production dep, vulnerability in unused feature | Low | Track, fix at next regular update |
| Transitive of production dep, unused feature | Low | Track, upgrade via parent dep |
| Build/test/CI tooling | None | Auto-merge Dependabot patch bumps |

---

## Supported versions

Only the latest minor version receives security patches. Archivist follows semantic versioning; the most recent release
on `main` is the only supported branch.

How Archivist handles your data and credentials: [PRIVACY.md](PRIVACY.md).
