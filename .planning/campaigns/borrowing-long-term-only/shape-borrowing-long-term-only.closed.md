# Shape: Every agent can use any role on its machine without asking. Long-term agents borrow, the rest take the role on, and the Borrowable switch goes away.

**Opened:** 2026-12-19

## What this is

The per-role Borrowable switch was a trial, and it's being retired. Every role on a machine is now open to every agent there, and no agent asks the user first. A long-term agent borrows a role for the work in hand: it reads the role and follows it, but never adds it to its own roles. Any other agent takes the role on: it's added to the agent's roles and stays. To make this possible, every agent is told at load, and again after each compaction, which roles exist on its machine that it doesn't hold, each with its one-line description, worded to match what that agent may do with them.

## Shape

- **The roles list, for every agent.** At load and after each compaction, every agent gets every role on its machine that it doesn't hold, with its description and where its role file is. Archived roles aren't included. No role-file setting affects whether a role is listed.
- **Two wordings of the list.** For a long-term agent: "you can borrow any of these on your own when work fits one." For any other agent: "you can take any of these on yourself when work fits one."
- **Room for a growing list.** The list arrives as text in the agent's context, never as a file it has to go and read. It's spread across four separate context slots on each machine, since each slot holds about 9,500 characters, for roughly 38,000 in all. When the list fits in one slot, it arrives whole. When it needs more, each part is labelled ("roles on this machine, part 2 of 3") so the parts read as one list in any order, and unused slots stay silent. Only if a machine outgrows all four does the agent get one line pointing at a file holding the full list. Nothing is ever trimmed or cut off.
- **When work "fits" a role.** It's the test the id skill already uses, kept word for word: the role knows the setup, the tools already built for it and the rules, and without it you'd be improvising; reach for it when it fits the work in front of you, not on the off chance. It applies the same way to borrowing and to taking on.
- **Taking a role on (agents that aren't long-term).** Done without asking. The agent says so in a sentence in its conversation ("I've taken on the Engineer role for this"), because its conversation's look changes: a no-role agent picks up the role's picture, colour and voice, and an agent that goes from one role to two turns gold with the default picture.
- **Borrowing (long-term agents).** Done without asking, for work in hand. The role is never added to the agent's roles and is gone after the next compaction, as today. Taking a role on for good still needs the user's yes: the agent may offer it when it keeps borrowing the same role.
- **Switching long-term on or off mid-conversation.** The notice the agent already gets says what changes for roles. Turned off: from now on it takes roles on instead of borrowing, and if it's partway through work in a borrowed role, it takes that role on and carries on. Turned on: from now on it borrows. Roles it already took on stay.
- **Where the instructions live.** The how-to for borrowing moves out of the main id skill into the long-term instructions, which only long-term agents load and which the on/off notices already point to. The main id skill keeps a short statement of the split, and gains the "take it on yourself when work fits" rule for other agents. the owner approves the exact id skill and long-term text before it's written.
- **The switch disappears from the app.** No Borrowable switch on the new-role form or on a role's page, and no Borrowable tag in the role list. Nothing takes its place. The agent-side command for editing a role no longer accepts the setting.
- **Old settings are ignored.** A role file that still says it's borrowable is left alone; the line just stops meaning anything.

## Philosophy

Roles are like skills: knowledge an agent should reach for when the work calls for it, not something gated behind a switch or a permission prompt. Agents taking roles on when they shouldn't hasn't been a real problem. Agents not knowing a better-suited role exists is. So the stance is to tell every agent what's there and let it act, keeping only the one gate that still matters: a long-term agent becoming a role for good. Long-term and short-term agents differ only in borrowing versus taking on, because a long-term agent's roles shape it for months while a short-term agent is retired soon anyway.

It violates the spirit if any agent has to ask before using a role, if an agent can't see a role because a list got cut short, or if any trace of a per-role "can this be used" setting is left for users to wonder about.

## Prior context

- The Borrowable switch shipped as a trial. Each role had an on/off setting, and agents were shown only the roles switched on, with instructions to borrow them. On t1000 no role has it switched on, so the feature has been idle here.
- Long-term agents just shipped. Being long-term is a setting on the agent; while it's on, the agent loads extra long-term instructions, and switching it on or off sends the agent a notice pointing to those instructions.
- The id skill already says agents should take on or borrow roles rather than message a peer who holds them. Until now, taking a role on needed the user's yes.
- The roles list already has its own context slot, so it doesn't crowd the agent's own identity and role files. That slot is capped at about 9,500 characters by Claude Code. Today the busiest machines (workstation and thenasty, about 21 roles each) would need about 4,000 to 5,000 characters for the full list.

## What would make it wrong

- An agent asks the user before taking on or borrowing a role.
- A short-term agent is told it can "borrow," or a long-term agent takes a role on for good without the user's yes.
- An agent misses a role on its machine because the list was trimmed, or because it was pointed at a file while the list would have fit in the slots.
- A role's "borrowable" line still changes anything anywhere, or the app still shows any trace of the setting.
- An agent's conversation changes look with no word from the agent about why.
- Turning long-term off leaves an agent still borrowing, or stops it mid-work with no way forward.
- Agents start collecting roles for passing mentions of a domain, because the "fits" test was loosened in the rewrite.

## Scope edges

- **In:** the roles list for every agent with its two wordings and the four context slots; the borrowing how-to moving into the long-term instructions; the id skill's statement of the split and its take-on-yourself rule; the long-term on/off notices; removing the switch and tag from the app; the role-edit command dropping the setting; tests for all of it.
- **Out:** rewriting old "borrowable" lines in anyone's role files; a What's-new note; any replacement label in the roles window; changing how a role is taken on mechanically (it's still adding it to the agent's roles).
- **Deferred:** nothing.
- **Tempting but no:** a per-role opt-out ("don't take me on"); a "roles you've borrowed" display in the app; trimming the list harder to save context.

## Handoff notes

- Built by Isis (box-maintainer). The repo work happens in this Takoyaki checkout; this file sits beside the campaign file in the same folder.
- Every id skill and long-term instructions edit needs the owner's yes on the exact text before it's written (box-maintainer role, plus the role's id-skill editing guide).
- The extra context slots are hook registrations, which the distributor installs on every managed machine. Existing machines need them added idempotently, the same way the current roles-list slot was added.
- Pushing to main also reaches T800 on its next deploy.
- Committing follows the role's deploy boundary: commit and scoped tests; push or ship only on the owner's word.

---

## Close-Out

**Closed:** 2026-12-19
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · Every role on a machine is open to every agent with no asking; long-term agents borrow, others take on; the list is given at load and after each compaction.
- **Shape: The roles list, for every agent** — present · Every role the agent doesn't hold is listed with its description and role file; archived roles never listed; no role-file setting decides what's listed.
- **Shape: Two wordings of the list** — present · Long-term: borrow on your own; others: take it on yourself, no need to ask.
- **Shape: Room for a growing list** — drifted · Four labelled slots, silent when unused, file pointer only past four. If the overflow file can't be saved, every slot is filled and the last says how many roles weren't shown and where the rest are; the owner accepted this for that rare failure.
- **Shape: When work fits a role** — present · The old test kept word for word.
- **Shape: Taking a role on (agents that aren't long-term)** — present · No asking; says so in a sentence because the look changes.
- **Shape: Borrowing (long-term agents)** — present · Borrow on your own, never added, gone after compaction; taking on for good only on the user's yes.
- **Shape: Switching long-term on or off mid-conversation** — present · Both notices say what changes for roles; Leaving says take on a role you're mid-borrow.
- **Shape: Where the instructions live** — present · Borrowing how-to in the long-term instructions; id skill states the split. the owner approved the exact text in conversation on 2026-12-19 before it was committed.
- **Shape: The switch disappears from the app** — present · No switch, no tag, no replacement; role-edit command refuses the setting.
- **Shape: Old settings are ignored** — present · Old lines kept as written and ignored everywhere.
- **Philosophy** — present · No asking; the one remaining gate is a long-term agent taking a role on for good.
- **Prior context (commitments)** — present · The list keeps its own context slots; long-term notices extended.
- **Scope edges** — present · All In items present; no Out or tempting-but-no item done.
- **What would make it wrong: An agent asks the user before taking on or borrowing a role** — present · Guarded.
- **What would make it wrong: Short-term told to borrow, or long-term takes a role on for good without a yes** — present · Guarded.
- **What would make it wrong: An agent misses a role because the list was trimmed or pointed at a file while it would have fit** — drifted · In the one failure case the agent is told how many weren't shown and where they are; the owner accepted this.
- **What would make it wrong: A borrowable line still changes anything, or the app shows any trace** — present · Guarded.
- **What would make it wrong: Conversation changes look with no word from the agent** — present · Guarded.
- **What would make it wrong: Turning long-term off leaves an agent borrowing or stuck mid-work** — present · Guarded.
- **What would make it wrong: Fits test loosened** — present · Guarded.

### Additions (in the result, not in the shape)

- When the list is too long for all four slots and the full-list file can't be saved, the agent gets as much as fits plus a closing line saying how many roles weren't shown and where the rest are (added at the owner's request during close). — endorsed-as-drift

### Follow-ups

- The owner's approval of the exact id skill and long-term text — given in conversation on 2026-12-19 ("Yes, commit it"); recorded here. — accepted-as-drift
- In the rare overflow case where the file can't be saved, some roles can go unshown, but the agent is told and pointed at the role files. — accepted-as-drift

### Notes

The roles-list hook keeps its old internal name containing "borrowable" (machine hook settings only, not visible in the app), and an older-wrapper compatibility flag is kept for the upgrade window.

Post-review amendment (2026-12-19, code review): in the overflow case only the first slot speaks (it alone saves the file), so when the file can't be saved the first slot shows what fits and says how many roles it couldn't show and where they are; the other slots stay silent. Same agreement as above — the agent is always told the list is incomplete.
