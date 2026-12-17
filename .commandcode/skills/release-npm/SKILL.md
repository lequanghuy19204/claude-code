---
name: release-npm
description: Build and publish @ocean_wave/claude-code and its platform binary packages to npm end-to-end, including release checks, version reference updates, web-OTP confirmation through the user's logged-in browser via browser-skill (bsk), and registry verification. Use when the user asks to release/build and publish to npm, publish a new version, or run the npm release flow.
argument-hint: "[version] [--dry-run] [--skip-checks] [--skip-build] [--skip-wait]"
---

# Release @ocean_wave/claude-code to npm

Run the repository release script. Do not manually reimplement build/publish steps unless debugging `scripts/release-npm.mjs`.

## Preconditions

- Run from the repo root.
- Bun and npm are installed; `make` is preferred (the script falls back to core checks if `make` is missing).
- `bsk` (browser-skill) is installed and the user's logged-in Chrome is connected with the browser-skill extension. Verify with `bsk browsers --json`.
- The browser profile must already be signed in to npmjs.com as `ocean_wave`; the script confirms npm's web-auth page automatically.
- `~/.npmrc` has a valid npm token (from `npm login --auth-type=web`), or set `NPM_TOKEN`.

## Workflow

1. Determine the target version:
   - If the user named a version, use it.
   - Otherwise use the current `Makefile` `VERSION`.
2. If using a new version, update `CHANGELOG.md` first. The top entry must match the version and follow the existing format:
   - `## YYYY-MM-DD - vX.Y.Z - <title>`
   - Sections: `### 版本状态`, `### 关联提交`, `### 变更内容` (with `#### 修复` / `#### 新功能` / etc. bullets), `### 测试覆盖`; each section needs at least one top-level `- ` bullet.
   - `vX.Y.Z` entries must be strictly descending and dated newest-first.
3. Run a dry run first unless the user explicitly wants immediate publish:
   ```bash
   bun run release:npm --dry-run --version X.Y.Z
   # omit --version to use Makefile VERSION
   ```
   `--version` also updates version references in `Makefile`, `README.md`, and `docs/features/build-and-release.md`.
4. Run the full release:
   ```bash
   bun run release:npm --version X.Y.Z
   ```
   This runs `make release-check`, builds the host platform (e.g. `darwin-arm64`) plus `win32-x64`, copies the host artifact to `./built-claude`, prepares `dist/npm`, verifies the npm wrapper, publishes platform packages then the main package, and waits for npm to expose all packages as `latest`.
5. Verify at the end (the script does this unless `--skip-wait` was used):
   ```bash
   for p in @ocean_wave/claude-code @ocean_wave/claude-code-win32-x64 @ocean_wave/claude-code-darwin-arm64; do
     npm view "$p@X.Y.Z" version
   done
   npm view @ocean_wave/claude-code dist-tags --json
   ```
   Expect `latest` to equal `X.Y.Z` and `optionalDependencies` to list every published platform package at that version.

## Script options

- `--version X.Y.Z`: target version and auto-update version refs.
- `--platforms a,b`: override target platform artifacts (default: host platform + `win32-x64`).
- `--skip-checks`: skip `make release-check`.
- `--skip-build`: reuse existing `dist/release/claude-code-vX.Y.Z-*` artifacts.
- `--dry-run`: build/prepare packages without publishing.
- `--manual`: fallback that opens the auth URL for manual confirmation instead of using `bsk`.
- `--browser <id|label>` or env `BSK_BROWSER`: choose the connected browser for `bsk`.
- `--skip-wait`: do not wait for npm's async registry processing (can take 5–15 minutes).

## How npm web confirmation works

`npm publish` needs a web OTP for this account. The script:

1. Calls npm's publish API with `authType: web`; npm returns `EOTP` containing `authUrl` and `doneUrl`.
2. Uses `bsk` to open `authUrl` in the user's connected, logged-in Chrome Agent Window.
3. Finds and clicks the confirmation control (`Use security key`, `Approve`, `Authorize`, `Confirm`, etc.) from the accessibility tree.
4. Polls `doneUrl` until npm returns the one-time token, retries the publish with that OTP, and repeats per package.
5. Closes the temporary `bsk` scope/session.

## Troubleshooting

- `No browser is connected to browser-skill (bsk)` or page shows a sign-in form: open the user's Chrome with browser-skill enabled and sign in to npmjs.com once, then verify `bsk browsers --json`.
- `npm authentication failed (401)`: run `npm login --auth-type=web` once, then retry the release script.
- Registry returns `E409 ... previously staged` / `previously published` / `already published`: the script polls and treats a live version as skipped; if the version was already published under a stale registry cache, rerun or bump the version.
- `Your package is being processed and may take a few minutes`: normal npm async behavior; keep waiting (default up to 20 minutes) or use `--skip-wait` and verify later with `npm view`.
- `build-search-tools did not succeed; binaries keep built-in Glob/Grep`: non-fatal local warning when `cmake`/`musl-tools`/`pkgconf` are missing; install them if bfs/ugrep embedding is required.
- `--version` edits version refs in `Makefile`, `README.md`, and `docs/features/build-and-release.md`, but does not create a `CHANGELOG.md` entry; release-check will fail until the matching entry exists.
- Publishing is external and irreversible for a version once it is live: confirm the user asked to publish and that the version/changelog are correct before running without `--dry-run`.
