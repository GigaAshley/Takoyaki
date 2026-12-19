#!/usr/bin/env bash
# shellcheck shell=bash
#
# Test driver for substrate/scripts/fleet-activity — the machine's activity log — and the
# places that write it:
#   - reading: a bookmark per reader, kept on disk and moved as it reads; reading from an
#     entry number moves nothing; readers don't disturb each other
#   - the running number survives a lost counter; entries past 90 days drop off
#   - the hook: who a message came from (typed in the app, a person or agent over relay,
#     a wake-up, a sensor, the agent's own background job, the machine itself); every turn's
#     end logged as a reply, a failed one marked
#   - created: the setup step's note becomes the entry (via the supervisor), then goes
#   - fleet-change: archives (every cause), un-archive (once per return), moves and pins
#   - never in the way: a locked or unwritable log misses the entry, the action goes ahead
#
# Usage: bash substrate/scripts/tests/fleet-activity.test.sh   (from repo root)

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
FA="${FLEET_ACTIVITY:-$REPO_ROOT/substrate/scripts/fleet-activity}"
FC="${FLEET_CHANGE:-$REPO_ROOT/substrate/scripts/fleet-change}"
SUPERVISOR="${SUPERVISOR:-$REPO_ROOT/substrate/scripts/agent-supervisor.sh}"
[ -f "$FA" ] || { printf 'FATAL: fleet-activity not found at %s\n' "$FA" >&2; exit 1; }

PASS=0
FAIL=0
FAILURES=()
CURRENT_TEST=""

fail() { FAILURES+=("${CURRENT_TEST:-unknown}: ${1:-unknown failure}"); FAIL=$((FAIL + 1)); }
assert_eq() { [ "$1" = "$2" ] || fail "${3:-assert_eq}: expected='$1' got='$2'"; }
assert_absent() { [ ! -e "$1" ] || fail "${2:-assert_absent}: unexpectedly present $1"; }

run_test() {
  local fn="$1" before=$FAIL
  CURRENT_TEST="$fn"
  "$fn"
  if [ "$FAIL" -eq "$before" ]; then PASS=$((PASS + 1)); printf '  OK   %s\n' "$fn"; else printf '  FAIL %s\n' "$fn"; fi
  CURRENT_TEST=""
}

setup() {
  local s; s=$(mktemp -d)
  mkdir -p "$s/fleet/identities" "$s/fleet/projects" "$s/fleet/host"
  printf 'People on this machine\n\n- riley · relay ID @riley:example.net · time zone America/New_York\n' \
    > "$s/fleet/host/people.md"
  printf '%s' "$s"
}

fa() { local s="$1"; shift; FLEET_ACTIVITY_FLEET_DIR="$s/fleet" python3 "$FA" "$@"; }
fc() {
  local s="$1"; shift
  FLEET_CHANGE_FLEET_DIR="$s/fleet" FLEET_CHANGE_ACTIVITY_CMD="$FA" FLEET_CHANGE_POLL_S=0.02 python3 "$FC" "$@"
}
serve_once() { fc "$1" serve --until-idle >> "$1/serve.log" 2>&1; }

# hook <s> <agent> <event> [prompt]: run the hook as Claude Code would.
hook() {
  local payload
  payload=$(python3 -c 'import json,sys; d={"hook_event_name": sys.argv[1], "prompt": sys.argv[2]}; d.update(json.loads(sys.argv[3])); print(json.dumps(d))' "$3" "${4:-}" "${5:-{\}}")
  printf '%s' "$payload" | FLEET_IDENTITY="$2" FLEET_ACTIVITY_FLEET_DIR="$1/fleet" python3 "$FA" hook
}

# entries <s> [expr]: one line per log entry, the python expression over entry `e` (default: kind).
entries() {
  python3 -c '
import json, sys
try:
    lines = open(sys.argv[1]).read().splitlines()
except FileNotFoundError:
    lines = []
for l in lines:
    e = json.loads(l)
    print(eval(sys.argv[2]) if not isinstance(eval(sys.argv[2]), (dict, list)) else json.dumps(eval(sys.argv[2]), sort_keys=True))
' "$1/fleet/activity/log.jsonl" "${2:-e[\"kind\"]}"
}
count() { entries "$1" | grep -c . ; }

agent() {  # agent <s> <name> <project>
  mkdir -p "$1/fleet/identities/$2"
  printf -- '---\nroles: []\ntask: "Doing %s"\nproject: %s\n---\n' "$2" "$3" > "$1/fleet/identities/$2/$2.md"
}
project() { mkdir -p "$1/fleet/projects/$2"; printf -- '---\ndisplayName: %s\n---\n' "$2" > "$1/fleet/projects/$2/project.md"; }

# ---------------------------------------------------------------------------- reading

test_bookmark_moves_as_a_reader_reads() {
  local s; s=$(setup)
  fa "$s" record reply finch; fa "$s" record reply wren
  assert_eq "1 2" "$(fa "$s" read --as kestrel | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "first read: everything"
  assert_eq "" "$(fa "$s" read --as kestrel)" "second read: nothing new"
  fa "$s" record reply heron
  assert_eq "3" "$(fa "$s" read --as kestrel | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "only what's new"
  assert_eq "3" "$(cut -d' ' -f1 < "$s/fleet/activity/readers/kestrel")" "bookmark on disk"
}

test_readers_keep_separate_bookmarks() {
  local s; s=$(setup)
  fa "$s" record reply finch
  fa "$s" read --as kestrel >/dev/null
  assert_eq 1 "$(fa "$s" read --as bilbo | grep -c .)" "another reader still gets it"
  assert_eq 0 "$(fa "$s" read --as kestrel | grep -c .)" "kestrel's bookmark untouched"
}

test_read_from_a_number_moves_no_bookmark() {
  local s; s=$(setup)
  fa "$s" record reply a1; fa "$s" record reply a2; fa "$s" record reply a3
  fa "$s" read --as kestrel >/dev/null
  assert_eq "2 3" "$(fa "$s" read --from 2 | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "from 2 onward"
  assert_eq "3" "$(cut -d' ' -f1 < "$s/fleet/activity/readers/kestrel")" "bookmark unchanged"
}

test_read_needs_a_reader_or_a_number() {
  local s; s=$(setup)
  fa "$s" read >/dev/null 2>&1; assert_eq 2 "$?" "bare read is a usage error"
  fa "$s" read --as "../x" >/dev/null 2>&1; assert_eq 2 "$?" "a reader name can't be a path"
  fa "$s" read --as ".." >/dev/null 2>&1; assert_eq 2 "$?" "nor a dot name"
  fa "$s" read --as $'kestrel\n' >/dev/null 2>&1; assert_eq 2 "$?" "nor end in a newline"
  fa "$s" record reply $'finch\n' >/dev/null 2>&1; assert_eq 2 "$?" "an agent name can't end in a newline"
}

test_a_read_cut_short_keeps_the_bookmark() {
  local s; s=$(setup)
  # More than a pipe holds, so the reader stopping early is seen.
  python3 - "$s/fleet/activity" <<'PY'
import json, os, sys
os.makedirs(sys.argv[1], exist_ok=True)
with open(sys.argv[1] + "/log.jsonl", "w") as f:
    for i in range(1, 3001):
        f.write(json.dumps({"seq": i, "at": "2026-12-15T10:00:00-05:00", "kind": "reply", "agent": "a"}) + "\n")
open(sys.argv[1] + "/seq", "w").write("3000\n")
PY
  fa "$s" read --as kestrel 2>/dev/null | head -1 >/dev/null
  assert_absent "$s/fleet/activity/readers/kestrel" "no bookmark moved"
  assert_eq 3000 "$(fa "$s" read --as kestrel | grep -c .)" "nothing lost: everything comes again"
}

test_read_limit_moves_the_bookmark_only_as_far_as_printed() {
  local s; s=$(setup)
  for i in 1 2 3 4 5; do fa "$s" record reply "a$i"; done
  assert_eq "1 2" "$(fa "$s" read --as kestrel --limit 2 | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "two"
  assert_eq "3 4 5" "$(fa "$s" read --as kestrel | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "then the rest"
}

test_read_follows_its_place_across_a_prune() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/activity"
  printf '{"seq":1,"at":"2020-01-01T00:00:00+00:00","kind":"reply","agent":"old"}\n' > "$s/fleet/activity/log.jsonl"
  printf '1\n' > "$s/fleet/activity/seq"
  fa "$s" record reply b; fa "$s" read --as kestrel >/dev/null
  fa "$s" prune
  fa "$s" record reply c
  assert_eq "3" "$(fa "$s" read --as kestrel | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "only the new one"
}

test_a_half_written_line_doesnt_swallow_the_next_entry() {
  local s; s=$(setup)
  fa "$s" record reply a
  printf '{"seq":2,"at":"2026' >> "$s/fleet/activity/log.jsonl"
  fa "$s" record reply b
  assert_eq "b" "$(fa "$s" read --from 2 | python3 -c 'import json,sys; print(" ".join(json.loads(l)["agent"] for l in sys.stdin))')" "b is readable"
}

test_numbering_never_drops_below_a_bookmark() {
  local s; s=$(setup)
  for i in 1 2 3; do fa "$s" record reply "a$i"; done
  fa "$s" read --as kestrel >/dev/null
  rm -f "$s/fleet/activity/log.jsonl" "$s/fleet/activity/seq"
  fa "$s" record reply fresh
  assert_eq 1 "$(fa "$s" read --as kestrel | grep -c .)" "the reader still sees the new entry"
}

test_numbers_survive_a_lost_counter() {
  local s; s=$(setup)
  fa "$s" record reply a; fa "$s" record reply b
  rm -f "$s/fleet/activity/seq"
  fa "$s" record reply c
  assert_eq "1 2 3" "$(entries "$s" 'e["seq"]' | tr '\n' ' ' | sed 's/ $//')" "carried on from the log"
}

test_old_entries_drop_off() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/activity"
  printf '{"seq":1,"at":"2020-01-01T00:00:00+00:00","kind":"reply","agent":"old"}\n' > "$s/fleet/activity/log.jsonl"
  printf '1\n' > "$s/fleet/activity/seq"
  fa "$s" record reply new
  assert_eq $'old\nnew' "$(entries "$s" 'e["agent"]')" "writing never prunes"
  fa "$s" prune
  assert_eq "new" "$(entries "$s" 'e["agent"]')" "the 2020 entry is gone"
  assert_eq "2" "$(entries "$s" 'e["seq"]')" "numbers keep going"
  printf '{"seq":3,"at":"2020-01-01T00:00:00+00:00","kind":"reply","agent":"old2"}\n' >> "$s/fleet/activity/log.jsonl"
  fa "$s" prune
  assert_eq 2 "$(count "$s")" "at most once a day"
}

test_the_supervisor_prunes_daily() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/activity"
  printf '{"seq":1,"at":"2020-01-01T00:00:00+00:00","kind":"reply","agent":"old"}\n' > "$s/fleet/activity/log.jsonl"
  (
    export AGENT_SUPERVISOR_LIB_ONLY=1 AGENT_IDENTITIES_DIR="$s/fleet/identities" AGENT_FLEET_ACTIVITY_BIN="$FA"
    # shellcheck source=/dev/null
    source "$SUPERVISOR" >/dev/null 2>&1
    log() { :; }
    prune_activity_log
  )
  assert_eq 0 "$(count "$s")" "pruned"
  [ -f "$s/fleet/activity/.pruned" ] || fail "stamped"
}

# ------------------------------------------------------------------------------- hook

test_hook_typed_message_is_a_person_in_the_app() {
  local s; s=$(setup)
  hook "$s" finch UserPromptSubmit "Can you look at the relay fix?"
  hook "$s" finch UserPromptSubmit $'\n\n<pasted_content id="1">\nA long dictated message\n</pasted_content id="1">'
  assert_eq $'{"user": null, "via": "app"}\n{"user": null, "via": "app"}' "$(entries "$s" 'e["from"]')" "typed and pasted"
  assert_eq "finch" "$(entries "$s" 'e["agent"]' | sort -u)" "the agent"
}

relay_event() {  # relay_event <mxid> <room>
  printf '<task-notification>\n<summary>Ambient watcher event (finch) — delivered by agent-supervisor</summary>\n<event>[room %s] [%s] (event $abc): hello</event>\n</task-notification>' "$2" "$1"
}

test_hook_relay_names_person_or_agent_and_room() {
  local s; s=$(setup)
  hook "$s" finch UserPromptSubmit "$(relay_event @riley:example.net '!r1:example.net')"
  hook "$s" finch UserPromptSubmit "$(relay_event @kestrel:example.net '!r2:example.net')"
  assert_eq $'{"room": "!r1:example.net", "user": "riley", "via": "relay"}\n{"agent": "kestrel", "room": "!r2:example.net", "via": "relay"}' \
    "$(entries "$s" 'e["from"]')" "person, then agent"
}

test_hook_relay_names_a_person_listed_with_their_name() {
  local s; s=$(setup)
  printf 'People on this machine\n\n- Riley Park (login riley) · relay ID @riley:example.net · time zone America/New_York\n- Sam ( x) (login sam) · relay ID @sam:example.net · time zone not set\n' \
    > "$s/fleet/host/people.md"
  hook "$s" finch UserPromptSubmit "$(relay_event @riley:example.net '!r1:example.net')"
  hook "$s" finch UserPromptSubmit "$(relay_event @sam:example.net '!r1:example.net')"
  assert_eq $'riley\nsam' "$(entries "$s" 'e["from"]["user"]')" "the username, not the name"
}

test_hook_wakeups_and_sensors() {
  local s; s=$(setup)
  local env='<task-notification>\n<summary>Ambient watcher event (finch) — delivered by agent-supervisor</summary>\n<event>%s</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit "$(printf "$env" '⏰ [scheduled: standup-check @ 2026-12-15T14:00:00Z] Check the board')"
  hook "$s" finch UserPromptSubmit "$(printf "$env" '📡 [sensor: inbox-watch @ 2026-12-15T14:00:00Z] Triage — findings: 2 new')"
  hook "$s" finch UserPromptSubmit "$(printf "$env" '📡 [sensor broken: inbox-watch @ 2026-12-15T14:00:00Z] … — Read it')"
  assert_eq $'{"wakeup": "standup-check"}\n{"sensor": "inbox-watch"}\n{"sensor": "inbox-watch"}' "$(entries "$s" 'e["from"]')" "named"
}

test_hook_names_the_machines_own_notices() {
  local s; s=$(setup)
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>Compaction done (finch) — delivered by agent-supervisor</summary>\n<event>done</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>Background work check (finch) — delivered by agent-supervisor</summary>\n<event>x</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>App moved — delivered by the app</summary>\n<event>x</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>Ambient watcher event (finch) — delivered by agent-supervisor</summary>\n<event>📝 [role-file: eng] changed</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit "/id finch"
  assert_eq $'compaction done\nbackground work check\napp moved\nambient watcher event\nload' "$(entries "$s" 'e["from"]["notice"]')" "each turn the machine started, named"
  hook "$s" finch UserPromptSubmit "/compact keep the campaign"
  assert_eq 5 "$(count "$s")" "the compaction request isn't a turn"
  hook "$s" finch UserPromptSubmit "/id save"
  assert_eq "app" "$(entries "$s" 'e["from"].get("via","")' | tail -1)" "a person's /id save is typed"
}

test_hook_reply_on_stop_only_in_fleet_sessions() {
  local s; s=$(setup)
  hook "$s" finch UserPromptSubmit "hello"
  hook "$s" finch Stop
  hook "$s" "" UserPromptSubmit "hello"
  hook "$s" "" Stop
  assert_eq $'message\nreply' "$(entries "$s")" "one reply, for the fleet agent's normal finish"
}

test_every_turn_ends_in_a_reply() {
  local s; s=$(setup)
  local cd=$'<task-notification>\n<summary>Compaction done (finch) — delivered by agent-supervisor</summary>\n<event>done</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit "$cd"; hook "$s" finch Stop
  assert_eq $'message\nreply' "$(entries "$s")" "a turn the machine started is answered too"
  # A turn that fails ends in a failed reply; the agent is idle all the same.
  hook "$s" finch UserPromptSubmit "$(relay_event @riley:example.net '!r1:example.net')"
  hook "$s" finch StopFailure
  assert_eq "reply True" "$(entries "$s" 'e["kind"]+" "+str(e.get("failed"))' | tail -1)" "failed reply"
  hook "$s" finch Stop
  assert_eq 4 "$(count "$s")" "no second reply for the failed turn"
  # A message queued while another turn runs is answered when it ends.
  hook "$s" finch UserPromptSubmit "$cd"; hook "$s" finch UserPromptSubmit "and one more thing"; hook "$s" finch Stop
  assert_eq $'message\nmessage\nreply' "$(entries "$s" | tail -3)" "answered"
  # Another Stop hook carrying the same turn on doesn't write a second reply.
  hook "$s" finch UserPromptSubmit "hi"; hook "$s" finch Stop "" '{"stop_hook_active": false}'
  hook "$s" finch Stop "" '{"stop_hook_active": true}'
  assert_eq 4 "$(entries "$s" | grep -c reply)" "one reply per turn"
}

# transcript <file> <entry-json>...: a transcript, one JSON line per argument.
transcript() { local f="$1"; shift; printf '%s\n' "$@" > "$f"; }
said() {  # said <message-id> <block-type> [text]: one assistant transcript line
  python3 -c 'import json,sys; b={"type": sys.argv[2]}; b.update({"text": sys.argv[3]} if sys.argv[2] == "text" else {"thinking": ""} if sys.argv[2] == "thinking" else {"id": "t1", "name": "Bash", "input": {}}); print(json.dumps({"type": "assistant", "message": {"id": sys.argv[1], "role": "assistant", "content": [b]}}))' "$@"
}

test_a_turn_ending_in_no_reply_is_quiet() {
  local s; s=$(setup)
  local cd=$'<task-notification>\n<summary>Compaction done (finch) — delivered by agent-supervisor</summary>\n<event>done</event>\n</task-notification>'
  turn() { hook "$s" finch UserPromptSubmit "$cd"; hook "$s" finch Stop "" "$1"; }
  quiet() { entries "$s" 'str(e.get("quiet"))' | tail -1; }
  turn '{"last_assistant_message": "NO_REPLY"}'; assert_eq True "$(quiet)" "exactly NO_REPLY"
  turn '{"last_assistant_message": "  NO_REPLY\n"}'; assert_eq True "$(quiet)" "whitespace around it"
  turn '{"last_assistant_message": "NO_REPLY — the build is green"}'; assert_eq None "$(quiet)" "more than NO_REPLY"
  turn '{"last_assistant_message": "no_reply"}'; assert_eq None "$(quiet)" "a different word"
  turn '{"last_assistant_message": "Done: the deploy is live."}'; assert_eq None "$(quiet)" "a real reply"
  turn '{}'; assert_eq None "$(quiet)" "nothing to go on"
  assert_eq "" "$(entries "$s" 'e.get("last_assistant_message", "")' | grep .)" "no message text is stored"
  # Without the payload's field, the transcript's last assistant message decides.
  local t="$s/t.jsonl" tp
  tp=$(python3 -c 'import json,sys; print(json.dumps({"transcript_path": sys.argv[1]}))' "$t")
  transcript "$t" '{"type":"user","message":{"role":"user","content":"wake"}}' "$(said m1 thinking)" "$(said m1 text NO_REPLY)" \
    '{"type":"system","subtype":"stop_hook_summary"}'
  turn "$tp"; assert_eq True "$(quiet)" "from the transcript"
  transcript "$t" '{"type":"user","message":{"role":"user","content":"wake"}}' "$(said m1 text 'Found two problems:')" "$(said m1 text ' NO_REPLY')"
  turn "$tp"; assert_eq None "$(quiet)" "the whole message counts, not its last piece"
  transcript "$t" "$(said m0 text NO_REPLY)" '{"type":"user","message":{"role":"user","content":"hi"}}' "$(said m2 thinking)"
  turn "$tp"; assert_eq None "$(quiet)" "an earlier turn's NO_REPLY doesn't count"
  transcript "$t" "$(said m0 text NO_REPLY)" "$(said m3 tool_use)"
  turn "$tp"; assert_eq None "$(quiet)" "a turn cut off at a tool call"
  turn '{"transcript_path": "/nonexistent/t.jsonl"}'; assert_eq None "$(quiet)" "a missing transcript"
  # A failed turn stays failed, never quiet.
  hook "$s" finch UserPromptSubmit "$cd"; hook "$s" finch StopFailure "" '{"last_assistant_message": "NO_REPLY"}'
  assert_eq "None True" "$(entries "$s" 'str(e.get("quiet"))+" "+str(e.get("failed"))' | tail -1)" "failed"
}

test_hook_several_envelopes_and_typed_text_in_one_prompt() {
  local s; s=$(setup)
  hook "$s" finch UserPromptSubmit "$(relay_event @riley:example.net '!r1:example.net')$(relay_event @kestrel:example.net '!r2:example.net')"$'\nalso typed this'
  assert_eq $'riley\nkestrel\napp' "$(entries "$s" 'e["from"].get("user") or e["from"].get("agent") or e["from"]["via"]')" "each sender"
  hook "$s" finch UserPromptSubmit "Look at this transcript: <task-notification><summary>Compaction done</summary><event>x</event></task-notification>"
  assert_eq "app" "$(entries "$s" 'e["from"].get("via","")' | tail -1)" "a typed message quoting an envelope is still typed"
}

test_hook_never_fails_the_turn_when_the_log_is_locked() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/activity"
  python3 -c 'import fcntl,os,sys,time; fd=os.open(sys.argv[1], os.O_RDWR|os.O_CREAT); fcntl.flock(fd, fcntl.LOCK_EX); time.sleep(6)' \
    "$s/fleet/activity/.lock" & local holder=$!
  sleep 0.3
  hook "$s" finch Stop 2>/dev/null
  assert_eq 0 "$?" "hook still exits 0"
  assert_eq 0 "$(count "$s")" "entry missed"
  kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
}

test_hook_never_fails_the_turn_when_the_log_is_unwritable() {
  local s; s=$(setup)
  [ "$(id -u)" = 0 ] && return 0  # root writes anyway
  mkdir -p "$s/fleet/activity"; chmod 500 "$s/fleet/activity"
  hook "$s" finch Stop 2>/dev/null
  assert_eq 0 "$?" "hook still exits 0"
  chmod 700 "$s/fleet/activity"
}

# ---------------------------------------------------------------------------- created

test_created_from_the_setup_note_via_the_supervisor() {
  local s; s=$(setup)
  agent "$s" heron work
  printf '{"agent":"kestrel"}' > "$s/fleet/identities/heron/.created-by"
  agent "$s" sched-1 ""
  printf '{"scheduled":"disk-filling-up","sensor":true}' > "$s/fleet/identities/sched-1/.created-by"
  (
    export AGENT_SUPERVISOR_LIB_ONLY=1 AGENT_IDENTITIES_DIR="$s/fleet/identities" AGENT_FLEET_ACTIVITY_BIN="$FA"
    # shellcheck source=/dev/null
    source "$SUPERVISOR" >/dev/null 2>&1
    log() { :; }
    log_created_agents
  )
  assert_eq $'heron {"agent": "kestrel"} Doing heron work\nsched-1 {"scheduled": "disk-filling-up", "sensor": true} Doing sched-1 None' \
    "$(entries "$s" 'e["agent"]+" "+json.dumps(e["by"],sort_keys=True)+" "+str(e["task"])+" "+str(e["project"])')" "created entries"
  assert_absent "$s/fleet/identities/heron/.created-by" "note consumed"
  assert_absent "$s/fleet/identities/sched-1/.created-by" "note consumed"
}

test_created_without_a_note_logs_nothing() {
  local s; s=$(setup)
  agent "$s" old work
  fa "$s" created old
  assert_eq 0 "$(count "$s")" "an agent from before the log has no entry"
}

# ----------------------------------------------------------------------- fleet-change

test_archive_by_a_person_records_where_it_went() {
  local s; s=$(setup)
  agent "$s" robin personal
  fc "$s" submit agent-archive '{"name":"robin","asker":"riley"}' --id a1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq "archived" "$(entries "$s")" "one archive entry"
  assert_eq '{"user": "riley"}' "$(entries "$s" 'e["by"]')" "who"
  assert_eq "Doing robin personal $s/fleet/identities-archive/robin" "$(entries "$s" 'e["task"]+" "+e["project"]+" "+e["where"]')" "what and where"
}

test_archive_causes() {
  local s; s=$(setup)
  agent "$s" self1 ""; agent "$s" sched1 ""; agent "$s" sleepy ""
  fc "$s" submit agent-archive '{"name":"self1","by":"agent"}' --id a1 --by agent:self1 --wait 0 >/dev/null
  fc "$s" submit agent-archive '{"name":"sched1","by":"scheduled"}' --id a2 --by agent:sched1 --wait 0 >/dev/null
  fc "$s" submit agent-archive '{"name":"sleepy","dormant":true,"idleFor":1}' --id a3 --wait 0 >/dev/null
  touch -d '2 days ago' "$s/fleet/identities/sleepy"
  serve_once "$s"
  assert_eq $'self1 {"agent": "self1"}\nsched1 {"agent": "sched1", "reason": "nothing to report"}\nsleepy {"reason": "sleep sweep"}' \
    "$(entries "$s" 'e["agent"]+" "+json.dumps(e["by"],sort_keys=True)')" "each cause"
}

test_project_and_role_archives_name_what_took_the_agent() {
  local s; s=$(setup)
  project "$s" later; agent "$s" sparrow later
  fc "$s" submit project-archive '{"slug":"later","expected":{"projects":["later"],"agents":["sparrow"],"apps":[]},"asker":"riley"}' \
    --id p1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq '{"user": "riley", "with_project": "later"}' "$(entries "$s" 'e["by"]')" "with its project"
  local r; r=$(setup)
  mkdir -p "$r/fleet/roles/eng"; printf -- '---\ndisplayName: Eng\n---\n' > "$r/fleet/roles/eng/eng.md"
  mkdir -p "$r/fleet/identities/ann"; printf -- '---\nroles: [eng]\ntask: "Ann work"\n---\n' > "$r/fleet/identities/ann/ann.md"
  fc "$r" submit role-archive '{"name":"eng","expected":{"agents":["ann"]},"asker":"riley"}' --id r1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$r"
  assert_eq 'ann {"user": "riley", "with_role": "eng"}' "$(entries "$r" 'e["agent"]+" "+json.dumps(e["by"],sort_keys=True)')" "with its role"
}

test_unarchive_logged_once_when_really_back() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/identities-archive/robin"
  printf -- '---\nroles: []\ntask: "Insurance claim"\nproject: personal\n---\n' > "$s/fleet/identities-archive/robin/robin.md"
  fc "$s" submit agent-unarchive '{"name":"robin","asker":"riley"}' --id u1 --by user:u-test-1 --wait 0 >/dev/null
  fc "$s" submit agent-unarchive '{"name":"robin"}' --id u2 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq 0 "$(count "$s")" "nothing until it's back"
  mv "$s/fleet/identities-archive/robin" "$s/fleet/identities/robin"   # the supervisor brings it back
  fc "$s" finish u1 done --result '{"name":"robin"}' >/dev/null
  fc "$s" finish u2 done --result '{"name":"robin"}' >/dev/null
  assert_eq "unarchived" "$(entries "$s")" "one entry for one return"
  assert_eq "{\"user\": \"riley\"} Insurance claim personal $s/fleet/identities/robin" \
    "$(entries "$s" 'json.dumps(e["by"])+" "+e["task"]+" "+e["project"]+" "+e["where"]')" "who, what, where"
}

test_moves_and_pins() {
  local s; s=$(setup)
  project "$s" work; project "$s" work-takoyaki; agent "$s" finch work
  fc "$s" submit agent-project '{"name":"finch","project":"work-takoyaki","asker":"riley"}' --id m1 --by user:u-test-1 --wait 0 >/dev/null
  fc "$s" submit agent-project '{"name":"finch","project":"work-takoyaki"}' --id m2 --by agent:finch --wait 0 >/dev/null
  fc "$s" submit agent-pin '{"name":"finch","pinned":true}' --id p1 --by agent:finch --wait 0 >/dev/null
  fc "$s" submit agent-project '{"name":"finch","project":"work","birth":true}' --id b1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq $'work-takoyaki work {"user": "riley"}\nNone work-takoyaki {"agent": "finch"}' \
    "$(entries "$s" 'str(e["project"])+" "+str(e["was"])+" "+json.dumps(e["by"],sort_keys=True)')" \
    "a move, a no-op move, a pin out of the project; filing a newborn isn't a move"
}

test_change_goes_ahead_when_the_log_cant_be_written() {
  local s; s=$(setup)
  [ "$(id -u)" = 0 ] && return 0
  agent "$s" robin ""
  mkdir -p "$s/fleet/activity"; chmod 500 "$s/fleet/activity"
  fc "$s" submit agent-archive '{"name":"robin"}' --id a1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  chmod 700 "$s/fleet/activity"
  [ -f "$s/fleet/identities/robin/.archiving" ] || fail "archive claimed anyway"
}

test_a_return_after_a_missed_archive_entry_is_still_logged() {
  local s; s=$(setup)
  agent "$s" robin ""
  touch "$s/fleet/identities/robin/.unarchive-logged"   # it came back once before
  mkdir -p "$s/fleet/activity"; chmod 500 "$s/fleet/activity"
  [ "$(id -u)" = 0 ] && { chmod 700 "$s/fleet/activity"; return 0; }
  fc "$s" submit agent-archive '{"name":"robin"}' --id a1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  chmod 700 "$s/fleet/activity"
  assert_absent "$s/fleet/identities/robin/.unarchive-logged" "the archive clears the return marker even though its entry was missed"
  rm -f "$s/fleet/identities/robin/.archiving"
  fc "$s" submit agent-unarchive '{"name":"robin"}' --id u1 --by user:u-test-1 --wait 0 >/dev/null 2>&1
  # (the agent is live here; the finish path is what matters)
  python3 - "$s/fleet/.changes/background/u1.json" <<'PY' 2>/dev/null
import json, os, sys
os.makedirs(os.path.dirname(sys.argv[1]), exist_ok=True)
json.dump({"id": "u1", "seq": 9, "kind": "agent-unarchive", "args": {"name": "robin"}, "by": {"user": "u-test-1"}}, open(sys.argv[1], "w"))
PY
  fc "$s" finish u1 done --result '{"name":"robin"}' >/dev/null
  assert_eq "unarchived" "$(entries "$s")" "the new return is logged"
}

test_a_newborn_archived_before_launch_is_created_then_archived() {
  local s; s=$(setup)
  agent "$s" quick ""
  printf '{"user":"riley"}' > "$s/fleet/identities/quick/.created-by"
  fc "$s" submit agent-archive '{"name":"quick","asker":"riley"}' --id a1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq $'created\narchived' "$(entries "$s")" "created comes first"
  assert_absent "$s/fleet/identities/quick/.created-by" "the note doesn't go into the archive"
}

test_a_note_that_cant_be_removed_is_logged_once() {
  local s; s=$(setup)
  [ "$(id -u)" = 0 ] && return 0
  agent "$s" stuck ""
  printf '{}' > "$s/fleet/identities/stuck/.created-by"
  chmod 555 "$s/fleet/identities/stuck"
  fa "$s" created stuck 2>/dev/null; fa "$s" created stuck 2>/dev/null
  chmod 755 "$s/fleet/identities/stuck"
  assert_eq "created" "$(entries "$s")" "once"
}

test_created_reports_a_missed_entry() {
  local s; s=$(setup)
  [ "$(id -u)" = 0 ] && return 0
  agent "$s" heron ""
  printf '{}' > "$s/fleet/identities/heron/.created-by"
  mkdir -p "$s/fleet/activity"; chmod 500 "$s/fleet/activity"
  fa "$s" created heron 2>/dev/null; local rc=$?
  chmod 700 "$s/fleet/activity"
  assert_eq 1 "$rc" "a missed entry is a failure, so the supervisor says so"
  [ -f "$s/fleet/identities/heron/.created-by" ] || fail "the note stays for the next pass"
}

test_a_big_archive_writes_its_entries_after_the_change() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/roles/eng"; printf -- '---\ndisplayName: Eng\n---\n' > "$s/fleet/roles/eng/eng.md"
  local names=() i
  for i in 1 2 3 4 5 6; do
    mkdir -p "$s/fleet/identities/e$i"; printf -- '---\nroles: [eng]\ntask: "e%s"\n---\n' "$i" > "$s/fleet/identities/e$i/e$i.md"; names+=("\"e$i\"")
  done
  local list; list=$(IFS=,; printf '%s' "${names[*]}")
  fc "$s" submit role-archive "{\"name\":\"eng\",\"expected\":{\"agents\":[$list]}}" --id r1 --by user:u-test-1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq 6 "$(count "$s")" "one entry per agent"
}

test_the_agents_own_background_jobs_start_turns() {
  local s; s=$(setup)
  local n=$'<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>t1</tool-use-id>\n<output-file>/tmp/x.output</output-file>\n<status>completed</status>\n<summary>Background command "build" completed (exit code 0)</summary>\n</task-notification>'
  hook "$s" finch UserPromptSubmit "$n"; hook "$s" finch Stop
  assert_eq $'message {"background": "command"}\nreply' "$(entries "$s" 'e["kind"]+(" "+json.dumps(e["from"]) if "from" in e else "")')" "its turn is logged and answered"
  hook "$s" finch UserPromptSubmit "$n"$'\nand also this'
  assert_eq "app" "$(entries "$s" 'e.get("from",{}).get("via","")' | tail -1)" "typed text after it still counts"
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>t2</tool-use-id>\n<output-file>/tmp/a.output</output-file>\n<status>completed</status>\n<summary>Agent "Unbiased code review" finished</summary>\n<note>x</note>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<task-id>m1</task-id>\n<summary>Monitor event: "new commits"</summary>\n<event>2d169f75 ci: tidy</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<task-id>b8</task-id>\n<task-id>b9</task-id>\n<status>stopped</status>\n<summary>2 background shell command tasks didn\'t finish before the previous session ended</summary>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<task-id>k1</task-id>\n<status>completed</status>\n<summary>MCP task k1 completed</summary>\n</task-notification>'
  assert_eq $'agent\nmonitor\ncommand\nother' "$(entries "$s" 'e.get("from",{}).get("background","")' | tail -4)" "each kind of job"
}

test_a_newborns_first_load_is_its_first_message() {
  local s; s=$(setup)
  agent "$s" sched-1 ""; printf '{"scheduled":"daily-check","sensor":true}' > "$s/fleet/identities/sched-1/.created-by"
  agent "$s" spawned ""; printf '{"agent":"heron"}' > "$s/fleet/identities/spawned/.created-by"
  agent "$s" mine ""; printf '{"user":"riley"}' > "$s/fleet/identities/mine/.created-by"
  fa "$s" created sched-1; fa "$s" created spawned; fa "$s" created mine
  for a in sched-1 spawned mine; do hook "$s" "$a" UserPromptSubmit "/id $a"; hook "$s" "$a" Stop; done
  assert_eq $'sched-1 message {"scheduled": "daily-check", "sensor": true}\nsched-1 reply\nspawned message {"agent": "heron", "via": "spawn"}\nspawned reply\nmine message {"notice": "load"}\nmine reply' \
    "$(entries "$s" 'e["agent"]+" "+e["kind"]+(" "+json.dumps(e["from"],sort_keys=True) if "from" in e else "")' | grep -v created)" \
    "scheduled and spawned first loads carry who started them; a person's new agent's load is a plain load"
  hook "$s" sched-1 UserPromptSubmit "/id sched-1"
  assert_eq '{"notice": "load"}' "$(entries "$s" 'json.dumps(e.get("from"))' | tail -1)" "only the first load is its instructions"
}

printf 'fleet-activity\n'
for t in $(declare -F | awk '{print $3}' | grep '^test_'); do run_test "$t"; done
printf '===============================\nPASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then printf 'Failures:\n'; printf '  - %s\n' "${FAILURES[@]}"; exit 1; fi
exit 0
