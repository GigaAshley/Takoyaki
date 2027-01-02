# Shape: Agents can make any sharing change a person can make in the app

**Opened:** 2027-01-02

## What this is

On a machine several people share, an agent can change who a thing is shared with: an agent, a role, a project, a sidebar app or a scheduled conversation. It adds or removes people for the person who asked, by exactly the rules the app's Shared with control follows. Two fixes come with it. A role an agent makes on a shared machine is shared with the person who asked, not with whoever owns the machine. And the app's two checks of "is this machine shared" agree when people added the same machine with different capital letters. Agents learn all this from the sharing guide, so agents on a one-person machine never hear of it.

## Shape

- **The sharing command.** A machine command an agent runs, answered by the app's server, which knows who is on the machine. It names the thing, the people to add and the people to remove, and the person the agent is acting for. It has two modes:
  - **Preview:** says what the change would reach, changing nothing.
  - **Apply:** makes the change and says what it did.
  It follows the app's own rules and behaves the same way:
  - A project's change reaches its sub-projects and the agents inside.
  - A list never ends up empty.
  - Only people on the machine can be added.
  - A role kept on every machine can't be changed here.
  - When a role would still hide an agent from someone, the answer says so, and the same change can share that role too (the app's Share role).
  - A change is applied to the list as it is at that moment, so two people changing the same list don't undo each other.
  - Changes on one machine happen one at a time, the app's included.
- **Acting for a named person.** Naming the person is required. The command treats the change as that person's, the same as the app would:
  - A thing hidden from them answers as if it doesn't exist.
  - Anything the change reaches that they can't see is counted, never named.
  The person must be someone on the machine.
- **One-person machines.** The command answers that only one person uses this machine and changes nothing.
- **When the agent checks first.** The agent previews every change. If the change touches only the thing named, it applies it and says what it did. If the change reaches further, it tells the person what else and applies only after their yes. Reaching further means:
  - other projects;
  - agents inside a project;
  - a role that would also be shared;
  - an agent or thing disappearing for someone;
  - the asking person losing sight of the thing themselves. The agent says they'd need someone else to share it back. If the thing is the agent itself, it says their conversation would leave their list.
- **Never on its own.** An agent makes a sharing change only when a person asks for it. It may suggest one. What a new project or spawned agent starts shared with stays as it is today.
- **A role an agent makes.** On a shared machine, the agent names who asked, and the new role is shared with just them, the same as New role in the app. With no one named, it is shared with the people who can see the asking agent, the same rule as spawning an agent with no roles. If neither can be worked out, nothing is made and the answer says why. A one-person machine is unchanged.
- **Capital letters.** The check that decides whether new projects, agents and roles start with a list matches machines ignoring capital letters, like the people list does. Both checks then agree, so everyone who added the same machine is counted, however they typed its address.
- **The sharing guide.** It gains:
  - a short part on changing who sees what: the command, acting for a named person, when to check first, never on its own;
  - the agent-side counterpart on its Shared with and Share… lines;
  - the role-making rule.
  Each gets the user's yes on the exact text. Nothing goes into the id skill.

## Philosophy

- Anything a person can do to sharing in the app, an agent can do for them, by the same rules. The command is the app's own sharing change reached from the machine, not a second set of rules.
- Sharing is organisation, not security. The command checks nothing that the app doesn't already check, and it doesn't pretend to keep anything private.
- Who sees what is the people's to decide. The agent acts on a request and checks before any effect the person may not expect.
- Only a machine several people share hears of any of this.

## Prior context

- The app's Shared with control and Share… menu item already work out what a change reaches, warn before it reaches further, and write the lists. This shape reuses that working-out, not a copy of it.
- Agents can already pin or unpin for one person, and make, move, rename and archive projects for one person. Spawning already gives a new roleless agent the audience of the agent that asked. Nothing lets an agent change a list.
- A role made by an agent on a shared machine is currently shared with the machine's owner.
- Sharing roles and skills across machines was a candidate for this shape and was dropped. An agent can't tell who typed a message, and no way of checking the asker is an admin was good enough: "if I need to be the one who clicks, then so be it." The cross-machine guide keeps explaining it and keeps "an admin does this in the app".

## What would make it wrong

- An agent can reach or change something that the person it acts for couldn't in the app, or it names something hidden from them.
- An agent's change reaches further than the person expected without their having said yes.
- An agent changes sharing nobody asked for.
- A list ends up empty, or a role kept on every machine gets changed.
- Agents or guide text on a one-person machine mention sharing.
- The command and the app work the change out differently, so the same request gives different results.
- Someone reads the command as a way to keep something private from others on the machine.

## Scope edges

- **In:**
  - the command (preview and apply);
  - the asker rule;
  - the check-first rule;
  - role-making sharing;
  - the capital-letter fix;
  - the guide additions.
- **Out:**
  - sharing roles and skills across machines (dropped);
  - anything that makes sharing enforce access;
  - changing who can access a machine.
- **Deferred:** nothing.
- **Tempting but no:**
  - letting the command act without a named person;
  - a way to share many things in one request;
  - apps that belong to a conversation or a project, which follow their agent or project and have no list of their own.

## Handoff notes

- Work by anchor-box-maintainer-4, shape 3 of campaign shared-machines-guide. Committed, not pushed, not deployed until the campaign closes.
- The app's sharing change lives in the sharing routes and the sharing plan and host modules. Machine requests answered on the same call are the core direct services beside new agent and new role (identity-birth, role-create).
- Role-making by an agent is in the role worker, which currently uses the machine's owner. The app's New role tags its creator.
- The capital-letter mismatch is listed in the campaign artifact's Other work.
- Guide text and the id-skill-editing rules need the user's yes on exact text before writing.

---

## Close-Out

**Closed:** 2027-01-02
**Overall verdict:** closed-hit

### Shape features (conformance)

- **The sharing command: preview and apply** — present · a new machine request answered on the server beside new agent and new role; without apply it only previews
- **The command follows the app's own rules** — present · the app's routes and the command share one body of code; sub-projects and agents inside, never empty, only people on the machine, roles kept on every machine refused, Share role, re-read before writing, one change at a time per machine
- **Acting for a named person** — present · required; hidden things answer not found, unseen things counted, asker must be on the machine
- **One-person machines** — present · answers that only one person uses the machine, changes nothing
- **When the agent checks first** — present · preview every time; a yes before anything that reaches further, including the asker losing sight of it
- **Never on its own** — present · guide says only when a person asks; starting lists for new things unchanged
- **A role an agent makes** — present · shared with the person who asked; else whoever can see the asking agent; else nothing made
- **Capital letters** — present · the check now ignores capital letters like the people list
- **The sharing guide additions** — present · new part, agent-side pointers, role-making line; nothing in the id skill
- **the user's yes on the exact guide text** — present · given in conversation before writing (the files can't show it)
- **Scope: out and tempting-but-no** — present
- **What would make it wrong: reaching or naming something hidden from the person** — present
- **What would make it wrong: reaching further without a yes** — present
- **What would make it wrong: changes nobody asked for** — present
- **What would make it wrong: an empty list or a role kept on every machine changed** — present
- **What would make it wrong: one-person machines hearing of sharing** — present
- **What would make it wrong: the command and the app working a change out differently** — present
- **What would make it wrong: read as privacy** — present

### Additions (in the result, not in the shape)

- Two more cases need a yes before applying: a role kept on every machine would still hide an agent from someone added; someone would keep seeing an agent inside an unshared project because they're the only one on its list — endorsed-as-drift

### Follow-ups

- The campaign file still lists the capital-letters mismatch as open — issue (marked done in the campaign artifact)

### Notes

None.
