---
name: gmail
description: Work in the user's own Gmail — list, search and read mail, conversations and attachments, tidy it, manage labels and rules, write drafts, and send or reply where their level allows. Invoke as `gmail <action> '<json>'`.
distributed: true
---

# gmail

Works in the Gmail of the person you act for, through their own Google account (personal Gmail or Google Workspace). They connected it once in Preferences → Services. An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: account, labels, list, thread, read, attachments, original, drafts, filters. Reading never marks anything read. |
| Organize | Also tidy (mark, star, important, label, archive, spam, trash and back), make and change labels, make and delete rules (filters) that never forward, write drafts, set the signature, and set an out-of-office reply for senders inside the organisation (Workspace accounts only). |
| Send inside | Also send, reply, forward and send drafts, when every recipient is inside the organisation. |
| Send anywhere | Also send to any address, and set an out-of-office reply for anyone. |

`gmail account` tells you their level. Asking for more than it allows gets `not_allowed`.

## Invocation

```
gmail <action> '<json fields>'
gmail <action> --input-file fields.json      # long text: write the JSON to a file
gmail send '<json>' --attach report.pdf --attach photo.jpg
```

- Fields are one JSON object; `action` comes from the first argument.
- `--attach <path>`: up to 8 files, 25 MB together (Gmail's limit). Their names are kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout. Any `file` in it is a path under `~/fleet/gmail-outputs/`.
- Message and conversation ids are short hex strings (`18c2f…`). Copy them exactly.

## Looking

| Action | Fields | Gives |
| --- | --- | --- |
| `account` | — | their address, every send-as address (with its signature), whether it's a Workspace account, level, inside domains, out-of-office |
| `labels` | — | id, name, type (`system` or `user`), colors |
| `list` | `query`, `labels`, `unread`, `starred`, `with_attachments`, `include_spam_trash`, `threads`, `limit` (≤100, default 20), `page` | messages (or conversations with `threads: true`) newest first; `next_page` when there are more |
| `thread` | `thread` | a whole conversation, every message in full |
| `read` | `message` | the whole message: text, headers, labels, attachment list |
| `attachments` | `message`, `only` (part ids from `read`) | each attachment and inline picture as a file |
| `original` | `message` | the raw original (`.eml` file) |
| `drafts` | `query`, `limit`, `page` | saved drafts: `draft` id, recipients, subject, snippet |
| `filters` | — | the person's rules: what they match and what they do |

- `query` is Gmail's own search, as typed in Gmail: `from:sam`, `to:`, `subject:`, `has:attachment`, `filename:pdf`, `newer_than:7d`, `after:2026/11/01`, `before:`, `is:unread`, `label:clients`, `in:sent`, `OR`, `-word`, `"exact phrase"`.
- With no `query` and no `labels`, `list` shows the inbox. `labels` takes label names or ids (`["SENT"]`, `["Clients/Acme"]`); several must all be on the message.
- A message summary: `id, thread, from, to, cc, subject, date, unread, starred, labels, snippet`.
- `read` gives `body.text` (a very long one comes as `body.text_file`) and, for a formatted message, `body.html_file` with the original. `attachments` lists `part, name, type, size, inline`.

## Tidying (Organize and up)

Each takes `messages` (message ids) or `threads` (conversation ids), one of them, up to 1000.

| Action | Fields |
| --- | --- |
| `mark` | `as`: `read` / `unread` |
| `star`, `important` | `on`: true / false |
| `label` | `add` / `remove`: label names or ids |
| `archive`, `unarchive` | — (out of the inbox, and back) |
| `spam`, `not_spam` | — |
| `trash`, `untrash` | — (to Trash, and back) |

Labels and settings:

| Action | Fields |
| --- | --- |
| `create_label` | `name` (`Parent/Child` nests it), `text_color`, `background_color` (`#rrggbb`, from Gmail's palette), `show_in_label_list` (`show`, `show_if_unread`, `hide`), `show_in_message_list` (`show`, `hide`) |
| `update_label` | `label`, then any of the same |
| `delete_label` | `label`. The label comes off its mail; the mail stays. Gmail's own labels can't be changed or deleted. |
| `create_filter` | `match` (`from`, `to`, `subject`, `query`, `not_query`, `has_attachment`, `exclude_chats`, `size_over` / `size_under` in bytes) and `then` (`add_labels`, `remove_labels`, `archive`, `mark_read`, `star`, `important` true/false, `trash`, `never_spam`) |
| `delete_filter` | `filter` (id from `filters`) |
| `out_of_office` | `text` or `html`, `subject`, `from`, `to` (no `to`: on until turned off), `audience`: `inside` / `contacts` / `everyone` |
| `clear_out_of_office` | — |
| `set_signature` | `text` or `html`, `address` (one of their send-as addresses; default their main one) |

- Nothing here is ever permanent: `trash` moves mail to Trash, which Gmail empties itself after 30 days, and nothing deletes for good.
- Rules never forward mail anywhere. If the person wants mail forwarded, they set that up in Gmail themselves.
- Out-of-office `audience`: below Send anywhere it can only be `inside`, which only Google Workspace accounts have; a personal Gmail account needs Send anywhere for any out-of-office reply. `contacts` answers the person's contacts wherever they are, so it counts as outside. At Send anywhere the default is `everyone`.

## Writing

`draft` (Organize and up) saves a draft for the person to send. `send` (Send levels) sends. Both take:

| Field | |
| --- | --- |
| `kind` | `new`, `reply`, `reply_all`, `forward` |
| `message` | the message being answered or forwarded (not for `new`) |
| `to`, `cc`, `bcc` | lists of bare addresses (`jane@example.org`). For replies they're added to the usual recipients. |
| `subject` | default for replies "Re: …", forwards "Fwd: …" |
| `text` or `html` | the message (one of them). Replies quote the earlier message below it; forwards include it. |
| `from` | one of the person's send-as addresses (see below) |
| `include_attachments` | forward: carry the original's attachments (default true) |

`send_draft` (Send levels) sends a saved draft as it is: `draft` (its id from `drafts`). It's checked exactly like a send, and exactly the version checked goes out, to exactly the addresses checked. Then it leaves Drafts, as when Gmail sends one; if the person changed it meanwhile, it stays and the answer says so (`draft_kept`).

`draft` always saves a new draft; it never overwrites one. To start over, `trash` the old draft's message (its `id` from `drafts`) and write a new one.

```
gmail draft '{"kind":"reply","message":"18c2f…","text":"Thanks, I will look today."}'
gmail send '{"kind":"new","to":["ops@example.org"],"subject":"Weekly numbers","text":"Attached."}' --attach numbers.xlsx
```

The answer says what happened: `sent` or `drafted`, with `from`, `to`, `cc`, `bcc`, `subject`, `attachments`, and the `id` and `thread` (or `draft`). Replies stay in their conversation.

**Which address it goes from.** Only the person's own send-as addresses (`account` lists them).
- A reply goes from the one address of theirs the message was sent to.
- If it reached them through a group or list, they were blind-copied, or it went to several of their addresses, you get `choose_from_address`. It lists how the message reached them (`reached_via`) and their addresses (`your_addresses`). Pick one and pass it as `from`; ask the user if it isn't obvious.
- New messages and forwards go from their default send-as address unless you pass `from`.

**Inside the organisation.** At Send inside, every recipient (to, cc, bcc and the reply's own recipients) must be in the organisation's domains: the person's own domain (never one anyone can sign up at, like gmail.com) and the ones an admin listed. If any isn't, nothing is sent and you get `outside_recipients` with the `outside` addresses. Leave them off, or save it as a `draft` for the person to send themselves. Don't work around it.

**Approval for outside sends.** Where the instance requires it, a send, reply, forward, sent draft or out-of-office reply that would reach anyone outside the organisation (blind copies included) isn't done straight away. You get `awaiting_approval` with an `approval` id: nothing has gone out yet, and the person sees exactly what would (every recipient, everything you wrote, every file) in your conversation, with Send and Don't send. Don't send it again, and don't ask them to approve it in chat: the card is the only way it goes. When they decide, a message tells you the outcome: sent (with the usual answer), not sent, or refused at the press (`changed_since_shown` when anything changed after they saw it; ask again if it still should go). To replace one still waiting, withdraw it first (`fleet-service call outside-send-withdraw --input '{"approval":"<id>"}'`), then send the new version.

**Limits.** Each person can send only so many messages an hour here (`send_limit`, with `next_free`); drafts don't count. Gmail also has its own daily limit per account (`sending_limit_reached`).

Gmail doesn't let apps schedule a send for later or snooze mail; don't offer either.

## Times

Times you get back are in the person's own time zone with the offset, e.g. `2026-11-27T09:30:00-05:00`. If they haven't set one yet, times are UTC and the answer says so in `time_zone_note`. Tell them they can set it in Preferences → Account → Time zone.

Times you give (`from`/`to` for out-of-office) need either an offset (`2026-11-27T09:30:00-05:00`, or `Z`) or a plain `2026-11-27T09:30:00` plus `"time_zone": "America/New_York"`. For searching by date, use Gmail's own `after:` / `before:` / `newer_than:` in `query`.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level. Say what you'd need; an admin sets levels in Admin → Services. |
| not_connected | They haven't connected Google. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed, or Google cancelled the connection (changing their Google password does this); they reconnect in Preferences → Services. |
| outside_recipients | See above. Nothing was sent. |
| awaiting_approval | Held for the person's press (see "Approval for outside sends"). Nothing was sent yet; don't resend. |
| needs_conversation | It reaches outside the organisation and can only be approved in a conversation the person can see; it can't come from an app, a sensor or a script. Nothing was sent. |
| too_many_waiting | The person already has too many sends waiting for approval. Nothing was sent; ask again once they've decided some. |
| choose_from_address | See above. Retry with `from`. |
| from_not_theirs | `from` (or a draft's sender) isn't one of their send-as addresses (`your_addresses` lists them). |
| send_limit | Wait until `next_free`, or save a draft. |
| sending_limit_reached | Gmail's own daily limit for the account. Nothing was sent; save a draft and tell the person. |
| unknown_label | Check `gmail labels`. |
| system_label | Gmail's own labels can't be changed or deleted. |
| not_available | Gmail can't do that for this account (an organisation-only out-of-office on personal Gmail). |
| bad_time | Fix the time as described under Times. |
| invalid_request / malformed | Fix the fields (the message says which). |
| not_found | Wrong id, or it's gone. |
| gmail_rejected | Gmail refused the request; `gmail_says` has its reason. |
| too_large | Attachments over 25 MB together. |
| rate_limited | Wait a minute and retry. |
| gmail_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| gmail_forbidden | A permission they didn't grant when connecting, or their Workspace admin's policy. Tell the user; reconnecting and ticking every box may fix the first. |
| send_outcome_unknown | A send may or may not have gone out. Never resend: list Sent (`labels: ["SENT"]`) first, and only send again if it isn't there. |
| unreadable_recipients | The earlier message (or draft) has recipients that couldn't be read. Write a new message to the addresses you want. |
| gmail_unavailable / account_unavailable | Google is down or not answering. Retry later (for a send that was refused this way, nothing was sent). |
| ambiguous_user | Several people registered this machine; retry with `--as <username>` for the one you act for. |
| not_configured / not_enabled | An admin hasn't set up Google or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/gmail-outputs` (the id is in `message`). Never resend a `send` that timed out: collect it, or check Sent. |
| unreachable / not_set_up | This machine can't reach the app or has no door to it yet. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- Mail may hold personal and health information. Read only what the task needs. Don't copy mail or attachments anywhere the user didn't ask for, and delete downloaded files in `~/fleet/gmail-outputs/` you no longer need.
- Sending is the person speaking. Send only what they asked for or clearly agreed to. When unsure, write a draft instead.
- Never resend a send whose outcome you don't know. Check Sent first.
