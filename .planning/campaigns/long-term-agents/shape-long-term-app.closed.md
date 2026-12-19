# Shape: what the user sees of long-term agents — the switch, the tag, the badge and the archive lock

**Opened:** 2026-12-19

## What this is

The second half of long-term agents. The first half gave each agent a long-term setting and taught a long-term agent how to behave. This half puts the setting in the user's hands and protects long-term agents from being archived. A switch when starting a conversation, a tag in the agent window to turn it on or off later, a small ∞ after the agent's name in the sidebar, and a lock that stops every kind of archive while the setting is on.

## Shape

- **New conversation.** One switch above the roles: "One long-term agent", with help text: "You keep coming back to this agent in one conversation, and it builds up what it knows. Starting fresh conversations suits lots of work in parallel better. You can change this any time." It starts off every time and never remembers the last choice. It works with any roles, including No roles. It appears wherever the New conversation window opens, including a role's "Start a conversation" and a project's "New conversation in this project". With it on, the agent is born long-term, so its very first load brings the long-term instructions. The scheduled conversations window does not get the switch.
- **Agent window.** Next to the roles: "∞ Long-term" (filled, in the accent colour) when on, "+ Make long-term" (outlined) when off. Clicking it asks first, both ways, then changes the setting. The agent then gets the joining or leaving notice from the first half.
  - Turning on: "Make <name> long-term?" — "It becomes one agent you keep coming back to and sets itself up for that. Archiving is locked while it's on. You can turn this off any time." Buttons: "Make long-term" / Cancel.
  - Turning off: "Turn off Long-term for <name>?" — "It undoes its long-term setup, including its monthly cleanup, and can be archived again. You can turn this back on any time." Buttons: "Turn off" / Cancel.
- **Sidebar.** A small ∞ in the accent colour right after the row's top line (for a long-term agent that is normally its name, since it clears its task line), with "Long-term agent" on hover. Nothing is added to the picture; the amber unpushed-work disc keeps its corner.
- **Archive lock — the app.** Wherever the user can archive one agent, a long-term agent's Archive is greyed out with the note "Long-term agent: turn off Long-term first":
  - the row menu and the task pill menu;
  - on a phone, swiping the row: it slides, then springs back and shows the note;
  - while dragging, the Archive drop strip shows greyed out with the note, and dropping there does nothing.
- **Archive lock — projects and roles.** Archiving a project (including through its sub-projects) or a role that holds a long-term agent stops before the confirm opens, archives nothing, and names the agent with the way out: "Turn Long-term off, or move it out of the project first" for a project, "Turn Long-term off, or take this role off it first" for a role.
- **Archive lock — the machine.** The agent's machine refuses every archive of a long-term agent, so nothing gets around the app: an older tab, an agent asking to archive itself, a scheduled conversation's "archive if nothing to report", and project and role archives. Its refusal says the agent is long-term and that Long-term must be turned off first.
- **An agent told to archive itself.** The machine's refusal steers the agent to ask the user before turning Long-term off; it never turns the setting off on its own and carries on.
- **The 180-day sleep sweep** skips long-term agents, the same way it already skips pinned and always-on ones.
- **One reading of the setting.** The app reads the setting exactly as the first half's load step and change watcher do, so the tag, the ∞, the lock and the agent's own instructions never disagree.

## Philosophy

- The lock is firm, not a warning. The app's greyed items are only the friendly face of a refusal the machine enforces.
- A locked gesture explains itself rather than going dead. Every refusal says why and how to undo it.
- Short-term stays the default. Long-term is always a deliberate choice: it starts off, it confirms, it's never remembered.
- Changing the setting is reversible both ways and never a big ceremony. It's one click plus a short confirm, never a settings page.
- It is not a role and doesn't look like one. The tag sits beside the roles, not among them, and never brings in the multi-role look.

## Prior context

- The mockup settled the look: the switch, the chip and the greyed Archive with its note. The sidebar mark moves from the picture to after the name.
- Every archive path already ends at the same place on the agent's machine, and project and role archives already check their contents before the confirm. Hidden sub-projects are a precedent for "stop before the confirm and say why".
- The sleep sweep already has a guard list: pinned, always-on, coordinator.
- First half (closed): the setting, the instructions, loading them, and the change notice. Turning the setting on or off from the agent's side already exists.

## What would make it wrong

- Any route archives a long-term agent while the setting is on.
- The tag, the ∞, the lock and the agent's own instructions disagree about whether it's long-term.
- A long-term agent looks like it has an extra role, or gets the multi-role gold look.
- The New conversation switch is ever on without the user turning it on.
- A refused archive leaves something half-done: a project partly archived, a role archived without its agents, or the reverse.
- A swipe or drop on a long-term agent feels broken, with no explanation.
- Short-term agents look or behave any differently than today.

## Scope edges

- **In:** everything above.
- **Out (other work in the campaign):** the agent rules' description of the new controls, which is its own question for the user; the what's-new note, at campaign close; the live check after deploy.
- **Out:** a general tag system; a long-term option on scheduled conversations; changing how short-term agents archive.
- **Tempting but no:** auto-moving a long-term agent out of a project or role being archived; a "force archive" override.

## Handoff notes

- Implementer: hyperion-box-maintainer-6, in its own Takoyaki tree. Committed, not pushed, not deployed (campaign rule).
- Campaign artifact: campaign-long-term-agents.md in this folder; its "Notes for the second piece" list applies.

---

## Close-Out

**Closed:** 2026-12-19
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · Switch, agent-window tag, sidebar ∞ and an archive lock on every route are all there.
- **Shape: New conversation switch** — present · Agreed wording, above the roles, off on every open, any roles including No roles, one window for every entry point, born with the setting; not in the scheduled conversations window.
- **Shape: Agent window tag** — present · Beside the roles; filled "∞ Long-term" / outlined "+ Make long-term"; both confirms as agreed; the change goes through the agent's file so the first half's notice fires.
- **Shape: Sidebar ∞** — present · After the row's top line, accent colour, "Long-term agent" on hover; picture and amber disc untouched.
- **Shape: Archive lock — the app** — present · Row and pill menus greyed with the note; swipe springs back with the note; drop strip greyed with the note, a drop does nothing.
- **Shape: Archive lock — projects and roles** — present · Stop before the confirm, archive nothing, name the agent with the agreed way out.
- **Shape: Archive lock — the machine** — present · Refuses every single-agent archive whoever asks, and project and role archives before anything is claimed.
- **Shape: An agent told to archive itself** — present · The refusal tells it to ask its user, and only turn the setting off and archive after a yes.
- **Shape: 180-day sleep sweep** — present · Skips long-term agents; the machine also refuses a dormant archive.
- **Shape: One reading of the setting** — present · Every reader uses the first half's rule.
- **Philosophy** — present · Firm lock, refusals explain themselves, off by default, one click plus a confirm, not a role.
- **Prior context** — present · Mockup look followed, ∞ moved after the name, existing archive route, preflight and guard list reused.
- **Scope edges** — present · None of the out or tempting-but-no items built.
- **What would make it wrong: Any route archives a long-term agent** — present · Guarded on every route.
- **What would make it wrong: The tag, the ∞, the lock and the instructions disagree** — present · One flag, one rule; the lock holds through unreadable ticks and from the first paint.
- **What would make it wrong: Looks like an extra role / gold look** — present · Separate from the roles, never taken from a role.
- **What would make it wrong: Switch on without the user** — present · Starts off, never remembered.
- **What would make it wrong: A refused archive half-done** — present · Refused before any claim.
- **What would make it wrong: A swipe or drop feels broken** — present · Both explain themselves.
- **What would make it wrong: Short-term agents change** — present · Only the agreed "+ Make long-term" tag is new for them.

### Additions (in the result, not in the shape)

- Role archive fallback: when the app's list is behind and only the machine's check finds a long-term agent, the confirm opens, explains, and only Cancel works — endorsed-as-drift
- Hover text on the tag ("Long-term agent. Click to turn Long-term off." / "Keep this as one long-term agent"), reworded to match the confirm — endorsed-as-drift
- The tag is hidden on an archived agent's window — endorsed-as-drift

### Follow-ups

None.

### Notes

Project and role refusals add "Nothing was archived.", and several long-term agents are named as "X and N others" — within the shape's intent.
