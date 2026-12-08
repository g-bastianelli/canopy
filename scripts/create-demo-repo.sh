#!/bin/sh
set -eu

# Ignore repository overrides inherited from Git hooks or a caller's shell.
git_variables=$(git rev-parse --local-env-vars)
for name in $git_variables; do
  unset "$name"
done

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME='Canopy Demo' GIT_AUTHOR_EMAIL='demo@example.invalid'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

repo=$(mktemp -d "${TMPDIR:-/tmp}/canopy-demo.XXXXXX")
trap 'rm -rf -- "$repo"' EXIT

git -C "$repo" init --quiet --template= --initial-branch=main
printf '# Canopy demo\n' > "$repo/README.md"
git -C "$repo" add README.md
GIT_AUTHOR_DATE=2026-01-01T12:00:00Z GIT_COMMITTER_DATE=2026-01-01T12:00:00Z \
  git -C "$repo" commit --quiet -m 'Add project README'

git -C "$repo" switch --quiet -c feature/branch-graph
printf 'Branch and merge fixture\n' > "$repo/graph.txt"
git -C "$repo" add graph.txt
GIT_AUTHOR_DATE=2026-01-02T12:00:00Z GIT_COMMITTER_DATE=2026-01-02T12:00:00Z \
  git -C "$repo" commit --quiet -m 'Describe branch graph'

git -C "$repo" switch --quiet main
printf 'Open this temporary repository in Canopy.\n' >> "$repo/README.md"
git -C "$repo" add README.md
GIT_AUTHOR_DATE=2026-01-03T12:00:00Z GIT_COMMITTER_DATE=2026-01-03T12:00:00Z \
  git -C "$repo" commit --quiet -m 'Document how to open the demo'
GIT_AUTHOR_DATE=2026-01-04T12:00:00Z GIT_COMMITTER_DATE=2026-01-04T12:00:00Z \
  git -C "$repo" merge --quiet --no-ff feature/branch-graph -m 'Merge branch graph fixture'

trap - EXIT
printf '%s\n' "$repo"
