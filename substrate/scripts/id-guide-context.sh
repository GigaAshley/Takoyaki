#!/bin/sh
# id-guide-context — UserPromptSubmit and PostToolUse (Skill) hook, registered
# once per guide as `id-guide-context <slug>`.
#
# On an identity load (the same `/id <name>` prompt or id-skill invocation
# id-load-context answers), hands the agent one of the guides the app ships
# beside the id skill — id-load-context run in its --guide mode — but only on a
# machine the guide fits (e.g. `shared-machines`: two or more people on the
# machine's people list). Silent everywhere else. Registered as its own hook
# per guide so each guide gets its own additionalContext allowance and never
# takes room from the agent's own identity, role and project context.
#
# Canonical copy in the app's source repo at
# substrate/scripts/id-guide-context.sh; distributed to every managed host by
# the fleet substrate distributor (see src/backend/distributor/catalog.ts).
# Installed at ~/.local/bin/id-guide-context. Do NOT hand-edit the installed
# copy.

SLUG="$1"
case "$SLUG" in
  ''|*[!a-z0-9-]*) exit 0 ;;
esac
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
grep -q -- "--guide" "$HOOK" 2>/dev/null || exit 0
printf '%s' "$PAYLOAD" | "$HOOK" --guide "$SLUG"
