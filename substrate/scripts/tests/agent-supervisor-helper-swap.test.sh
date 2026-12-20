#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2317,SC2034
# Covers the helper swap: a running agent whose helper bundle (ambient monitor + its watchers)
# started on older helper code than what is installed gets a fresh bundle bound to the same
# harness, without the harness being touched — and the stop on the way never drops what a
# watcher had in hand.
#
#   T-01  — the real ambient-monitor records "<its pid> <fingerprint>", and the fingerprint
#           matches the supervisor's helper_code_fingerprint over the same files
#   T-02  — on a stop, the real ambient-monitor delivers what its watchers print on the way out,
#           and announces none of their exits
#   T-03  — record matches the installed code: no swap
#   T-04  — record names other code: old bundle stopped, new one started keeping the log,
#           swapped-to code + probation written, logged
#   T-05  — no record (a bundle from before this feature): swapped
#   T-06  — a bundle younger than HELPER_SWAP_MIN_AGE_SECONDS: left alone
#   T-07  — at most HELPER_SWAPS_PER_TICK swaps in a pass
#   T-08  — archive or compaction in progress: left alone
#   T-09  — already swapped to this code and still out of date: not swapped again, said once;
#           different code lands → swapped
#   T-10  — swaps paused on this code: none; new code lifts the pause
#   T-11  — probation: new bundle gone after the settle time → swaps paused on the current code
#   T-12  — probation: new bundle healthy past the window → settled, no pause
#   T-13  — probation: harness gone, or relaunched since the swap → not judged
#   T-14  — a pane waiting on a choice: no swap
#   T-15  — DRY_RUN swaps nothing
#   T-16  — reconcile fingerprints once per pass and swaps before repairing
#   T-17  — helper files changed within HELPER_CODE_SETTLE_SECONDS: no swap until they settle
#   T-18  — a malformed probation file is dropped, never fatal
#   T-19  — the new bundle could not start: no probation written, logged
#   T-20  — a bundle started by a swap logs, rather than tells the agent, known state
#           (no relay accounts); a normally started one still tells the agent
#   T-21  — archiving an agent drops its swap records, and only its own; the archive's folder-move step does it
#           once the folder has moved
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/agent-supervisor-helper-swap.test.sh
#   Run from the repo root.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"
AMBIENT_SRC="${AMBIENT_SRC:-$REPO_ROOT/substrate/scripts/ambient-monitor.py}"

if [ ! -f "$SUPERVISOR" ]; then
  printf 'FATAL: supervisor not found at %s\n' "$SUPERVISOR" >&2
  exit 1
fi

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

SCRATCH="$(mktemp -d)"
STARTED=()
cleanup() {
  local p
  for p in "${STARTED[@]}"; do kill -KILL -- "-$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; done
  rm -rf "$SCRATCH"
}
trap cleanup EXIT

# A scratch HOME holding the installed helper files: the real ambient-monitor plus stand-in
# watchers that, told to stop, print their last words first (as the receiver prints its batch).
FAKE_HOME="$SCRATCH/home"
mkdir -p "$FAKE_HOME/.local/bin" "$FAKE_HOME/fleet/skills/agent-relay" "$SCRATCH/bin"
cp "$AMBIENT_SRC" "$FAKE_HOME/.local/bin/ambient-monitor"
for w in wakeup-scheduler file-watch inbox-watcher; do
  cat > "$FAKE_HOME/.local/bin/$w" <<PY
import signal, sys, time
def stop(*a):
    print("LAST-WORDS-$w", flush=True)
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
while True:
    time.sleep(0.1)
PY
done
cat > "$FAKE_HOME/fleet/skills/agent-relay/recv.sh" <<'SH'
trap 'echo "LAST-WORDS-recv"; exit 0' TERM
while :; do sleep 0.1; done
SH

export HOME="$FAKE_HOME"
export AGENT_SUPERVISOR_LIB_ONLY=1
export AGENT_IDENTITIES_DIR="$SCRATCH/identities"
export AGENT_IDENTITIES_ARCHIVE_DIR="$SCRATCH/identities-archive"
export DORMANCY_STATE_DIR="$SCRATCH/.state"
export AGENT_SUPERVISOR_CONF=/dev/null
export AGENT_SUPERVISOR_AMBIENT_MONITOR="$FAKE_HOME/.local/bin/ambient-monitor"
mkdir -p "$AGENT_IDENTITIES_DIR" "$AGENT_IDENTITIES_ARCHIVE_DIR" "$DORMANCY_STATE_DIR"

# shellcheck disable=SC1090
source "$SUPERVISOR" 2>/dev/null || true
log() { printf '%s\n' "$*" >> "$SCRATCH/log"; }
metric() { :; }

for fn in helper_code_fingerprint snapshot_helper_code bound_monitor_pid helper_swap_probation maybe_swap_helpers stop_ambient_monitor; do
  if ! declare -F "$fn" >/dev/null 2>&1; then
    printf 'FATAL: %s not defined after sourcing supervisor\n' "$fn" >&2
    exit 1
  fi
done

start_bg() {
  local __v="$1"; shift
  "$@" >/dev/null 2>&1 </dev/null &
  local p=$!
  disown "$p" 2>/dev/null
  STARTED+=("$p")
  printf -v "$__v" '%s' "$p"
}
wait_for() {
  local n=$(( $1 * 10 )); shift
  while [ "$n" -gt 0 ]; do "$@" && return 0; sleep 0.1; n=$((n-1)); done
  return 1
}

start_bg HARNESS sleep 600
mkdir -p "$AGENT_IDENTITIES_DIR/alice"
printf '{"base":"http://127.0.0.1:9/_matrix/client/v3","user_id":"@alice:test","password":"pw"}\n' \
  > "$AGENT_IDENTITIES_DIR/alice/relay.json"

# ---------------------------------------------------------------- the real ambient-monitor
CURRENT_TEST="T-01 the bundle's code record matches the supervisor's fingerprint"
AMBIENT_MONITOR_STARTUP_DELAY_SECONDS=0 setsid python3 "$FAKE_HOME/.local/bin/ambient-monitor" \
  "$AGENT_IDENTITIES_DIR/alice" --inject-to no-such-session --harness-pid "$HARNESS" \
  > "$SCRATCH/am1.out" 2> "$SCRATCH/am1.err" < /dev/null &
AM=$!; STARTED+=("$AM")
wait_for 10 test -s "$AGENT_IDENTITIES_DIR/alice/ambient-monitor.code"
read -r rpid rsha < "$AGENT_IDENTITIES_DIR/alice/ambient-monitor.code" 2>/dev/null
want="$(helper_code_fingerprint)"
if [ "$rpid" = "$AM" ] && [ -n "$want" ] && [ "$rsha" = "$want" ]; then pass
else fail "record='$rpid $rsha' monitor pid=$AM supervisor fingerprint=$want"; fi
kill -TERM "$AM" 2>/dev/null; wait_for 30 eval '! kill -0 "$AM" 2>/dev/null'

CURRENT_TEST="T-02 a stopping bundle delivers its watchers' last words, announces no exits"
AMBIENT_MONITOR_STARTUP_DELAY_SECONDS=0 setsid python3 "$FAKE_HOME/.local/bin/ambient-monitor" \
  "$AGENT_IDENTITIES_DIR/alice" > "$SCRATCH/am2.out" 2> "$SCRATCH/am2.err" < /dev/null &
AM=$!; STARTED+=("$AM")
wait_for 10 eval '[ "$(pgrep -P "$AM" | wc -l)" -ge 3 ]'
sleep 0.5
kill -TERM "$AM"
wait_for 30 eval '! kill -0 "$AM" 2>/dev/null'
missing=""
for w in recv wakeup-scheduler file-watch; do grep -q "LAST-WORDS-$w" "$SCRATCH/am2.out" || missing="$missing $w"; done
if [ -z "$missing" ] && ! grep -qiE 'EXITED|exited \(rc' "$SCRATCH/am2.out"; then pass
else fail "missing last words from:${missing:- none}; stdout: $(tr '\n' '|' < "$SCRATCH/am2.out")"; fi

CURRENT_TEST="T-20 a swapped bundle doesn't re-tell the agent known state"
mkdir -p "$AGENT_IDENTITIES_DIR/norelay"
for mode in normal swapped; do
  env_sw=""; [ "$mode" = swapped ] && env_sw=1
  AMBIENT_MONITOR_SWAPPED="$env_sw" AMBIENT_MONITOR_STARTUP_DELAY_SECONDS=0 setsid python3 "$FAKE_HOME/.local/bin/ambient-monitor" \
    "$AGENT_IDENTITIES_DIR/norelay" > "$SCRATCH/am-$mode.out" 2> "$SCRATCH/am-$mode.err" < /dev/null &
  AM=$!; STARTED+=("$AM")
  wait_for 10 eval '[ "$(pgrep -P "$AM" | wc -l)" -ge 2 ]'
  kill -TERM "$AM"; wait_for 30 eval '! kill -0 "$AM" 2>/dev/null'
done
if grep -q "NO RELAY ACCOUNTS" "$SCRATCH/am-normal.out" && ! grep -q "NO RELAY ACCOUNTS" "$SCRATCH/am-swapped.out" \
   && grep -q "NO RELAY ACCOUNTS" "$SCRATCH/am-swapped.err"; then pass
else fail "normal stdout has it: $(grep -c 'NO RELAY' "$SCRATCH/am-normal.out"); swapped stdout: $(grep -c 'NO RELAY' "$SCRATCH/am-swapped.out"), log: $(grep -c 'NO RELAY' "$SCRATCH/am-swapped.err")"; fi

# ---------------------------------------------------------------- maybe_swap_helpers
# Stand-in bundles: the launch shape the supervisor matches on, with two watcher children.
cat > "$SCRATCH/bin/ambient-monitor" <<'MON'
trap 'kill $(jobs -p) 2>/dev/null; exit 0' TERM
sleep 600 & sleep 600 &
wait
MON
# start_fake_monitor <name> [harness-pid] — PID in $FAKE_PID.
start_fake_monitor() {
  start_bg FAKE_PID bash "$SCRATCH/bin/ambient-monitor" "$IDENTITIES_DIR/$1" --inject-to "sess-$1" --harness-pid "${2:-$HARNESS}"
  wait_for 5 eval '[ "$(pgrep -P "$FAKE_PID" | wc -l)" -ge 2 ]'
}
# A fake tmux: capture-pane prints $FAKE_PANE.
cat > "$SCRATCH/bin/tmux" <<'TM'
#!/usr/bin/env bash
[ "$1" = capture-pane ] && printf '%s\n' "${FAKE_PANE:-❯ }"
exit 0
TM
chmod +x "$SCRATCH/bin/tmux"
export PATH="$SCRATCH/bin:$PATH"
export FAKE_PANE="❯ "

HARNESS_PID="$HARNESS"
resolve_harness_pid() { [ -n "$HARNESS_PID" ] && printf '%s' "$HARNESS_PID"; }
START_CALLS="$SCRATCH/start.calls"
start_ambient_monitor() { printf '%s %s %s\n' "$1" "$2" "${3:-}" >> "$START_CALLS"; [ "${START_FAILS:-0}" = 0 ]; }
HELPER_SWAP_MIN_AGE_SECONDS=0
HELPER_SWAPS_PER_TICK=5
for n in bob carol dave erin; do mkdir -p "$AGENT_IDENTITIES_DIR/$n"; done
reset() {
  rm -f "$START_CALLS" "$SCRATCH/log" "$DORMANCY_STATE_DIR"/* "$AGENT_IDENTITIES_DIR"/*/ambient-monitor.code
  rm -f "$AGENT_IDENTITIES_DIR"/*/.archiving "$AGENT_IDENTITIES_DIR"/*/.compacting
  local p; for p in "${STARTED[@]}"; do [ "$p" = "$HARNESS" ] || { kill -KILL -- "-$p" 2>/dev/null; pkill -KILL -P "$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; }; done
  STARTED=("$HARNESS")
  HARNESS_PID="$HARNESS"; DRY_RUN=0; HELPER_SWAP_MIN_AGE_SECONDS=0; HELPER_SWAPS_PER_TICK=5; FAKE_PANE="❯ "
  HELPER_CODE_SETTLE_SECONDS=0; START_FAILS=0
  sleep 0.2
  snapshot_helper_code
}
# record <name> <pid> <sha>
record() { printf '%s %s\n' "$2" "$3" > "$AGENT_IDENTITIES_DIR/$1/ambient-monitor.code"; }
calls() { cat "$START_CALLS" 2>/dev/null; }

CURRENT_TEST="T-03 record matches the installed code: no swap"
reset; start_fake_monitor bob; record bob "$FAKE_PID" "$HELPER_CODE_NOW"
maybe_swap_helpers bob sess-bob
if [ -z "$(calls)" ] && kill -0 "$FAKE_PID" 2>/dev/null; then pass; else fail "calls='$(calls)'"; fi

CURRENT_TEST="T-04 record names other code: swapped, log kept, swapped-to code + probation written"
reset; start_fake_monitor bob; old="$FAKE_PID"; record bob "$old" deadbeef
maybe_swap_helpers bob sess-bob
pf="$DORMANCY_STATE_DIR/bob.helper-swap-probation"
if [ "$(calls)" = "bob sess-bob keep-log" ] && ! kill -0 "$old" 2>/dev/null \
   && [ "$(cat "$DORMANCY_STATE_DIR/bob.helper-swapped" 2>/dev/null)" = "$HELPER_CODE_NOW" ] \
   && [ "$(awk '{print $2, $3}' "$pf" 2>/dev/null)" = "2 $HARNESS" ] \
   && grep -q "helpers SWAPPED" "$SCRATCH/log"; then pass
else fail "calls='$(calls)' old alive=$(kill -0 "$old" 2>/dev/null && echo yes || echo no) probation='$(cat "$pf" 2>/dev/null)'"; fi

CURRENT_TEST="T-05 no record: swapped"
reset; start_fake_monitor bob
maybe_swap_helpers bob sess-bob
if [ "$(calls)" = "bob sess-bob keep-log" ]; then pass; else fail "calls='$(calls)'"; fi

CURRENT_TEST="T-06 bundle younger than the minimum age: left alone"
reset; HELPER_SWAP_MIN_AGE_SECONDS=3600; start_fake_monitor bob
maybe_swap_helpers bob sess-bob
if [ -z "$(calls)" ]; then pass; else fail "calls='$(calls)'"; fi

CURRENT_TEST="T-07 at most HELPER_SWAPS_PER_TICK swaps in a pass"
reset; HELPER_SWAPS_PER_TICK=2
for n in bob carol dave; do start_fake_monitor "$n"; done
for n in bob carol dave; do maybe_swap_helpers "$n" "sess-$n"; done
got="$(calls | wc -l)"
if [ "$got" = 2 ]; then pass; else fail "swapped $got: $(calls | tr '\n' '|')"; fi

CURRENT_TEST="T-08 archive or compaction in progress: left alone"
reset; start_fake_monitor bob; start_fake_monitor carol
touch "$AGENT_IDENTITIES_DIR/bob/.archiving" "$AGENT_IDENTITIES_DIR/carol/.compacting"
maybe_swap_helpers bob sess-bob; maybe_swap_helpers carol sess-carol
if [ -z "$(calls)" ]; then pass; else fail "calls='$(calls)'"; fi

CURRENT_TEST="T-09 already swapped to this code, still out of date: not again, said once; new code → swapped"
reset; start_fake_monitor bob; printf '%s' "$HELPER_CODE_NOW" > "$DORMANCY_STATE_DIR/bob.helper-swapped"
maybe_swap_helpers bob sess-bob; maybe_swap_helpers bob sess-bob
held="$(calls)"; warned="$(grep -c 'still out of date after being swapped' "$SCRATCH/log")"
printf '\n# newer\n' >> "$FAKE_HOME/.local/bin/inbox-watcher"; snapshot_helper_code
maybe_swap_helpers bob sess-bob
if [ -z "$held" ] && [ "$warned" = 1 ] && [ "$(calls)" = "bob sess-bob keep-log" ]; then pass
else fail "held calls='$held' warnings=$warned after new code='$(calls)'"; fi

CURRENT_TEST="T-10 paused on this code: no swap; new code lifts the pause"
reset; start_fake_monitor bob; printf '%s' "$HELPER_CODE_NOW" > "$DORMANCY_STATE_DIR/helper-swap-paused"
maybe_swap_helpers bob sess-bob
none_while_paused="$(calls)"
printf '\n# new\n' >> "$FAKE_HOME/.local/bin/file-watch"
snapshot_helper_code
maybe_swap_helpers bob sess-bob
if [ -z "$none_while_paused" ] && [ ! -e "$DORMANCY_STATE_DIR/helper-swap-paused" ] \
   && grep -q "swaps RESUMED" "$SCRATCH/log" && [ "$(calls)" = "bob sess-bob keep-log" ]; then pass
else fail "while paused='$none_while_paused' after='$(calls)' paused file=$([ -e "$DORMANCY_STATE_DIR/helper-swap-paused" ] && echo yes || echo no)"; fi

CURRENT_TEST="T-11 probation: new bundle gone after settling → swaps paused on the current code"
reset; printf '%s 2 %s\n' "$(( $(date +%s) - 20 ))" "$HARNESS" > "$DORMANCY_STATE_DIR/bob.helper-swap-probation"
start_fake_monitor carol
maybe_swap_helpers bob sess-bob
maybe_swap_helpers carol sess-carol
if [ "$(cat "$DORMANCY_STATE_DIR/helper-swap-paused" 2>/dev/null)" = "$HELPER_CODE_NOW" ] \
   && grep -q "FAILED within" "$SCRATCH/log" && [ -z "$(calls)" ] \
   && [ ! -e "$DORMANCY_STATE_DIR/bob.helper-swap-probation" ]; then pass
else fail "paused='$(cat "$DORMANCY_STATE_DIR/helper-swap-paused" 2>/dev/null)' calls='$(calls)'"; fi

CURRENT_TEST="T-12 probation: healthy past the window → settled, no pause"
reset; start_fake_monitor bob; record bob "$FAKE_PID" "$HELPER_CODE_NOW"
printf '%s 2 %s\n' "$(( $(date +%s) - HELPER_SWAP_PROBATION_SECONDS - 5 ))" "$HARNESS" > "$DORMANCY_STATE_DIR/bob.helper-swap-probation"
maybe_swap_helpers bob sess-bob
if [ ! -e "$DORMANCY_STATE_DIR/bob.helper-swap-probation" ] && [ ! -e "$DORMANCY_STATE_DIR/helper-swap-paused" ] \
   && grep -q "helper swap settled" "$SCRATCH/log"; then pass
else fail "log: $(tr '\n' '|' < "$SCRATCH/log" 2>/dev/null)"; fi

CURRENT_TEST="T-13 probation: harness gone, or relaunched since the swap → not judged"
reset; HARNESS_PID=""
printf '%s 2 %s\n' "$(( $(date +%s) - 20 ))" "$HARNESS" > "$DORMANCY_STATE_DIR/bob.helper-swap-probation"
maybe_swap_helpers bob sess-bob
gone_ok=$([ ! -e "$DORMANCY_STATE_DIR/helper-swap-paused" ] && [ -e "$DORMANCY_STATE_DIR/bob.helper-swap-probation" ] && echo yes)
HARNESS_PID="$HARNESS"
printf '%s 2 999999\n' "$(( $(date +%s) - 20 ))" > "$DORMANCY_STATE_DIR/bob.helper-swap-probation"
maybe_swap_helpers bob sess-bob
if [ "$gone_ok" = yes ] && [ ! -e "$DORMANCY_STATE_DIR/helper-swap-paused" ] && [ ! -e "$DORMANCY_STATE_DIR/bob.helper-swap-probation" ]; then pass
else fail "gone_ok=$gone_ok paused=$([ -e "$DORMANCY_STATE_DIR/helper-swap-paused" ] && echo yes || echo no)"; fi

CURRENT_TEST="T-14 a pane waiting on a choice: no swap"
reset; FAKE_PANE="Enter to confirm"; start_fake_monitor bob
maybe_swap_helpers bob sess-bob
if [ -z "$(calls)" ] && kill -0 "$FAKE_PID" 2>/dev/null; then pass; else fail "calls='$(calls)'"; fi

CURRENT_TEST="T-15 DRY_RUN swaps nothing"
reset; DRY_RUN=1; start_fake_monitor bob
maybe_swap_helpers bob sess-bob
if [ -z "$(calls)" ] && kill -0 "$FAKE_PID" 2>/dev/null && grep -q "DRY_RUN would swap" "$SCRATCH/log"; then pass
else fail "calls='$(calls)'"; fi
DRY_RUN=0

CURRENT_TEST="T-16 reconcile fingerprints once per pass and swaps before repairing"
body="$(declare -f reconcile)"
if printf '%s' "$body" | grep -q 'snapshot_helper_code' \
   && printf '%s' "$body" | awk '/maybe_swap_helpers "\$name" "\$actual"/ { s=NR } /repair_ambient_monitor "\$name" "\$actual"/ { r=NR } END { exit !(s && r && s < r) }'; then pass
else fail "reconcile does not snapshot the code, or does not swap before repair"; fi

CURRENT_TEST="T-17 helper files changed moments ago: no swap until they settle"
reset; HELPER_CODE_SETTLE_SECONDS=3600; touch "$FAKE_HOME/.local/bin/file-watch"; snapshot_helper_code
start_fake_monitor bob
maybe_swap_helpers bob sess-bob
if [ -z "$(calls)" ] && [ "$HELPER_CODE_SETTLED" = 0 ]; then pass; else fail "calls='$(calls)' settled=$HELPER_CODE_SETTLED"; fi

CURRENT_TEST="T-18 a malformed probation file is dropped, never fatal"
reset; printf 'abc 2x\n' > "$DORMANCY_STATE_DIR/bob.helper-swap-probation"
start_fake_monitor bob; record bob "$FAKE_PID" "$HELPER_CODE_NOW"
( maybe_swap_helpers bob sess-bob; echo survived ) > "$SCRATCH/t18" 2>&1
if grep -q survived "$SCRATCH/t18" && [ ! -e "$DORMANCY_STATE_DIR/bob.helper-swap-probation" ]; then pass
else fail "output: $(tr '\n' '|' < "$SCRATCH/t18")"; fi

CURRENT_TEST="T-19 the new bundle could not start: no probation, logged"
reset; START_FAILS=1; start_fake_monitor bob
maybe_swap_helpers bob sess-bob
if [ ! -e "$DORMANCY_STATE_DIR/bob.helper-swap-probation" ] && grep -q "could not start the new one" "$SCRATCH/log"; then pass
else fail "probation=$(cat "$DORMANCY_STATE_DIR/bob.helper-swap-probation" 2>/dev/null) log=$(tr '\n' '|' < "$SCRATCH/log")"; fi

CURRENT_TEST="T-21 archiving drops the agent's swap records, and only its own"
reset
for n in bob bob-2; do
  for suf in helper-swapped helper-swap-probation helper-swap-held; do printf 'x' > "$DORMANCY_STATE_DIR/$n.$suf"; done
done
forget_helper_swap bob
left_bob="$(ls "$DORMANCY_STATE_DIR" | grep -c '^bob\.')"
left_bob2="$(ls "$DORMANCY_STATE_DIR" | grep -c '^bob-2\.')"
retire_body="$(declare -f _retire_identity_move)"
if [ "$left_bob" = 0 ] && [ "$left_bob2" = 3 ] \
   && printf '%s' "$retire_body" | awk '/step 4b/ { m=NR } /forget_helper_swap/ { f=NR } END { exit !(m && f && f > m) }'; then pass
else fail "bob left=$left_bob bob-2 left=$left_bob2 (want 0 and 3), or the archive's folder-move step doesn't call it after the move"; fi

echo "==============================="
echo "PASS: $PASS  FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "Failures:"; for f in "${FAILURES[@]}"; do echo "  - $f"; done
  exit 1
fi
exit 0
