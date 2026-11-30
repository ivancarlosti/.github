# Release pipeline

One pipeline for the whole organization. The logic lives in
`.github/workflows/release.yml` and `semantic-release/` of this repository; every
other repository keeps a ~30 line caller that only declares its triggers,
permissions and `uses: ivancarlosti/.github/.github/workflows/release.yml@main`.

## Why nothing is duplicated any more

Before this pipeline, each repository carried its own copy of
`.github/workflows/semantic-release.yml` (352 lines, mostly identical) and its own
`npm install -g semantic-release@21 + plugins` line. Two consequences:

- fixing the pipeline meant 29 pull requests, so in practice it was never fixed;
- the version stamping rules were copied per repository **and** per execution
  path (automatic release vs. manual `workflow_dispatch` vs. `build.yml`), which
  is exactly how the version files drifted away from the tags.

Now there is one caller file per repository, one plugin set, one stamping script
and one set of rules.

## What a release does

1. `semantic-release` reads the conventional commits since the last tag from the
   shared config (`semantic-release/config.json`) and computes the next version.
2. `@semantic-release/exec` runs `semantic-release/stamp-version.mjs <version>`,
   which updates **every** version marker in the tree (see below) and then
   re-reads the files to prove the tree now agrees with the version.
3. `@semantic-release/changelog` writes `CHANGELOG.md`.
4. `@semantic-release/git` commits the stamped files as
   `chore(release): bump version to X.Y.Z [skip ci]`.
5. semantic-release tags that commit (`git tag vX.Y.Z`) and pushes every tag with
   a single `git push --tags`; the job then verifies the tag on the **remote** and
   pushes it itself when GitHub rejected that push.
6. `@semantic-release/github` creates the GitHub Release.
7. The job dispatches `build.yml` (and `wordpress-deploy.yml` /
   `yourls-deploy.yml` when the repository has one) with that version — only after
   the tag is on the remote.

The manual path (`workflow_dispatch` with a `version` input) runs the same
stamping script, so both paths write the same files in the same way.

### Toolchain

The job installs `semantic-release@25` and its six plugins globally and then
links them into the checkout's `node_modules`, because semantic-release resolves
plugins with `resolve-from(process.cwd())` — it looks **inside the checkout**, so a
global install alone fails with `Cannot find module
'@semantic-release/commit-analyzer'`, which is how the first runs of this pipeline
failed. Linking avoids a local install, which would pull every repository's own
dependency tree into the release job.

The install step then resolves all six plugins from `process.cwd()` and fails
before the release starts if any of them is missing, so a broken toolchain costs
one clear error instead of three identical retries.

## A tag is only a release when the remote has it

semantic-release creates the tag locally and then pushes *every* tag in one
`git push --tags`. GitHub can reject that push while accepting the release commit
in the same operation, and it does not always mean the run failed: on
`domainsolutions` v8.2.6 the server answered `remote unpack failed: index-pack
failed` for the tag, the commit landed on `main`, and the retry then read the
local tag back as the last release and printed `There are no relevant changes, so
no new version is released` — a green release run, no tag, no Release, and a
`build.yml` dispatch for a ref nobody else could resolve:

```
📦 Package & Push
A branch or tag with the name 'v8.2.6' could not be found
```

Three rules keep that from happening:

- before a retry, tags that point at `HEAD` but are missing from the remote are
  deleted, so the retry republishes instead of declaring "nothing to do";
- after semantic-release, every tag on `HEAD` is checked with `git ls-remote` and
  pushed when the remote does not have it — the run fails if that push fails, so
  a half published release is visible immediately;
- the released version is read from the remote (`semantic-release/newest-tag.sh`,
  i.e. `git ls-remote --tags`), never from `git tag`/`git describe`. The Release is
  created before the dispatch and a failure there aborts the run.

The `build.yml` of this repository no longer checks out the tag with
`actions/checkout`: the tag is fetched after the branch checkout, with 12 retries
and a message that says to re-run the release instead of rebuilding a tag that does
not exist. A build of the pipeline itself can therefore never report a missing tag
as a packaging problem.

`build.yml` is the one workflow that is **not** shared: 26 repositories keep their
own copy (the packaging differences are theirs), and those copies still resolve the
release with `ref: ${{ github.event.release.tag_name || inputs.version }}`. With
the three rules above a release no longer dispatches a missing ref, so the copies
are no longer on the failing path; hardening them (or centralizing the shared
skeleton as a reusable workflow) is tracked in
`plans/2026-11-30-centralize-build-workflow.md`.

## The invariant

> For every tag `vX.Y.Z`, the commit it points at contains `X.Y.Z` in every
> version marker it ships.

That is the whole point of the stamping step. It is enforced three times:

- the script re-reads every file after writing and fails if the tree did not
  converge (`--check` semantics);
- the release job audits the tree against the newest tag **before** publishing
  and refuses to release on top of an already drifted tree;
- the weekly `🔍 Version Audit` workflow compares every repository with its own
  newest tag and opens an issue when they disagree.

## Version markers the script manages

| File | Marker |
| --- | --- |
| `manifest.json` | `"version"` (Zendesk theme) |
| `package.json` | `"version"` |
| `package-lock.json` | `"version"` and `packages[""].version` |
| `composer.json` | `"version"` (skipped when absent, which is the composer default) |
| `readme.txt` | `Stable tag:` |
| `*.php` | plugin header ` * Version:`, `const VERSION`, `define( '*_VERSION', ... )` |

PHP scanning skips anything under `vendor/`, `node_modules/` or a `tests/`
directory, and leaves template placeholders such as
`{{ICC_GG_PAGE_CACHE_VERSION}}` untouched (the plugin renders those itself).

`build/version.mjs`, used by the Zendesk theme, is delegated to when present: it
refuses versions Zendesk Guide would reject and keeps the manifest, `package.json`
and the lockfile in sync. The shared script calls it and then verifies the result.

Any other root level `.json` with a top level `"version"`, or `.txt` with a
`Stable tag:`, is treated as an **unmanaged** marker: the release fails instead of
silently leaving a file behind. Add it to `semantic-release/stamp-version.mjs`
(and to the `assets` list in `config.json`) when a new manifest appears.

## Adopting the pipeline in a repository

1. Replace `.github/workflows/semantic-release.yml` with the caller from
   `.github/workflows/semantic-release.yml` of this repository, changing only the
   `uses:` line to
   `ivancarlosti/.github/.github/workflows/release.yml@main`.
2. Delete `.releaserc` (and any `release.config.*`). The job fails on purpose when
   one is present: it would be merged on top of the shared config and silently
   resurrect private rules.
3. Run the stamping script once against the newest tag so the tree matches it,
   and commit the result as `chore(version): sync files with vX.Y.Z`.
4. The default branch must be `main`, which is the only branch the shared config
   releases. The job fails with an explicit message on any other name.

Adding a new version marker to the organization means editing
`semantic-release/stamp-version.mjs` (and the `assets` list in `config.json` when
the file must be committed) **here**, once.

The `assets` list decides what the release commit contains, and it is a glob
list, not a directory walk: `*.php` covers the files at the repository root only.
A marker under `includes/` therefore needs `**/*.php`, otherwise it is stamped on
disk, left out of the release commit and the tag ships the previous version —
exactly what the packaged tree check complains about afterwards.

## Version audit

`version-audit.yml` runs every Monday at 06:00 UTC (and on demand) and compares
every active repository with its own newest tag:

- `stamp-version.mjs --check <tag>` must agree with the tree — a hand edit to one
  marker is reported before the next release hides it. A mismatch is re-checked
  once against freshly fetched tags, so a release that landed a moment earlier is
  not mistaken for drift.
- `.github/workflows/semantic-release.yml` must still call
  `ivancarlosti/.github/.github/workflows/release.yml@main`. A repository that
  re-introduces private release logic is reported too.

Each drifting repository gets one issue titled
`chore(version): version markers drift from the last release tag`, with the
offending output and the exact command that fixes it; later runs comment on the
same issue instead of opening another one, and the issue is closed automatically
once the tree agrees again. The job exits non-zero when anything drifted, so a
red run is the signal that somebody has to look.

The audit needs to clone every repository, and the workflow token only reaches
this one. Private repositories therefore require a `VERSION_AUDIT_TOKEN` secret
(fine-grained PAT: `contents: read` + `issues: write` on all repositories); the
job warns loudly when the secret is missing and skips them. The same token is
what lets the audit open and close issues in other repositories — without it the
findings still appear in the run log as `error` annotations and the run still
fails, so nothing is hidden, but the per-repository issue trail is lost.
