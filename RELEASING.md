# Releasing the Imajin plugin
Tag is truth, following `ima-jin/imajin-ai`'s `release.yml` / `tag-release.yml`
pattern (#2285), scaled down to one package. No npm/ClawHub publishing, deploy
dispatch, automatic release on ordinary merges, or historical tag backfill.

## Cut a release
One-time repository configuration: install the scoped release GitHub App with
Contents and Pull requests write permissions; set Actions variables
`RELEASE_APP_ID`, `RELEASE_APP_SLUG` (the App slug, without `[bot]`) and secret
`RELEASE_APP_PRIVATE_KEY`. The App must not bypass branch protection.
App-authored branches/PRs trigger normal CI (unlike `GITHUB_TOKEN` PR creation).

1. In Actions, run **Release** against **main**, selecting `patch` or `minor`.
   Other dispatch refs are skipped. The first release should select `minor`:
   **v0.2.0** marks the first identifiable release after the untagged 0.1.0 alpha.
   This infrastructure PR deliberately leaves version fields unchanged.
2. The workflow guards against an existing tag, bumps `package.json`, the npm
   lockfile, and `openclaw.plugin.json` only if it carries a version, then opens
   `release/vX.Y.Z`. Never edit version fields by hand; CI requires the configured
   release App, exact branch/commit naming and synchronized manifests.
3. Review the normal bump PR and merge with its `release: vX.Y.Z` commit intact
   (merge commit or squash retaining that title). Never bypass required CI/review.
4. **Tag Release** finds the release commit on the merged branch, checks the
   merged manifests, tags the resulting main commit and creates a GitHub release
   with generated notes. A tag at another SHA fails; the same SHA is idempotent.
   Ordinary main merges do nothing. No history is backfilled.

## Move a box to a release
In the plugin checkout (preserve operator configuration outside this checkout):

```sh
git fetch origin --tags
git checkout --detach v0.2.0
npm ci --omit=peer --ignore-scripts
npm run build
openclaw plugins reloadAndResume
openclaw imajin verify --agent main --expect v0.2.0 --json
```

The deployment order is **checkout tag → `npm run build` → `plugins reloadAndResume`**.
Use the host's authenticated operator CLI context. Check 2 must report PASS,
`loadedVersion: "0.2.0"` and the tagged commit in `loadedCommit`; the full verify
command also runs the other post-deploy checks (including a model turn/wake).
A 7–40 character SHA still works with `--expect`. Human output prints version/SHA.
The startup log and `imajin_status.plugin` report the build-time version, short
`sha`, full `commit`, `git describe --tags` result and clean flag. No Git/archive
builds keep the package version and report null git fields. Rebuilding or moving
the checkout does not change already-loaded version metadata: reload is required.
