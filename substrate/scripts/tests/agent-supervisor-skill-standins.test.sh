#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2317
# Test driver for sweep_skill_standins() — the supervisor's once-per-pass run of
# `skill-standins sweep`.
#
# Covers:
#   T-01 — not installed: skipped quietly, nothing logged.
#   T-02 — the real sweep: a fleet skill gets its stand-in, each printed line is logged.
#   T-03 — a hung sweep (and a child holding its output open) is stopped by the timeout,
#          the pass carries on, and the timeout is logged.
#   T-04 — a failing sweep: its output is logged, the failure is logged, the pass carries on.
#   T-05 — DRY_RUN: the sweep doesn't run.
#   T-06 — reconcile() runs it.
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/agent-supervisor-skill-standins.test.sh
#   Run from the repo root.

export AGENT_SUPERVISOR_LIB_ONLY=1

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"
STANDINS="$REPO_ROOT/substrate/scripts/skill-standins.py"

[ -f "$SUPERVISOR" ] || { printf 'FATAL: supervisor not found at %s\n' "$SUPERVISOR" >&2; exit 1; }
[ -f "$STANDINS" ] || { printf 'FATAL: skill-standins not found at %s\n' "$STANDINS" >&2; exit 1; }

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
declare -F sweep_skill_standins >/dev/null 2>&1 || { printf 'FATAL: sweep_skill_standins not defined after sourcing supervisor\n' >&2; exit 1; }

SCRATCH=$(mktemp -d)
trap 'pkill -f "$SCRATCH/" 2>/dev/null; rm -rf "$SCRATCH"' EXIT
export HOME="$SCRATCH/home"
mkdir -p "$HOME" "$SCRATCH/bin"
LOGF="$SCRATCH/log"
log() { printf '%s\n' "$*" >> "$LOGF"; }

run_case() { CURRENT_TEST="$1"; shift; : > "$LOGF"; DRY_RUN=0; "$@"; }

t01() {
  SKILL_STANDINS_BIN="$SCRATCH/bin/missing"
  sweep_skill_standins || { fail "returned non-zero"; return; }
  [ ! -s "$LOGF" ] || { fail "logged when not installed: $(cat "$LOGF")"; return; }
  pass
}

t02() {
  SKILL_STANDINS_BIN="$STANDINS"
  mkdir -p "$HOME/fleet/skills/demo" "$HOME/.claude/skills/stray"
  printf -- '---\nname: demo\ndescription: A demo.\n---\n\n# demo\n' > "$HOME/fleet/skills/demo/SKILL.md"
  printf -- '---\nname: stray\ndescription: A stray.\n---\n\n# stray\n' > "$HOME/.claude/skills/stray/SKILL.md"
  touch -d "1 minute ago" "$HOME/.claude/skills/stray/SKILL.md"  # settled, as the sweep requires
  sweep_skill_standins || { fail "returned non-zero"; return; }
  grep -q 'fleet-skill: stand-in' "$HOME/.claude/skills/demo/SKILL.md" 2>/dev/null || { fail "no stand-in written for demo"; return; }
  [ -f "$HOME/fleet/skills/stray/SKILL.md" ] || { fail "stray real skill not moved into the fleet folder"; return; }
  local printed; printed="$(HOME="$HOME" python3 "$STANDINS" sweep 2>&1)"
  [ -z "$printed" ] || { fail "second sweep not quiet: $printed"; return; }
  [ "$(grep -c '^skill-standins: ' "$LOGF")" -ge 2 ] || { fail "expected a log line per change: $(cat "$LOGF")"; return; }
  ! grep -q 'ERROR' "$LOGF" || { fail "error logged on a clean sweep: $(cat "$LOGF")"; return; }
  : > "$LOGF"
  sweep_skill_standins
  [ ! -s "$LOGF" ] || { fail "logged on a no-change pass: $(cat "$LOGF")"; return; }
  pass
}

t03() {
  cat > "$SCRATCH/bin/hang" <<'PY'
import subprocess, sys, time
print("skill-standins: started", flush=True)
subprocess.Popen(["sleep", "300"])
time.sleep(300)
PY
  SKILL_STANDINS_BIN="$SCRATCH/bin/hang"
  SKILL_STANDINS_TIMEOUT_SECS=1
  local t0 t1; t0=$(date +%s)
  sweep_skill_standins || { fail "returned non-zero"; return; }
  t1=$(date +%s)
  SKILL_STANDINS_TIMEOUT_SECS=60
  [ $((t1 - t0)) -le 10 ] || { fail "hung sweep held the pass $((t1 - t0))s"; return; }
  grep -q '^skill-standins: started$' "$LOGF" || { fail "output before the hang not logged: $(cat "$LOGF")"; return; }
  grep -q "ERROR: skill stand-ins: sweep didn't finish within 1s" "$LOGF" || { fail "timeout not logged: $(cat "$LOGF")"; return; }
  pass
}

t04() {
  cat > "$SCRATCH/bin/broken" <<'PY'
import sys
print("skill-standins: 'x': couldn't write the stand-in — denied", flush=True)
sys.stderr.write("Traceback (most recent call last):\nBoom\n")
sys.exit(3)
PY
  SKILL_STANDINS_BIN="$SCRATCH/bin/broken"
  sweep_skill_standins || { fail "returned non-zero"; return; }
  grep -q "couldn't write the stand-in" "$LOGF" || { fail "stdout line not logged"; return; }
  grep -q '^Boom$' "$LOGF" || { fail "stderr line not logged"; return; }
  grep -q 'ERROR: skill stand-ins: sweep failed (exit 3)' "$LOGF" || { fail "failure not logged: $(cat "$LOGF")"; return; }
  pass
}

t05() {
  printf 'open(%s, "w").write("ran")\n' "'$SCRATCH/ran'" > "$SCRATCH/bin/marker"
  SKILL_STANDINS_BIN="$SCRATCH/bin/marker"
  DRY_RUN=1 sweep_skill_standins
  [ ! -e "$SCRATCH/ran" ] || { fail "ran under DRY_RUN"; return; }
  sweep_skill_standins
  [ -e "$SCRATCH/ran" ] || { fail "marker stub didn't run outside DRY_RUN"; return; }
  pass
}

t06() {
  declare -f reconcile | grep -q '^ *sweep_skill_standins' || { fail "reconcile() doesn't call sweep_skill_standins"; return; }
  pass
}

run_case "T-01 not installed: skipped quietly" t01
run_case "T-02 real sweep: stand-ins written, lines logged" t02
run_case "T-03 hung sweep: stopped by the timeout, logged" t03
run_case "T-04 failing sweep: output and failure logged" t04
run_case "T-05 DRY_RUN: not run" t05
run_case "T-06 reconcile runs the sweep" t06

printf '\n===============================\n'
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do printf '  - %s\n' "$f"; done
  exit 1
fi
exit 0
