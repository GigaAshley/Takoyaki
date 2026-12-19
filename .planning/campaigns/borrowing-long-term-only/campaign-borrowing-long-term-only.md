# Campaign: Every agent can use any role on its machine without asking; long-term agents borrow, the rest take the role on; the Borrowable switch goes away

**Opened:** 2026-12-19
**Status:** in_progress
**Workspace:** .planning/campaigns/borrowing-long-term-only/

## Concept

The per-role Borrowable switch was a trial and it's being retired. Every role on a machine is open to every agent there, and no agent asks the user first. Long-term agents borrow a role for the work in hand, without ever adding it to their roles. Every other agent takes the role on, adding it to its roles. Every agent learns which roles exist: at load and after each compaction it gets the full list of roles on its machine it doesn't hold, with descriptions, worded for what that agent may do with them. The list is never trimmed.

## Success criteria

- Every loading agent sees every role on its machine it doesn't hold, with no setting needed in any role file and nothing cut off.
- Long-term agents borrow on their own; other agents take roles on on their own; neither asks. A long-term agent taking a role on for good still needs the user's yes.
- Turning long-term on or off mid-conversation tells the agent what changes for roles.
- The app has no Borrowable switch or tag anywhere, and the agent-side role-edit command no longer takes the setting.
- The id skill and long-term instructions describe the split plainly, with Ashley's yes on the exact text.
- An old "borrowable" line in a role file is harmless and ignored.
- No What's-new note.

## Shapes

- **[declared] shape-borrowing-long-term-only**: retire the switch, everyone gets the full roles list, long-term agents borrow and others take roles on without asking. Status: in_progress

## Other work

## Lingerers (explicitly approved)

## Open questions
