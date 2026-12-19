# Campaign: proper support for agents like tissues AND singleton named agents (some people do one and some do the other, and some people mix the two ideas)

**Opened:** 2026-12-19
**Status:** in_progress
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

- **[declared] shape-long-term-setting**: the per-agent setting, the shipped long-term instructions (joining, being, leaving), loading them when the setting is on (first load and after compaction), and telling a running agent when the setting changes. In progress.
- **[declared] shape-long-term-app**: what the user sees: the switch when starting a conversation, the tag in the agent window (turn on or off), the sidebar badge, and the archive lock on every archive path. In progress.

## Other work

- Idle desktops and browsers: split off to a separate agent (spawned 2026-12-19, box-maintainer, project work-takoyaki). Ashley's direction: message the agent whose browser sits unused and let it handle it, rather than shutting the browser down on a timer. Noted only.
- Manager role as a skill: split off to a separate agent (spawned 2026-12-19). Noted only.
- Rules every agent reads (the app's agent guidance) say all agents are short-term ("identities are tissues"). They need a line about long-term agents. The exact wording goes to Ashley as its own question, never folded into a shape. Open.
- What's-new note: if warranted, exact text goes to Ashley for a yes. Open.

## Lingerers (explicitly approved)

## Open questions

- Archiving a project or role that contains a long-term agent: refuse and name the agent (lean), or move the agent out first?
- How often the regular cleanup runs, and what it covers: answered 2026-12-19, monthly, the agent's own file only, and quiet when there's nothing to propose.
- Whether turning long-term on should prompt for a better name: answered 2026-12-19, the agent offers a fitting name once and changes it only on a yes.

## Reference

- Mockup used to settle the look (console snippet, visual only): /home/ubuntu/fleet/identities/hyperion-box-maintainer-6/workspace/mockups/ongoing-agents-snippet.js
- Real-world example of the mixed model done by hand: Jarvis on thenasty (one persistent pinned agent plus one-off conversations under the same role).
