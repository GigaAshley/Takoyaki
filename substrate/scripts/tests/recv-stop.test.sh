#!/usr/bin/env bash
# Test driver for recv.sh stopping without losing a message.
#
# The launcher stops the receiver by signalling its whole process group (helpers swapped for new
# code, or the harness going away). A message the receiver has already fetched must reach the
# agent anyway: it is printed before the receiver exits, or — after a hard kill — fetched again
# by the next receiver, because the cursor file only moves once a batch is printed.
#
# Cases:
#   T-01 while a group-room message waits out its delay, the cursor file has not moved
#   T-02 a stop during that delay prints the message at once, saves the cursor, exits 0
#   T-03 a hard kill during that delay: the next receiver fetches the message again
#   T-04 a stop during the long-poll exits promptly, cursor unchanged
#   T-05 media notes left by a receiver that died are printed at start, then removed
#   T-06 a stop while the batch is still being worked on (joining an invited room): the cursor
#        stays on the batch's start, and the next receiver joins and delivers the room's opener
#
# Usage: bash substrate/scripts/tests/recv-stop.test.sh   (from the repo root)
# Requirements: bash, jq, curl, python3, setsid.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
RECV="${RECV:-$REPO_ROOT/substrate/skills/agent-relay/recv.sh}"

for _tool in jq curl python3 setsid; do
  command -v "$_tool" >/dev/null 2>&1 || { printf 'FATAL: %s not found\n' "$_tool" >&2; exit 1; }
done

SCRATCH=$(mktemp -d)
SRV_PID=""; RECV_PID=""
cleanup(){
  [ -n "$RECV_PID" ] && kill -KILL -- "-$RECV_PID" 2>/dev/null
  [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null
  rm -rf "$SCRATCH"
}
trap cleanup EXIT

PORT_FILE="$SCRATCH/port"
cat > "$SCRATCH/fake_matrix.py" <<'PY'
import json, os, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ME = "@me:test"
ROOM = "!group:test"
MSG = {"type": "m.room.message", "sender": "@peer:test", "event_id": "$groupmsg",
       "content": {"msgtype": "m.text", "body": "hello group"}}
MEMBERS = {ME: {}}
MEMBERS.update({"@p%d:test" % i: {} for i in range(20)})   # big room: a long wake delay
MODE = os.path.join(os.path.dirname(sys.argv[1]), "mode")   # "invite" → the s0 batch is an invite
DM = "!dm:test"
OPENER = {"type": "m.room.message", "sender": "@peer:test", "event_id": "$opener",
          "content": {"msgtype": "m.text", "body": "hi, invited you"}}
def mode():
    try:
        return open(MODE).read().strip()
    except OSError:
        return ""

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)
    def do_GET(self):
        p = self.path
        if "/account/whoami" in p:
            return self._send({"user_id": ME})
        if "/joined_members" in p:
            if DM in p or "%21dm" in p:
                return self._send({"joined": {ME: {}, "@peer:test": {}}})
            return self._send({"joined": MEMBERS})
        if "/messages" in p:
            return self._send({"chunk": [OPENER]})
        if "/sync" in p:
            if "since=s0" in p and mode() == "invite":
                return self._send({"next_batch": "s1", "rooms": {"invite": {DM: {}}}})
            if "since=s0" in p:      # the batch holding the group message, every time it's asked for
                return self._send({"next_batch": "s1", "rooms": {"join": {ROOM: {
                    "timeline": {"events": [MSG]}}}}})
            time.sleep(20)           # long-poll with nothing new
            return self._send({"next_batch": "s1"})
        self._send({})
    def do_POST(self):
        if "/join/" in self.path and mode() == "invite":
            with open(MODE + ".joins", "a") as f:
                f.write("join\n")
            time.sleep(3)            # a slow join: the stop lands while the batch is worked on
        self._send({})

srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(srv.server_address[1]))
srv.serve_forever()
PY

python3 "$SCRATCH/fake_matrix.py" "$PORT_FILE" 2>/dev/null &
SRV_PID=$!
for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
PORT=$(cat "$PORT_FILE")

ID_DIR="$SCRATCH/identity"; STATE="$ID_DIR/relay-state"; mkdir -p "$STATE"
jq -n --arg b "http://127.0.0.1:$PORT/_matrix/client/v3" \
  '{base:$b, user_id:"@me:test", token:"tok", password:"pw"}' > "$ID_DIR/relay.json"

PASS=0; FAIL=0; FAILURES=()
check(){ if eval "$2"; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); FAILURES+=("$1"); fi; }

# start_recv <out-file> — the receiver in its own process group, as the launcher runs it.
start_recv(){
  : > "$1"; : > "$SCRATCH/err"
  STATE_DIR="$STATE" RELAY_CREDS="$ID_DIR/relay.json" AMBIENT_MONITOR_HARNESS_PID=$$ \
    setsid bash "$RECV" > "$1" 2> "$SCRATCH/err" < /dev/null &
  RECV_PID=$!
}
# wait_for <seconds> <command...> — poll every 0.1s.
wait_for(){
  local n=$(( $1 * 10 )); shift
  while [ "$n" -gt 0 ]; do "$@" && return 0; sleep 0.1; n=$((n-1)); done
  return 1
}
in_delay(){ grep -qE 'jitter: .* sleeping [1-9][0-9]*s' "$SCRATCH/err" 2>/dev/null; }
delay_was_zero(){ grep -qE 'jitter: .* sleeping 0s' "$SCRATCH/err" 2>/dev/null; }
gone(){ ! kill -0 "$RECV_PID" 2>/dev/null; }
msg_count(){ grep -c '(event \$groupmsg)' "$1" 2>/dev/null; }

# Reach the group-room delay. The delay is random (0..600s here); a 0 draw prints at once, so
# start over with the cursor back on the batch.
reach_delay(){
  local tries
  for tries in 1 2 3 4 5; do
    printf 's0' > "$STATE/since"
    start_recv "$1"
    wait_for 10 eval 'in_delay || delay_was_zero'
    in_delay && return 0
    kill -KILL -- "-$RECV_PID" 2>/dev/null; wait "$RECV_PID" 2>/dev/null
  done
  return 1
}

# ---- T-01 / T-02: a stop during the delay ----
if reach_delay "$SCRATCH/out1"; then
  check "T-01 cursor file still on the batch's start while it waits (got $(cat "$STATE/since"))" \
    '[ "$(cat "$STATE/since")" = s0 ]'
  kill -TERM -- "-$RECV_PID"
  wait_for 5 gone; wait "$RECV_PID"; rc=$?
  c=$(msg_count "$SCRATCH/out1")
  check "T-02 stop during the delay: message printed (count $c), cursor saved ($(cat "$STATE/since")), rc $rc" \
    '[ "$c" -eq 1 ] && [ "$(cat "$STATE/since")" = s1 ] && [ "$rc" -eq 0 ]'
else
  check "T-01/T-02 could not reach the group-room delay" 'false'
fi

# ---- T-03: a hard kill during the delay ----
if reach_delay "$SCRATCH/out3"; then
  kill -KILL -- "-$RECV_PID"; wait "$RECV_PID" 2>/dev/null
  c1=$(msg_count "$SCRATCH/out3")
  start_recv "$SCRATCH/out3b"
  wait_for 10 eval 'in_delay || [ "$(msg_count "$SCRATCH/out3b")" -ge 1 ]'
  kill -TERM -- "-$RECV_PID"
  wait_for 5 gone; wait "$RECV_PID" 2>/dev/null
  c2=$(msg_count "$SCRATCH/out3b")
  check "T-03 hard kill: nothing printed by the killed one ($c1), the next one delivers it ($c2)" \
    '[ "$c1" -eq 0 ] && [ "$c2" -eq 1 ]'
else
  check "T-03 could not reach the group-room delay" 'false'
fi

# ---- T-04: a stop during the long-poll ----
printf 's1' > "$STATE/since"
start_recv "$SCRATCH/out4"
sleep 2                                     # inside the 20s long-poll by now
t0=$(date +%s)
kill -TERM -- "-$RECV_PID"
wait_for 5 gone; wait "$RECV_PID"; rc=$?
took=$(( $(date +%s) - t0 ))
check "T-04 stop during the long-poll: exited in ${took}s rc $rc, cursor $(cat "$STATE/since")" \
  '[ "$took" -le 3 ] && [ "$rc" -eq 0 ] && [ "$(cat "$STATE/since")" = s1 ]'

# ---- T-05: media notes left behind ----
mkdir -p "$STATE/media/.pending"
printf '%s\n' "[room !r:test] [@peer:test] (event \$img): [image 🖼️] cat.png — NOT DOWNLOADED, fetch it from mxc://test/abc" \
  > "$STATE/media/.pending/_img"
printf 's1' > "$STATE/since"
start_recv "$SCRATCH/out5"
wait_for 5 grep -q 'NOT DOWNLOADED' "$SCRATCH/out5"
kill -TERM -- "-$RECV_PID"; wait_for 5 gone; wait "$RECV_PID" 2>/dev/null
check "T-05 left-behind media note printed once and removed" \
  '[ "$(grep -c "NOT DOWNLOADED" "$SCRATCH/out5")" -eq 1 ] && [ ! -e "$STATE/media/.pending/_img" ]'

# ---- T-06: a stop while the batch is still being worked on ----
printf 'invite' > "$SCRATCH/mode"; rm -f "$SCRATCH/mode.joins"
printf 's0' > "$STATE/since"
start_recv "$SCRATCH/out6"
wait_for 10 test -s "$SCRATCH/mode.joins"     # inside the slow join
kill -TERM -- "-$RECV_PID"; wait_for 10 gone; wait "$RECV_PID" 2>/dev/null
cut_cursor="$(cat "$STATE/since")"
start_recv "$SCRATCH/out6b"
wait_for 15 grep -q '(event \$opener)' "$SCRATCH/out6b"
kill -TERM -- "-$RECV_PID"; wait_for 10 gone; wait "$RECV_PID" 2>/dev/null
check "T-06 stop mid-batch: cursor left at s0 (got $cut_cursor), next receiver delivers the opener ($(grep -c '(event \$opener)' "$SCRATCH/out6b"))" \
  '[ "$cut_cursor" = s0 ] && [ "$(grep -c "(event \$opener)" "$SCRATCH/out6b")" -ge 1 ]'
rm -f "$SCRATCH/mode"
RECV_PID=""

echo "==============================="
echo "PASS: $PASS  FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "Failures:"; for f in "${FAILURES[@]}"; do echo "  - $f"; done
  echo "--- stderr (last run) ---"; cat "$SCRATCH/err"
  exit 1
fi
exit 0
