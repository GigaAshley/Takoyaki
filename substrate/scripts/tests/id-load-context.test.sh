#!/usr/bin/env bash
# shellcheck shell=bash
#
# Hermetic test driver for substrate/scripts/id-load-context.py — the
# UserPromptSubmit hook that hands an `/id <name>` load its identity, role,
# role-skill, scheduled-task, wake-up and project context.
#
# Each test builds a scratch ~/fleet under a temp HOME, feeds the hook a
# UserPromptSubmit payload, and asserts on the additionalContext it emits.
#
# Exits 0 on all-pass; exits 1 on any failure with a diagnostic naming
# the failing test.
#
# Usage: bash substrate/scripts/tests/id-load-context.test.sh
#   Run from the repo root.
#
# Requirements: bash, jq, python3.

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
HOOK="$REPO_ROOT/substrate/scripts/id-load-context.py"

if [ ! -x "$HOOK" ]; then
  printf 'FATAL: hook script not found or not executable at %s\n' "$HOOK" >&2
  exit 1
fi

PASS=0
FAIL=0
FAILED_TESTS=()

fail() {
  FAIL=$((FAIL + 1))
  FAILED_TESTS+=("$1")
  printf 'FAIL: %s — %s\n' "$1" "$2" >&2
}

pass() {
  PASS=$((PASS + 1))
}

SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

# Fresh fleet tree per test.
reset_home() {
  rm -rf "${SCRATCH:?}/home"
  F="$SCRATCH/home/fleet"
  mkdir -p "$F/identities" "$F/roles" "$F/projects" "$F/scheduled-agents/.state"
}

identity() {  # name, frontmatter body lines (already \n-joined)
  mkdir -p "$F/identities/$1"
  printf -- '---\n%s\n---\n\n# %s\n' "$2" "$1" > "$F/identities/$1/$1.md"
}

role() {  # slug, body
  mkdir -p "$F/roles/$1"
  printf -- '---\ndisplayName: %s\n---\n\n%s\n' "$1" "$2" > "$F/roles/$1/$1.md"
}

# Run the hook; prints the additionalContext (empty when the hook is silent).
run_hook() {
  printf '%s' "$(jq -n --arg p "$1" '{prompt: $p}')" \
    | HOME="$SCRATCH/home" "$HOOK" \
    | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
}

assert_contains() {  # test, haystack, needle
  case "$2" in
    *"$3"*) return 0 ;;
  esac
  fail "$1" "expected output to contain: $3"
  return 1
}

assert_not_contains() {
  case "$2" in
    *"$3"*) fail "$1" "expected output NOT to contain: $3"; return 1 ;;
  esac
  return 0
}

# Run the hook as a PostToolUse payload: tool name, skill, args.
run_skill_hook() {  # tool, skill, args, [agent_id]
  printf '%s' "$(jq -n --arg t "$1" --arg s "$2" --arg a "$3" --arg g "${4:-}" \
      '{hook_event_name: "PostToolUse", tool_name: $t, tool_input: {skill: $s, args: $a}}
       + (if $g == "" then {} else {agent_id: $g} end)')" \
    | HOME="$SCRATCH/home" "$HOOK"
}

# ---- tests ----

test_agent_invoked_id_skill() {
  local t=test_agent_invoked_id_skill
  reset_home
  identity alpha 'roles: [keeper]'
  role keeper "keeper directives"
  local raw out
  raw="$(run_skill_hook Skill id Alpha)"
  [ "$(printf '%s' "$raw" | jq -r '.hookSpecificOutput.hookEventName')" = "PostToolUse" ] \
    || { fail $t "hookEventName is not PostToolUse"; return; }
  out="$(printf '%s' "$raw" | jq -r '.hookSpecificOutput.additionalContext')"
  assert_contains $t "$out" "for \`alpha\`" || return
  assert_contains $t "$out" "keeper directives" || return
  # Only the first word of the args names the identity.
  out="$(run_skill_hook Skill id "alpha please" | jq -r '.hookSpecificOutput.additionalContext')"
  assert_contains $t "$out" "for \`alpha\`" || return
  local case_
  for case_ in "Skill|build|alpha|" "Skill|id||" "Skill|id|save|" "Skill|id|nobody|" "Read|id|alpha|" "Skill|id|alpha|sub-1"; do
    IFS='|' read -r tn sk ar ag <<< "$case_"
    if [ -n "$(run_skill_hook "$tn" "$sk" "$ar" "$ag")" ]; then
      fail $t "hook spoke on: $case_"
      return
    fi
  done
  pass
}

test_silent_on_other_prompts() {
  reset_home
  identity alpha 'roles: []'
  local p out
  for p in "hello" "/id" "/id save" "/id reset" "/id archive" "/id nobody" "/idalpha" "/id alpha extra"; do
    out="$(run_hook "$p")"
    if [ -n "$out" ]; then
      fail test_silent_on_other_prompts "hook spoke on prompt: $p"
      return
    fi
  done
  pass
}

test_full_context() {
  local t=test_full_context
  reset_home
  identity alpha 'roles: [keeper, gardener]
project: child'
  role keeper "keeper directives"
  role gardener "gardener directives"
  mkdir -p "$F/roles/keeper/skills/deploy" "$F/roles/keeper/skills/restore" \
    "$F/roles/keeper/skills/empty" "$F/roles/keeper/skills/nofm" "$F/roles/keeper/skills/nodesc" \
    "$F/roles/keeper/skills/.hidden" "$F/roles/keeper/runbooks/old"
  printf -- '---\nname: deploy\ndescription: "Ship the app. Use when told to deploy."\n---\n# Deploy\n' \
    > "$F/roles/keeper/skills/deploy/SKILL.md"
  printf -- '---\nname: restore\ndescription: >-\n  Bring a backup\n  back.\n---\n' \
    > "$F/roles/keeper/skills/restore/SKILL.md"
  printf -- '# No frontmatter\n' > "$F/roles/keeper/skills/nofm/SKILL.md"
  printf -- '---\nname: nodesc\n---\n' > "$F/roles/keeper/skills/nodesc/SKILL.md"
  touch "$F/roles/keeper/skills/stray.txt"
  mkdir -p "$F/scheduled-agents/nightly" "$F/scheduled-agents/other-role"
  printf '{"name":"nightly","enabled":true,"roles":["keeper"],"prompt":"p","schedule":{"type":"daily","at":"02:00"}}' \
    > "$F/scheduled-agents/nightly/scheduled-agent.json"
  printf '{"name":"other","enabled":true,"roles":["stranger"],"prompt":"p","schedule":{"type":"daily","at":"03:00"}}' \
    > "$F/scheduled-agents/other-role/scheduled-agent.json"
  printf '1790000000.5' > "$F/scheduled-agents/.state/nightly.last"
  mkdir -p "$F/identities/alpha/wakeups/ping/.state"
  printf '{"name":"ping","enabled":false,"schedule":{"type":"interval","every":"2h"},"instruction":"x"}' \
    > "$F/identities/alpha/wakeups/ping/wakeup.json"
  printf '1790000000' > "$F/identities/alpha/wakeups/ping/.state/ping.last"
  mkdir -p "$F/projects/parent" "$F/projects/child/notes"
  printf -- '---\ndisplayName: Parent Proj\n---\nparent rules\n' > "$F/projects/parent/project.md"
  printf -- '---\ndisplayName: Child Proj\nparent: parent\n---\nchild rules\n' > "$F/projects/child/project.md"
  touch "$F/projects/child/ref.txt"

  local out
  out="$(run_hook "/id Alpha")"
  assert_contains $t "$out" "for \`alpha\`" || return
  assert_contains $t "$out" "# alpha" || return
  assert_contains $t "$out" "## Role: keeper" || return
  assert_contains $t "$out" "keeper directives" || return
  assert_contains $t "$out" "gardener directives" || return
  assert_contains $t "$out" "Role skills — each is ~/fleet/roles/keeper/skills/<name>/SKILL.md; when one's description fits the situation, read it and follow it:" || return
  assert_contains $t "$out" "- deploy — Ship the app. Use when told to deploy." || return
  assert_contains $t "$out" "- restore — Bring a backup back." || return
  assert_contains $t "$out" "- empty — ⚠️ couldn't be read: it has no readable SKILL.md." || return
  assert_contains $t "$out" "- nofm — ⚠️ couldn't be read: its SKILL.md has no frontmatter block." || return
  assert_contains $t "$out" "- nodesc — ⚠️ couldn't be read: its frontmatter has no description." || return
  assert_not_contains $t "$out" ".hidden" || return
  assert_not_contains $t "$out" "stray.txt" || return
  assert_not_contains $t "$out" "- old" || return
  assert_not_contains $t "$out" "Runbooks" || return
  # gardener has no skills folder at all.
  assert_contains $t "$out" "Role skills: none" || return
  assert_contains $t "$out" '- nightly — {"type": "daily", "at": "02:00"} · enabled · last fired' || return
  assert_not_contains $t "$out" "other-role" || return
  assert_contains $t "$out" '- ping — {"type": "interval", "every": "2h"} · disabled · last fired' || return
  assert_contains $t "$out" "Project chain (top-down): Parent Proj (parent) › Child Proj (child)" || return
  assert_contains $t "$out" "parent rules" || return
  assert_contains $t "$out" "child rules" || return
  assert_contains $t "$out" "notes/, ref.txt" || return
  # Parent project comes before the child.
  case "$out" in
    *"parent rules"*"child rules"*) ;;
    *) fail $t "project files not in top-down order"; return ;;
  esac
  pass
}

test_no_roles_no_project() {
  local t=test_no_roles_no_project
  reset_home
  identity solo 'roles: []'
  local out
  out="$(run_hook "/id solo")"
  assert_contains $t "$out" "# solo" || return
  assert_not_contains $t "$out" "## Role:" || return
  assert_not_contains $t "$out" "Project chain" || return
  assert_contains $t "$out" "## Your scheduled wake-ups
none" || return
  pass
}

test_never_fired_and_no_role_skills() {
  local t=test_never_fired_and_no_role_skills
  reset_home
  identity beta 'roles: [keeper]'
  role keeper "k"
  mkdir -p "$F/scheduled-agents/weekly"
  printf '{"name":"Weekly Sweep","roles":["keeper"],"prompt":"p","schedule":{"type":"weekly","day":"mon","at":"09:00"}}' \
    > "$F/scheduled-agents/weekly/scheduled-agent.json"
  local out
  out="$(run_hook "/id beta")"
  assert_contains $t "$out" "Role skills: none" || return
  assert_contains $t "$out" "- weekly (Weekly Sweep) — " || return
  assert_contains $t "$out" "· enabled · never fired" || return
  pass
}

test_budget_points_at_large_files() {
  local t=test_budget_points_at_large_files
  reset_home
  identity gamma 'roles: [big, small]'
  role big "$(head -c 12000 /dev/zero | tr '\0' 'x')"
  role small "small directives"
  local out
  out="$(run_hook "/id gamma")"
  assert_contains $t "$out" "# gamma" || return
  assert_contains $t "$out" "/fleet/roles/big/big.md (too large to include here; Read it)" || return
  assert_contains $t "$out" "small directives" || return
  if [ "${#out}" -gt 9500 ]; then
    fail $t "context is ${#out} chars, over the 9500 budget"
    return
  fi
  pass
}

test_fences_enabled_and_listing_cap() {
  local t=test_fences_enabled_and_listing_cap
  reset_home
  identity delta 'roles: [keeper]
project: big'
  role keeper 'Example:
```bash
echo hi
```
after the block'
  mkdir -p "$F/scheduled-agents/off"
  printf '{"name":"off","enabled":0,"roles":["keeper"],"prompt":"p","schedule":{"type":"daily","at":"02:00"}}' \
    > "$F/scheduled-agents/off/scheduled-agent.json"
  mkdir -p "$F/projects/big"
  printf -- '---\ndisplayName: Big\n---\n' > "$F/projects/big/project.md"
  local i
  for i in $(seq -w 1 60); do touch "$F/projects/big/file$i.txt"; done
  local out
  out="$(run_hook "/id delta")"
  assert_contains $t "$out" '````
---
displayName: keeper' || return
  assert_contains $t "$out" '- off — {"type": "daily", "at": "02:00"} · disabled' || return
  assert_contains $t "$out" "file40.txt, … and 20 more" || return
  assert_not_contains $t "$out" "file41.txt" || return
  pass
}

# ---- roles mode (--roles <slot>) ----

# A role file with arbitrary frontmatter lines: slug, frontmatter, body.
role_fm() {
  mkdir -p "$F/roles/$1"
  printf -- '---\n%s\n---\n\n%s\n' "$2" "$3" > "$F/roles/$1/$1.md"
}

run_roles() {  # prompt, [slot]
  printf '%s' "$(jq -n --arg p "$1" '{prompt: $p}')" \
    | HOME="$SCRATCH/home" "$HOOK" --roles "${2:-1}" \
    | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
}

test_roles_lists_every_role() {
  local t=test_roles_lists_every_role
  reset_home
  identity jarvis 'roles: [keeper]'
  role_fm keeper 'displayName: Keeper
description: Keeps things.' "keeper body"
  role_fm media 'displayName: Media
description: Jellyfin and the house screens.
borrowable: true  # a leftover from the old switch' "MEDIA BODY"
  role_fm garden 'displayName: Garden
description: Plants.
borrowable: false' "garden body"
  role_fm plain 'displayName: Plain
description: Never marked.' "plain body"
  mkdir -p "$F/roles/ruled"
  printf -- '# Ruled\n\nNo frontmatter.\n' > "$F/roles/ruled/ruled.md"
  local out
  out="$(run_roles "/id jarvis")"
  assert_contains $t "$out" "Roles on this machine you don't hold." || return
  assert_contains $t "$out" "take it on yourself, as the id skill's § Taking on a role says — you don't need to ask first" || return
  assert_not_contains $t "$out" "borrow" || return
  assert_contains $t "$out" "- Media (media) — Jellyfin and the house screens. · ~/fleet/roles/media/media.md" || return
  # Whatever an old borrowable line says, every role is listed alike.
  assert_contains $t "$out" "- Garden (garden) — Plants." || return
  assert_contains $t "$out" "- Plain (plain) — Never marked." || return
  assert_contains $t "$out" "- ruled — no description · ~/fleet/roles/ruled/ruled.md" || return
  # Held roles aren't listed, and never a role file's body.
  assert_not_contains $t "$out" "(keeper)" || return
  assert_not_contains $t "$out" "MEDIA BODY" || return
  # The agent re-loading itself after a compaction gets the same list.
  out="$(printf '%s' "$(jq -n '{hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: {skill: "id", args: "jarvis"}}')" \
    | HOME="$SCRATCH/home" "$HOOK" --roles 1 | jq -r '.hookSpecificOutput | .hookEventName + "|" + .additionalContext')"
  assert_contains $t "$out" "PostToolUse|Roles on this machine you don't hold." || return
  assert_contains $t "$out" "(media)" || return
  # Only an older wrapper (which ignores its slot) sends --borrowable: silent,
  # so the upgrade never hands an agent the first part once per slot.
  out="$(printf '%s' '{"prompt":"/id jarvis"}' | HOME="$SCRATCH/home" "$HOOK" --borrowable)"
  [ -z "$out" ] || { fail $t "spoke for an older wrapper"; return; }
  # A stray undecodable byte in the identity file doesn't drop the list.
  printf '\xff\n' >> "$F/identities/jarvis/jarvis.md"
  assert_contains $t "$(run_roles "/id jarvis")" "(media)" || return
  # A list that fits one slot leaves the others silent.
  [ -z "$(run_roles "/id jarvis" 2)" ] || { fail $t "slot 2 spoke for a one-part list"; return; }
  [ -z "$(run_roles "/id jarvis" 4)" ] || { fail $t "slot 4 spoke for a one-part list"; return; }
  # The main load context doesn't carry the list.
  out="$(run_hook "/id jarvis")"
  assert_not_contains $t "$out" "Roles on this machine you don't hold" || return
  pass
}

test_roles_long_term_borrows() {
  local t=test_roles_long_term_borrows
  reset_home
  identity ledger 'roles: []
longTerm: true'
  role_fm media 'description: Screens.' "x"
  local out
  out="$(run_roles "/id ledger")"
  assert_contains $t "$out" "You're a long-term agent, so you borrow roles rather than taking them on" || return
  assert_contains $t "$out" "borrow it for that work on your own, as your long-term instructions say" || return
  assert_not_contains $t "$out" "take it on yourself" || return
  assert_contains $t "$out" "- media — Screens." || return
  pass
}

test_roles_silent_when_none() {
  local t=test_roles_silent_when_none
  reset_home
  identity alpha 'roles: [media]'
  role_fm media 'description: x' "x"
  [ -z "$(run_roles "/id alpha")" ] || { fail $t "spoke when the only role is held"; return; }
  role_fm plain 'description: no' "x"
  [ -z "$(run_roles "/id save")" ] || { fail $t "spoke on a reserved keyword"; return; }
  [ -z "$(run_roles "/id nobody")" ] || { fail $t "spoke for a missing identity"; return; }
  [ -z "$(run_roles "hello")" ] || { fail $t "spoke on a plain prompt"; return; }
  pass
}

test_roles_ignores_sharing() {
  # The `users:` list only sorts sidebars; it doesn't limit which roles are listed.
  local t=test_roles_ignores_sharing
  reset_home
  role_fm private 'users:
  - ann' "x"
  identity everyone 'roles: []'
  assert_contains $t "$(run_roles "/id everyone")" "- private —" || return
  pass
}

test_roles_split_across_slots() {
  local t=test_roles_split_across_slots
  reset_home
  identity alpha 'roles: []'
  local long i k out all=""
  long="$(printf 'word %.0s' $(seq 1 120))"
  for i in $(seq 1 30); do
    role_fm "r$i" "description: $long" "x"
  done
  # Too long for one slot: parts, each within its slot's allowance, that
  # together hold every role with its description.
  for k in 1 2 3 4; do
    out="$(run_roles "/id alpha" $k)"
    [ "${#out}" -le 9500 ] || { fail $t "slot $k over its allowance: ${#out}"; return; }
    all="$all
$out"
  done
  assert_contains $t "$all" "(Part 1 of 2 — the other parts carry the rest; the full set is the role files under ~/fleet/roles/.)" || return
  assert_contains $t "$all" "Roles on this machine you don't hold — part 2 of 2, continuing the list (the full set is the role files under ~/fleet/roles/)." || return
  [ -z "$(run_roles "/id alpha" 3)" ] || { fail $t "slot 3 spoke for a two-part list"; return; }
  for i in $(seq 1 30); do
    assert_contains $t "$all" "- r$i — word" || return
  done
  assert_not_contains $t "$all" "more" || return
  # Far more roles than every slot holds: the first slot points at a file
  # with the whole list; the others stay silent.
  for i in $(seq 31 200); do
    role_fm "role-with-a-rather-long-name-$i" "description: $long" "x"
  done
  out="$(run_roles "/id alpha" 1)"
  [ "${#out}" -le 9500 ] || { fail $t "pointer over its allowance: ${#out}"; return; }
  assert_contains $t "$out" "There are too many to list here (200): Read ~/fleet/identities/alpha/roles-on-this-machine.md now" || return
  for k in 2 3 4; do
    [ -z "$(run_roles "/id alpha" $k)" ] || { fail $t "slot $k spoke beside the pointer"; return; }
  done
  local file="$F/identities/alpha/roles-on-this-machine.md"
  [ "$(grep -c '^- ' "$file")" = 200 ] || { fail $t "file doesn't list every role"; return; }
  grep -q "^- role-with-a-rather-long-name-200 — word" "$file" || { fail $t "file lacks a description"; return; }
  # The file can't be saved: the first slot shows what fits and says how many
  # roles it couldn't show and where they are — never a silent cut.
  rm -f "$file"
  chmod 555 "$F/identities/alpha"
  out="$(run_roles "/id alpha" 1)"
  local k2; k2="$(run_roles "/id alpha" 2)"
  chmod 755 "$F/identities/alpha"
  [ -z "$k2" ] || { fail $t "slot 2 spoke beside the first slot's fallback"; return; }
  [ "${#out}" -le 9500 ] || { fail $t "fallback over its allowance: ${#out}"; return; }
  local shown missing
  shown="$(printf '%s\n' "$out" | grep -c '^- r\|^- role-with')"
  missing="$(printf '%s\n' "$out" | sed -n 's/^- … and \([0-9]*\) more roles not shown here — the full list couldn.t be saved; the rest are the role files under ~\/fleet\/roles\/$/\1/p')"
  [ -n "$missing" ] || { fail $t "fallback doesn't say the list is incomplete: $(printf '%s' "$out" | tail -2)"; return; }
  [ $((shown + missing)) = 200 ] || { fail $t "shown $shown + missing $missing != 200"; return; }
  # Back under four parts: the file left from the long list is removed.
  run_roles "/id alpha" 1 >/dev/null
  [ -f "$file" ] || { fail $t "file not saved again once writable"; return; }
  rm -rf "$F"/roles/role-with-a-rather-long-name-*
  run_roles "/id alpha" 1 >/dev/null
  [ ! -e "$file" ] || { fail $t "stale full-list file left behind"; return; }
  pass
}

test_roles_wrapper() {
  local t=test_roles_wrapper
  reset_home
  identity alpha 'roles: []'
  local long i
  long="$(printf 'word %.0s' $(seq 1 120))"
  for i in $(seq 1 30); do
    role_fm "r$i" "description: $long" "x"
  done
  local bin="$SCRATCH/home/.local/bin" out
  mkdir -p "$bin"
  cp "$REPO_ROOT/substrate/scripts/borrowable-roles-context.sh" "$bin/borrowable-roles-context"
  run_wrapper() {
    printf '%s' '{"prompt":"/id alpha"}' | HOME="$SCRATCH/home" "$bin/borrowable-roles-context" "$@" \
      | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
  }
  # No load script installed yet: silent.
  [ -z "$(run_wrapper)" ] || { fail $t "spoke with no load script installed"; return; }
  # An older load script without the roles mode: silent, never the full load context.
  printf '#!/bin/sh\necho %s\n' "'{\"hookSpecificOutput\":{\"additionalContext\":\"FULL LOAD\"}}'" > "$bin/id-load-context"
  chmod +x "$bin/id-load-context"
  [ -z "$(run_wrapper)" ] || { fail $t "spoke through an old load script"; return; }
  # The current one: no argument is the first slot; a number picks its slot.
  cp "$HOOK" "$bin/id-load-context"
  out="$(run_wrapper)"
  assert_contains $t "$out" "Part 1 of 2" || return
  assert_not_contains $t "$out" "Gathered by the id-load hook" || return
  assert_contains $t "$(run_wrapper 2)" "part 2 of 2" || return
  [ -z "$(run_wrapper 3)" ] || { fail $t "slot 3 spoke"; return; }
  pass
}

# ---- long-term mode (--long-term) ----

run_long_term() {  # prompt
  printf '%s' "$(jq -n --arg p "$1" '{prompt: $p}')" \
    | HOME="$SCRATCH/home" "$HOOK" --long-term \
    | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
}

ship_long_term() {  # install the shipped instructions into the scratch home
  mkdir -p "$SCRATCH/home/fleet/skills/id"
  cp "$REPO_ROOT/substrate/skills/id/long-term.md" "$SCRATCH/home/fleet/skills/id/long-term.md"
}

test_long_term_loads_being_section() {
  local t=test_long_term_loads_being_section
  reset_home
  ship_long_term
  identity ledger 'roles: [finance]
longTerm: true  # set from the app'
  local out
  out="$(run_long_term "/id ledger")"
  assert_contains $t "$out" "Long-term instructions — shipped with the app (~/fleet/skills/id/long-term.md)" || return
  assert_contains $t "$out" "## Being long-term" || return
  assert_contains $t "$out" "Never offer to archive yourself." || return
  # Only the being part — leaving arrives as a notice when the setting turns off.
  assert_not_contains $t "$out" "## Leaving" || return
  assert_not_contains $t "$out" "You are no longer a long-term agent" || return
  # Never the agent's own load context.
  assert_not_contains $t "$out" "Gathered by the id-load hook" || return
  # The re-load after a compaction gets it again.
  out="$(printf '%s' "$(jq -n '{hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: {skill: "id", args: "ledger"}}')" \
    | HOME="$SCRATCH/home" "$HOOK" --long-term | jq -r '.hookSpecificOutput | .hookEventName + "|" + .additionalContext')"
  assert_contains $t "$out" "PostToolUse|Long-term instructions" || return
  # The main load context doesn't carry them.
  out="$(run_hook "/id ledger")"
  assert_not_contains $t "$out" "Long-term instructions" || return
  pass
}

test_long_term_odd_byte_in_body() {
  local t=test_long_term_odd_byte_in_body
  reset_home
  ship_long_term
  identity ledger 'roles: [finance]
longTerm: true'
  printf 'caf\xe9 notes\n' >> "$F/identities/ledger/ledger.md"
  local out
  out="$(run_long_term "/id ledger")"
  assert_contains $t "$out" "## Being long-term" || return
  identity ledger 'roles: [finance]
longTerm:'"$(printf '\xc2\xa0')"'true'
  [ -z "$(run_long_term "/id ledger")" ] || { fail $t "an unusual space counted (the sleep sweep wouldn't)"; return; }
  pass
}

test_long_term_silent_for_short_term() {
  local t=test_long_term_silent_for_short_term
  reset_home
  ship_long_term
  identity plain 'roles: []'
  identity off 'roles: []
longTerm: false'
  identity quoted 'roles: []
longTerm: "true"'
  mkdir -p "$F/identities/body"
  printf -- '# Body

---
longTerm: true
---
' > "$F/identities/body/body.md"
  [ -z "$(run_long_term "/id plain")" ] || { fail $t "spoke for an agent with no setting"; return; }
  [ -z "$(run_long_term "/id off")" ] || { fail $t "spoke for longTerm: false"; return; }
  [ -z "$(run_long_term "/id quoted")" ] || { fail $t "spoke for a quoted string"; return; }
  [ -z "$(run_long_term "/id body")" ] || { fail $t "spoke for a line outside the frontmatter"; return; }
  [ -z "$(run_long_term "/id save")" ] || { fail $t "spoke on a reserved keyword"; return; }
  [ -z "$(run_long_term "/id nobody")" ] || { fail $t "spoke for a missing identity"; return; }
  [ -z "$(run_long_term "hello")" ] || { fail $t "spoke on a plain prompt"; return; }
  pass
}

test_long_term_instructions_missing() {
  local t=test_long_term_instructions_missing
  reset_home
  identity ledger 'longTerm: true'
  local out
  out="$(run_long_term "/id ledger")"
  assert_contains $t "$out" "are missing or unreadable. Tell the user" || return
  assert_contains $t "$out" "never offer to archive yourself" || return
  pass
}

test_long_term_wrapper() {
  local t=test_long_term_wrapper
  reset_home
  ship_long_term
  identity ledger 'longTerm: true'
  local bin="$SCRATCH/home/.local/bin" out
  mkdir -p "$bin"
  cp "$REPO_ROOT/substrate/scripts/long-term-context.sh" "$bin/long-term-context"
  run_wrapper() {
    printf '%s' '{"prompt":"/id ledger"}' | HOME="$SCRATCH/home" "$bin/long-term-context" \
      | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
  }
  [ -z "$(run_wrapper)" ] || { fail $t "spoke with no load script installed"; return; }
  printf '#!/bin/sh\necho %s\n' "'{\"hookSpecificOutput\":{\"additionalContext\":\"FULL LOAD\"}}'" > "$bin/id-load-context"
  chmod +x "$bin/id-load-context"
  [ -z "$(run_wrapper)" ] || { fail $t "spoke through an old load script"; return; }
  cp "$HOOK" "$bin/id-load-context"
  out="$(run_wrapper)"
  assert_contains $t "$out" "## Being long-term" || return
  # The re-load after a compaction (the agent invoking the id skill) passes the pre-check.
  out="$(printf '%s' '{"hook_event_name":"PostToolUse","tool_name":"Skill","tool_input":{"skill":"id","args":"ledger"}}' \
    | HOME="$SCRATCH/home" "$bin/long-term-context" | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null)"
  assert_contains $t "$out" "## Being long-term" || return
  # Any other prompt stops at the pre-check.
  [ -z "$(printf '%s' '{"prompt":"hello"}' | HOME="$SCRATCH/home" "$bin/long-term-context")" ] \
    || { fail $t "spoke on a plain prompt"; return; }
  assert_not_contains $t "$out" "Gathered by the id-load hook" || return
  pass
}

# ---- guide mode (--guide <slug>) ----

run_guide() {  # slug, prompt
  printf '%s' "$(jq -n --arg p "$2" '{prompt: $p}')" \
    | HOME="$SCRATCH/home" "$HOOK" --guide "$1" \
    | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
}

ship_guide() {  # install the shipped sharing guides into the scratch home
  mkdir -p "$SCRATCH/home/fleet/skills/id"
  cp "$REPO_ROOT/substrate/skills/id/shared-machines.md" "$SCRATCH/home/fleet/skills/id/shared-machines.md"
  cp "$REPO_ROOT/substrate/skills/id/shared-across-machines.md" "$SCRATCH/home/fleet/skills/id/shared-across-machines.md"
}

admin_access() {  # on|off — the app's admin marker
  mkdir -p "$F/host"
  if [ "$1" = on ]; then printf 'An admin has access to this machine.\n' > "$F/host/admin-access"; else rm -f "$F/host/admin-access"; fi
}

people() {  # people-list lines, as the app writes them
  mkdir -p "$F/host"
  { printf 'People on this machine — this list of everyone with access to this machine is updated automatically.\n\n'
    printf '%s\n' "$@"; } > "$F/host/people.md"
}

test_guide_loads_on_shared_machine() {
  local t=test_guide_loads_on_shared_machine
  reset_home
  ship_guide
  identity ledger 'roles: []'
  people '- ashley · relay ID @ashley:example.org · time zone America/New_York' \
         '- Sam Lee (login sam) · no relay ID · time zone not set'
  local out first
  out="$(run_guide shared-machines "/id ledger")"
  assert_contains $t "$out" "Sharing guide — shipped with the app (~/fleet/skills/id/shared-machines.md)" || return
  assert_contains $t "$out" "more than one person on its people list" || return
  first="$(grep -m1 -v '^\s*$' "$REPO_ROOT/substrate/skills/id/shared-machines.md")"
  assert_contains $t "$out" "$first" || return
  assert_not_contains $t "$out" "Gathered by the id-load hook" || return
  # The re-load after a compaction gets it again.
  out="$(printf '%s' "$(jq -n '{hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: {skill: "id", args: "ledger"}}')" \
    | HOME="$SCRATCH/home" "$HOOK" --guide shared-machines | jq -r '.hookSpecificOutput | .hookEventName + "|" + .additionalContext')"
  assert_contains $t "$out" "PostToolUse|Sharing guide" || return
  # The main load context and the long-term hook never carry it.
  out="$(run_hook "/id ledger")"
  assert_not_contains $t "$out" "Sharing guide" || return
  out="$(run_long_term "/id ledger")"
  assert_not_contains $t "$out" "Sharing guide" || return
  pass
}

test_guide_silent_on_one_person_machine() {
  local t=test_guide_silent_on_one_person_machine
  reset_home
  ship_guide
  identity ledger 'roles: []'
  [ -z "$(run_guide shared-machines "/id ledger")" ] || { fail $t "spoke with no people list"; return; }
  people
  [ -z "$(run_guide shared-machines "/id ledger")" ] || { fail $t "spoke with an empty people list"; return; }
  people '- ashley · relay ID @ashley:example.org · time zone America/New_York'
  [ -z "$(run_guide shared-machines "/id ledger")" ] || { fail $t "spoke with one person"; return; }
  # The same person twice (a plain line and a named one) is still one person.
  people '- ashley · relay ID @ashley:example.org' \
         '- Ashley B (login ashley) · relay ID @ashley:example.org · time zone not set'
  [ -z "$(run_guide shared-machines "/id ledger")" ] || { fail $t "counted one person twice"; return; }
  # A second person arriving turns it on at the next load; leaving turns it off.
  people '- ashley · relay ID @ashley:example.org' '- sam · no relay ID'
  [ -n "$(run_guide shared-machines "/id ledger")" ] || { fail $t "silent once a second person arrived"; return; }
  people '- ashley · relay ID @ashley:example.org'
  [ -z "$(run_guide shared-machines "/id ledger")" ] || { fail $t "spoke after the second person left"; return; }
  pass
}

test_cross_machine_guide_follows_admin_marker() {
  local t=test_cross_machine_guide_follows_admin_marker
  reset_home
  ship_guide
  identity ledger 'roles: []'
  people '- ashley · relay ID @ashley:example.org'
  [ -z "$(run_guide shared-across-machines "/id ledger")" ] || { fail $t "spoke with no admin marker"; return; }
  admin_access on
  local out first
  out="$(run_guide shared-across-machines "/id ledger")"
  assert_contains $t "$out" "Cross-machine sharing guide — shipped with the app (~/fleet/skills/id/shared-across-machines.md)" || return
  assert_contains $t "$out" "an admin has access to this machine" || return
  first="$(grep -m1 -v '^\s*$' "$REPO_ROOT/substrate/skills/id/shared-across-machines.md")"
  assert_contains $t "$out" "$first" || return
  # It doesn't depend on how many people are on the machine, and the
  # other guide doesn't depend on the marker.
  [ -z "$(run_guide shared-machines "/id ledger")" ] || { fail $t "the people guide followed the admin marker"; return; }
  # The re-load after a compaction gets it again.
  out="$(printf '%s' "$(jq -n '{hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: {skill: "id", args: "ledger"}}')" \
    | HOME="$SCRATCH/home" "$HOOK" --guide shared-across-machines | jq -r '.hookSpecificOutput | .hookEventName + "|" + .additionalContext')"
  assert_contains $t "$out" "PostToolUse|Cross-machine sharing guide" || return
  # Nothing else carries it.
  out="$(run_hook "/id ledger")"
  assert_not_contains $t "$out" "Cross-machine sharing guide" || return
  # The marker going away turns it off at the next load.
  admin_access off
  [ -z "$(run_guide shared-across-machines "/id ledger")" ] || { fail $t "spoke after the marker was removed"; return; }
  pass
}

test_guide_silent_otherwise() {
  local t=test_guide_silent_otherwise
  reset_home
  ship_guide
  identity ledger 'roles: []'
  people '- ashley · no relay ID' '- sam · no relay ID'
  [ -z "$(run_guide shared-machines "/id nobody")" ] || { fail $t "spoke for a missing identity"; return; }
  [ -z "$(run_guide shared-machines "/id save")" ] || { fail $t "spoke on a reserved keyword"; return; }
  [ -z "$(run_guide shared-machines "hello")" ] || { fail $t "spoke on a plain prompt"; return; }
  [ -z "$(run_guide no-such-guide "/id ledger")" ] || { fail $t "spoke for an unknown guide"; return; }
  local out
  out="$(printf '%s' '{"prompt":"/id ledger"}' | HOME="$SCRATCH/home" "$HOOK" --guide \
    | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null)"
  [ -z "$out" ] || { fail $t "spoke with no guide named"; return; }
  pass
}

test_guide_missing_or_too_long() {
  local t=test_guide_missing_or_too_long
  reset_home
  identity ledger 'roles: []'
  people '- ashley · no relay ID' '- sam · no relay ID'
  local out
  out="$(run_guide shared-machines "/id ledger")"
  assert_contains $t "$out" "is missing or unreadable. Tell the user." || return
  mkdir -p "$SCRATCH/home/fleet/skills/id"
  python3 -c 'print("# Big\n" + "word " * 3000)' > "$SCRATCH/home/fleet/skills/id/shared-machines.md"
  out="$(run_guide shared-machines "/id ledger")"
  assert_contains $t "$out" "you have it because this machine has more than one person on its people list, but it's too long" || return
  assert_contains $t "$out" "Read ~/fleet/skills/id/shared-machines.md now and follow it" || return
  assert_not_contains $t "$out" "word word" || return
  pass
}

test_guide_wrapper() {
  local t=test_guide_wrapper
  reset_home
  ship_guide
  identity ledger 'roles: []'
  people '- ashley · no relay ID' '- sam · no relay ID'
  local bin="$SCRATCH/home/.local/bin" out
  mkdir -p "$bin"
  cp "$REPO_ROOT/substrate/scripts/id-guide-context.sh" "$bin/id-guide-context"
  run_guide_wrapper() {
    printf '%s' '{"prompt":"/id ledger"}' | HOME="$SCRATCH/home" "$bin/id-guide-context" "$@" \
      | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null
  }
  [ -z "$(run_guide_wrapper shared-machines)" ] || { fail $t "spoke with no load script installed"; return; }
  printf '#!/bin/sh\necho %s\n' "'{\"hookSpecificOutput\":{\"additionalContext\":\"FULL LOAD\"}}'" > "$bin/id-load-context"
  chmod +x "$bin/id-load-context"
  [ -z "$(run_guide_wrapper shared-machines)" ] || { fail $t "spoke through an old load script"; return; }
  cp "$HOOK" "$bin/id-load-context"
  out="$(run_guide_wrapper shared-machines)"
  assert_contains $t "$out" "Sharing guide — shipped with the app" || return
  [ -z "$(run_guide_wrapper shared-across-machines)" ] || { fail $t "cross-machine guide spoke with no admin marker"; return; }
  admin_access on
  assert_contains $t "$(run_guide_wrapper shared-across-machines)" "Cross-machine sharing guide — shipped with the app" || return
  [ -z "$(run_guide_wrapper)" ] || { fail $t "spoke with no guide named"; return; }
  [ -z "$(run_guide_wrapper '../x')" ] || { fail $t "spoke for a bad guide name"; return; }
  out="$(printf '%s' '{"hook_event_name":"PostToolUse","tool_name":"Skill","tool_input":{"skill":"id","args":"ledger"}}' \
    | HOME="$SCRATCH/home" "$bin/id-guide-context" shared-machines | jq -r '.hookSpecificOutput.additionalContext // empty' 2>/dev/null)"
  assert_contains $t "$out" "Sharing guide" || return
  [ -z "$(printf '%s' '{"prompt":"hello"}' | HOME="$SCRATCH/home" "$bin/id-guide-context" shared-machines)" ] \
    || { fail $t "spoke on a plain prompt"; return; }
  pass
}

test_guide_people_count_matches() {
  # The count reads people-list lines the way person-files.py does.
  local t=test_guide_people_count_matches
  reset_home
  people '- ashley · relay ID @ashley:example.org · time zone America/New_York' \
         '- Sam Lee (login sam) · no relay ID · time zone not set' \
         '- Ashley B (login ashley) · relay ID @ashley:example.org' \
         '- odd · name (login x · y) · no relay ID' \
         '- plain · no relay ID' \
         'not a person line' \
         '-nospace · no relay ID' \
         '- (login ) · no relay ID'
  local got
  got="$(HOME="$SCRATCH/home" python3 - "$REPO_ROOT/substrate/scripts" <<'PY'
import importlib.util, importlib.machinery, os, sys
d = sys.argv[1]
def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, path)
    spec = importlib.util.spec_from_loader(name, loader)
    m = importlib.util.module_from_spec(spec)
    loader.exec_module(m)
    return m
ilc = load("ilc", os.path.join(d, "id-load-context.py"))
pf = load("pf", os.path.join(d, "person-files.py"))
print("%d %d" % (ilc.machine_people_count(), len(pf.machine_people())))
PY
)"
  [ "${got% *}" = "${got#* }" ] || { fail $t "counts differ (id-load-context, person-files): $got"; return; }
  [ "${got% *}" -ge 3 ] || { fail $t "counted too few: $got"; return; }
  pass
}

test_silent_on_other_prompts
test_agent_invoked_id_skill
test_fences_enabled_and_listing_cap
test_full_context
test_no_roles_no_project
test_never_fired_and_no_role_skills
test_budget_points_at_large_files
test_roles_lists_every_role
test_roles_long_term_borrows
test_roles_silent_when_none
test_roles_ignores_sharing
test_roles_split_across_slots
test_roles_wrapper
test_long_term_loads_being_section
test_long_term_silent_for_short_term
test_long_term_odd_byte_in_body
test_long_term_instructions_missing
test_long_term_wrapper
test_guide_loads_on_shared_machine
test_guide_silent_on_one_person_machine
test_cross_machine_guide_follows_admin_marker
test_guide_silent_otherwise
test_guide_missing_or_too_long
test_guide_wrapper
test_guide_people_count_matches

printf '\n===============================\nPASS: %d  FAIL: %d\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
  printf 'Failures:\n'
  printf '  - %s\n' "${FAILED_TESTS[@]}"
  exit 1
fi
exit 0
