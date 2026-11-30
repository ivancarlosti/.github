#!/usr/bin/env sh
# Print the newest vX.Y.Z tag that exists on a remote, or nothing.
#
#   newest-tag.sh [remote]        # remote defaults to origin
#
# The release job calls this BEFORE and AFTER semantic-release and treats the
# difference as "a release happened". The remote is the only source of truth:
# semantic-release creates the tag locally and then pushes all tags in one
# `git push --tags`, which GitHub can reject while accepting the release commit
# itself. Reading `git tag` instead reported that rejected tag as a release and
# dispatched build.yml for a ref nobody else could resolve (v8.2.6 of
# domainsolutions: "A branch or tag with the name 'v8.2.6' could not be found").
set -eu

REMOTE="${1:-origin}"

# Lightweight and annotated tags both appear as `refs/tags/vX.Y.Z`; annotated
# ones add a `refs/tags/vX.Y.Z^{}` line for the commit, which is stripped here so
# each tag is counted once. Pre-releases (v1.2.3-rc.1) and other names are not
# releases of this pipeline and are ignored.
TAGS="$(git ls-remote --tags "${REMOTE}" |
  awk '{ sub(/\^\{\}$/, "", $2); print $2 }' |
  grep -E '^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$' |
  sed 's#^refs/tags/##' || true)"

printf '%s\n' "${TAGS}" | sort -uV | tail -n 1
