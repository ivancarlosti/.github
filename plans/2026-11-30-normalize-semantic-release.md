# Normalize the semantic-release pipeline across the organization

Date: 2026-11-30
Status: implemented in `ivancarlosti/.github`, being rolled out to the repositories

## Context

All 29 repositories carry their own copy of `.github/workflows/semantic-release.yml`
(352 lines, mostly identical), their own `npm install -g semantic-release@21` line
and their own `.releaserc` (or none at all). The version stamping rules were
duplicated per repository *and* per execution path (automatic release, manual
`workflow_dispatch`, `build.yml`), and those copies diverged:

- `qrlight` shipped `4.0.1` while its `manifest.json`/`package.json` still said
  `1.0.0`;
- all six WordPress plugins shipped tags (e.g. `v2.2.0`, `v6.1.1`) while their
  header, `VERSION` constant and `readme.txt` still said `1.0.0`/`3.1.5`;
- `up` shipped `v10.9.0` with a `3.3.0` manifest;
- the manual release path reimplemented the stamping with `sed` blocks that no
  longer matched the files (the constant used double quotes, the workflow patched
  single quotes), so manual releases could produce a tag whose tree disagreed with
  it.

Nobody could fix the pipeline without 29 pull requests, so it was not fixed.

## Goal

One pipeline, one place to change it, and a documented invariant that is checked
instead of assumed:

> For every tag `vX.Y.Z`, the tagged commit contains `X.Y.Z` in every version
> marker it ships.

Repositories keep only a caller workflow (triggers + permissions + `uses`).

## Steps

1. Add the shared pipeline to `ivancarlosti/.github`:
   - `semantic-release/config.json` — plugin set, release rules, `assets`, and the
     `prepare` command that calls the stamping script;
   - `semantic-release/stamp-version.mjs` — the single implementation of version
     stamping (JSON manifests, lockfile, `composer.json`, `readme.txt`, PHP
     headers/constants/defines, `build/version.mjs` delegation), with `--check`,
     fail-closed discovery of unmanaged markers, and a re-read that proves the
     tree converged;
   - `.github/workflows/release.yml` — reusable workflow (`workflow_call`) with the
     automatic path, the manual path, the tag/release recovery, and the build and
     deploy dispatch.
2. Replace the caller workflow in every repository with the ~30 line version that
   only calls `release.yml@main`; delete `.releaserc`.
3. Delete a leftover `.releaserc`, and fail the job when one reappears (it would be
   merged on top of the shared config).
4. Fail the job when the default branch is not `main` (the only branch the shared
   config releases) instead of silently rewriting the config.
5. Audit the tree against the newest tag before publishing, and add the weekly
   `🔍 Version Audit` workflow that compares every repository with its own tag and
   opens an issue on drift.
6. Sync each repository's version markers with its newest tag and commit that as
   `chore(version): sync files with vX.Y.Z` (pipeline-only change, so it produces a
   visible patch release that proves the new pipeline).
7. Extend `build.yml` to stamp the packaged files (`L6`): reuse `stamp-version.mjs`
   instead of the per-repository `sed` copies, so the artifact inside the zip
   matches the tag it was built from.

## Risks

| Risk | Mitigation |
| --- | --- |
| A merge triggers 29 releases at once | Rollout is one pull request per repository; the pipeline change itself is a `ci` commit, so each merge publishes one patch release and proves the pipeline in that repository |
| WordPress plugins publish to production on merge | If a repository uses the pipeline for deploys, merging the migration pull request deploys; merge those in a maintenance window |
| `stamp-version.mjs` writes something unexpected | Write mode is only used in a scratch copy beforehand; the script re-reads every file and fails when the tree did not converge |
| A new manifest is silently left behind | Root level `.json` with a top level `version` or `.txt` with `Stable tag:` that the script does not manage fails the release |
| semantic-release pushes the tag but dies before publishing the Release (transient GitHub 5xx on `refs/notes/*`) | Three attempts, then a recovery that creates the missing Release for the already-pushed tag; a mismatched tag/tree pair fails the pre-release audit |
| Shared config becomes a single point of failure | The caller pins `@main`; `release.yml` fails loudly when the shared config cannot be checked out, and `--extends` keeps the shared config authoritative |
| Node is EOL in CI | The reusable workflow pins Node 26 in one place, and the toolchain is pinned to the semantic-release 25 line: 26.x ships beta builds of the default analyzer and notes generator |

## Rollout status (2026-11-30)

One pull request per repository, all opened from `chore/normalize-release-pipeline`.

- **29 of 29 merged**, including `ivancarlosti/.github` itself.
- The last six — `wordpressiccllmfiles`, `wordpressiccopenidclient`,
  `wordpressiccsupercache`, `wordpressmainwpasemanager`,
  `yourlsiccopenidclient`, `yourlsiccwebmastersettings` — were held back at first
  because merging them runs `wordpress-deploy.yml` / `yourls-deploy.yml`. Those
  workflows only package a ZIP and attach it to the GitHub Release (no FTP, SSH or
  REST call to a live site), so they were merged in one batch and each released a
  patch with its ZIP attached.

Repositories whose migration only touched `.github/**` were not released on merge
(the caller ignores that path), and where a run did happen but the commits were
`ci`/`chore` only, semantic-release correctly reported that there was no new
version — for example `safestorage`, `fireconverter`, `sync` and `.container`.

### Defects the first real runs found

1. `semantic-release@26` depends on beta builds of `@semantic-release/core` and no
   longer resolves the default analyzer/generator from a global install. The
   toolchain is pinned to `25.x` and both plugins are installed explicitly (#5).
2. semantic-release resolves plugins with `resolve-from(process.cwd())`, so the
   checkout is the only place it looks. The job links the installed packages into
   `<checkout>/node_modules` and runs the preflight from `process.cwd()`, instead
   of trusting a global install (#6).
3. A rejected tag push looked like a successful release. `domainsolutions` v8.2.6:
   `git push --tags` was answered with `remote unpack failed: index-pack failed`
   for the tag while the release commit landed on `main`; attempt 2 then read the
   local tag as the last release, printed `There are no relevant changes, so no
   new version is released` and exited 0. The "read the released version" step used
   `git describe` (local tags) and dispatched `build.yml` for a tag that only the
   runner had — `A branch or tag with the name 'v8.2.6' could not be found`. The
   pipeline now deletes local-only tags before a retry, pushes any tag on `HEAD`
   that the remote lacks (and fails if it cannot), reads the released version from
   `git ls-remote` via `semantic-release/newest-tag.sh`, and `build.yml` fetches the
   tag with retries instead of checking it out blindly (1.1.8).

### Proof

- `.github` 1.1.0: tag, GitHub Release, release commit stamping `manifest.json`
  and `CHANGELOG.md`, and a single `build.yml` dispatch.
- `zendeskaarhus` 1.5.5 ran the build hook (`build/version.mjs verify-release`)
  during the pre-release audit.
- Every merged repository published exactly one patch or minor release, with no
  duplicate dispatches and no open issues from the pipeline.

### Follow-ups the validation surfaced

- The version audit ran with the workflow token, which only reaches `.github`:
  private repositories were skipped without a word and issues could not be opened
  in any other repository. It now prefers a `VERSION_AUDIT_TOKEN` secret, warns
  when the secret is absent, keeps the findings in the run log as `error`
  annotations instead of dying on the first repository, and re-checks the markers
  once so a tag that lands a second after its release commit is not reported as
  drift. A manual run now reports the six un-migrated deploy repositories and
  nothing else.
- Four repositories (`.cf-parking-domain`, `dmarclyzer`, `moocker`, `qrlight`)
  were missing part of the required `.dockerignore` policy (`docs`, `plans`,
  `docker`, `.github`); follow-up pull requests normalized them.
- `grcnow` carried an open high severity Dependabot alert (`effect` 3.21.0,
  GHSA-7589-6fvf-x4pw); it is pinned through `pnpm.overrides` to 3.22.5 and the
  alert closed.
- The release commit committed only the paths in the `assets` globs, and `*.php`
  is root level: `wordpressiccsupercache` v3.4.3 shipped a tree whose
  `includes/dropins/object-cache.php` still said 3.4.2, which failed the packaged
  tree check. `**/*.php` is now in the shared `assets` list (1.1.6) and the
  repository was re-synced with a `chore(version)` commit. This is the first
  defect the version audit caught on its own, and it is why the check compares
  the tagged tree instead of trusting the tag.
- Final audit run with `VERSION_AUDIT_TOKEN` in place: **29/29 repositories in
  sync, 0 warnings, 0 errors**, the three issues opened on the transitional
  merges closed themselves, and the private repositories are covered.
- `domainsolutions` was left half published by defect 3: `main` carries
  `chore(release): bump version to 8.2.6 [skip ci]` with no tag and no Release.
  The tag was created with the shared workflow in manual mode
  (`🚀 Semantic Release` with `version=8.2.6`), which stamps, tags, publishes and
  dispatches the build for an already stamped tree.
- `wordpressiccsupercache` v3.4.3 still cannot be rebuilt by the weekly schedule:
  the tag predates the `**/*.php` fix, so its tree ships
  `includes/dropins/object-cache.php` at 3.4.2 and the packaged tree check fails on
  the tag, correctly. Moving the tag would rewrite a published artifact; the fix is
  a new release (3.4.4) from `main`, which is already in sync.
