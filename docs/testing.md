# Testing the release pipeline

Everything below runs offline against a throwaway clone. Nothing here pushes to a
real repository, so it is safe to run before merging a change to the pipeline.

## 1. Syntax

```bash
node --check semantic-release/stamp-version.mjs          # ESM syntax
python3 -c "import yaml,sys; [yaml.safe_load(open(f)) for f in sys.argv[1:]]" \
  .github/workflows/release.yml \
  .github/workflows/semantic-release.yml \
  .github/workflows/version-audit.yml
```

## 2. Dry-run the stamping script against a real repository

`--check` never writes: it reports every marker that disagrees and exits non-zero.

```bash
STAMP=$PWD/semantic-release/stamp-version.mjs
cd ../qrlight                            # any repository works
node "$STAMP" --check "$(git describe --tags --abbrev=0)"; echo "exit=$?"
```

A repository that is in sync prints `exit=0`. A drifted one lists each marker:

```
❌ 2 version marker(s) disagree with 8.2.1:
   - manifest.json: "version" is "3.3.0", expected "8.2.1"
```

## 3. Stamp a scratch copy and inspect the diff

Never test the write mode on a working tree you care about:

```bash
rm -rf /tmp/stamp && cp -a ../qrlight /tmp/stamp && cd /tmp/stamp
node "$STAMP" 9.9.9
git diff --stat          # only the version lines, formatting preserved
node "$STAMP" 9.9.9      # second run: no changes, exit 0 (idempotent)
```

## 4. Full release simulation (offline)

This exercises the real plugin chain — `--extends` on the shared `config.json`,
the `STAMP_SCRIPT` prepare command, the changelog, the release commit and the tag
— against a local bare repository as the remote.

```bash
cd /tmp && rm -rf srtest srtest-remote.git
git init -q --bare -b main srtest-remote.git
mkdir srtest && cd srtest && git init -q -b main
mkdir -p .release-config/semantic-release
cp ~/Documents/Git/.github/semantic-release/{config.json,stamp-version.mjs} .release-config/semantic-release/
printf '{\n  "name": "srtest",\n  "version": "1.0.0",\n  "private": true\n}\n' > package.json
printf '{\n  "name": "srtest",\n  "version": "1.0.0"\n}\n' > manifest.json
cat > plugin.php <<'PHP'
<?php
/**
 * Plugin Name: Test
 * Version:           1.0.0
 */
const VERSION = '1.0.0';
PHP
printf '=== Test ===\nStable tag: 1.0.0\n' > readme.txt
git add -A && git -c user.email=dev@example.com -c user.name=dev commit -qm 'feat: initial'
git tag v1.0.0 && git remote add origin /tmp/srtest-remote.git
git push -q -u origin main --tags

# semantic-release 25 is the stable line (Node >= 24.10); 26.x ships beta
# analyzer/generator builds that do not resolve when installed globally
npm install --no-save --no-package-lock \
  semantic-release@^25 \
  @semantic-release/commit-analyzer@^13 @semantic-release/release-notes-generator@^14 \
  @semantic-release/exec@^7 @semantic-release/git@^11 \
  @semantic-release/github@^12 @semantic-release/changelog@^7

printf '\n// fix\n' >> plugin.php
git -c user.email=dev@example.com -c user.name=dev commit -qam 'fix: correct the bootstrap'

export STAMP_SCRIPT=$PWD/.release-config/semantic-release/stamp-version.mjs
export GIT_AUTHOR_NAME=semantic-release GIT_AUTHOR_EMAIL=bot@example.com
export GIT_COMMITTER_NAME=semantic-release GIT_COMMITTER_EMAIL=bot@example.com
export GITHUB_TOKEN=dummy GH_TOKEN=dummy

npx semantic-release --extends ./.release-config/semantic-release/config.json \
  --no-ci --branches main --repository-url file:///tmp/srtest-remote.git \
  --verify-conditions false --publish false
```

`--verify-conditions false` and `--publish false` keep the GitHub API out of the
loop; everything up to the Release is exercised. Expected result:

```
* chore(release): bump version to 1.0.1 [skip ci]
 CHANGELOG.md  | 6 ++++++
 manifest.json | 2 +-
 package.json  | 2 +-
 plugin.php    | 6 +++---
 readme.txt    | 2 +-
```

and `git --git-dir=/tmp/srtest-remote.git tag` listing `v1.0.0 v1.0.1`. The 1.0.0
in the plugin header, the constant, `Stable tag:`, the manifest and the package
must all have become 1.0.1.

## 5. Manual release path

`workflow_dispatch` with a `version` input runs `release.yml`'s manual step. It
calls the same script, so the offline check above covers the file handling; what
it adds is the remote tag guard. To test it, push a tag to the scratch remote and
run the same `git ls-remote --exit-code --tags origin refs/tags/<tag>` command the
workflow uses: it must exit 0, and the workflow must then reuse the tag instead of
recreating it.

## 6. After the first real run

```bash
gh run list --workflow semantic-release.yml --limit 3
gh release view v<version> --json tagName,assets,isDraft
git log --oneline -2            # chore(release): bump version to <version> [skip ci]
```

Check that the release commit contains exactly the stamped files plus
`CHANGELOG.md`, and that `build.yml` was dispatched once (and the deploy workflow
only when the repository has one).
