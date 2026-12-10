#!/usr/bin/env bash
# Runs contextmon's tests (claude plugin test) with a scratch Claude config dir
# and XDG_CONFIG_HOME, never the caller's. Exit non-zero when a test fails.
# Version: 4
# Last Changed: 2026-12-04 UTC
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
claude plugin test "$REPO/plugin"
