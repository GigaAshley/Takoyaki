---
name: zoho-cliq
description: Take part in the user's own Zoho Cliq — read and search their chats and channels, and where their level allows post, reply, send files, react and manage channels, inside the organisation. Invoke as `zoho-cliq <action> '<json>'`.
distributed: true
---

# zoho-cliq

Works in the Cliq of the person you act for, through their own Zoho account. They connected it once in Preferences → Services. You see what they can see. An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: chats, channels, history, search, files, people. Reading never marks anything read. |
| Work | Also post, reply, forward, send files, edit their own messages, react, star, pin, mark chats read, set their status, reminders, create channels and group chats, join and leave channels, add and remove members. |

`zoho-cliq me` tells you their level. Asking for more than it allows gets `not_allowed`.

Never possible, at any level: deleting messages (theirs included — edit instead), deleting channels, switching off chat history, and anything reaching outside the organisation.

## Invocation

```
zoho-cliq <action> '<json fields>'
zoho-cliq <action> --input-file fields.json
zoho-cliq send_file '{"chat":"<chat id>"}' --file report.pdf
```

- Fields are one JSON object; `action` comes from the first argument.
- `--file <path>`: the file to send (one per request, up to 250 MB). Its name is kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout. Any `file` in it is a path under `~/fleet/zoho-cliq-outputs/`.
- A channel has two ids: `channel` (for joining and members) and `chat` (for its messages). Messages, posts and reactions always take the `chat`.

## Looking (Read)

| Action | Fields | Gives |
| --- | --- | --- |
| `me` | — | their address, level, posting limit |
| `chats` | `kind` (`all`, `direct`, `group`, `channel`, `thread`), `limit` | their chats, with unread counts |
| `channels` | `limit`, `next` | channels they're in (`channel`, `chat`, name, level) |
| `members` | `chat` | who's in a chat (ids, names, addresses) |
| `messages` | `chat`, `since`, `before`, `limit` (≤100) | messages; page back with `before` = the oldest message's `at_ms` |
| `message` | `chat`, `message` | one message |
| `search` | `query`, `chats` (≤5), `since`, `before`, `limit` (≤50), `next` | matching messages across their chats |
| `mentions` | `limit` | where they were mentioned or replied to |
| `pinned` | `chat` | pinned messages |
| `starred` | — | their starred messages |
| `download` | `file` (the `file.id` of a file message) | the file |
| `people` | `search`, `limit` | colleagues (id, name, address) |
| `person` | `user` (id or address) | one colleague, with their status |
| `statuses` | — | their saved statuses (ids for `set_status`) |
| `reminders` | — | their reminders |

A message: `id, from, from_id, at, at_ms, type, text`, and `file {id, name, size}` for a file. A person is named by their Cliq id (digits) or one plain address.

## Taking part (Work)

| Action | Fields |
| --- | --- |
| `post` | `chat` (a thread is its own chat) or `to` (a colleague's address or id; not the person's own), `text`, `reply_to` (a message id: a quoted reply) |
| `forward` | `chat`, `messages`, `to_chats` (each message to each chat counts as one post) |
| `send_file` | `chat` or `to`, `comment`, plus `--file` |
| `edit` | `chat`, `message`, `text` (their own messages) |
| `react` / `unreact` | `chat`, `message`, `emoji` (e.g. `:thumbsup:`) |
| `star` | `chat`, `message`, `as` (`important`, `to_do`, `note`, `manager`, `follow_up`) |
| `pin` | `chat`, `message` |
| `mark_read` | `chat`, `up_to` (the last message you dealt with) |
| `set_status` | `status` (from `statuses`) |
| `remind` | `at`, and `text` — or `chat` + `message` to be reminded about a message. Reminders are only ever the person's own. |
| `update_reminder` | `reminder`, `text`, `at` |
| `complete_reminder` | `reminder`, `done` (default true) |
| `create_channel` | `name`, `description`, `level` (`organization`, `team` with `teams`, `private`), `members`. The person becomes its admin; leaving it then needs another admin, which the person sets in Cliq itself, and channels can't be deleted here: create one only when asked. |
| `create_group_chat` | `title`, `members` (at least two besides the person) |
| `join_channel` / `leave_channel` | `channel` |
| `add_members` / `remove_members` | `channel` or `chat`, `members` (ids or addresses) |

Text is Cliq's own formatting (`*bold*`, `_italic_`), up to 5000 characters. Mentions: `{@<id or address>}` only for people already in that chat, plus `{@all}` and `{@available}`; channel and team mentions are refused (they reach beyond the chat).

**Inside the organisation.** Before anything is put in front of people (posts, forwards, files, edits, reactions, pins, new chats and channels, new members), every member of that chat must have an address at the person's own domain or a domain an admin listed. Otherwise nothing happens and you get `outside_recipients` (with `outside`). Guests, people from another organisation and external channels count as outside, and chats over 500 members can't be checked, so they're refused too. Don't work around it.

**Hourly posting limit.** Each person's agents can post only so many times an hour (`post_limit`, with `next_free`).

**Posting is the person speaking.** Nothing marks a post as an agent's. Post only what they asked for or clearly agreed to; when unsure, ask.

## Times

Times you get back are in the person's own time zone with the offset, e.g. `2026-11-27T09:30:00-05:00`. If they haven't set one yet, times are UTC and the answer says so in `time_zone_note`. Tell them they can set it in Preferences → Account → Time zone.

Times you give (`since`, `before`, `at`) need either an offset (`2026-11-27T09:30:00-05:00`, or `Z`) or a plain `2026-11-27T09:30:00` plus `"time_zone": "America/New_York"`.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level. Say what you'd need; an admin sets levels in Admin → Services. |
| not_connected | They haven't connected Zoho Cliq. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed (or Zoho cancelled the connection); they reconnect in Preferences → Services. |
| outside_recipients | See above. Nothing was sent. |
| post_limit | Wait until `next_free`, or ask the user. |
| post_outcome_unknown | It may or may not have been posted. Never repost blindly: read the chat first. |
| no_access | They can't do that in Cliq, or it isn't there. Check the ids. |
| not_found | Wrong id. |
| too_large | Over 250 MB. |
| bad_time | Fix the time as described under Times. |
| invalid_request / malformed | Fix the fields (the message says which). |
| zoho_rejected | Zoho refused the request; `zoho_says` has its reason. |
| rate_limited | Cliq is limiting this person; wait a few minutes. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| zoho_unavailable / account_unavailable | Zoho is down or not answering. Retry later. |
| zoho_forbidden | Their Zoho plan or admin policy doesn't allow it. Tell the user. |
| ambiguous_user | Several people registered this machine; retry with `--as <username>` for the one you act for. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/zoho-cliq-outputs` (the id is in `message`). Never repost a `post` or `send_file` that timed out: collect it, or read the chat. |
| unreachable / not_set_up / revoked | This machine can't reach the app or has no service credential. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- Chats may hold personal and health information. Read only what the task needs. Don't copy messages or files anywhere the user didn't ask for, and delete downloaded files in `~/fleet/zoho-cliq-outputs/` you no longer need.
- Much of what you can see is other people talking. Quote or pass on only what the task needs.
