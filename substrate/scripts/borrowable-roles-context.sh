#!/bin/sh
# borrowable-roles-context — UserPromptSubmit and PostToolUse (Skill) hook.
#
# On an identity load (the same `/id <name>` prompt or id-skill invocation
# id-load-context answers), hands the agent the roles on this host it doesn't
# hold: id-load-context run in its --roles mode. Registered once per slot
# (`borrowable-roles-context` is slot 1, `borrowable-roles-context 2` to `4`
# the rest), each its own hook so every part of the list gets its own
# additionalContext allowance and never takes room from the agent's own
# identity, role and project context. The name is from when only roles marked
# borrowable were listed; every role is listed now.
#
# Canonical copy in the app's source repo at
# substrate/scripts/borrowable-roles-context.sh; distributed to every managed
# host by the fleet substrate distributor (see src/backend/distributor/catalog.ts).
# Installed at ~/.local/bin/borrowable-roles-context. Do NOT hand-edit the
# installed copy.

HOOK="$HOME/.local/bin/id-load-context"
[ -x "$HOOK" ] || exit 0
# An older installed copy ignores the flag and would hand the agent its whole
# load context a second time — stay silent until the new copy lands.
grep -q -- "--roles" "$HOOK" 2>/dev/null || exit 0
exec "$HOOK" --roles "${1:-1}"
