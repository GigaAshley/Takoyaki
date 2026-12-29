# Shape: Wake an agent only when the machine has memory for it

**Opened:** 2026-12-29

## What this is

Every machine's supervisor starts a sleeping or unstarted agent only when the machine has the
memory free to hold it. If it doesn't, the start waits and goes ahead later as memory frees up;
nothing is lost, because whatever the agent was being woken for is already stored safely and is
still there on the next pass. A person is never put in a hidden queue. If a person sends to a
sleeping agent, or starts a new conversation, when there isn't room, it fails right away with a
plain reason. Agent-caused starts stop earlier than a person's, so in a storm there is always room
held back for the person to get through to one agent.

## Shape

- **What counts as a start.** Every way a sleeping or unstarted agent comes up: a relay message,
  a scheduled wake-up, a file in its inbox, a new agent being created, an agent restarting after
  a crash, an always-on agent coming back, and a person sending from the app. An agent that's
  already awake is never checked; a person's message to it is typed in as today.
- **The two lines.** Each start looks at the machine's free memory right before it happens.
  - A start a person asked for needs 850 MB free: 350 for the agent plus a 500 buffer.
  - A start anything else asked for (another agent, a schedule, the inbox, a crash restart, a
    new agent made by a schedule or another agent) needs about 1.2 GB free: the same plus room for
    one more agent. So when agent-caused starts stop, a person's start still fits.
- **Not-yet-grown agents.** An agent woken in the last few minutes hasn't reached its full size,
  so the check counts it as still to grow. That stops a burst of starts in a row before memory
  shows their cost.
- **One rule, one place per machine.** The rule for whether there's room lives once on each
  machine, and both the supervisor and the app ask it, so they always agree.
- **Waiting, for everything except a person.** A start that doesn't fit is skipped this pass. What
  it was for is still stored where it already lives: unread on the relay server, a due schedule,
  a file in the inbox, an unstarted agent's folder holding its first instructions. Next pass it
  is seen again. No new queue is built.
- **Order.** When several are waiting, the one that has waited longest goes first, not the
  supervisor's fixed order.
- **Late note.** An agent started late is told what waited and for how long, so it knows a request
  or a scheduled job may be stale. For example: "Your 9 o'clock wake-up ran at 9:40, because this
  machine was short on memory." Messages that waited get a note of the same kind.
- **A person's send, when there's no room.** The send fails at once and no one is woken. The
  message stays in the conversation as a red failed bubble with the note: "Not sent: this agent's
  machine is low on memory, so the agent can't start right now. Try again in a few minutes."
- **A person's new conversation, when there's no room.** Creating it fails before anything is
  made, with: "Couldn't start this conversation: the machine is low on memory right now. Try again
  in a few minutes."
- **Settings.** The two lines are the same defaults on every machine with no setup. An optional
  per-machine setting in the supervisor's config can change them for an unusual machine. Not in
  the admin panel.
- **If memory can't be read.** The machine starts agents as it does today, and logs a warning, so
  a broken reading never freezes every agent on it.
- **Visible in the logs.** The supervisor logs each start it holds back, and each late start
  with how long it waited.

## Philosophy

The machine protects itself, whatever is causing the starts. It doesn't judge who is misbehaving;
that's the relay limit's job. The cheapest safe waiting place is the one that already exists, so
nothing new holds messages. A person is told the truth at once rather than having a message
quietly held somewhere they can't see. The numbers come from measurement, not guesses: agents
usually peak between 400 and 500 MB, the work they do once awake can use far more, and while this
machine was 4 GB its free memory once fell to 125 MB.

## Prior context

- Today the supervisor starts agents with an 8-second gap between each and no limit at all. An
  agent messaging 45 others crashed a user's machine.
- A person's send to a sleeping agent today wakes it, waits about 90 seconds for it to come up,
  then types the message in. A held start would leave that typing into nothing, which is why a
  person's send fails instead of waiting.
- The app already fails sends for being too long or a dialog being open, as a red bubble with a
  note. This adds one more reason of the same kind.
- Measured 2026-12-29: a freshly woken agent is 250 to 350 MB and usually peaks at 400 to 500,
  with a few long-running ones near 800. On quiet machines free memory drops 200 to 300 MB in the
  first minute after a wake; on busy machines typically 600 to 900 MB and sometimes several GB.
  On this machine's 4 GB month free memory usually sat near 1.7 GB, was under 1.1 GB a twentieth
  of the time, and once hit 125 MB.

## What would make it wrong

- Any start, from any source, that can push a machine past its memory.
- Anything that was waiting being lost: a message, a schedule, a new agent's first instructions.
- A person's message being held somewhere they can't see, or typed into a shell.
- The app and the supervisor disagreeing about whether there's room.
- In a storm, a person being refused every time because waiting agents take every freed slot.
- A machine whose memory reading breaks ending up with every agent frozen.
- Agents near the front of a fixed order always winning while others wait for hours.

## Scope edges

- **In:** the check before every kind of start, the two lines, counting not-yet-grown agents,
  longest-waiting-first order, the late note, the person-facing refusals for sends and new
  conversations, the per-machine setting, the fail-open fallback, the log lines.
- **Out:** limiting how many agents one agent can reach (shape relay-reach-limit). Putting
  running agents to sleep early to make room. Showing a waiting agent anywhere in the app. An
  admin-panel control for the memory lines. Holding a person's message for later.
- **Tempting but no:** routing a person's message through the inbox to wait. Rejected as hidden,
  open-ended queuing that the person can't see.

## Handoff notes

- Work is done by lullaby-box-maintainer-8, inside campaign wake-storm-limits (artifact beside this
  file). Shape ends committed, not pushed, not deployed.
- The supervisor's waking is all in its reconcile pass; relay, schedule and inbox wakes, crash
  restarts and newborn launches all come through there.
- The app's sleeping-agent send path and the new-conversation path are the two places a person's
  start is checked. The machine-side rule must be callable from both. A machine that hasn't got the
  new rule yet should be treated as having room, as today.
