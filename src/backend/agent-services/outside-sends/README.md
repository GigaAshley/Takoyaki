# Outside sends

An instance switch (Admin → Services, "Ask before sending outside the
organisation", off by default). While it's on, any service request that would
reach someone outside the organisation is held, and goes only when the person
it acts for presses Send on it in the agent's conversation. Agents never hold
the account keys, so the server not sending is the whole guarantee; nothing an
agent says or does can produce the press.

## A service's part

Call `ctx.outside.check(send)` right before every send (an email, an
invitation, an event change Zoho emails people about), before anything is
written anywhere, and return its result if it isn't null:

```ts
const held = await ctx.outside.check({
  what: "Email",
  from,
  recipients: [{ kind: "To", address: "a@client.com", outside: true }, ...],
  parts: [{ label: "Subject", text: subject }, { label: "Text", text: input.text }],
  files: [{ slot: "file1", name: "q3.pdf" }],
});
if (held) return held;
```

- `recipients`: everyone it reaches, by kind, each marked `outside` when it's
  outside the organisation or can't be vouched for. Include the ones the agent
  didn't type itself (a reply-all's).
- `parts` and `files`: everything the agent chose or wrote: its text, the
  template it picked, which message it answers or forwards, the files it
  attached. Also anything that goes out with it that the agent may have
  written earlier: a forwarded or quoted message in full, an event's own
  description and files, the record values a template's blanks will take.
  Leave out only what the provider adds that no agent could have written.
- `carriedFiles`: files that go along from elsewhere (a forwarded message's
  own), with their bytes, so the person can open them and the press can check
  they're unchanged. `otherFiles` names files that can't be fetched.
- Lookups that only feed the card (fetching a template, a forward's files)
  can wait for `ctx.outside.active()`: false while nothing is being held.
- Keep it stable: the same request must describe itself the same way when it
  runs again after the press. Nothing that changes by itself (a version tag, a
  relative time) belongs in it.

The engine decides the rest (describe.ts, engine.ts): with the switch off or
nobody outside, null; otherwise held (`awaiting_approval`, with an `approval`
id) or refused (`needs_conversation`, `too_many_waiting`).

## After the press

Send runs the stored request again from the start (`engine.runHeld`). The
service calls `check` again; it passes only if the description is exactly the
one the card showed, else `changed_since_shown` and nothing is sent. Levels,
connections and caps are all checked again on the way, as for any request.
Don't send discards it. Either way the conversation keeps a line ("You sent:
…") and the agent is woken through its inbox with the outcome (held.ts).

## Where things live

| Path          | What                                                                         |
| ------------- | ---------------------------------------------------------------------------- |
| `describe.ts` | The fixed form, the card's view of it, its fingerprint                       |
| `store.ts`    | Rows (`agent_service_held_sends`), files encrypted on disk, the caps         |
| `held.ts`     | The switch, holding, the press, telling the agent, archive and restart rules |
| `routes.ts`   | The person's list and presses; the admin's switch                            |
| `files.ts`    | The card's files, under the reserved file host `.held-send`                  |
| `withdraw.ts` | The agent's own withdraw of a send still waiting (a core handler)            |

Rules worth knowing:

- The card shows only to the person whose account would send it, in the
  conversation the request came from (`fleet-service` sends the agent's name).
  A request from no conversation, or one the person can't see, is refused.
- Held sends never expire. At most 25 wait per person, with 100 MB of files.
- An archived conversation's sends are discarded.
- A send running when the app restarted is never run again on its own: it
  ends as refused, saying it may or may not have gone out.
