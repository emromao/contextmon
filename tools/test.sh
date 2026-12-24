#!/usr/bin/env bash
# Runs contextmon's tests (claude plugin test) with a scratch Claude config dir
# and XDG_CONFIG_HOME, never the caller's. Exit non-zero when a test fails.
# Version: 6
# Last Changed: 2026-12-24 UTC
set -Eeuo pipefail

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || {
  echo 'test.sh: Python 3.11+ is required' >&2
  exit 2
}
command -v claude >/dev/null || {
  echo 'test.sh: claude is not on PATH' >&2
  exit 1
}
TMP=$(mktemp -d)
trap 'rm -rf -- "${TMP:?}"' EXIT
export CLAUDE_CONFIG_DIR=$TMP/config XDG_CONFIG_HOME=$TMP/xdg
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
python3 -m unittest discover -s "$REPO/tools" -p 'test_*.py'
# The CI runner has tsc 5.9.3 on PATH and no npx; elsewhere npx fetches the same version.
tsc=(tsc)
command -v tsc >/dev/null || tsc=(npx -y -p typescript@5.9.3 tsc)
"${tsc[@]}" --noCheck --allowJs --target es2022 --module commonjs --rootDir "$REPO/plugin" --outDir "$TMP/js" "$REPO/plugin/hooks/events.ts" "$REPO/plugin/hooks/coldguard.ts" "$REPO"/plugin/hooks/vendor/unbash/*.js
node "$REPO/tools/test-event.cjs" "$TMP/js"
claude plugin test "$REPO/plugin"
