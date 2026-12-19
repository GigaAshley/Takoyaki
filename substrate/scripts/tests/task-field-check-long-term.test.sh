#!/usr/bin/env bash
# shellcheck shell=bash
# Test driver for task-field-check.sh's long-term skip.
#
# A long-term agent keeps no task line, so the "still Untitled conversation"
# reminder must stay quiet for it, and keep working for everyone else.
#
# Covers:
#   T-T1 — ordinary agent with the placeholder: reminded
#   T-T2 — long-term agent with the placeholder: not reminded
#   T-T3 — `longTerm: false`: reminded
#   T-T4 — half-written file (no closing fence): reminded, not read as long-term
#   T-T5 — `longTerm: true` in the body, not the frontmatter: reminded
#   T-T6 — long-term with a trailing comment and BOM: not reminded
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/task-field-check-long-term.test.sh
#   Run from the repo root.
#
# Requirements: bash, jq.
set -u

HOOK="$(cd "$(dirname "$0")/.." && pwd)/task-field-check.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/fleet/identities/x"
FAIL=0

check() {
  local label="$1" body="$2" want="$3" got
  printf '%s' "$body" > "$T/fleet/identities/x/x.md"
  got=$(echo '{"prompt":"hello"}' | HOME="$T" FLEET_IDENTITY=x bash "$HOOK" | grep -c Reminder)
  if [ "$got" = "$want" ]; then
    echo "ok   $label"
  else
    echo "FAIL $label (reminders: got $got, want $want)"
    FAIL=1
  fi
}

check "T-T1 ordinary agent reminded" $'---\ntask: Untitled conversation\n---\n' 1
check "T-T2 long-term agent not reminded" $'---\ntask: Untitled conversation\nlongTerm: true\n---\n' 0
check "T-T3 longTerm false reminded" $'---\ntask: Untitled conversation\nlongTerm: false\n---\n' 1
check "T-T4 half-written file reminded" $'---\ntask: Untitled conversation\nlongTerm: true\n' 1
check "T-T5 longTerm in body reminded" $'---\ntask: Untitled conversation\n---\nlongTerm: true\n' 1
check "T-T6 comment and BOM not reminded" $'\xef\xbb\xbf---\ntask: Untitled conversation\nlongTerm: true  # kept\n---\n' 0

exit "$FAIL"
