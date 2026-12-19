#!/usr/bin/env bash
# shellcheck shell=bash
# Test driver for file-watch.py's long-term notice.
#
# `longTerm: true` in an identity file makes the agent long-term. When the
# setting changes, the watcher queues one `long-term` notice — whoever made
# the change, the agent included — and never re-execs for it.
#
# Covers:
#   T-L1 — cold start (a new agent, or the first run after rollout) is silent,
#          and records the setting
#   T-L2 — turned on: "you are now a long-term agent", pointing at § Being long-term,
#           and saying it borrows roles from now on
#   T-L3 — turned off: "you are no longer a long-term agent", pointing at § Leaving,
#           and saying it takes roles on from now on
#   T-L4 — the agent's own edit (self-edit hook) still notifies
#   T-L5 — changed while the watcher was down: told at the next start
#   T-L6 — flipped back before the agent saw the notice: the notice is
#          withdrawn, nothing new is queued
#   T-L7 — other identity-file edits say nothing about long-term
#   T-L8 — an identity the watcher ran for before the upgrade (a baseline but no
#          recorded setting) that is now long-term is told; a short-term one isn't
#   T-L9 — a half-written identity file (no closing fence) is not read as "off"
#
# Exits 0 on all-pass; 1 on any failure.
#
# Usage: bash substrate/scripts/tests/file-watch-long-term.test.sh
#   Run from the repo root.
#
# Requirements: bash, python3, inotifywait, jq.
set -u

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
PY_SCRIPT="$REPO_ROOT/substrate/scripts/file-watch.py"
SYNC_SCRIPT="$REPO_ROOT/substrate/scripts/self-edit-baseline-sync.sh"

for bin in python3 inotifywait jq; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    printf 'FATAL: %s not found\n' "$bin" >&2
    exit 1
  fi
done

PASS=0
FAIL=0
FAILURES=()
declare -a ALL_TMPDIRS=()
declare -a ALL_PIDS=()

cleanup() {
  for _p in "${ALL_PIDS[@]+"${ALL_PIDS[@]}"}"; do
    [ -n "$_p" ] && kill "$_p" 2>/dev/null
  done
  for _d in "${ALL_TMPDIRS[@]+"${ALL_TMPDIRS[@]}"}"; do
    [ -n "$_d" ] && [ -d "$_d" ] && rm -rf "$_d"
  done
}
trap cleanup EXIT

make_tmpdir() {
  local d
  d=$(mktemp -d)
  ALL_TMPDIRS+=("$d")
  printf '%s' "$d"
}

fail() {
  FAILURES+=("${CURRENT_TEST:-unknown}: ${1:-unknown failure}")
  FAIL=$((FAIL + 1))
}

run_test() {
  local test_fn="$1"
  local before_fail=$FAIL
  CURRENT_TEST="$test_fn"
  "$test_fn"
  [ -n "${WATCHER_PID:-}" ] && kill "$WATCHER_PID" 2>/dev/null
  WATCHER_PID=""
  if [ "$FAIL" -eq "$before_fail" ]; then
    PASS=$((PASS + 1))
    printf 'PASS  %s\n' "$test_fn"
  else
    printf 'FAIL  %s\n' "$test_fn"
  fi
}

NAME="ledger"

seed_fixture() {  # <longTerm line or empty>
  HOME_DIR=$(make_tmpdir)
  IDENT_DIR="$HOME_DIR/fleet/identities/$NAME"
  IDENT_MD="$IDENT_DIR/$NAME.md"
  STATE="$IDENT_DIR/file-watch"
  ROLE_MD="$HOME_DIR/fleet/roles/rolex/rolex.md"
  mkdir -p "$IDENT_DIR" "$(dirname "$ROLE_MD")"
  printf '# rolex\n\nline 1\n' > "$ROLE_MD"
  write_identity "$1"
}

write_identity() {  # <longTerm line or empty> [body] — atomic, like the app
  local fm="roles: rolex"
  [ -n "$1" ] && fm="$fm
$1"
  printf -- '---\n%s\n---\n\n# %s\n\n%s\n' "$fm" "$NAME" "${2:-notes}" > "$IDENT_MD.tmp"
  mv "$IDENT_MD.tmp" "$IDENT_MD"
}

launch_watcher() {
  OUT_LOG=$(make_tmpdir)/out.log
  STDOUT_LOG=$(make_tmpdir)/stdout.log
  ERR_LOG=$(make_tmpdir)/err.log
  HOME="$HOME_DIR" AMBIENT_MONITOR_HARNESS_PID="$$" \
    python3 "$PY_SCRIPT" "$IDENT_DIR" >"$STDOUT_LOG" 2>"$ERR_LOG" &
  WATCHER_PID=$!
  ALL_PIDS+=("$WATCHER_PID")
  # Events are queued in <identity>/pending-context/, never printed: collect
  # them into OUT_LOG in queue order, the way the drain hook delivers them.
  [ -n "${COLLECTOR_PID:-}" ] && kill "$COLLECTOR_PID" 2>/dev/null
  ( q="$IDENT_DIR/pending-context"
    while :; do
      for f in $(ls "$q" 2>/dev/null | grep '\.line$' | sort); do
        cat "$q/$f"; echo; rm -f "$q/$f"
      done
      sleep 0.05
    done ) >>"$OUT_LOG" 2>/dev/null &
  COLLECTOR_PID=$!
  ALL_PIDS+=("$COLLECTOR_PID")
}

wait_for() {
  # wait_for <timeout-ticks> <test-command...> — 0.1s ticks
  local timeout="$1" elapsed=0
  shift
  while [ "$elapsed" -lt "$timeout" ]; do
    "$@" && return 0
    sleep 0.1
    elapsed=$((elapsed + 1))
  done
  return 1
}

out_has() { [ -f "$OUT_LOG" ] && grep -qE "$1" "$OUT_LOG"; }
alive() { kill -0 "$WATCHER_PID" 2>/dev/null; }
logs() { printf 'out=%s err=%s' "$(cat "$OUT_LOG" 2>/dev/null)" "$(cat "$ERR_LOG" 2>/dev/null)"; }

# Baselines land in the startup pass, before inotifywait arms; the watcher
# re-diffs once its watches are up, so a short sleep past the identity
# baseline is enough for an edit to be seen either way.
wait_armed() { wait_for 50 test -f "$STATE/last-snapshot.identity"; sleep 1; }

ON='📝 \[long-term: ledger\] you are now a long-term agent — Read ~/fleet/skills/id/long-term.md § Being long-term'
OFF='📝 \[long-term: ledger\] you are no longer a long-term agent — Read ~/fleet/skills/id/long-term.md § Leaving'

test_T_L1_cold_start_silent() {
  seed_fixture "longTerm: true"
  launch_watcher
  wait_armed
  wait_for 50 test -f "$STATE/last-long-term" || { fail "setting never recorded; $(logs)"; return; }
  [ "$(cat "$STATE/last-long-term")" = "1" ] || { fail "recorded wrong setting"; return; }
  sleep 1
  if out_has 'long-term'; then fail "cold start not silent; $(logs)"; return; fi
}

test_T_L2_turned_on() {
  seed_fixture ""
  launch_watcher
  wait_armed
  local pid=$WATCHER_PID
  write_identity "longTerm: true"
  wait_for 50 out_has "$ON" || { fail "no turned-on notice; $(logs)"; return; }
  out_has "$ON.*from now on you borrow roles instead of taking them on" || { fail "turned-on notice doesn't say roles are borrowed now; $(logs)"; return; }
  sleep 1
  alive || { fail "watcher died; $(logs)"; return; }
  [ "$WATCHER_PID" = "$pid" ] || { fail "watcher changed"; return; }
  [ "$(grep -c 'long-term:' "$OUT_LOG")" = "1" ] || { fail "told more than once; $(logs)"; return; }
}

test_T_L3_turned_off() {
  seed_fixture "longTerm: true"
  launch_watcher
  wait_armed
  write_identity ""
  wait_for 50 out_has "$OFF" || { fail "no turned-off notice; $(logs)"; return; }
  out_has "$OFF.*from now on you take roles on yourself instead of borrowing them" || { fail "turned-off notice doesn't say roles are taken on now; $(logs)"; return; }
  if out_has "$ON"; then fail "turned-on notice on a turn-off; $(logs)"; return; fi
}

test_T_L4_self_edit_still_notifies() {
  seed_fixture ""
  launch_watcher
  wait_armed
  local payload
  payload=$(jq -nc --arg p "$IDENT_MD" '{hook_event_name:"PreToolUse",tool_name:"Edit",tool_use_id:"toolu_l4",tool_input:{file_path:$p}}')
  printf '%s' "$payload" | HOME="$HOME_DIR" FLEET_IDENTITY="$NAME" bash "$SYNC_SCRIPT"
  sed -i 's/^roles: rolex$/roles: rolex\nlongTerm: true/' "$IDENT_MD"
  sleep 0.5
  printf '%s' "${payload/PreToolUse/PostToolUse}" | HOME="$HOME_DIR" FLEET_IDENTITY="$NAME" bash "$SYNC_SCRIPT"
  wait_for 50 out_has "$ON" || { fail "self-made change not told; $(logs)"; return; }
}

test_T_L5_changed_while_down() {
  seed_fixture "longTerm: true"
  launch_watcher
  wait_armed
  wait_for 50 test -f "$STATE/last-long-term" || { fail "setting never recorded; $(logs)"; return; }
  kill "$WATCHER_PID"; wait "$WATCHER_PID" 2>/dev/null
  write_identity ""
  launch_watcher
  wait_for 50 out_has "$OFF" || { fail "not told at restart; $(logs)"; return; }
}

test_T_L6_flip_back_withdraws() {
  seed_fixture ""
  mkdir -p "$STATE"
  printf '0' > "$STATE/last-long-term"
  # No watcher and no collector: drive the check directly, as the agent's
  # queue would stand between two edits it hasn't seen yet.
  HOME="$HOME_DIR" python3 - "$PY_SCRIPT" "$IDENT_DIR" <<'PY' || fail "flip-back check failed"
import importlib.util, os, subprocess, sys
spec = importlib.util.spec_from_file_location("fw", sys.argv[1])
fw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fw)
ident = sys.argv[2]
md = os.path.join(ident, "ledger.md")
state = os.path.join(ident, "file-watch")
fw._queue_dir = os.path.join(ident, "pending-context")
def queued():
    try:
        return sorted(open(os.path.join(fw._queue_dir, n)).read()
                      for n in os.listdir(fw._queue_dir) if n.endswith(".line"))
    except OSError:
        return []
def write(on):
    with open(md, "w") as f:
        f.write("---\nroles: rolex\n%s---\n\n# ledger\n" % ("longTerm: true\n" if on else ""))
write(True); fw._long_term_check(md, state)
q = queued()
assert len(q) == 1 and "now a long-term agent" in q[0], q
write(False); fw._long_term_check(md, state)
assert queued() == [], queued()
assert open(os.path.join(state, "last-long-term")).read() == "0"
# Once the agent has seen it, the next flip is told again.
write(True); fw._long_term_check(md, state)
for n in os.listdir(fw._queue_dir):
    os.remove(os.path.join(fw._queue_dir, n))
write(False); fw._long_term_check(md, state)
q = queued()
assert len(q) == 1 and "no longer a long-term agent" in q[0], q
PY
}

test_T_L7_other_edits_quiet() {
  seed_fixture "longTerm: true"
  launch_watcher
  wait_armed
  write_identity "longTerm: true" "new notes line"
  wait_for 50 out_has 'new notes line' || { fail "identity edit not reported; $(logs)"; return; }
  if out_has 'long-term:'; then fail "long-term notice on an unrelated edit; $(logs)"; return; fi
}

test_T_L8_upgraded_identity() {
  seed_fixture "longTerm: true"
  mkdir -p "$STATE"
  cp "$IDENT_MD" "$STATE/last-snapshot.identity"
  launch_watcher
  wait_for 50 out_has "$ON" || { fail "upgraded long-term identity not told; $(logs)"; return; }
  kill "$WATCHER_PID"; wait "$WATCHER_PID" 2>/dev/null
  seed_fixture ""
  mkdir -p "$STATE"
  cp "$IDENT_MD" "$STATE/last-snapshot.identity"
  launch_watcher
  wait_armed
  sleep 1
  if out_has 'long-term'; then fail "short-term upgraded identity told; $(logs)"; return; fi
  [ "$(cat "$STATE/last-long-term" 2>/dev/null)" = "0" ] || fail "setting not recorded"
}

test_T_L9_half_written_not_off() {
  seed_fixture "longTerm: true"
  mkdir -p "$STATE"
  printf '1' > "$STATE/last-long-term"
  HOME="$HOME_DIR" python3 - "$PY_SCRIPT" "$IDENT_DIR" <<'PY' || fail "half-written check failed"
import importlib.util, os, sys
spec = importlib.util.spec_from_file_location("fw", sys.argv[1])
fw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fw)
ident = sys.argv[2]
md = os.path.join(ident, "ledger.md")
fw._queue_dir = os.path.join(ident, "pending-context")
with open(md, "wb") as f:
    f.write(b"---\nroles: rolex\nlongTerm: true\n---\ncaf\xe9 notes\n")
assert fw._read_long_term(md) is True, "an odd byte in the body hides the setting"
for partial in ("", "---\nroles: rolex\n", "---\nroles: rolex\nlongTerm: tr"):
    with open(md, "w") as f:
        f.write(partial)
    assert fw._read_long_term(md) is None, repr(partial)
    fw._long_term_check(md, os.path.join(ident, "file-watch"))
assert not os.path.isdir(fw._queue_dir) or not os.listdir(fw._queue_dir), os.listdir(fw._queue_dir)
PY
}

run_test test_T_L1_cold_start_silent
run_test test_T_L2_turned_on
run_test test_T_L3_turned_off
run_test test_T_L4_self_edit_still_notifies
run_test test_T_L5_changed_while_down
run_test test_T_L6_flip_back_withdraws
run_test test_T_L7_other_edits_quiet
run_test test_T_L8_upgraded_identity
run_test test_T_L9_half_written_not_off

printf '\n===============================\n'
printf 'PASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failures:\n'
  for f in "${FAILURES[@]}"; do printf '  - %s\n' "$f"; done
  exit 1
fi
exit 0
