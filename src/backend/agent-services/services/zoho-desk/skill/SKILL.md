---
name: zoho-desk
description: Work in the user's own Zoho Desk — find, search and read tickets (with their emails, comments, attachments, history and time), contacts, accounts, products, tasks, calls, events, knowledge base articles and chats, and where their level allows create and update records, comment, attach, tag, log time, write resolutions and reply drafts, move tickets through the organisation's process steps, delete into the Recycle Bin and restore, and reply to customers. Invoke as `zoho-desk <action> '<json>'`.
distributed: true
---

# zoho-desk

Works in the Zoho Desk of the person you act for, through their own Zoho account. They connected it once in Preferences → Services. You see exactly what they can see in Desk: every department, ticket and record their Desk login reaches (their profile, role and departments decide). An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: tickets with their emails (threads), comments, attachments, history, time, approvals; contacts, accounts, products, tasks, calls, events; articles; chats; departments, agents, teams; searches. Nothing changes. |
| Work | Also changes that stay inside Desk: create and update records (one at a time), private comments, comments on contacts, accounts and activities, attachments, tags, time entries and timers, resolution notes, following, moving a ticket to another department, approvals, the organisation's process steps, reply drafts (unsent), article drafts, assigning chats, deleting into the Recycle Bin and restoring. |
| Work and reply | Also everything a customer sees: email replies (and forwards), public comments and attachments, chat messages, letting Desk send its closure or resolution email, publishing or changing published articles. |

`zoho-desk me` tells you their level, their departments and how many Desk requests are left today. Asking for more than the level allows gets `not_allowed`.

Never possible, at any level: emptying the Recycle Bin or deleting anything for good, merging, marking spam, splitting tickets, bulk changes, the community forum, inviting contacts to the help centre, and changing how Desk is set up (layouts, rules, automations, channels, settings, agents, roles). Every change is to one record.

**Desk's own rules still run.** The organisation's Desk may email customers by itself when something happens, as when the person acts by hand: for example acknowledging a new ticket to its contact. Below Work and reply, this service tells Desk not to send its closure email when an update closes a ticket and not to email resolutions; anything else is the organisation's own setup. A process step (`transition`) that closes a ticket may still set off Desk's closure email: Desk gives no way to stop it there. Create tickets for a contact only when the person asked for it.

## Invocation

```
zoho-desk <action> '<json fields>'
zoho-desk <action> --input-file fields.json
zoho-desk attach '{"kind":"tickets","id":"1892000000143237"}' --file screenshot.png
```

- Fields are one JSON object; `action` comes from the first argument.
- `--file <path>`: a file to attach, comment with, draft or reply with (repeat `--file` for up to five, 20 MB each). Its name is kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout. Any `file` in it is a path under `~/fleet/zoho-desk-outputs/`.

## How Desk is laid out

Every organisation sets Desk up its own way: departments, each with its own tickets, fields, layouts, statuses and process steps (blueprints). Start with `me` (the person's departments), then `list` `fields` with `{"module":"tickets"}` (each field's API name, type and choices; custom fields are `cf_…` and go under `"cf"` when you set them). Records and changes always use **API names**.

Lists, searches and related lists take Desk's own query parameters in `params`, by their names in Desk's API: `from` (start index), `limit` (usually up to 100), `departmentId`, `status`, `assignee`, `sortBy` (`-createdTime` for newest first), `include` (`contacts,assignee,departments,team` on tickets), `fields`, `viewId`, and for searches field filters (`subject`, `email`, `contactName`, `status`, `customField1` = `cf_model:F3*`, `modifiedTimeRange` = `2026-12-01T00:00:00.000Z,2026-12-31T23:59:59.000Z` (a month at most), `_all` for any field). `*` is a wildcard; `${empty}` / `${notempty}` check for blanks. Answers are Desk's own, with `data` holding the list; page with `from` and `limit`.

## Looking (Read)

| Action | Fields | Gives |
| --- | --- | --- |
| `me` | — | the person (id, name, email, role, profile, time zone, departments), level, requests left today |
| `list` | `kind`, `params` | a list. Kinds: `tickets`, `archived_tickets`, `contacts`, `accounts`, `products`, `tasks`, `calls`, `events`, `articles`, `kb_categories`, `departments`, `agents` (`searchStr`), `teams`, `chats` (`status`, `assigneeFilter`), `templates` (reply templates), `views` (`module` needed), `fields` (`module` needed: tickets, contacts, accounts, tasks, calls, events, timeEntry, products), `recycle_bin` (deleted records, ids for `restore`) |
| `get` | `kind`, `id`, `params` | one record, every field (`include` as above). Kinds: `tickets`, `contacts`, `accounts`, `products`, `tasks`, `calls`, `events`, `articles`, `kb_categories`, `departments`, `agents`, `teams`, `chats`, `templates` |
| `search` | `kind`, `params` | matches. Kinds: `tickets`, `contacts`, `accounts`, `products`, `tasks`, `calls`, `events`, `activities`, `articles`, `tags`, `chat_messages`, `everything` (`searchStr`, optional `module`) |
| `related` | `kind`, `id`, `what`, `params` | what belongs to a record (below) |
| `thread` | `ticket`, `thread`, `plain_text` | one email or message on a ticket, whole (with plain text) |
| `article` | `article`, `locale` | an article (its text is `answer`), or one translation |
| `download` | `href` | a file from an answer: an attachment's `href`, or a thread's `fullContentURL` |

`related` lists, by `kind`:

- `tickets`: `threads` (the emails and messages), `latest_thread`, `conversations` (threads and comments together), `comments`, `attachments`, `history`, `time_entries`, `time_summary`, `timer`, `approvals`, `followers`, `tasks`, `calls`, `events`, `activities`, `resolution`, `resolution_history`, `blueprint` (its process step, and the transitions you can perform), `tags`, `article_suggestions`
- `contacts`: `tickets`, `accounts`, `products`, `comments`, `attachments`, `history`, `followers`, `time_entries`, `statistics`
- `accounts`: `tickets`, `contacts`, `products`, `comments`, `attachments`, `history`, `followers`, `time_entries`, `contracts`
- `products`: `tickets`, `accounts`, `contacts`, `attachments`
- `tasks`: `comments`, `attachments`, `time_entries`, `timer`; `calls` and `events`: `comments`, `attachments`
- `articles`: `translations`, `history`; `kb_categories`: `tree` (sections and their ids, for `write_article`), `sections`
- `departments`: `agents`, `teams`; `teams`: `members`; `chats`: `messages`, `attachments`, `tickets`

Thread lists show a summary; `thread` gives the whole text.

## Changing (Work)

| Action | Fields |
| --- | --- |
| `create` | `kind` (`tickets`, `contacts`, `accounts`, `products`, `tasks`, `calls`, `events`), `fields` by API name. A ticket needs `subject`, `departmentId` and `contactId` (or `contact` with `email` or `lastName`, which finds or makes the contact) |
| `update` | `kind` (as `create`, or `chats` to assign one: `agentId`, `status`), `id`, `fields` (only what changes). Assigning: `assigneeId` / `teamId`. Tickets: `notify_contact` lets Desk send its closure email if this closes it (Work and reply) |
| `comment` | `kind` (`tickets`, `contacts`, `accounts`, `tasks`, `calls`, `events`), `id`, `content`, `content_type` (`plainText` default, or `html`), plus `--file`. Private unless `public` (tickets only, Work and reply). Mention an agent with `zsu[@user:<zuid>]zsu` |
| `update_comment` | `kind`, `id`, `comment`, `content`, `content_type`. A public comment needs Work and reply |
| `attach` | `kind`, `id`, plus `--file`. Ticket attachments are private unless `public` (Work and reply) |
| `tag` / `untag` | `ticket`, `tags` (names) |
| `add_time` | `kind` (`tickets`, `tasks`), `id`, `fields`: `executedTime` (when the work started, ISO), `hoursSpent`, `minutesSpent`, `description`, `isBillable`, `ownerId` |
| `update_time` | `kind`, `id`, `entry`, `fields` |
| `timer` | `kind`, `id`, `timer` (`start`, `pause`, `resume`, `stop`) |
| `resolution` | `ticket`, `content`; `notify_contact` emails it to the contact (Work and reply) |
| `follow` / `unfollow` | `kind` (`tickets`, `contacts`, `accounts`), `id` |
| `move` | `ticket`, `department` |
| `request_approval` | `ticket`, `approvers` (agent ids), `subject`, `description` |
| `answer_approval` | `ticket`, `approval`, `answer` (`Approved`, `Rejected`), when the person is the approver |
| `transition` | `ticket`, `transition` (from `related` `blueprint`), `parts`: what the step asks for (`FIELD_UPDATE`, `COMMENT`, `RESOLUTION`, `APPROVAL`, `ATTACHMENT`, `REPLY`). A step that replies, notifies the contact, or shows the customer a comment or file needs Work and reply. A step's reply addresses are plain addresses separated by commas |
| `draft_reply` | `ticket`, `content`, `content_type`, `to`, `cc`, `bcc`, `in_reply_to`, `channel`, `from` (default: the address the customer wrote to), plus `--file`; `draft` to change an existing draft. It waits in Desk unsent |
| `link` / `unlink` | a contact to accounts (`kind` `contacts`, `to` `accounts`; the contact isn't shown the account's tickets in the help centre) or an account to products (`kind` `accounts`, `to` `products`): `id`, `ids` |
| `delete` | `kind` (as `create`, or `articles`), `id` — into the Recycle Bin, where Desk keeps it for 60 days |
| `restore` | `id` (from `list` `recycle_bin`) — brings it back with what belonged to it |
| `write_article` | `fields` (`title`, `answer` (HTML), `categoryId` (the lowest section, from `related` `tree`), `permission` (`ALL`, `REGISTEREDUSERS`, `AGENTS`), `tags`, …), `status` (`Draft` (default for a new one), `Review`, `Unpublished`; `Published` needs Work and reply), `article` to change one. Changing an article that's published needs Work and reply |

**Changes are the person's work.** Desk runs the organisation's own rules on them as it would on the person's (assignment, notifications, SLAs). Change only what you were asked to, or clearly agreed.

## Reaching customers (Work and reply)

| Action | Fields |
| --- | --- |
| `from_addresses` | `department` (the department's reply addresses) |
| `reply` | `ticket`, `content`, `content_type`; `to` (default: the ticket's contact), `cc`, `bcc`, `from` (default: the address the customer wrote to, else the department's usual one), `in_reply_to` (a thread id), `forward` (send it on to `to`), `status` (set the ticket's status with it, e.g. `Closed`), `channel` (default `EMAIL`; the ticket's own channel, e.g. `FACEBOOK`, for others), plus `--file` |
| `chat_message` | `chat`, `message`, `reply_to`. The chat must be assigned to the person first (`update` `chats` with their `agentId` and `status` `ON_PROGRESS`) |

Public comments, public attachments, `notify_contact`, process steps that reply, and publishing articles count here too. **It's the person speaking to customers.** Send only what they asked for or clearly agreed to; when unsure, draft it (`draft_reply`, or in your answer) and ask. Each person's agents can reach customers only so many times an hour (`send_limit`, with `next_free`).

**Approval for outside sends.** Where the instance requires it, anything that reaches someone outside the organisation (the person's own domain and the ones an admin listed count as inside; help centre readers and chat visitors are always outside; a ticket's contact and its secondary contacts are on the card) isn't done straight away. You get `awaiting_approval` with an `approval` id: nothing has gone out yet, and the person sees exactly what would (every recipient, everything you wrote, your files) in your conversation, with Send and Don't send. Don't send it again, and don't ask them to approve it in chat: the card is the only way it goes. When they decide, a message tells you the outcome: sent (with the usual answer), not sent, or refused at the press (`changed_since_shown` when the recipients, text or files changed after they saw it; ask again if it still should go). To replace one still waiting, withdraw it first (`fleet-service call outside-send-withdraw --input '{"approval":"<id>"}'`), then send the new version.

## The daily cap

The organisation's daily Desk credits are shared by everything connected to it, so each person's agents may make only so many Desk requests a day (most actions are one request; replies and comments that check the ticket first take two or three). At the cap you get `daily_limit` with `next_free`: stop and tell the user. Ask for only what the task needs: use `limit`, `fields` and searches rather than reading everything.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level. Say what you'd need; an admin sets levels in Admin → Services. |
| not_connected | They haven't connected Zoho Desk. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed (or Zoho cancelled the connection); they reconnect in Preferences → Services. |
| daily_limit | Stop until `next_free`; tell the user. |
| send_limit | Wait until `next_free`, or ask the user. Nothing was sent. |
| awaiting_approval | Held for the person's press (see "Approval for outside sends"). Nothing was sent yet; don't resend. |
| needs_conversation | It reaches outside the organisation and can only be approved in a conversation the person can see; it can't come from an app, a sensor or a script. Nothing was sent. |
| too_many_waiting | The person already has too many sends waiting for approval. Nothing was sent; ask again once they've decided some. |
| no_address | The ticket's contact has no email address; give `to`. |
| no_access | Their profile, role or departments don't allow it (or a chat isn't assigned to them). |
| not_found | Wrong kind, record or id. |
| conflict | It already exists, or changed meanwhile. Read it again. |
| too_large | Too big for Desk (20 MB a file). |
| invalid_request / malformed | Fix the fields (the message says which). |
| zoho_rejected | Desk refused; `zoho_says` names the code and the fields. Check `list` `fields`. |
| rate_limited | Desk is limiting requests, or the organisation's credits are used up; wait a few minutes. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| zoho_forbidden | Their Desk edition or admin doesn't allow it, or the connection is for another Desk organisation. Tell the user. |
| zoho_unavailable / account_unavailable | Zoho is down or not answering. Retry later. If it was a `reply` or `chat_message`, check the ticket's threads or the chat before sending again. |
| ambiguous_user | Several people registered this machine; retry with `--as <username>`. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/zoho-desk-outputs` (the id is in `message`). Never resend a `reply` that timed out: collect it first. |
| unreachable / not_set_up | This machine can't reach the app or has no door to it yet. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- Desk holds customers' personal information, and may hold health information. Read only what the task needs. Don't copy tickets or files anywhere the user didn't ask for, and delete downloaded files in `~/fleet/zoho-desk-outputs/` you no longer need.
