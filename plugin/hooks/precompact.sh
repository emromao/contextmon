#!/bin/sh
# PreCompact guard: blocks a /compact whose instructions are the prune marker,
# because then core, not contextmon's session.compact hook, would answer it.
# Every other case, its own errors included, exits 0 and prints nothing.
# Version: 1
# Last Changed: 2026-11-28 UTC

input=$(cat 2>/dev/null) || exit 0
if printf '%s\n' "$input" | grep -Eq '"custom_instructions"[[:space:]]*:[[:space:]]*"([[:space:]]|\\[nrt])*contextmon-prune([[:space:]]|\\[nrt])*"' 2>/dev/null; then
  echo 'contextmon: the prune did not run: its hook is not in the chain (README, "Prune"). Nothing was compacted.' >&2
  exit 2
fi
exit 0
