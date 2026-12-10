#!/usr/bin/env bash
# shellcheck shell=bash
#
# Hermetic test driver for substrate/scripts/skill-standins.py — keeps every
# skill's stand-in in ~/.claude/skills in step with its real copy in
# ~/fleet/skills, and takes in real skills found in the harness folder.
#
# Each case runs against a scratch HOME. Exits 0 on all-pass, 1 on any failure.
#
# Usage: bash substrate/scripts/tests/skill-standins.test.sh   (from the repo root)

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
TOOL="$REPO_ROOT/substrate/scripts/skill-standins.py"
FIX="$SCRIPT_DIR/fixtures/skill-standin"

PASS=0; FAIL=0; FAILED=()
ok()   { PASS=$((PASS + 1)); }
bad()  { FAIL=$((FAIL + 1)); FAILED+=("$1"); echo "FAIL: $1" >&2; }
check() { if eval "$2"; then ok; else bad "$1"; fi; }

fresh() { T="$(mktemp -d)"; mkdir -p "$T/.claude/skills" "$T/fleet/skills"; }
run()   { HOME="$T" python3 "$TOOL" "$@"; }
skill() { mkdir -p "$1"; printf -- '---\nname: %s\ndescription: %s\n---\n%s\n' "$2" "$3" "$4" > "$1/SKILL.md"; }
# A stray written just now may still be mid-write; the sweep waits for it to settle.
aged()  { touch -d '1 minute ago' "$1/SKILL.md"; }

# --- the renderer matches the shared fixtures (byte for byte) ---
for out in "$FIX"/*.out.md; do
  b="$(basename "$out")"; input="${b%%.*}"; rest="${b#*.}"; name="${rest%%.*}"
  got="$(python3 "$TOOL" render "$name" < "$FIX/$input.in.md"; printf x)"
  want="$(cat "$out"; printf x)"
  check "render fixture $b" '[ "$got" = "$want" ]'
done

# --- a fleet skill gets a stand-in; companions are not copied ---
fresh
skill "$T/fleet/skills/alpha" alpha "Alpha skill" "REAL BODY"
echo 'echo hi' > "$T/fleet/skills/alpha/helper.sh"
out="$(run sweep)"
check "stand-in written" '[ -f "$T/.claude/skills/alpha/SKILL.md" ]'
check "stand-in has marker" 'grep -q "^fleet-skill: stand-in$" "$T/.claude/skills/alpha/SKILL.md"'
check "stand-in has no real body" '! grep -q "REAL BODY" "$T/.claude/skills/alpha/SKILL.md"'
check "companions not copied" '[ ! -e "$T/.claude/skills/alpha/helper.sh" ]'
check "change reported" '[[ "$out" == *"alpha"* ]]'
out="$(run sweep)"
check "second pass is silent" '[ -z "$out" ]'

# --- a switch flipped in the real copy reaches the stand-in ---
printf -- '---\nname: alpha\ndescription: Alpha skill\ndisable-model-invocation: true\n---\nREAL BODY\n' > "$T/fleet/skills/alpha/SKILL.md"
run sweep >/dev/null
check "switch mirrored" 'grep -q "^disable-model-invocation: true$" "$T/.claude/skills/alpha/SKILL.md"'

# --- sync <name> brings one skill in step ---
printf -- '---\nname: alpha\ndescription: Changed\n---\nREAL BODY\n' > "$T/fleet/skills/alpha/SKILL.md"
run sync alpha
check "sync updates description" 'grep -q "^description: Changed$" "$T/.claude/skills/alpha/SKILL.md"'

# --- a hand-edited stand-in is put right ---
echo "junk" >> "$T/.claude/skills/alpha/SKILL.md"
run sweep >/dev/null
check "drifted stand-in corrected" '! grep -q "^junk$" "$T/.claude/skills/alpha/SKILL.md"'

# --- a stand-in whose real skill is gone is removed; old companions are left ---
fresh
skill "$T/fleet/skills/gone" gone "Gone" "x"
run sweep >/dev/null
echo old > "$T/.claude/skills/gone/old-companion.sh"
rm -rf "$T/fleet/skills/gone"
run sweep >/dev/null
check "orphan stand-in removed" '[ ! -e "$T/.claude/skills/gone/SKILL.md" ]'
check "leftover companion kept" '[ -f "$T/.claude/skills/gone/old-companion.sh" ]'
rm "$T/.claude/skills/gone/old-companion.sh"
skill "$T/fleet/skills/gone2" gone2 "Gone" "x"; run sweep >/dev/null; rm -rf "$T/fleet/skills/gone2"; run sweep >/dev/null
check "empty orphan folder removed" '[ ! -e "$T/.claude/skills/gone2" ]'

# --- a real skill in the harness folder is moved in, companions and all ---
fresh
skill "$T/.claude/skills/mine" mine "My own skill" "MY BODY"
echo data > "$T/.claude/skills/mine/notes.txt"
out="$(run sweep)"
check "fresh stray left to settle" '[ -z "$out" ] && grep -q "MY BODY" "$T/.claude/skills/mine/SKILL.md"'
aged "$T/.claude/skills/mine"
out="$(run sweep)"
check "moved to fleet" 'grep -q "MY BODY" "$T/fleet/skills/mine/SKILL.md"'
check "companion moved" '[ -f "$T/fleet/skills/mine/notes.txt" ]'
check "stand-in left" 'grep -q "^fleet-skill: stand-in$" "$T/.claude/skills/mine/SKILL.md"'
check "nothing else left behind" '[ "$(ls "$T/.claude/skills/mine")" = "SKILL.md" ]'
check "move reported" '[[ "$out" == *"moved"* ]]'

# --- a clash: the fleet copy wins, the stray is set aside, nothing lost ---
fresh
skill "$T/fleet/skills/dup" dup "Fleet copy" "FLEET BODY"
skill "$T/.claude/skills/dup" dup "Stray copy" "STRAY BODY"; aged "$T/.claude/skills/dup"
out="$(run sweep)"
check "fleet copy kept" 'grep -q "FLEET BODY" "$T/fleet/skills/dup/SKILL.md"'
check "stray set aside" 'grep -rq "STRAY BODY" "$T/fleet/skills-set-aside/"'
check "stand-in from fleet copy" 'grep -q "^description: Fleet copy$" "$T/.claude/skills/dup/SKILL.md"'
check "clash reported" '[[ "$out" == *"clashed"* ]]'

# --- a clash keeps the stray's installed packages with the fleet copy ---
fresh
skill "$T/fleet/skills/pkg" pkg "Fleet copy" "FLEET BODY"
skill "$T/.claude/skills/pkg" pkg "Stray copy" "STRAY BODY"; aged "$T/.claude/skills/pkg"
mkdir -p "$T/.claude/skills/pkg/node_modules/.bin"; echo tool > "$T/.claude/skills/pkg/node_modules/.bin/tool"
mkdir -p "$T/.claude/skills/pkg/__pycache__" "$T/fleet/skills/pkg/__pycache__"; echo stray > "$T/.claude/skills/pkg/__pycache__/x.pyc"; echo fleet > "$T/fleet/skills/pkg/__pycache__/x.pyc"
run sweep >/dev/null
check "packages moved to the fleet copy" '[ -f "$T/fleet/skills/pkg/node_modules/.bin/tool" ]'
check "fleet copy's own cache untouched" 'grep -q fleet "$T/fleet/skills/pkg/__pycache__/x.pyc"'
check "stray still set aside" 'grep -rq "STRAY BODY" "$T/fleet/skills-set-aside/"'

# --- a fleet folder with no SKILL.md isn't a clash: it is set aside, the real skill moves in ---
fresh
mkdir -p "$T/fleet/skills/half"; echo leftover > "$T/fleet/skills/half/helper.sh"
skill "$T/.claude/skills/half" half "Real one" "REAL HALF"; aged "$T/.claude/skills/half"
run sweep >/dev/null
check "real skill moved over incomplete folder" 'grep -q "REAL HALF" "$T/fleet/skills/half/SKILL.md"'
check "incomplete folder kept aside" '[ -f "$T"/fleet/skills-set-aside/half-*-incomplete/helper.sh ]'
check "stand-in written for it" 'grep -q "^fleet-skill: stand-in$" "$T/.claude/skills/half/SKILL.md"'

# --- an empty SKILL.md is never taken in ---
fresh
mkdir -p "$T/.claude/skills/blank"; : > "$T/.claude/skills/blank/SKILL.md"; aged "$T/.claude/skills/blank"
run sweep >/dev/null
check "empty SKILL.md left alone" '[ -f "$T/.claude/skills/blank/SKILL.md" ] && [ ! -e "$T/fleet/skills/blank" ]'

# --- folders without a SKILL.md are left alone; a linked skill moves in as a link ---
fresh
mkdir -p "$T/.claude/skills/empty"
mkdir -p "$T/elsewhere"; skill "$T/elsewhere/linked" linked "Linked" "LINKED BODY"; aged "$T/elsewhere/linked"
ln -s "$T/elsewhere/linked" "$T/.claude/skills/linked"
run sweep >/dev/null
check "no-SKILL.md folder untouched" '[ -d "$T/.claude/skills/empty" ] && [ ! -e "$T/fleet/skills/empty" ]'
check "linked skill moved in as a link" '[ -L "$T/fleet/skills/linked" ] && grep -q "LINKED BODY" "$T/fleet/skills/linked/SKILL.md"'
check "link target untouched" 'grep -q "LINKED BODY" "$T/elsewhere/linked/SKILL.md"'
check "real stand-in folder left for it" '[ ! -L "$T/.claude/skills/linked" ] && grep -q "^fleet-skill: stand-in$" "$T/.claude/skills/linked/SKILL.md"'

# --- a harness entry that links to the fleet copy is never written through ---
fresh
skill "$T/fleet/skills/via" via "Via" "VIA BODY"
ln -s "$T/fleet/skills/via" "$T/.claude/skills/via"
run sweep >/dev/null; run sync via
check "fleet copy not overwritten through a link" 'grep -q "VIA BODY" "$T/fleet/skills/via/SKILL.md"'

# --- the two roots are the same folder: do nothing at all ---
T="$(mktemp -d)"; mkdir -p "$T/fleet/skills" "$T/.claude"; ln -s "$T/fleet/skills" "$T/.claude/skills"
skill "$T/fleet/skills/one" one "One" "ONE BODY"; aged "$T/fleet/skills/one"
out="$(run sweep)"
check "same-root: skill stays put" 'grep -q "ONE BODY" "$T/fleet/skills/one/SKILL.md" && [ ! -e "$T/fleet/skills-set-aside" ]'
check "same-root: reported" '[[ "$out" == *"same folder"* ]]'

# --- names the Skills window allows are handled the same way ---
fresh
skill "$T/fleet/skills/_draft" _draft "Draft" "x"
run sweep >/dev/null
check "underscore name gets a stand-in" '[ -f "$T/.claude/skills/_draft/SKILL.md" ]'

# --- missing folders are fine ---
T="$(mktemp -d)"
out="$(run sweep)"; rc=$?
check "no folders: exit 0, silent" '[ $rc -eq 0 ] && [ -z "$out" ]'

echo "skill-standins: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then printf '  - %s\n' "${FAILED[@]}"; exit 1; fi
exit 0
