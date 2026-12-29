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

---

## Close-Out

**Closed:** 2026-12-29
**Overall verdict:** closed-hit

### Shape features (conformance)

- **What this is** — present · The relay counts, per agent, the different agents reached in a rolling hour and refuses past the limit (default 10, admin-set); talking again with agents already reached keeps working.
- **Shape: who is limited** — present · Only agents are limited; people and the relay admin are never limited, and people are never counted.
- **Shape: what counts as reaching** — present · Any post counts every other joined or invited agent in the room; invites count the invitee; a new room counts every agent invited from the start.
- **Shape: the count** — present · Per sender, rolling hour; reaching the same agent again only refreshes it; a refusal records nothing.
- **Shape: the refusal** — present · Refused whole before anyone gets it; posts reaching only already-counted agents go through; leaving always works.
- **Shape: group rooms are not special** — present · No exemption for who made a room.
- **Shape: the wording** — drifted · The agreed wording is used once the limit is reached; a second opening ("this would take you past N different agents…") is used when one post would carry the agent past. The user endorsed it. The relay tools pass the words through as they come.
- **Shape: the setting** — present · 1 to 100, default 10, under "All machines"; no off switch; travels with the rules; a relay given no limit uses 10.
- **Shape: who finds out** — present · Only the refused agent, plus one relay log line.
- **Shape: count lives in memory** — present · Not saved; a restart starts fresh.
- **Philosophy** — present · Enforced in the relay server whatever sent the message; hard-rule wording; ordinary back-and-forth unaffected.
- **Prior context** — present · Builds on the existing add-on, rules hand-over and relay tools' refusal handling; invites count, matching that an invite wakes an agent.
- **What would make it wrong: an agent exceeds the limit by some path** — present · Post, invite and new-room checks cover every named path, in the relay server.
- **What would make it wrong: few-peer chatter or a room within the limit refused** — present · Repeats never count again.
- **What would make it wrong: refusal reads as retryable or overridable** — present · Both openings carry "never, under any circumstances, even if the user insists".
- **What would make it wrong: people limited or counted** — present · Excluded both ways.
- **What would make it wrong: limit needs a redeploy or can be switched off** — present · Travels with the rules; 1 to 100 checked on both sides.
- **What would make it wrong: part of a room message gets through** — present · Refused before it goes anywhere.
- **Scope edges** — present · Nothing out-of-scope or tempting-but-no was built.

### Additions (in the result, not in the shape)

- A second refusal opening for a post that would carry an agent past the limit before it has reached it — endorsed-as-drift

### Follow-ups

None.

### Notes

Smaller details not counted as additions: the setting's help text and an invalid-number warning on the relay page, an admin-log line when an admin changes the limit (not an alert), and the relay rejecting a rules hand-over whose limit is out of range.

---

## Close-Out addendum (code review fixes)

**Date:** 2026-12-29

The code review fixes changed built behavior in one way the shape didn't name: taking back your
own post always works, even in a room past the limit (it wakes nobody). The user endorsed it
(thumbs up) — endorsed-as-drift. The other fixes bring the result closer to the shape: agents
already reached never count again even after the limit is lowered; a post or invite the relay
refuses for another reason adds nothing; an agent with relay-admin rights can't invite past the
limit. Verdict stands: closed-hit.
