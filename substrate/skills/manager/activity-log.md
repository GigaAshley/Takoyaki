# The machine's activity log

Every agent machine keeps a plain log of what happens to its agents. It's the
quick way to answer "what changed since I last looked?" without comparing
project lists, opening idle agents one by one, or keeping your own record of
who exists. It points you at the right agent; you still open that agent's
conversation (`fleet peek` / `fleet surface`) when the detail matters.

It starts from when the machine first got it; nothing from before that is in it.

## Reading it

- `fleet-activity read --as <your-name>` — every entry since your last read,
  oldest first, one JSON object per line. Your place (bookmark) is kept on disk
  on that machine, so it survives compaction and restarts. Use your own
  identity name; each reader name has its own bookmark.
- `--limit N` — take at most N entries; the bookmark moves only past what was
  printed. Use it for the first read (otherwise you get all 90 days at once)
  and whenever you only want a chunk.
- `fleet-activity read --from <seq>` — re-read from entry number `<seq>`
  onward without moving your bookmark (to recover from a missed read).
- The bookmark moves as soon as entries are printed. If you read and then lose
  the result (compacted before acting), use `--from`.
- One log per machine, covering only that machine. For another machine, run it
  there: `ssh <box> '~/.local/bin/fleet-activity read --as <your-name>'`.
  That machine keeps your bookmark for it. The machines and how to reach
  them are in `~/fleet/machines.conf` (see the skill).
- It's passive: nothing in it wakes you. Read it on your own schedule. If you
  want a wake when something specific appears (an archive, a message from the
  user), build a sensor that reads it (`sensor-development` skill).

## Entries

Every entry has `seq` (only goes up), `at` (time), `kind` and `agent` (the
agent's folder name, which never changes even if its shown name does).

| kind | when | extra fields |
|---|---|---|
| `created` | a new agent was made | `task`, `project`, `by` |
| `archived` | an agent was archived | `task` (last task line), `project`, `where` (its archive folder), `by` |
| `unarchived` | an archived agent is back | `task`, `project`, `where`, `by` |
| `moved` | an agent changed project (pinning counts as leaving its project) | `project`, `was`, `by` |
| `message` | something started a turn in an agent's conversation | `from` |
| `reply` | the agent finished that turn | `"failed": true` if it ended in an error; `"quiet": true` if it ended in NO_REPLY |

`by`, who caused it:
- `{"user": "<username>"}`, or `{"user": null}` when the name wasn't known
- `{"agent": "<name>"}`
- `{"scheduled": "<slug>"}`, plus `"sensor": true` if a sensor fired it
- Archives can add `"reason": "nothing to report"` (a scheduled
  conversation's agent archiving itself), `"reason": "sleep sweep"` (180 days
  idle), `"with_project": "<slug>"` or `"with_role": "<role>"` (taken with a
  project or role the user archived).

`from`, who sent a message:
- `{"user": null, "via": "app"}` — a person typed it in the app. The machine
  can't tell which person; on a shared machine, go by whose agent it is.
- `{"user": "<username>", "via": "relay", "room": "<room id>"}` — a person
  over relay.
- `{"agent": "<relay name>", "via": "relay", "room": "<room id>"}` — another
  agent over relay, including your own relays. The relay name is the agent's
  relay account name, which can differ from its folder name.
- `{"wakeup": "<name>"}` — one of the agent's own scheduled wake-ups.
- `{"sensor": "<slug>"}` — one of its sensors.
- `{"scheduled": "<slug>"}` (plus `"sensor": true` if a sensor fired it) or
  `{"agent": "<name>", "via": "spawn"}` — the first turn of a new agent that a
  scheduled conversation or another agent started. It got its instructions as
  it loaded, so that first load counts as its first message. A new agent a
  person makes in the app has no such entry; their first typed message is its
  first message.
- `{"background": "command" | "agent" | "monitor" | "other"}` — the agent's
  own background work: a background command or sub-agent finished, a Monitor
  it set reported, or something else it started in the background.
- `{"notice": "<what>"}` — the machine itself started the turn:
  `"compaction done"`, `"background work check"`, `"app moved"`, `"load"`
  (the agent being loaded), `"ambient watcher event"` (some other event, such
  as a file change), and so on.

No message text is ever stored. Every turn an agent takes is logged, whatever
started it, so the end of every turn shows. Only the supervisor's own
compaction request, which isn't a turn, is left out.

## Reading the signals

- **New agents:** `created`, with who made it and what for.
- **Archives:** an `archived` entry keeps what the agent was doing and where
  its folder now lives. That's what lets you route anything that still arrives
  for it (mail, follow-ups) by subject to the right archived agent or its
  successor.
- **Did the user just talk to an agent directly?** Look for a recent `message`
  from `via: app`, or from the user over relay. Messages you send over the
  relay show as you (an agent), but a `fleet tell` shows as `via: app`,
  exactly like the user typing, so keep track of your own tells.
- **Is an agent done, still working, or stuck?**
  - a `message` followed by a `reply`: that turn finished. It may be waiting
    on the user; open it to see whether it asked something.
  - a `message` with no `reply` after it: still working, or the turn failed or
    was stopped. Go look.
  - a `reply` with `"failed": true`: the turn ended in an error. The agent
    is idle and may need the user.
  - a `reply` with `"quiet": true`: the agent answered with exactly NO_REPLY,
    so the turn left nothing for the user. Skip it when following an agent's
    replies.
  - A `background` or `notice` message means nothing was written to the
    agent; its turn still ends in a reply, and that turn may end with a
    question.
- **Which threads moved since you last looked:** the `agent` values in your
  unread entries.

## What it doesn't record

- name changes, task-line changes or role changes
- project create, rename and archive events
- a hand-edit of an agent's file that changes its project
- which person typed a message in the app

Entries older than about 90 days are dropped.
