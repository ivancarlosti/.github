# Centralize `build.yml` (or harden the 26 copies)

## Context

`release.yml` is centralized: every repository keeps a ~30 line caller. `build.yml`
is not. 26 repositories carry their own full copy, none of them through a caller,
and all 26 resolve the release with

```yaml
      - name: 📥 Checkout at release tag
        uses: actions/checkout@v7
        with:
          ref: ${{ github.event.release.tag_name || inputs.version }}
```

`actions/checkout` fails hard when that ref is not served yet:

```
📦 Package & Push
A branch or tag with the name 'v8.2.6' could not be found
```

That is what happened on `domainsolutions` v8.2.6: the release job tagged a commit
and pushed `v8.2.6` in the same operation, GitHub rejected the tag, and the job
nonetheless dispatched a build for it. The release side is fixed in `1.1.8`/`1.1.9`
(the tag is verified on the remote before any dispatch, and `build.yml` of this
repository fetches it with retries). The 26 copies did not change, so a dispatch
for a ref that does not exist — or a manual dispatch with a wrong version — still
dies inside `actions/checkout` with the message above and no hint about what to do.

## Goal

Make "tag not found" impossible to hit from a release, and give the remaining cases
a message that names the fix, without forking the packaging logic 26 times again.

## Steps

Option A — harden the copies (small, repetitive):

1. In every repository with `.github/workflows/build.yml`, replace the two checkout
   steps with a single branch checkout plus the tag resolution step from
   `ivancarlosti/.github/.github/workflows/build.yml` (12 retries, explicit error).
2. One pull request per repository. Merging a `fix(ci)` commit releases a patch and
   rebuilds the image, so merge in small batches and watch the builds.
3. Verify with `actions/checkout` no longer in the tag path:
   `grep -L 'Check out the release tag' .github/workflows/build.yml` returns only
   repositories that were never migrated.

Option B — centralize (the real fix, larger):

1. Move the shared skeleton of `build.yml` (checkout, tag resolution, commit
   metadata, changelog diff, release upload, `:latest` decision) into
   `ivancarlosti/.github/.github/workflows/build.yml` as a reusable workflow with
   inputs for the packaging specifics (`dockerfile`, `image`, `zip_paths`,
   `deploy_workflow`).
2. Keep the packaging differences as declared inputs in a ~30 line caller, the way
   `release.yml` is consumed today.
3. Migrate repositories in batches of six, comparing the produced artifact and the
   release assets before and after.

## Risks

- Every merge cuts a release and rebuilds/pushes images: the blast radius is 26
  image builds. Option B has the same cost but only once.
- The copies have diverged (WordPress/Zendesk packaging, `:latest` rules), so
  Option A must be a targeted edit, never a blind copy of this repository's file.
- A tag that is genuinely missing must stay an error: the point is to name it, not
  to silently build `main` instead — that would publish an artifact for a tree
  nobody released.
