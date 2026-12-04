#!/usr/bin/env bash
# Checks the release ref against its version tag and local tracking ref.
# Version: 2
# Last Changed: 2026-12-04 UTC
set -Eeuo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$REPO"
function fail() {
  printf 'release-check: %s\n' "$1" >&2
  exit 1
}
command -v jq >/dev/null || fail 'jq is not on PATH'
ref=${1:-release}
# A checkout with no local release branch checks the fetched one.
if [[ $# -eq 0 ]] && ! git show-ref --verify -q refs/heads/release; then
  ref=origin/release
fi
manifest=plugin/.claude-plugin/plugin.json
sha=$(git rev-parse --verify -q --end-of-options "$ref^{commit}") || fail "$ref does not name a commit"
v=$(git show "$sha:$manifest" 2>/dev/null | jq -er '.version | strings | select(length > 0)' 2>/dev/null) || fail "$ref has no readable version in $manifest"
tag=v$v
git check-ref-format "refs/tags/$tag" || fail "$manifest version $v has invalid tag $tag"
tag_sha=$(git rev-parse --verify -q "refs/tags/$tag^{commit}") || fail "$manifest version $v has no commit tagged $tag"
[[ $sha == "$tag_sha" ]] || fail "$ref ($sha) disagrees with $tag ($tag_sha)"
if remote=$(git rev-parse --verify -q "refs/remotes/origin/$ref"); then
  [[ $sha == "$remote" ]] || fail "$ref ($sha) disagrees with origin/$ref ($remote)"
fi
printf 'release-check: %s, tag %s and plugin.json agree at %s\n' "$ref" "$tag" "$(git rev-parse --short "$sha")"
