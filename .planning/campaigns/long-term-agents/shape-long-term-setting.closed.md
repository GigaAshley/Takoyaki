# Shape: the long-term setting and what an agent gets from it

**Opened:** 2026-12-19
**Campaign:** long-term-agents (shape 1 of 2)

## What this is

Each agent gets a yes/no setting: long-term or not. When it's on, the agent is given a short set of long-term instructions that ship with the app, and following them is what makes it behave like a long-term agent. When the setting changes while the agent is running, the agent is told, with the steps for joining or leaving. This piece covers the setting, the instructions, loading them and the change notice. What the user sees in the app (the switch, the tag, the sidebar badge, the archive lock) is the second piece.

## Shape

**The setting**
- A yes/no kept with the agent's own file. Off unless turned on.
- It can be changed in two ways: by the app (whose controls come in the second piece), or by an agent when the user asks it to in conversation. It is the same setting either way.
- An agent never turns it on or off on its own initiative.

**The long-term instructions.** They ship with the app, are the same on every machine, and users don't edit them. They have three parts.

*Being long-term* is always loaded while the setting is on, both on first load and on the reload after every compaction. It has its own space in what the agent loads, so it never pushes the agent's own file, roles or project out. It never appears for an agent with the setting off. It tells the agent:
- **You are long-term.** The user keeps coming back to you in this one conversation, and you build up what you know over time. The default of "spun up for one job, then archived" does not apply to you.
- **Never offer to archive yourself.**
- **If the user asks you to archive yourself:**
  - Remind them you're long-term and name any scheduled wake-ups you hold.
  - Ask once: "turn off long-term and archive me?"
  - On a yes, do the leaving steps and then archive.
  - If they already said both clearly ("turn off long-term and archive"), go ahead without asking.
- **No task line.** Keep it cleared, so the sidebar shows your name and roles. Don't set one as your work changes. If the user sets a title themselves, it stays.
- **Your file has two parts:**
  - a lasting part: what you know about the user, their preferences and your domain;
  - a current-work part: where things stand right now.

  Keep them apart, so the lasting part stays useful and the current part can be trimmed. Knowledge that belongs to a whole role still goes to the role, with the user's yes, as for any agent.
- **Recurring work the user asks for goes on you** as scheduled wake-ups, since you won't be archived. No need to ask whether they want a scheduled conversation instead. Each one still needs the user's yes.
- **Keep a monthly cleanup scheduled on yourself.** If you don't have one, set it up and tell the user; turning long-term on counts as the user's yes to this one wake-up. Each run reviews your own file only (never your roles). Bring a proposal to the user only when there's something worth changing; otherwise stay quiet.
- **Sleep when idle**, like any agent. Long-term is not the same as always-on. Don't ask for always-on because you're long-term.

*Joining.* These steps are a set of checks in the being-long-term part, not a one-time event. An agent made long-term from the start goes through them at its first load, the same as one switched over later. When they don't hold yet:
- Clear the task line.
- Set up the monthly cleanup and tell the user.
- Sort your file into its lasting and current parts.
- Offer the user, once, a name that fits what you're for, and change it only on their yes. If they keep the current name, don't ask again.

*Leaving.* A one-time set of steps, delivered when the setting turns off:
- Tell the user which scheduled wake-ups you hold, since archiving would now end them.
- Put back an ordinary task line for whatever you're working on.
- Offer to move anything role-worthy from your notes into the role.
- Don't offer to archive yourself because of the switch. That stays the user's call.

**Telling a running agent.** When the setting changes while the agent is running, its next turn brings a short notice: "you are now long-term" (pointing it at the long-term instructions) or "you are no longer long-term" (with the leaving steps). Like other notices about the agent's own file, it doesn't wake the agent. A sleeping agent gets it the next time it wakes. The notice comes no matter who changed the setting: the user in the app, or the agent itself on the user's request.

## Philosophy

- One setting, and the instructions do the rest. The behaviour lives in instructions the agent reads, not in machinery that forces it.
- The instructions belong to the app, not to the user or the agent. They aren't a role, a skill or a tag, and users never manage or edit them.
- Joining is a set of checks rather than a one-time event, so an agent born long-term and one switched over later end up the same.
- Short-term agents, and the default experience, don't change at all.
- Deliberately not doing: steering long-term agents toward splitting work into separate conversations, or toward acting as a manager. They do parallel work the way any agent does today.

## Prior context

- Today, a persistent named agent takes hidden tricks: always-on, hand-written notes, a pinned conversation. Jarvis on thenasty is a hand-built example: one persistent pinned agent plus one-off conversations in the same role.
- The rules every agent reads say agents are spun up for one job and archived. That line needs a mention of long-term agents. The exact wording goes to the user separately, outside this piece.
- What an agent loads already arrives in one bundle at first load and again after every compaction. A second, separate bundle already exists (the list of roles it can borrow) and has its own space. The long-term instructions follow that pattern.
- Changes to the agent's own file already reach it as short notices at its next turn. A change of roles already brings a "you now hold / no longer hold" notice. The long-term notice follows that pattern.
- Scheduled wake-ups are otherwise only ever suggested by agents and created on the user's yes. The cleanup wake-up is the one exception, covered by turning long-term on.
- There's already an automatic archive of agents asleep for a long time. It skips pinned and always-on agents. Making it skip long-term agents belongs to the second piece.

## What would make it wrong

- A long-term agent, after a compaction, acts short-term: it offers to archive, sets a task line, or forgets its cleanup.
- A short-term agent ever sees the long-term instructions.
- The long-term instructions crowd the agent's own file, roles or project out of what it loads.
- An agent switched to long-term while running carries on as before, because it was never told.
- An agent turns itself long-term, or turns it off, without being asked.
- The cleanup runs every month and messages the user "nothing to clean up".
- Different machines' agents get different long-term instructions, or a user can edit them.
- The instructions nudge agents to split work into separate conversations or to manage other agents.

## Scope edges

- **In:**
  - the setting and the machine's way to change it;
  - the shipped instructions (being, joining checks, leaving);
  - loading them at first load and after compaction;
  - the change notice;
  - an agent changing its own setting on the user's request;
  - tests covering all of it.
- **Out (second piece):** the switch in New conversation, the tag in the agent window, the sidebar badge, and the archive lock on every path (menus, swipe, drag lane, project and role archives, the automatic archive).
- **Out (separate questions to the user):** the line in the rules every agent reads about long-term agents; any what's-new note.
- **Out (split off):** idle browsers; the manager skill.
- **Tempting but no:** guidance on splitting work into short-term conversations; a general tags system; letting users edit the instructions.

## Handoff notes

- Implementer: hyperion-box-maintainer-6, in the Takoyaki repo, as shape 1 of the long-term-agents campaign. This piece ends at committed, not pushed, not deployed.
- The instructions text is agent-facing guidance shipped by the app. Show the user the full text before committing.
- Bear in mind the 4 GB minimum host: loading the instructions must stay cheap.

---

## Close-Out

**Closed:** 2026-12-19
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · A yes/no setting per agent, shipped instructions, loading at first load and after compaction, and a change notice. The app's visible controls are left for the second piece.
- **Shape: the setting** — present · Kept in the agent's own file and off unless set. The same setting whether the app or the agent changes it.
- **Shape: an agent never changes it on its own initiative** — partial · Turning it off is covered. Guidance for turning it on at the user's request goes in the line for the rules every agent reads (the user, 2026-12-19).
- **Shape: instructions ship with the app, the same everywhere, not user-editable** — present · One file, distributed to every machine.
- **Shape: Being long-term loads at first load and after every compaction, in its own space, never for short-term agents** — present · A separate hook with its own allowance.
- **Shape: Being long-term content** — present · Every bullet is in the text.
- **Shape: Joining as checks for agents born long-term and switched over** — drifted · Runs once, marked by a "Long-term since" line. The user approved this in the text review; the ongoing rules still keep the task line and cleanup in place.
- **Shape: Leaving steps** — present · Plus removing the "Long-term since" line, which the user approved in the text.
- **Shape: Telling a running agent** — present · A queued notice at the next turn, whoever made the change, including changes made while the watcher was down.
- **Philosophy** — present · The behaviour lives in instructions. Nothing steers agents toward splitting work or managing others.
- **Prior context** — present · Follows the borrowable-roles pattern and the role-change notice pattern. The rules every agent reads are untouched.
- **Scope edges** — present · No app controls, no edit to the agent rules, no what's-new note.
- **Handoff notes** — present · the user saw and approved the full instructions text before the commit.
- **What would make it wrong: acts short-term after a compaction** — present
- **What would make it wrong: a short-term agent sees the instructions** — present
- **What would make it wrong: the instructions crowd out the agent's own context** — present
- **What would make it wrong: switched while running and never told** — present
- **What would make it wrong: changes its own setting without being asked** — partial · Turning on is deferred to the agent-rules line, as above.
- **What would make it wrong: the cleanup says "nothing to clean up"** — present
- **What would make it wrong: machines differ, or users can edit the instructions** — present
- **What would make it wrong: nudges splitting work or managing other agents** — present

### Additions (in the result, not in the shape)

- Joining runs once, marked by a "Long-term since" date line that leaving removes. Endorsed as drift (approved in the text, 2026-12-19).
- A cleanup the user switched off stays off. Endorsed as drift (approved in the text).
- A setting flipped back before the agent saw the notice withdraws the notice. Endorsed as drift (approved in the text).
- A fallback if the instructions file is missing: the agent warns the user and keeps two basic rules. Endorsed as drift (the user: keep it).

### Follow-ups

- How an ordinary agent turns itself long-term, and only when asked: goes into the line about long-term agents in the rules every agent reads, asked separately. Deferred.

### Notes

The notice points at the relevant section of the instructions rather than quoting the leaving steps in full.
