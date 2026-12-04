# Development

This page is for developers: how to build and test Archivist, the test vault and the checks a change must pass.

## Build and test

```bash
git clone https://github.com/MMoMM-org/obsidian-archivist.git
cd obsidian-archivist
git config core.hooksPath .githooks
npm install
npm run dev            # Watch mode, deploys into the test vault test/Archivist
npm run build          # Type check + production build into build/
npm test               # Unit and integration tests (vitest)
npm run test:coverage  # Tests with v8 coverage
npm run lint           # eslint (obsidianmd rules) on src/ + stylelint on styles.css
npm run typecheck      # TypeScript only
npm run audit          # npm audit of the runtime dependencies
```

`npm run lint` also runs stylelint over `styles.css`, which mirrors the community-plugin bot's CSS browser-compat check.

## Test vault

Open `test/Archivist/` as a vault in Obsidian (it is git-ignored). `npm run dev` writes the build and a dev-stamped
manifest into its `.obsidian/plugins/obsidian-archivist/` folder on every rebuild, and the Hot-Reload plugin in that
vault reloads Archivist automatically. `npm run build` also copies `main.js` there when the folder exists.

## Live and soak tests

Two test suites are not part of `npm test`:

- `npx vitest run --config vitest.live.config.ts`: round trips against a real Dropbox account (CI workflow
  `live-dropbox.yml`). Needs `DROPBOX_TEST_CLIENT_ID` and `DROPBOX_TEST_REFRESH_TOKEN`;
  `scripts/mint-dropbox-token.mjs` creates the refresh token.
- `npx vitest run --config vitest.soak.config.ts`: the nightly soak suite (CI workflow `soak.yml`).

## Continuous integration and releases

CI (`.github/workflows/ci.yml`) runs lint, type check, tests, the runtime dependency audit and the build on pull
requests and `main`; `ci-macos.yml` runs the tests on macOS for `main` and for changes to the restore CLI. Releases are
made by semantic-release from Conventional Commits on `main` (`release.yml`) and attach `main.js`, `manifest.json` and
`styles.css` with build provenance attestations.

Back to the [documentation index](README.md).
