# Shape: Per-person pins for a conversation multiple people can see

**Opened:** 2027-01-02

## What this is

On a machine several people share, a conversation's pin belongs to the person who pinned it. Pinning or unpinning a conversation changes only your own sidebar; everyone else who can see it keeps whatever they had. Projects stay shared and keep overriding pins exactly as today.

## Shape

- **A pin is held by a person.** Each conversation carries the set of people who have it pinned. A person sees it in their Pinned section when they are in that set.
- **Pin and unpin act for the person doing it.** From the app, it is always the signed-in person's own pin that is added or removed.
- **A pin "for everyone."** Two things pin a conversation for everyone who can see it rather than for one person: a pin that existed before this change, and an agent pinning itself (no person asked). If one person later unpins an everyone-pin, it becomes a pin for every other person who can see the conversation, and stays that way for them. An agent unpinning itself removes every pin.
- **Projects override pins, as today.** A conversation in a project shows in the project for everyone. While it is in a project nobody sees it as pinned, even if they hold a pin on it.
- **Pinning from inside a project works as today.** Pinning a conversation that is in a project takes it out of the project (for everyone, because the project is shared) and it shows as pinned for the person who pinned it.
- **Moving into a project keeps the pins, hidden.** Today moving a conversation into a project throws its pin away. Now the pins are kept but don't show; if the conversation later leaves the project, each person's pin is back for them.
- **Live everywhere.** A pin change reaches every open tab of the person who made it without a reload, and never changes anyone else's sidebar.
- **Relay rooms are untouched.** They already pin per person.

## Philosophy

- The pin is a personal sidebar preference; the project is shared organization. One person's sidebar choice should never rearrange someone else's sidebar, but putting something in a shared project, or taking it out, is shared by nature.
- This is organization, not security. Nothing here hides or guards anything; a person's pin is simply theirs.
- Nobody's sidebar changes on upgrade.
- Deliberately not doing: per-person project placement, per-person anything else.

## Prior context

- Today a conversation's pin is one on/off mark kept with the agent on its machine, so everyone who sees the conversation shares it — two people sharing a machine unpin each other's pins.
- Pinned and in-a-project are one-or-the-other today: pinning takes a conversation out of its project, and moving it into a project drops its pin. When a conversation is somehow both, the sidebar already shows it in the project.
- Pins used to be kept per user in the app's own database and were deliberately moved onto the machine, next to the agent; they stay on the machine.
- A pinned agent is exempt from the machine's automatic archiving of agents idle for 180 days; a pin by anyone still exempts it.
- Relay rooms already have per-person pins.

## What would make it wrong

- one person pins or unpins and another person's sidebar changes (other than through a project move).
- After the upgrade, something that was pinned for someone no longer is.
- A conversation in a project shows in someone's Pinned section.
- One person's pin shows up in someone else's Pinned section, even for a moment, on any tab.
- Unpinning an old shared pin unpins it for everyone.
- Someone has to reload to see their own pin change.

## Scope edges

- In: pins on agent conversations; the machine's record of who holds a pin; pin/unpin from the app, the sidebar's pinned state, live updates; agents pinning themselves.
- Out: relay rooms (already per person); per-person projects.
- Deferred: nothing.
- Tempting but no: showing who else has something pinned.

## Handoff notes

- Work done inline by sparrow-box-maintainer-4 in the Takoyaki repo.
- Machine side: `substrate/scripts/fleet-change` (agent-pin, agent-project, the 180-day idle-archive guard, the machine-markers list), `substrate/scripts/agent-supervisor.sh` (the idle-archive scan skips pinned agents), `substrate/scripts/fleet-status-sweep.py` (the pinned field on agent lines, the change feed's pin target), the people on the machine are in `~/fleet/host/people.md`, who can see an agent is `agent_people`.
- App server: `src/backend/database/routes/identity-pin.ts` (always send the asker), `src/backend/database/routes/identities.ts` (disk probe of the pin), `src/backend/fleet-status/` (sweep schema, per-subscriber translation to a plain pinned yes/no, the change-feed filter).
- Sidebar: `src/ui/state/conversation-store.ts`, `src/ui/features/pretty-conversations/PrettyConversationsPanel.tsx` — project-outranks-pin already holds; verify nothing relies on pin and project being exclusive on disk.
- The id skill's pinning line (§ Projects and pinning) describes an agent pinning itself; update only with the user's yes on exact text.
- Tests: fleet-change and sweep shell tests, plus scoped vitest.

---

## Close-Out

**Closed:** 2027-01-02
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · Pins are kept per person on the machine; projects are still shared and still override pins.
- **Shape: A pin is held by a person** — present · Each agent's folder lists the people who have it pinned; each viewer sees it pinned only if they're on the list or it's pinned for everyone.
- **Shape: Pin and unpin act for the person doing it** — present · The app's pin request always carries the signed-in person; the machine adds or removes only them.
- **Shape: A pin for everyone** — present · Old pins and an agent pinning itself are for everyone; one person unpinning turns it into a pin for everyone else who can see it; an agent unpinning itself clears every pin.
- **Shape: Projects override pins, as today** — present · The sidebar puts a pinned conversation in its project; it doesn't rely on the two being exclusive.
- **Shape: Pinning from inside a project works as today** — present · Pinning takes it out of the project for everyone, then adds only the pinner's pin.
- **Shape: Moving into a project keeps the pins, hidden** — present · The machine keeps the pins. The reviewer missed one gap: "Remove from project" (sidebar and pane menu) deleted the remover's own pin. Fixed after review, so each person's pin comes back when it leaves the project.
- **Shape: Live everywhere** — present · The live feed publishes one person's pin change, works out each viewer's own pin, and drops other people's pin changes.
- **Shape: Relay rooms are untouched** — present · Nothing about relay-room pinning changed.
- **Philosophy: pin personal, project shared; nothing else per person** — present · Only pins became per person.
- **Philosophy: Nobody's sidebar changes on upgrade** — present · Old pins read as pins for everyone.
- **Prior context: pins stay on the machine** — present · Kept in the agent's folder, not the app's database.
- **Prior context: a pin by anyone exempts from 180-day automatic archiving** — present · Both the archive scan and the archive request skip any pinned agent.
- **What would make it wrong: one person pins or unpins and another person's sidebar changes** — present · Only the asker is added or removed; each viewer's view comes from their own name.
- **What would make it wrong: After the upgrade, something pinned for someone no longer is** — present · Old pins stay and show for everyone.
- **What would make it wrong: A conversation in a project shows in someone's Pinned section** — present · Project-over-pin rule still applies.
- **What would make it wrong: One person's pin shows in someone else's Pinned section** — present · The who-pinned list is stripped on every path to a browser; others' pin changes are dropped from the change feed; the browser's pin cache is per person.
- **What would make it wrong: Unpinning an old shared pin unpins it for everyone** — present · From the app it becomes a pin for everyone else. An unused older route could still clear it (follow-up).
- **What would make it wrong: Someone has to reload to see their own pin change** — present · The pinner's own change reaches all their tabs; a one-person change triggers a live update.
- **Scope edges** — present · No per-person projects, relay rooms untouched, nobody is shown who else has something pinned.

### Additions (in the result, not in the shape)

- On a machine several people share, when the app can't tell who is asking, pinning or unpinning is refused with "try again in a moment" (a one-person machine pins for everyone) — endorsed-as-drift (the user: "Refuse, try again")

### Follow-ups

- The older whole-set pin route (replaces a person's whole set of pins) still writes the shared pin directly and ignores per-person pins. Unused by the app; recommended retiring it — issue
- The id skill's line on an agent pinning itself wasn't changed (needs the user's yes on exact text); the behaviour it describes matches — deferred

### Notes

The reviewer's "moving into a project keeps pins" check passed, but it missed that both "Remove from project" actions deleted the remover's own pin. That was found and fixed before this close-out was written.
