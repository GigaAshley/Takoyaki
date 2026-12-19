#!/bin/bash
# task-field-check.sh — UserPromptSubmit hook.
#
# When Claude Code is running under agent-supervisor, the supervisor exports
# FLEET_IDENTITY=<name> into the claude launch env (see agent-supervisor.sh
# drive() / redrive_claude()). This hook fires on every user prompt in that
# session and, if the identity file's `task:` frontmatter is still the
# placeholder "Untitled conversation", emits additionalContext nudging the
# agent to fill it in based on the user's message.
#
# Rationale: the id skill directs agents to write the task field as soon as
# they get any hint of what they're working on, but that instruction slips.
# UserPromptSubmit fires with the user's message right there — the agent has
# the hint AND the reminder in the same turn, which is much stickier than a
# once-at-load-time directive.
#
# Silent no-op on any unmet precondition (no FLEET_IDENTITY, file absent,
# already-set, jq missing). Never fails the parent claude turn.
#
# Canonical copy in the app's source repo at substrate/scripts/task-field-check.sh;
# distributed to every managed host by the fleet substrate distributor
# (see src/backend/distributor/catalog.ts). Installed at
# ~/.local/bin/task-field-check. Do NOT hand-edit the installed copy.

set -u

# Unsupervised claude session (user's ad-hoc runs, or any launch not routed
# through agent-supervisor): silently no-op — we have no identity to check.
[ -z "${FLEET_IDENTITY:-}" ] && exit 0

# Skip /id invocations. UserPromptSubmit fires on every user turn including
# the /id <name> identity-load that's always the first message of a supervised
# session; that message carries no hint about the work, so nagging on it is
# pure noise (and the agent has nothing to base a task description on yet).
# Every OTHER slash command — /build, /gsd:*, /loop, etc. — routinely carries
# substantive hint content in its args, so we only exclude /id itself.
# Empirically verified 2026-09-19: UserPromptSubmit delivers the raw prompt
# string in the JSON payload's .prompt field (e.g. "/id banana", NOT wrapped
# in <command-name> tags at this stage of the pipeline).
INPUT="$(cat)"
PROMPT="$(printf '%s' "$INPUT" | jq -r '.prompt // ""' 2>/dev/null)"
case "$PROMPT" in
  /id|/id\ *) exit 0 ;;
esac

FILE="$HOME/fleet/identities/$FLEET_IDENTITY/$FLEET_IDENTITY.md"
[ -f "$FILE" ] || exit 0

# grep -q on the exact frontmatter line. A user or agent who has replaced the
# placeholder with any other value — even an empty string — falls through and
# the hook stays silent forever for that identity's session.
grep -qE '^task: ["'\'']?Untitled conversation["'\'']?$' "$FILE" || exit 0

# A long-term agent keeps no task line (its long-term instructions have it
# remove the placeholder), so nudging it to fill one in contradicts them.
# Same rule as the other long-term readers: `longTerm: true` inside a closed
# frontmatter block that starts on line 1.
awk 'NR==1 { sub(/^\xef\xbb\xbf/, ""); if ($0 !~ /^---[ \t]*\r?$/) exit 1; next }
     /^---[ \t]*\r?$/ { closed = 1; exit (lt ? 0 : 1) }
     { sub(/\r$/, "") }
     /^longTerm:[ \t]*(true|True|TRUE)[ \t]*(#.*)?$/ { lt = 1 }
     END { if (!closed) exit 1; exit (lt ? 0 : 1) }' "$FILE" 2>/dev/null && exit 0

# jq is present on every fleet-managed host (asserted by run-bootstrap.ts).
# If it isn't, emit a plain-text fallback so we don't just silently do nothing.
if command -v jq >/dev/null 2>&1; then
  jq -n --arg f "$FILE" '{
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: ("Reminder from the id skill: your `task:` frontmatter in " + $f + " is still \"Untitled conversation\". If this user message gives you any hint of what this session is about, update the field in the same turn (silent, no announcement) per id skill § The task: frontmatter field.")
    }
  }'
else
  # Non-JSON output is still surfaced to the model as context per the hooks
  # contract for exit-0 stdout, so this is a safe fallback.
  printf 'Reminder: task: field in %s is still "Untitled conversation" — update it based on this message (see id skill).\n' "$FILE"
fi

exit 0
