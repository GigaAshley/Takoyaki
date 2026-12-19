#!/bin/sh
# long-term-context — UserPromptSubmit and PostToolUse (Skill) hook.
#
# On an identity load (the same `/id <name>` prompt or id-skill invocation
# id-load-context answers), hands a long-term agent — `longTerm: true` in its
# identity file — the "Being long-term" part of the long-term instructions the
# app ships: id-load-context run in its --long-term mode. Silent for every
# other agent. Registered as its own hook so the instructions get their own
# additionalContext allowance and never take room from the agent's own
# identity, role and project context.
#
# Canonical copy in the app's source repo at
# substrate/scripts/long-term-context.sh; distributed to every managed host by
# the fleet substrate distributor (see src/backend/distributor/catalog.ts).
# Installed at ~/.local/bin/long-term-context. Do NOT hand-edit the installed
# copy.

HOOK="$HOME/.local/bin/id-load-context"
[ -x "$HOOK" ] || exit 0
# Nearly every prompt isn't an identity load: skip starting Python for those.
PAYLOAD="$(cat)"
case "$PAYLOAD" in
  *'"/id'*|*'"Skill"'*) ;;
  *) exit 0 ;;
esac
# An older installed copy ignores the flag and would hand the agent its whole
# load context a second time — stay silent until the new copy lands.
grep -q -- "--long-term" "$HOOK" 2>/dev/null || exit 0
printf '%s' "$PAYLOAD" | "$HOOK" --long-term
