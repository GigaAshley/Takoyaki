#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2317
# Test driver for have_node() — the supervisor's guard in front of the three settings helpers
# that run node (ensure_agent_teams_env, accept_trust_for_workdir, dismiss_resume_return_dialog).
#
# Covers:
#   T-01 — node missing: the helper is skipped and one log line names what was skipped.
#   T-02 — node still missing on later calls (any helper): no further log lines.
#   T-03 — node comes back: helpers run again, nothing about node is logged.
#   T-04 — node goes missing again after coming back: logged once more.
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/agent-supervisor-node-missing.test.sh
#   Run from the repo root.

export AGENT_SUPERVISOR_LIB_ONLY=1

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"

[ -f "$SUPERVISOR" ] || { printf 'FATAL: supervisor not found at %s\n' "$SUPERVISOR" >&2; exit 1; }
REAL_NODE="$(command -v node)" || { printf 'FATAL: node not on PATH\n' >&2; exit 1; }

PASS=0
FAIL=0
FAILURES=()
CURRENT_TEST=""

pass() { PASS=$((PASS+1)); printf 'PASS: %s\n' "$CURRENT_TEST"; }
fail() {
  FAIL=$((FAIL+1))
  FAILURES+=("$CURRENT_TEST: $1")
  printf 'FAIL: %s — %s\n' "$CURRENT_TEST" "$1" >&2
}

# shellcheck disable=SC1090
source "$SUPERVISOR" 2>/dev/null || true
declare -F have_node >/dev/null 2>&1 || { printf 'FATAL: have_node not defined after sourcing supervisor\n' >&2; exit 1; }

SCRATCH=$(mktemp -d)
trap 'rm -rf "$SCRATCH"' EXIT
export HOME="$SCRATCH/home"
mkdir -p "$HOME" "$SCRATCH/with-node" "$SCRATCH/no-node"
ln -s "$REAL_NODE" "$SCRATCH/with-node/node"
for t in grep mkdir date cat; do
  p="$(command -v "$t")" && ln -s "$p" "$SCRATCH/with-node/$t" && ln -s "$p" "$SCRATCH/no-node/$t"
done
LOGF="$SCRATCH/log"
: > "$LOGF"
log() { printf '%s\n' "$*" >> "$LOGF"; }
SAVED_PATH="$PATH"
without_node() { PATH="$SCRATCH/no-node"; hash -r; }
with_node() { PATH="$SCRATCH/with-node"; hash -r; }
node_lines() { grep -c 'node not found' "$LOGF"; }

run_case() { CURRENT_TEST="$1"; shift; "$@"; }

t01() {
  without_node
  dismiss_resume_return_dialog
  PATH="$SAVED_PATH"
  [ "$(node_lines)" = 1 ] || { fail "expected one log line, got $(node_lines)"; return; }
  grep -q 'node not found on PATH — skipping the resume usage-limit dialog setting' "$LOGF" || { fail "line doesn't name what was skipped: $(cat "$LOGF")"; return; }
  [ ! -e "$HOME/.claude.json" ] || { fail "helper ran without node"; return; }
  pass
}

t02() {
  without_node
  accept_trust_for_workdir "/tmp/x"
  ensure_agent_teams_env
  dismiss_resume_return_dialog
  PATH="$SAVED_PATH"
  [ "$(node_lines)" = 1 ] || { fail "repeated: $(node_lines) lines"; return; }
  pass
}

t03() {
  with_node
  dismiss_resume_return_dialog
  PATH="$SAVED_PATH"
  [ "$(node_lines)" = 1 ] || { fail "logged with node present"; return; }
  grep -q '"resumeReturnDismissed": true' "$HOME/.claude.json" 2>/dev/null || { fail "helper didn't run once node was back"; return; }
  pass
}

t04() {
  without_node
  ensure_agent_teams_env
  PATH="$SAVED_PATH"
  [ "$(node_lines)" = 2 ] || { fail "expected a second line after node went again, got $(node_lines)"; return; }
  grep -q 'skipping the resumable sub-agents setting' "$LOGF" || { fail "second line doesn't name the helper"; return; }
  pass
}

run_case "T-01 node missing: skipped, logged once" t01
run_case "T-02 still missing: no repeat" t02
run_case "T-03 node back: helpers run, no log" t03
run_case "T-04 missing again: logged again" t04

printf '\n===============================\n'
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do printf '  - %s\n' "$f"; done
  exit 1
fi
exit 0
