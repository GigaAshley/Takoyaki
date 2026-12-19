# Campaign: proper support for agents like tissues AND singleton named agents (some people do one and some do the other, and some people mix the two ideas)

**Opened:** 2026-12-19
**Status:** closed
**Workspace:** /home/ubuntu/fleet/identities/hyperion-box-maintainer-6/workspace/takoyaki/.planning/campaigns/long-term-agents/

## Concept

Agents can be **long-term**. A long-term agent is one named agent you keep coming back to in the same conversation, and it builds up what it knows over time. Short-term agents, started fresh for each piece of work and archived when it's done, stay the default and work as they do today. Some people use one kind, some the other, and some mix them: for example, one long-term Finance agent alongside short-term Finance conversations for parallel jobs, all sharing the same Finance role. Long-term is a setting on the agent, not a role or a skill. Users choose it with one switch, worded to say the choice can be changed later and that fresh conversations suit lots of parallel work better, without suggesting a long-term agent can't work in parallel. When the setting is on, the agent gets a short set of long-term instructions that ship with the app. Users don't edit them, and they come back after every compaction. The instructions make the agent behave as a long-term agent on its own: it keeps its lasting knowledge in its own file, puts recurring work on itself as scheduled wake-ups, never offers to archive itself, sets up a regular cleanup of its own notes, and sleeps when idle like any other agent (long-term is not the same as always-on). The app reads the same setting to show a "Long-term" tag in the agent window, a badge on the agent's picture in the sidebar, and to lock archiving until the setting is turned off.

## Success criteria

- Anyone can make a long-term agent without knowing hidden tricks: one switch when starting a conversation, or turning it on later in the agent window.
- A long-term agent behaves like one on its own: no archive offers, lasting knowledge kept in its own file, recurring work and a regular cleanup set up on itself, sleeps when idle.
- The long-term instructions are always present for a long-term agent, including after every compaction, and never present for a short-term one.
- Nothing archives a long-term agent by accident: menus, swiping, dragging to the archive strip, archiving its project or role, and automatic archiving all respect the lock.
- An agent can be switched between short-term and long-term at any time in either direction, and is told when that happens, with the steps for joining or leaving.
- Short-term agents and the default experience are unchanged.

## Shapes

- **[declared] shape-long-term-setting**: the per-agent setting, the shipped long-term instructions (joining, being, leaving), loading them when the setting is on (first load and after compaction), and telling a running agent when the setting changes. Closed 2026-12-19 (shape-long-term-setting.closed.md, verdict closed-hit).
- **[declared] shape-long-term-app**: what the user sees: the switch when starting a conversation, the tag in the agent window (turn on or off), the sidebar badge, and the archive lock on every archive path. Closed 2026-12-19 (shape-long-term-app.closed.md, verdict closed-hit).

## Other work

- Idle desktops and browsers: split off to a separate agent (spawned 2026-12-19, box-maintainer, project work-takoyaki). The user's direction: message the agent whose browser sits unused and let it handle it, rather than shutting the browser down on a timer. Noted only.
- Manager role as a skill: split off to a separate agent (spawned 2026-12-19). Noted only.
- Rules every agent reads (the app's agent guidance) said all agents are short-term. A line about long-term agents, plus how to turn the setting on or off only on request, was approved by the user and committed on 2026-12-19. Done.
- The agent rules' description of the app (agent window, sidebar, archive) will need the long-term tag, badge and lock once the second piece builds them. Approved by the user and committed on 2026-12-19 (c00dff6). Done.
- What's-new note: hold until the second piece makes the setting reachable in the app, then bring exact text to the user at campaign close. The user wrote the final text; committed 2026-12-19. Done.
- Notes for the second piece (all done in it, 2026-12-19): the app reads the setting with the same rule as the load hook and the watcher; changing it goes through the machine's agent edit; the birth request carries it; the 180-day sleep sweep skips long-term agents. Done.
- Found in the second piece's review and fixed there: a stray undecodable byte in an identity file made several of the machine's readers give up on the file (the setting, fleet-change's own reads, the sweep's whole appearance). Every reader now decodes leniently. Done.
- Live check after the campaign's deploy: make a real agent long-term and confirm it gets the instructions at load and after a compaction, the change notice, and the leaving steps. Done 2026-12-19 on the live app with a test agent (switch, joining, ∞, tag, menus and machine refusing archive, reload after compaction, turning off from the tag, leaving, archive unlocked).
- Found in the live check: the task-line reminder told a new long-term agent to fill in its task line. It now stays quiet for long-term agents (7490496, committed, not pushed). Done.
- The switch's help text in New conversation says a long-term agent "builds up what it knows", which the user said isn't the use case (that's what roles are for). Reworded to match the what's-new note, approved by the user, committed 2026-12-19 (bae0bd5). Done.

## Lingerers (explicitly approved)

## Open questions

- Archiving a project or role that contains a long-term agent: answered 2026-12-19, refused before the confirm, naming the agent and the way out (turn Long-term off, or move it out / take the role off).
- How often the regular cleanup runs, and what it covers: answered 2026-12-19, monthly, the agent's own file only, and quiet when there's nothing to propose.
- Whether turning long-term on should prompt for a better name: answered 2026-12-19, the agent offers a fitting name once and changes it only on a yes.

## Reference

- Mockup used to settle the look (console snippet, visual only): /home/ubuntu/fleet/identities/hyperion-box-maintainer-6/workspace/mockups/ongoing-agents-snippet.js
- Real-world example of the mixed model done by hand: Jarvis on thenasty (one persistent pinned agent plus one-off conversations under the same role).

## Close-out

Closed 2026-12-19. Every shape closed, every other item done or noted-only, every open question answered, no lingerers. Deployed to the live app with everything on main; live check passed. The last two fixes from the live check (the task-line reminder and the switch's help text) are committed, not yet pushed.
