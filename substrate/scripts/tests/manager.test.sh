#!/usr/bin/env bash
# shellcheck shell=bash
#
# Test driver for the manager skill's tools — substrate/scripts/fleet and
# substrate/skills/manager/log-watch:
#   - other machines come only from the owner's ~/fleet/machines.conf; no file = this
#     machine only; a line naming this machine is skipped; the target defaults to root@
#   - log-watch tells times in the time zone of the person the agent works for (the
#     people file), falling back to the first person, then the machine's own zone
#   - `fleet list` and `log-watch --once` work on a machine with no machine list
#   - log-watch fails loudly when it can't find targets.txt, never following everyone
#
# Usage: bash substrate/scripts/tests/manager.test.sh   (from repo root)

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
FLEET="$REPO_ROOT/substrate/scripts/fleet"
LOGWATCH="$REPO_ROOT/substrate/skills/manager/log-watch"
FA="$REPO_ROOT/substrate/scripts/fleet-activity"

PASS=0
FAIL=0
FAILURES=()
CURRENT_TEST=""

fail() { FAILURES+=("${CURRENT_TEST:-unknown}: ${1:-unknown failure}"); FAIL=$((FAIL + 1)); }
assert_eq() { [ "$1" = "$2" ] || fail "${3:-assert_eq}: expected='$1' got='$2'"; }

run_test() {
  local fn="$1" before=$FAIL
  CURRENT_TEST="$fn"
  "$fn"
  if [ "$FAIL" -eq "$before" ]; then PASS=$((PASS + 1)); printf '  OK   %s\n' "$fn"; else printf '  FAIL %s\n' "$fn"; fi
}

# A fake machine: HOME with a host name, one agent, and fleet-activity installed.
mk_home() {
  local h; h=$(mktemp -d)
  mkdir -p "$h/fleet/host" "$h/fleet/identities/boss/wakeups/log-watch/sensor" "$h/.local/bin"
  echo "here" > "$h/fleet/host/name"
  printf -- '---\nroles: []\nusers:\n  - bob\n---\n# boss\n' > "$h/fleet/identities/boss/boss.md"
  cp "$FA" "$h/.local/bin/fleet-activity"
  echo "$h"
}

# Run a python expression against one of the tools loaded as a module.
py() {
  local home="$1" tool="$2" expr="$3"
  HOME="$home" python3 -I -c "
import importlib.machinery, importlib.util, sys
loader = importlib.machinery.SourceFileLoader('t', sys.argv[1])
spec = importlib.util.spec_from_loader('t', loader)
m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print($expr)" "$tool"
}

test_no_machine_list_means_this_machine_only() {
  local h; h=$(mk_home)
  assert_eq "{}" "$(py "$h" "$FLEET" 'm.boxes()')" "fleet with no list"
  assert_eq "False" "$(py "$h" "$FLEET" 'm.cross_host_enabled()')" "fleet cross-host off"
  assert_eq "{}" "$(py "$h" "$LOGWATCH" 'm.boxes()')" "log-watch with no list"
  rm -rf "$h"
}

test_machine_list_is_read_and_self_skipped() {
  local h; h=$(mk_home)
  printf '# my machines\nhere  ubuntu@10.0.0.1\nwork  ubuntu@10.0.0.2  # office\nlab\n\n  # indented comment\n' > "$h/fleet/machines.conf"
  local want="{'work': 'ubuntu@10.0.0.2', 'lab': 'root@lab'}"
  assert_eq "$want" "$(py "$h" "$FLEET" 'm.boxes()')" "fleet reads the list"
  assert_eq "$want" "$(py "$h" "$LOGWATCH" 'm.boxes()')" "log-watch reads the list the same way"
  rm -rf "$h"
}

test_ssh_target_never_read_as_an_option() {
  local h; h=$(mk_home)
  assert_eq "True" "$(py "$h" "$FLEET" 'm.ssh_cmd("-oProxyCommand=x")[-2:] == ["--", "-oProxyCommand=x"]')" "fleet puts -- before the target"
  rm -rf "$h"
}

test_old_role_list_is_not_read() {
  local h; h=$(mk_home)
  mkdir -p "$h/fleet/roles/manager"
  echo "work ubuntu@10.0.0.2" > "$h/fleet/roles/manager/boxes.conf"
  assert_eq "{}" "$(py "$h" "$FLEET" 'm.boxes()')" "fleet ignores the role's list"
  rm -rf "$h"
}

# The zone log-watch would use for the agent "boss" on machine $1.
zone_of() {
  HOME="$1" python3 -I -c "
import importlib.machinery, importlib.util, os, sys
os.environ['SENSOR_TRIGGER_DIR'] = sys.argv[2]
loader = importlib.machinery.SourceFileLoader('t', sys.argv[1])
spec = importlib.util.spec_from_loader('t', loader)
m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print(m.user_zone())" "$LOGWATCH" "$1/fleet/identities/boss/wakeups/log-watch"
}

test_zone_follows_the_agents_person() {
  local h; h=$(mk_home)
  local ppl="$h/fleet/host/people.md" id="$h/fleet/identities/boss/boss.md"
  printf 'People on this machine\n\n- amy · relay ID @amy:x · time zone Europe/London\n- bob · relay ID @bob:x · time zone Asia/Tokyo\n' > "$ppl"
  assert_eq "Asia/Tokyo" "$(zone_of "$h")" "the agent's own person"
  # the app writes a person with a name set as "<name> (login <login>)"
  printf 'People on this machine\n\n- Amy Pond (login amy) · relay ID @amy:x · time zone Europe/London\n- Bob Smith (login bob) · no relay ID · time zone Asia/Tokyo\n' > "$ppl"
  assert_eq "Asia/Tokyo" "$(zone_of "$h")" "named person"
  # the agent's person has no zone: the machine's own, never someone else's
  printf 'People on this machine\n\n- amy · relay ID @amy:x · time zone Europe/London\n- bob · relay ID @bob:x · time zone not set\n' > "$ppl"
  assert_eq "None" "$(zone_of "$h")" "person without a zone"
  # an agent whose users: aren't in the file, or with no users: list, goes by the first person
  printf -- '---\nusers: [carol]\n---\n' > "$id"
  assert_eq "Europe/London" "$(zone_of "$h")" "users not in the file"
  printf -- '---\nroles: []\n---\n' > "$id"
  assert_eq "Europe/London" "$(zone_of "$h")" "no users list"
  rm -f "$ppl"
  assert_eq "None" "$(zone_of "$h")" "no people file = machine's zone"
  rm -rf "$h"
}

test_tools_run_with_no_machine_list() {
  local h; h=$(mk_home)
  local out rc
  out=$(cd "$h" && HOME="$h" python3 "$FLEET" list --all 2>&1); rc=$?
  assert_eq "0" "$rc" "fleet list exit ($out)"
  case "$out" in *boss*) ;; *) fail "fleet list doesn't show the local agent: $out" ;; esac
  echo '*' > "$h/fleet/identities/boss/wakeups/log-watch/sensor/targets.txt"
  out=$(cd "$h/fleet/identities/boss/wakeups/log-watch/sensor" && HOME="$h" SENSOR_DIR="$PWD" timeout 60 python3 "$LOGWATCH" --once 2>&1); rc=$?
  assert_eq "0" "$rc" "log-watch --once exit ($out)"
  rm -rf "$h"
}

test_missing_targets_file_fails_loudly() {
  local h; h=$(mk_home)
  local w="$h/fleet/identities/boss/wakeups/log-watch" out rc
  echo '*' > "$w/sensor/targets.txt"
  # SENSOR_DIR one folder too high: no targets.txt there
  out=$(cd "$w" && HOME="$h" SENSOR_DIR="$PWD" timeout 60 python3 "$LOGWATCH" --once --agents 2>&1); rc=$?
  assert_eq "1" "$rc" "log-watch exit with no targets file ($out)"
  case "$out" in *"can't read $w/targets.txt"*) ;; *) fail "no error naming the missing file: $out" ;; esac
  rm -rf "$h"
}

echo "manager.test.sh"
run_test test_no_machine_list_means_this_machine_only
run_test test_machine_list_is_read_and_self_skipped
run_test test_ssh_target_never_read_as_an_option
run_test test_old_role_list_is_not_read
run_test test_zone_follows_the_agents_person
run_test test_tools_run_with_no_machine_list
run_test test_missing_targets_file_fails_loudly

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
for f in "${FAILURES[@]+"${FAILURES[@]}"}"; do printf '  - %s\n' "$f"; done
[ "$FAIL" -eq 0 ]
