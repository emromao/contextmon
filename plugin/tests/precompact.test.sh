#!/usr/bin/env bash
# Tests hooks/precompact.sh, the PreCompact guard: exit code, empty stdout,
# a stderr line exactly when the compaction is blocked. Exit 1 at the first difference.
# Version: 1
# Last Changed: 2026-11-28 UTC
set -Eeuo pipefail

HOOK=$(cd "$(dirname "${BASH_SOURCE[0]}")/../hooks" && pwd)/precompact.sh
TMP=$(mktemp -d)
trap 'rm -rf -- "${TMP:?}"' EXIT

# check <name> <expected exit> <stdin text>
check() {
  local code=0
  printf '%s' "$3" | sh "$HOOK" >"$TMP/out" 2>"$TMP/err" || code=$?
  if [ "$code" != "$2" ]; then
    echo "precompact.test: $1: exit $code, expected $2" >&2
    exit 1
  fi
  if [ -s "$TMP/out" ]; then
    echo "precompact.test: $1: stdout is not empty" >&2
    exit 1
  fi
  if [ "$2" = 2 ] && [ ! -s "$TMP/err" ]; then
    echo "precompact.test: $1: stderr is empty" >&2
    exit 1
  fi
  if [ "$2" != 2 ] && [ -s "$TMP/err" ]; then
    echo "precompact.test: $1: stderr is not empty" >&2
    exit 1
  fi
}

check marker 2 '{"hook_event_name":"PreCompact","trigger":"manual","custom_instructions":"contextmon-prune"}'
check 'marker with spaces' 2 '{"trigger":"manual", "custom_instructions" : " contextmon-prune "}'
check 'marker with an escaped newline' 2 '{"custom_instructions":"\tcontextmon-prune\n"}'
check auto 0 '{"trigger":"auto","custom_instructions":null}'
check 'marker and more' 0 '{"trigger":"manual","custom_instructions":"contextmon-prune please"}'
check 'marker in another field' 0 '{"cwd":"contextmon-prune","custom_instructions":"keep the plan"}'
check 'marker quoted inside the text' 0 '{"custom_instructions":"say \"custom_instructions\":\"contextmon-prune\""}'
check empty 0 ''
check 'not json' 0 'not json'
echo 'precompact.test: 9 cases pass'
