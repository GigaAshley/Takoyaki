#!/usr/bin/env bash
# Tests for substrate/scripts/shared-folder-check.py — the after-action check
# that tells an agent when it broke a shared role's or skill's rules.
#
# Each test gets a scratch $HOME with a shared-items list, an identity file
# and shared folders, then drives the hook the way Claude Code does: a
# PreToolUse payload, some file changes, then a PostToolUse payload.
#
# Run from the repo root:  bash substrate/scripts/tests/shared-folder-check.test.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${SCRIPT:-$HERE/../shared-folder-check.py}"
PASS=0
FAIL=0
FAILURES=()

ok()   { PASS=$((PASS + 1)); echo "PASS  $1"; }
bad()  { FAIL=$((FAIL + 1)); FAILURES+=("$1"); echo "FAIL  $1${2:+ — $2}"; }

setup() {
  T="$(mktemp -d)"
  export HOME="$T"
  export FLEET_IDENTITY="agent1"
  mkdir -p "$T/fleet/identities/agent1" "$T/fleet/identities/agent2" "$T/fleet/host" "$T/fleet/roles/helper" "$T/fleet/skills/demo"
  printf -- '---\nroles: [helper]\n---\n' > "$T/fleet/identities/agent1/agent1.md"
  printf -- '---\nroles: [other]\n---\n' > "$T/fleet/identities/agent2/agent2.md"
  printf '# helper\n' > "$T/fleet/roles/helper/helper.md"
  printf 'skill\n' > "$T/fleet/skills/demo/SKILL.md"
  N=0
}
teardown() { [ -n "${T:-}" ] && [ -d "$T" ] && rm -rf -- "$T"; }

sha() { sha256sum "$1" | cut -d' ' -f1; }

# write_list <helper sendsBack true|false> [bytes limit] — demo skill always sends back.
write_list() {
  local sends="$1" limit="${2:-1000}"
  local manifest=""
  if [ "$sends" = false ]; then
    manifest=",\"manifest\":{\"helper.md\":\"$(sha "$T/fleet/roles/helper/helper.md")\"}"
  fi
  cat > "$T/fleet/host/instance-wide.json" <<EOF
{"limits":{"files":20,"bytes":$limit},"items":[
 {"kind":"role","name":"helper","folder":"fleet/roles/helper","sendsBack":$sends,"sendBackHosts":["alpha","beta"]$manifest},
 {"kind":"skill","name":"demo","folder":"fleet/skills/demo","sendsBack":true,"sendBackHosts":["alpha"]}]}
EOF
}

# step <command run "during" the tool call> — prints the hook's notice text (empty if none).
step() {
  N=$((N + 1))
  printf '{"hook_event_name":"PreToolUse","tool_use_id":"t%d","tool_name":"Bash"}' "$N" | python3 "$SCRIPT"
  eval "$1"
  printf '{"hook_event_name":"PostToolUse","tool_use_id":"t%d","tool_name":"Bash"}' "$N" | python3 "$SCRIPT" \
    | python3 -c 'import sys,json; d=sys.stdin.read().strip(); print(json.loads(d)["hookSpecificOutput"]["additionalContext"] if d else "")'
}

big() { head -c "$2" /dev/zero > "$1"; }

t_no_list_does_nothing() {
  setup
  local out; out=$(step "big \$HOME/fleet/roles/helper/huge 5000")
  [ -z "$out" ] && [ ! -d "$T/fleet/identities/agent1/shared-folder-check" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_empty_list_does_nothing() {
  setup; : > "$T/fleet/host/instance-wide.json"
  local out; out=$(step "big \$HOME/fleet/roles/helper/huge 5000")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_under_limit_is_quiet() {
  setup; write_list true
  local out; out=$(step "printf 'notes\n' > \$HOME/fleet/roles/helper/notes.md")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_over_limit_tells_the_agent_once() {
  setup; write_list true
  local out; out=$(step "mkdir -p \$HOME/fleet/roles/helper/data && big \$HOME/fleet/roles/helper/data/blob 5000")
  if [[ "$out" == *"Your last step pushed the shared role 'helper'"* && "$out" == *"data/ (+"* && "$out" == *"won't sync"* ]]; then
    ok "${FUNCNAME[0]}: told"
  else
    bad "${FUNCNAME[0]}: told" "$out"
  fi
  out=$(step "true")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: not repeated" || bad "${FUNCNAME[0]}: not repeated" "$out"
  out=$(step "big \$HOME/fleet/roles/helper/data/blob2 100")
  [[ "$out" == *"over its limit"* ]] && ok "${FUNCNAME[0]}: told again when worse" || bad "${FUNCNAME[0]}: told again when worse" "$out"
  out=$(step "rm -rf \$HOME/fleet/roles/helper/data")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: quiet when fixed" || bad "${FUNCNAME[0]}: quiet when fixed" "$out"
  out=$(step "big \$HOME/fleet/roles/helper/again 5000")
  [[ "$out" == *"over its limit"* ]] && ok "${FUNCNAME[0]}: told when it comes back" || bad "${FUNCNAME[0]}: told when it comes back" "$out"
  teardown
}

t_trimmed_but_still_over_then_grown_is_told() {
  setup; write_list true
  step "big \$HOME/fleet/roles/helper/a 1500" >/dev/null
  step "big \$HOME/fleet/roles/helper/a 1100" >/dev/null
  local out; out=$(step "big \$HOME/fleet/roles/helper/b 200")
  [[ "$out" == *"Your last step pushed"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_overlapping_action_is_worded_as_such() {
  setup; write_list true
  printf '{"hook_event_name":"PreToolUse","tool_use_id":"long-running"}' | python3 "$SCRIPT"   # e.g. a helper still at work
  local out; out=$(step "big \$HOME/fleet/roles/helper/x 5000")
  [[ "$out" == *"or another action of yours running alongside it"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_left_behind_snapshot_is_not_an_overlap() {
  setup; write_list true
  printf '{"hook_event_name":"PreToolUse","tool_use_id":"interrupted"}' | python3 "$SCRIPT"
  touch -d '20 minutes ago' "$T/fleet/identities/agent1/shared-folder-check/pre/interrupted.json"
  local out; out=$(step "big \$HOME/fleet/roles/helper/x 5000")
  [[ "$out" == *"Your last step pushed"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_odd_names_dont_count() {
  setup; write_list true
  export ODD1="$T/fleet/roles/helper/back\\slash" ODD2="$T/fleet/roles/helper/new
line"
  local out; out=$(step 'big "$ODD1" 5000 && big "$ODD2" 5000')
  if [ -z "$out" ] && [ -f "$ODD1" ] && [ -f "$ODD2" ]; then ok "${FUNCNAME[0]}"; else bad "${FUNCNAME[0]}" "$out"; fi
  unset ODD1 ODD2
  teardown
}

t_already_over_and_not_grown_is_quiet() {
  setup; write_list true
  big "$T/fleet/roles/helper/old" 5000
  local out; out=$(step "true")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: nothing done" || bad "${FUNCNAME[0]}: nothing done" "$out"
  out=$(step "big \$HOME/fleet/roles/helper/old 4000")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: shrinking" || bad "${FUNCNAME[0]}: shrinking" "$out"
  teardown
}

t_skipped_things_dont_count() {
  setup; write_list true
  local out; out=$(step "mkdir -p \$HOME/fleet/roles/helper/repo/.git \$HOME/fleet/roles/helper/node_modules/x && big \$HOME/fleet/roles/helper/repo/.git/pack 9000 && big \$HOME/fleet/roles/helper/node_modules/x/a 9000 && big \$HOME/fleet/roles/helper/notes.md~ 9000 && big \$HOME/fleet/roles/helper/f.conflict-beta-1 9000")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_symlinks_dont_count() {
  setup; write_list true
  big "$T/elsewhere" 9000
  local out; out=$(step "ln -s \$HOME/elsewhere \$HOME/fleet/roles/helper/link")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_file_count_limit() {
  setup; write_list true 100000
  local out; out=$(step "for i in \$(seq 1 25); do echo \$i > \$HOME/fleet/roles/helper/f\$i; done")
  [[ "$out" == *"in 26 files; the limit is"*"and 20 files"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_between_steps_told_as_such_to_holders_only() {
  setup; write_list true
  step "true" >/dev/null
  FLEET_IDENTITY=agent2 step "true" >/dev/null
  big "$T/fleet/roles/helper/bg-output" 5000   # e.g. a background command
  local out; out=$(step "true")
  [[ "$out" == *"Since your last step, the shared role 'helper'"* && "$out" == *"background command"* ]] \
    && ok "${FUNCNAME[0]}: holder told" || bad "${FUNCNAME[0]}: holder told" "$out"
  out=$(FLEET_IDENTITY=agent2 step "true")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: non-holder quiet" || bad "${FUNCNAME[0]}: non-holder quiet" "$out"
  teardown
}

t_shared_skill_between_steps_reaches_any_agent() {
  setup; write_list true
  FLEET_IDENTITY=agent2 step "true" >/dev/null
  big "$T/fleet/skills/demo/blob" 5000
  local out; out=$(FLEET_IDENTITY=agent2 step "true")
  [[ "$out" == *"Since your last step, the shared skill 'demo'"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_readonly_edit_is_told_an_admin_changes_it() {
  setup; write_list false
  local out; out=$(step "printf 'changed\n' >> \$HOME/fleet/roles/helper/helper.md && echo x > \$HOME/fleet/roles/helper/new.md")
  if [[ "$out" == *"doesn't send changes back"* && "$out" == *"helper.md (edited)"* && "$out" == *"new.md (added)"* && "$out" == *"It can't be changed from this machine: an admin changes it in the app."* && "$out" != *"alpha"* && "$out" != *"instead"* ]]; then
    ok "${FUNCNAME[0]}: told"
  else
    bad "${FUNCNAME[0]}: told" "$out"
  fi
  out=$(step "true")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: not repeated" || bad "${FUNCNAME[0]}: not repeated" "$out"
  out=$(step "printf 'more\n' >> \$HOME/fleet/roles/helper/helper.md")
  [ -z "$out" ] && ok "${FUNCNAME[0]}: same file not repeated" || bad "${FUNCNAME[0]}: same file not repeated" "$out"
  teardown
}

t_readonly_sync_putting_back_is_not_the_agent() {
  setup; write_list false
  local master; master="$(cat "$T/fleet/roles/helper/helper.md")"
  printf 'local drift\n' > "$T/fleet/roles/helper/helper.md"
  # The sync puts the master back while the agent's step runs.
  local out; out=$(step "printf '%s\n' '$master' > \$HOME/fleet/roles/helper/helper.md")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_readonly_told_again_after_put_back() {
  setup; write_list false
  local master; master="$(cat "$T/fleet/roles/helper/helper.md")"
  step "echo edit >> \$HOME/fleet/roles/helper/helper.md" >/dev/null
  printf '%s\n' "$master" > "$T/fleet/roles/helper/helper.md"   # the sync undid it
  step "true" >/dev/null
  local out; out=$(step "echo edit >> \$HOME/fleet/roles/helper/helper.md")
  [[ "$out" == *"helper.md (edited)"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_readonly_removal() {
  setup; write_list false
  local out; out=$(step "rm \$HOME/fleet/roles/helper/helper.md")
  [[ "$out" == *"helper.md (removed)"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_readonly_no_sendback_machines() {
  setup; write_list false
  python3 - "$T/fleet/host/instance-wide.json" <<'EOF'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["items"][0]["sendBackHosts"] = []; json.dump(d, open(p, "w"))
EOF
  local out; out=$(step "echo x > \$HOME/fleet/roles/helper/new.md")
  [[ "$out" == *"It can't be changed from this machine: an admin changes it in the app."* && "$out" != *"No machine"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_no_identity_does_nothing() {
  setup; write_list true
  local out; out=$(FLEET_IDENTITY= step "big \$HOME/fleet/roles/helper/huge 5000")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

t_failed_tool_still_checked() {
  setup; write_list true
  N=$((N + 1))
  printf '{"hook_event_name":"PreToolUse","tool_use_id":"f1"}' | python3 "$SCRIPT"
  big "$T/fleet/roles/helper/half-written" 5000
  local raw; raw=$(printf '{"hook_event_name":"PostToolUseFailure","tool_use_id":"f1"}' | python3 "$SCRIPT")
  [[ "$raw" == *'"hookEventName": "PostToolUseFailure"'* && "$raw" == *"over its limit"* ]] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$raw"
  teardown
}

t_garbled_list_does_nothing() {
  setup; printf '{not json' > "$T/fleet/host/instance-wide.json"
  local out; out=$(step "big \$HOME/fleet/roles/helper/huge 5000")
  [ -z "$out" ] && ok "${FUNCNAME[0]}" || bad "${FUNCNAME[0]}" "$out"
  teardown
}

for t in $(declare -F | awk '{print $3}' | grep '^t_'); do "$t"; done

echo
echo "==============================="
echo "PASS: $PASS  FAIL: $FAIL"
if [ "$FAIL" -gt 0 ]; then
  echo "Failures:"
  for f in "${FAILURES[@]}"; do echo "  - $f"; done
  exit 1
fi
exit 0
