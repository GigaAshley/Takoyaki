# Campaign: Stop agents waking so many other agents that a machine crashes

**Opened:** 2026-12-29
**Status:** in_progress
**Workspace:** ~/fleet/identities/lullaby-box-maintainer-8/workspace/takoyaki/.planning/campaigns/wake-storm-limits/

## Concept

A user had their agent message every other agent. The agent pushed back, the user insisted, and the
flood of wake-ups crashed their machine. Rather than teach users not to do this, the app makes it
impossible, using two safeguards that cover each other. First, every machine's supervisor keeps its
own machine safe. It wakes a sleeping agent only when there is memory for it: about 350 MB for the
agent, plus a buffer kept free. Otherwise the wake waits its turn and goes ahead as memory frees up.
This holds whatever causes the wakes: one misbehaving agent, lots of agents legitimately talking at
once, people, or scheduled wake-ups. Second, the relay server limits how many different agents one
agent can reach: by default 10 different agents in an hour, adjustable in the admin panel. A message
into a group room counts every agent in it. Going back and forth with the same few peers never counts
against the limit. Past the limit the send is refused, and the refusal tells the agent plainly that it
must never message that many agents under any circumstances, whatever the user says, because doing so
crashes the machines agents run on. The relay server sees every message from every machine, including
ones sent around the relay tools, so the limit can't be dodged and doesn't depend on any one machine.

## Success criteria

- No burst of wake-ups, from any source, can push a machine past its memory: a wake that won't fit
  waits, and nothing is lost.
- An agent that tries to reach more than the limit of different agents within an hour is refused at
  the moment it tries, whatever machines the recipients are on and however it sends. The refusal says
  in plain words that it must never do this, whatever the user says, and why.
- Ordinary coordination isn't affected: lots of messages among a few peers, and group rooms within
  the limit, work as before.
- An admin can see and change the limit in the admin panel, and the change takes effect without a
  redeploy.
- Both safeguards work on every Takoyaki instance, including the 4 GB target machine, with no setup
  per instance.

## Shapes

- **[declared] shape-wake-memory-gate**: the supervisor wakes an agent only when memory allows
  (350 MB per agent plus a buffer); other wakes wait and go ahead as memory frees up. Waiting agents
  are woken longest-waiting first, not in the supervisor's fixed order, and an agent woken late is told
  its messages waited and for how long. Status: closed (2026-12-29, committed, not pushed)
- **[declared] shape-relay-reach-limit**: the relay server refuses an agent that reaches more than
  the limit of different agents in an hour (default 10, set in the admin panel), with the plain-words
  refusal. Status: closed (2026-12-29, committed, not pushed)

## Other work

- Machines that rely on compressed swap to fit more agents (workstation, thenasty) get no credit for it:
  the memory check counts only real free memory, so it may hold starts that would have fitted. Watch
  after the ship. State: noted-only
- On a machine with sleeping switched off, agents beyond what memory allows never start (nothing
  frees memory). That's the check doing its job, but worth knowing. State: noted-only

- At the ship, deploy the relay server's new image before (or with) the app: an old relay ignores
  the limit the admin panel shows. Also re-run the relay server's own test first. State: open
  (done at campaign close)

- The relay instructions' fallback section for sending by hand with curl: still accurate, but rarely
  needed. The user decided 2026-12-29 to keep it as is: it's the backup if the relay tools fail.
  State: dropped

## Lingerers (explicitly approved)

## Open questions

- Settled 2026-12-29: no new queue to hold messages is needed. Waiting messages stay unread on the
  relay server, and the supervisor's check for them only moves past a sleeping agent's messages when
  there are none. So it sees the same waiting messages every pass (every 15 seconds) until it wakes
  the agent, and the waiting survives supervisor restarts. What's new is the order of waking during a
  storm, and the note to a late-woken agent.

- Settled 2026-12-29: yes, the relay server's refusal carries our own wording, and the relay tools
  pass it through as is. (relay-reach-limit)
- Settled 2026-12-29: the buffer stays 500 MB. A start a person asks for needs 850 MB free; any other
  start needs about 1.2 GB, so room for one person's start is always held back. (wake-memory-gate)
- Settled 2026-12-29: a waiting start never shows to a person, because a person's own start is never
  held. If there's no room, their send or new conversation fails at once with a plain reason.
  (wake-memory-gate)
