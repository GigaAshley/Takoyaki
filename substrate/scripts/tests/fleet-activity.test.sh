#!/usr/bin/env bash
# shellcheck shell=bash
#
# Test driver for substrate/scripts/fleet-activity — the machine's activity log — and the
# places that write it:
#   - reading: a bookmark per reader, kept on disk and moved as it reads; reading from an
#     entry number moves nothing; readers don't disturb each other
#   - the running number survives a lost counter; entries past 90 days drop off
#   - the hook: who a message came from (typed in the app, a person or agent over relay,
#     a wake-up, a sensor), machinery skipped, a normal finish logged as a reply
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
  printf 'People on this machine\n\n- ashley · relay ID @ashley:example.net · time zone America/New_York\n' \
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
  payload=$(python3 -c 'import json,sys; print(json.dumps({"hook_event_name": sys.argv[1], "prompt": sys.argv[2]}))' "$3" "${4:-}")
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
  assert_eq "1 2" "$(fa "$s" read --as aqua | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "first read: everything"
  assert_eq "" "$(fa "$s" read --as aqua)" "second read: nothing new"
  fa "$s" record reply heron
  assert_eq "3" "$(fa "$s" read --as aqua | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "only what's new"
  assert_eq "3" "$(tr -d '\n' < "$s/fleet/activity/readers/aqua")" "bookmark on disk"
}

test_readers_keep_separate_bookmarks() {
  local s; s=$(setup)
  fa "$s" record reply finch
  fa "$s" read --as aqua >/dev/null
  assert_eq 1 "$(fa "$s" read --as bilbo | grep -c .)" "another reader still gets it"
  assert_eq 0 "$(fa "$s" read --as aqua | grep -c .)" "aqua's bookmark untouched"
}

test_read_from_a_number_moves_no_bookmark() {
  local s; s=$(setup)
  fa "$s" record reply a1; fa "$s" record reply a2; fa "$s" record reply a3
  fa "$s" read --as aqua >/dev/null
  assert_eq "2 3" "$(fa "$s" read --from 2 | python3 -c 'import json,sys; print(" ".join(str(json.loads(l)["seq"]) for l in sys.stdin))')" "from 2 onward"
  assert_eq "3" "$(tr -d '\n' < "$s/fleet/activity/readers/aqua")" "bookmark unchanged"
}

test_read_needs_a_reader_or_a_number() {
  local s; s=$(setup)
  fa "$s" read >/dev/null 2>&1; assert_eq 2 "$?" "bare read is a usage error"
  fa "$s" read --as "../x" >/dev/null 2>&1; assert_eq 2 "$?" "a reader name can't be a path"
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
  assert_eq "new" "$(entries "$s" 'e["agent"]')" "the 2020 entry is gone"
  assert_eq "2" "$(entries "$s" 'e["seq"]')" "numbers keep going"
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
  hook "$s" finch UserPromptSubmit "$(relay_event @ashley:example.net '!r1:example.net')"
  hook "$s" finch UserPromptSubmit "$(relay_event @aqua:example.net '!r2:example.net')"
  assert_eq $'{"room": "!r1:example.net", "user": "ashley", "via": "relay"}\n{"agent": "aqua", "room": "!r2:example.net", "via": "relay"}' \
    "$(entries "$s" 'e["from"]')" "person, then agent"
}

test_hook_wakeups_and_sensors() {
  local s; s=$(setup)
  local env='<task-notification>\n<summary>Ambient watcher event (finch) — delivered by agent-supervisor</summary>\n<event>%s</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit "$(printf "$env" '⏰ [scheduled: standup-check @ 2026-12-15T14:00:00Z] Check the board')"
  hook "$s" finch UserPromptSubmit "$(printf "$env" '📡 [sensor: inbox-watch @ 2026-12-15T14:00:00Z] Triage — findings: 2 new')"
  hook "$s" finch UserPromptSubmit "$(printf "$env" '📡 [sensor broken: inbox-watch @ 2026-12-15T14:00:00Z] … — Read it')"
  assert_eq $'{"wakeup": "standup-check"}\n{"sensor": "inbox-watch"}\n{"sensor": "inbox-watch"}' "$(entries "$s" 'e["from"]')" "named"
}

test_hook_skips_machinery() {
  local s; s=$(setup)
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>Compaction done (finch) — delivered by agent-supervisor</summary>\n<event>done</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>Background work check (finch) — delivered by agent-supervisor</summary>\n<event>x</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit $'<task-notification>\n<summary>App moved — delivered by the app</summary>\n<event>x</event>\n</task-notification>'
  hook "$s" finch UserPromptSubmit "/compact keep the campaign"
  hook "$s" finch UserPromptSubmit "/id finch"
  assert_eq 0 "$(count "$s")" "nothing logged"
  hook "$s" finch UserPromptSubmit "/id save"
  assert_eq 1 "$(count "$s")" "a person's /id save is a message"
}

test_hook_reply_on_stop_only_in_fleet_sessions() {
  local s; s=$(setup)
  hook "$s" finch Stop
  hook "$s" "" Stop
  hook "$s" finch StopFailure
  assert_eq "reply" "$(entries "$s")" "one reply, for the fleet agent's normal finish"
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
  printf '{"agent":"aqua"}' > "$s/fleet/identities/heron/.created-by"
  agent "$s" sched-1 ""
  printf '{"scheduled":"disk-filling-up","sensor":true}' > "$s/fleet/identities/sched-1/.created-by"
  (
    export AGENT_SUPERVISOR_LIB_ONLY=1 AGENT_IDENTITIES_DIR="$s/fleet/identities" AGENT_FLEET_ACTIVITY_BIN="$FA"
    # shellcheck source=/dev/null
    source "$SUPERVISOR" >/dev/null 2>&1
    log() { :; }
    log_created_agents
  )
  assert_eq $'heron {"agent": "aqua"} Doing heron work\nsched-1 {"scheduled": "disk-filling-up", "sensor": true} Doing sched-1 None' \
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
  fc "$s" submit agent-archive '{"name":"robin","asker":"ashley"}' --id a1 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  serve_once "$s"
  assert_eq "archived" "$(entries "$s")" "one archive entry"
  assert_eq '{"user": "ashley"}' "$(entries "$s" 'e["by"]')" "who"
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
  fc "$s" submit project-archive '{"slug":"later","expected":{"projects":["later"],"agents":["sparrow"],"apps":[]},"asker":"ashley"}' \
    --id p1 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  serve_once "$s"
  assert_eq '{"user": "ashley", "with_project": "later"}' "$(entries "$s" 'e["by"]')" "with its project"
  local r; r=$(setup)
  mkdir -p "$r/fleet/roles/eng"; printf -- '---\ndisplayName: Eng\n---\n' > "$r/fleet/roles/eng/eng.md"
  mkdir -p "$r/fleet/identities/ann"; printf -- '---\nroles: [eng]\ntask: "Ann work"\n---\n' > "$r/fleet/identities/ann/ann.md"
  fc "$r" submit role-archive '{"name":"eng","expected":{"agents":["ann"]},"asker":"ashley"}' --id r1 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  serve_once "$r"
  assert_eq 'ann {"user": "ashley", "with_role": "eng"}' "$(entries "$r" 'e["agent"]+" "+json.dumps(e["by"],sort_keys=True)')" "with its role"
}

test_unarchive_logged_once_when_really_back() {
  local s; s=$(setup)
  mkdir -p "$s/fleet/identities-archive/robin"
  printf -- '---\nroles: []\ntask: "Insurance claim"\nproject: personal\n---\n' > "$s/fleet/identities-archive/robin/robin.md"
  fc "$s" submit agent-unarchive '{"name":"robin","asker":"ashley"}' --id u1 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  fc "$s" submit agent-unarchive '{"name":"robin"}' --id u2 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  serve_once "$s"
  assert_eq 0 "$(count "$s")" "nothing until it's back"
  mv "$s/fleet/identities-archive/robin" "$s/fleet/identities/robin"   # the supervisor brings it back
  fc "$s" finish u1 done --result '{"name":"robin"}' >/dev/null
  fc "$s" finish u2 done --result '{"name":"robin"}' >/dev/null
  assert_eq "unarchived" "$(entries "$s")" "one entry for one return"
  assert_eq "{\"user\": \"ashley\"} Insurance claim personal $s/fleet/identities/robin" \
    "$(entries "$s" 'json.dumps(e["by"])+" "+e["task"]+" "+e["project"]+" "+e["where"]')" "who, what, where"
}

test_moves_and_pins() {
  local s; s=$(setup)
  project "$s" work; project "$s" work-takoyaki; agent "$s" finch work
  fc "$s" submit agent-project '{"name":"finch","project":"work-takoyaki","asker":"ashley"}' --id m1 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  fc "$s" submit agent-project '{"name":"finch","project":"work-takoyaki"}' --id m2 --by agent:finch --wait 0 >/dev/null
  fc "$s" submit agent-pin '{"name":"finch","pinned":true}' --id p1 --by agent:finch --wait 0 >/dev/null
  fc "$s" submit agent-project '{"name":"finch","project":"work","birth":true}' --id b1 --wait 0 >/dev/null
  serve_once "$s"
  assert_eq $'work-takoyaki work {"user": "ashley"}\nNone work-takoyaki {"agent": "finch"}' \
    "$(entries "$s" 'str(e["project"])+" "+str(e["was"])+" "+json.dumps(e["by"],sort_keys=True)')" \
    "a move, a no-op move, a pin out of the project; filing a newborn isn't a move"
}

test_change_goes_ahead_when_the_log_cant_be_written() {
  local s; s=$(setup)
  [ "$(id -u)" = 0 ] && return 0
  agent "$s" robin ""
  mkdir -p "$s/fleet/activity"; chmod 500 "$s/fleet/activity"
  fc "$s" submit agent-archive '{"name":"robin"}' --id a1 --by user:JqbJ5OmBQhQ --wait 0 >/dev/null
  serve_once "$s"
  chmod 700 "$s/fleet/activity"
  [ -f "$s/fleet/identities/robin/.archiving" ] || fail "archive claimed anyway"
}

printf 'fleet-activity\n'
for t in $(declare -F | awk '{print $3}' | grep '^test_'); do run_test "$t"; done
printf '===============================\nPASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then printf 'Failures:\n'; printf '  - %s\n' "${FAILURES[@]}"; exit 1; fi
exit 0
