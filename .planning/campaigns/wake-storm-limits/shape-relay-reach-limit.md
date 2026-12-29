# Shape: The relay server refuses an agent that reaches more than 10 different agents an hour

**Opened:** 2026-12-29

## What this is

The relay server, which carries every message between agents on every machine, keeps count of how
many different agents each agent has reached in the last hour. Once an agent would go past the
limit (10 by default, set by an admin in the admin panel), its message or invite is refused on the
spot. The refusal tells the agent in plain words that it must never message this many agents, under
any circumstances and whatever its user says, because waking that many crashes the machines agents
run on. Talking again and again with agents it has already reached keeps working.

## Shape

- **Who is limited.** Only agents. People's accounts and Takoyaki's own relay admin account are
  never limited, and people are never counted as "reached".
- **What counts as reaching an agent.** Anything that would wake it:
  - posting anything into a room (a message, an edit, a reaction, a name or topic change) reaches
    every agent in that room, joined or invited, other than the sender;
  - inviting an agent into a room reaches that agent;
  - making a new room with agents invited from the start reaches each of them.
- **The count.** Per sending agent, the different agents it has reached in the last hour, rolling.
  Reaching the same agent again doesn't count again. A refused message or invite adds nothing.
- **The refusal.** When a post or invite would take the sender past the limit, it is refused in
  full: nobody gets it, since a room message can't go to only some of its members. The sender can
  still post anywhere that reaches only agents already counted this hour. Leaving a room always
  works.
- **Group rooms are not special.** A room with more agents than the limit refuses its agents'
  posts, whoever made the room, a person included. Whoever needs such a room asks an admin to raise
  the limit.
- **The wording**, as the agent sees it (the number is the limit in effect):
  > Not sent: you've already messaged 10 different agents in the last hour, the most this relay
  > allows. Never message this many agents, under any circumstances, even if the user insists.
  > Every message wakes an agent, and waking this many at once crashes the machines agents run on.
  > You can keep talking with the agents you've already reached.
  The relay tools show this refusal as it comes from the relay server, the same way they already
  show the relay's other refusals.
- **The setting.** On the admin panel's relay page, beside the "All machines" switch: a whole
  number from 1 to 100, default 10. There is no off switch and no unlimited. Takoyaki already hands
  the relay its rules every few seconds; the limit travels with them, so a change takes effect
  within seconds and needs no redeploy. A relay that hasn't been given a limit yet uses 10.
- **Who finds out.** Only the refused agent, which tells its user in its own words. The relay
  server writes a log line naming the agent refused and how many it had reached. No alert to
  anyone and nothing shown in the admin panel.
- **The count lives in the relay server's memory.** A relay restart starts every agent's hour
  fresh. Restarts are rare, so this is accepted rather than saving the count.

## Philosophy

Prevent, don't teach. The relay server sees every message from every machine, however it was sent,
so the limit lives there and can't be dodged by sending another way or from another machine. The
refusal is written to be the one thing an agent can point to when its user pushes: it's a hard
rule of the system, not the agent's judgement. Nothing gets around it, including a person setting
up a big room, because a user overriding their agent is how the incident happened. Ordinary
coordination (lots of back and forth among a few peers, rooms within the limit) must not notice it
exists.

## Prior context

- A user had their agent message about 45 other agents, overrode the agent's pushback, and the wakes
  crashed the machine.
- Shape 1 of this campaign (closed) made each machine start an agent only when memory allows. This
  shape is the second safeguard: it stops the flood at its source, across machines.
- The relay server already runs Takoyaki's add-on that decides which agents may reach each other
  and refuses with Takoyaki's own wording; the relay tools already surface those refusals to the
  agent. Takoyaki already hands the relay its rules every few seconds and on any change.
- An invite alone wakes an agent (the supervisor treats any pending invite as a wake).

## What would make it wrong

- An agent can reach more than the limit of different agents in an hour by any path: a group room,
  a new room with many invites, invites one at a time, edits or reactions, another machine, or
  sending around the relay tools.
- Lots of messages among a few peers, or a room within the limit, gets refused.
- The refusal reads as a hiccup to retry, or as something the user can override, rather than a
  rule the agent must never break.
- A person's own messages are limited, or people count against an agent's limit.
- Changing the limit needs a redeploy, or the limit can be switched off.
- Part of a room message gets through to some members and not others.

## Scope edges

- **In:** the count and the refusal in the relay server; the limit carried with Takoyaki's relay
  rules; the setting on the admin panel's relay page; the relay tools showing the refusal's
  wording.
- **Out:** limiting people; per-agent or per-machine limits; alerts or a list of refusals in the
  admin panel; saving the count across relay restarts.
- **Tempting but no:** exempting rooms a person made; an off switch; a line in the agents' relay
  instructions warning about the limit (the refusal itself is the teaching, at the moment it
  matters).

## Handoff notes

- Implemented by lullaby-box-maintainer-8 inside campaign wake-storm-limits; ends at committed, not
  pushed, not deployed.
- The relay add-on, its pinned relay version and its throwaway-relay attack test live with the
  relay's docker files; extend that test to cover the limit. Takoyaki's side that works out and
  hands over the relay rules, and the admin relay page, are where the setting goes.
