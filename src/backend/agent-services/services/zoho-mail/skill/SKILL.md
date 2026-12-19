---
name: zoho-mail
description: Work in the user's own Zoho Mail — list, search and read mail and attachments, tidy it, write drafts, and send or reply where their level allows. Invoke as `zoho-mail <action> '<json>'`.
distributed: true
---

# zoho-mail

Works in the mailbox of the person you act for, through their own Zoho account. They connected it once in Preferences → Services; an admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: account, folders, labels, list, search, read, attachments, original. Reading never marks anything read. |
| Organize | Also tidy (mark, flag, move, archive, label, spam, trash, folders, labels), write drafts, set signatures, and set an out-of-office reply for senders inside the organisation. |
| Send inside | Also send, reply and forward, when every recipient is inside the organisation. |
| Send anywhere | Also send to any address, and set an out-of-office reply for any sender. |

`zoho-mail account` tells you their level. Asking for more than it allows gets `not_allowed`.

## Invocation

```
zoho-mail <action> '<json fields>'
zoho-mail <action> --input-file fields.json      # long text: write the JSON to a file
zoho-mail send '<json>' --attach report.pdf --attach photo.jpg
```

- Fields are one JSON object; `action` comes from the first argument.
- `--attach <path>`: up to 8 files, 40 MB together. Their names are kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout. Any `file` in it is a path under `~/fleet/zoho-mail-outputs/`.
- Ids (messages, folders, labels, threads) are strings of digits. Copy them exactly.

## Looking

| Action | Fields | Gives |
| --- | --- | --- |
| `account` | — | main address, all their addresses, level, out-of-office (its dates can come back as days only: Zoho keeps no time for them), signatures |
| `folders` | — | id, name, path, type (Inbox, Sent, Drafts, Trash, Spam, …) |
| `labels` | — | id, name, color |
| `list` | `folder` (id, path or name; default Inbox), `unread`, `flagged`, `with_attachments`, `label`, `thread`, `include_archived`, `since`, `limit` (≤200, default 20), `start` | messages newest first; `next_start` when there are more |
| `search` | `query`, `before`, `limit`, `start` | matches across all mail |
| `read` | `message`, `folder` | the whole message: text, headers, attachment list |
| `attachments` | `message`, `folder`, `only` (attachment ids) | every attachment and inline picture as a file |
| `original` | `message` | the raw original (`.eml` file) |

- `list` with `thread` (and no folder) gives a whole conversation.
- `search` uses Zoho's search terms: `entire:`, `sender:`, `to:`, `cc:`, `subject:`, `content:`, `fileName:`, `has:attachment`, `fromDate:12-Nov-2026`, `toDate:`, joined with `::` (AND) or `::or:`. Plain words search everything. It always searches **all** mail: `in:<folder>` doesn't limit it. To look inside one folder, use `list`.
- A message summary: `id, folder, thread, from, to, cc, subject, received, unread, flag, has_attachments, summary`. `received` is when it reached the mailbox (for sent mail, when it went out).
- `read` gives `body.text` (plain text; a very long one comes as `body.text_file`) and, for a formatted message, `body.html_file` with the original. `attachments` lists `id, name, size, inline`.

## Tidying (Organize and up)

| Action | Fields |
| --- | --- |
| `mark` | `messages`, `as`: `read` / `unread` |
| `flag` | `messages`, `flag`: `important` / `follow_up` / `info` / `none` |
| `move` | `messages`, `to_folder` |
| `archive`, `unarchive`, `spam`, `not_spam` | `messages` |
| `label` | `messages`, `add` / `remove` (label ids), `remove_all` |
| `trash` | `messages` |
| `create_folder` | `name`, `parent` |
| `rename_folder` | `folder`, `name` |
| `move_folder` | `folder`, `parent` |
| `create_label` | `name`, `color` (`#rrggbb`) |
| `update_label` | `label`, `name`, `color` |
| `delete_label` | `label` |
| `out_of_office` | `from`, `to`, `subject`, `text`, `audience` (`everyone`, `inside`, `outside`, `outside_contacts`, `outside_non_contacts`) |
| `clear_out_of_office` | — |
| `set_signature` | `name`, `text` or `html`, `position` (`below_quote` / `above_quote`), `id` to change an existing one |

Out-of-office `audience`: below Send anywhere it can only be `inside` (the default there); any other audience gets `not_allowed`. At Send anywhere the default is `everyone`.

`messages` is a list of message ids (up to 100). Nothing here is ever permanent: `trash` moves them to Trash, and nothing deletes for good.

## Writing

`draft` (Organize and up) saves to Drafts for the person to send. `send` (Send levels) sends. Both take:

| Field | |
| --- | --- |
| `kind` | `new`, `reply`, `reply_all`, `forward` |
| `message`, `folder` | the message being answered or forwarded (not for `new`) |
| `to`, `cc`, `bcc` | lists of bare addresses (`jane@example.org`). For replies they're added to the usual recipients. Mail goes out to bare addresses, without display names. |
| `subject` | default for replies "Re: …", forwards "Fwd: …" |
| `text` or `html` | the message (one of them). Replies and forwards quote the earlier message below it. |
| `from` | one of the person's own addresses (see below) |
| `include_attachments` | forward: carry the original's attachments (default true) |
| `send_at` | `send` only: schedule it (at least a minute ahead, within a year) |

```
zoho-mail draft '{"kind":"reply","message":"1709…","folder":"9000…","text":"Thanks, I will look today."}'
zoho-mail send '{"kind":"new","to":["ops@example.org"],"subject":"Weekly numbers","text":"Attached."}' --attach numbers.xlsx
```

The answer says what happened: `sent`, `scheduled` or `drafted`, with `from`, `to`, `cc`, `bcc`, `subject`, `attachments`.

**Which address it goes from.** Only the person's own addresses, never a group's.
- A reply goes from the one address of theirs the message was sent to.
- If it reached them through a group or list, they were blind-copied, or it went to several of their addresses, you get `choose_from_address`. It lists how the message reached them (`reached_via`) and their addresses (`your_addresses`). Pick one and pass it as `from`; ask the user if it isn't obvious.
- New messages and forwards go from their main address unless you pass `from`.

**Inside the organisation.** At Send inside, every recipient (to, cc, bcc and the reply's own recipients) must be in the organisation's domains: the person's own domain (unless anyone can sign up there, like gmail.com) and the ones an admin listed. If any isn't, nothing is sent and you get `outside_recipients` with the `outside` addresses. Leave them off, or save it as a `draft` for the person to send themselves. Don't work around it.

**Approval for outside sends.** Where the instance requires it, a send, reply, forward or out-of-office reply that would reach anyone outside the organisation (blind copies included) isn't done straight away. You get `awaiting_approval` with an `approval` id: nothing has gone out yet, and the person sees exactly what would (every recipient, everything you wrote, your files) in your conversation, with Send and Don't send. Don't send it again, and don't ask them to approve it in chat: the card is the only way it goes. When they decide, a message tells you the outcome: sent (with the usual answer), not sent, or refused at the press (`changed_since_shown` when the recipients, text or files changed after they saw it; ask again if it still should go). To replace one still waiting, withdraw it first (`fleet-service call outside-send-withdraw --input '{"approval":"<id>"}'`), then send the new version.

**Hourly cap.** Each person can send only so many messages an hour (`send_limit`, with `next_free`). Drafts don't count.

## Times

Times you get back are in the person's own time zone with the offset, e.g. `2026-11-27T09:30:00-05:00`. If they haven't set one yet, times are UTC and the answer says so in `time_zone_note`. Tell them they can set it in Preferences → Account → Time zone.

Times you give (`since`, `before`, `send_at`, `from`/`to` for out-of-office) need either an offset (`2026-11-27T09:30:00-05:00`, or `Z`) or a plain `2026-11-27T09:30:00` plus `"time_zone": "America/New_York"`. Words like "yesterday" are refused. Work out the actual date-time first.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level. Say what you'd need; an admin sets levels in Admin → Services. |
| not_connected | They haven't connected Zoho. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed (or Zoho cancelled the connection); they reconnect in Preferences → Services. |
| outside_recipients | See above. Nothing was sent. |
| awaiting_approval | Held for the person's press (see "Approval for outside sends"). Nothing was sent yet; don't resend. |
| needs_conversation | It reaches outside the organisation and can only be approved in a conversation the person can see; it can't come from an app, a sensor or a script. Nothing was sent. |
| too_many_waiting | The person already has too many sends waiting for approval. Nothing was sent; ask again once they've decided some. |
| choose_from_address | See above. Retry with `from`. |
| from_not_theirs | `from` isn't one of their addresses (`your_addresses` lists them). |
| send_limit | Wait until `next_free`, or save a draft. |
| unknown_folder | Check `zoho-mail folders`. |
| bad_time | Fix the time as described under Times. |
| invalid_request / malformed | Fix the fields (the message says which). |
| not_found | Wrong id, or the message moved: list again for its current folder. |
| zoho_rejected | Zoho refused the request; `zoho_says` has its reason. |
| too_large | Attachments over 40 MB together. |
| rate_limited | Wait a minute and retry. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| send_outcome_unknown | A send may or may not have gone out. Never resend: `list` the Sent folder first, and only send again if it isn't there. |
| sending_blocked | Zoho has stopped this account sending (unusual activity). Nothing was sent. Tell the person: they or their Zoho admin unblock it in Zoho Mail. Offer to save it as a draft meanwhile. Don't retry. |
| unreadable_recipients | The earlier message has recipients that couldn't be read, so a reply can't include them. Write a new message to the addresses you want. |
| zoho_unavailable / account_unavailable | Zoho is down or not answering. Retry later (for a send that was refused this way, nothing was sent). |
| zoho_forbidden | Their Zoho plan or admin policy doesn't allow it. Tell the user. |
| no_mailbox | Their Zoho account has no mailbox. Tell the user. |
| ambiguous_user | Several people registered this machine; retry with `--as <username>` for the one you act for. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/zoho-mail-outputs` (the id is in `message`). Never resend a `send` that timed out: collect it, or check Sent. |
| unreachable / not_set_up / revoked | This machine can't reach the app or has no service credential. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- Mail may hold personal and health information. Read only what the task needs. Don't copy mail or attachments anywhere the user didn't ask for, and delete downloaded files in `~/fleet/zoho-mail-outputs/` you no longer need.
- Sending is the person speaking. Send only what they asked for or clearly agreed to. When unsure, write a draft instead.
- Never resend a send whose outcome you don't know. Check Sent first.
