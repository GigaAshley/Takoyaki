---
name: zoho-crm
description: Work in the user's own Zoho CRM — find, search and read records (leads, contacts, accounts, deals and every other module they can see) with their notes, attachments and related records, and where their level allows create and update records, convert leads, add notes and attachments, delete into the recycle bin and restore, and email from a record. Invoke as `zoho-crm <action> '<json>'`.
distributed: true
---

# zoho-crm

Works in the CRM of the person you act for, through their own Zoho account. They connected it once in Preferences → Services. You see exactly what they can see in CRM (their role and profile decide). An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: records in every module they can see, notes, attachments, related records, search, queries, modules, fields, colleagues. Nothing changes. |
| Work | Also create and update records (one at a time), add and change notes, attach files and links, link and unlink related records, convert leads, change a record's owner, delete a record into the recycle bin, restore from it. |
| Work and email | Also email from a record, from the person's own CRM address (never the organisation's shared ones). |

`zoho-crm me` tells you their level and how many CRM requests are left today. Asking for more than the level allows gets `not_allowed`.

Never possible, at any level: emptying the recycle bin, merging records, mass actions (mass delete, mass change of owner, mass update), exporting a whole module, and changing how CRM is set up (fields, layouts, workflows, permissions). Notes and attachments can't be removed. Every change is to one record.

## Invocation

```
zoho-crm <action> '<json fields>'
zoho-crm <action> --input-file fields.json
zoho-crm add_attachment '{"module":"Deals","id":"5725767000000412001"}' --file quote.pdf
```

- Fields are one JSON object; `action` comes from the first argument.
- `--file <path>`: a file to attach (one, up to 20 MB) or email (repeat `--file` for up to five, 10 MB in all). Its name is kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout. Any `file` in it is a path under `~/fleet/zoho-crm-outputs/`.

## How CRM is laid out

Every organisation sets CRM up its own way. Start with `modules` (each module's API name, e.g. `Leads`, `Deals`, or the organisation's own like `Projects_X`), then `fields` for a module (each field's API name, type, choices, and which module a lookup points to). Records, searches and changes always use **API names**, not labels.

A record's lookup and owner fields are objects: `"Owner": {"id": "<user id>"}`, `"Account_Name": {"id": "<account id>"}`. `users` gives colleagues' ids.

## Looking (Read)

| Action | Fields | Gives |
| --- | --- | --- |
| `me` | — | the person (id, name, role), level, requests left today |
| `modules` | — | modules they can reach, and whether each deletes into the recycle bin |
| `fields` | `module` | the module's fields |
| `related_lists` | `module` | its related lists (the `related` names for `related`, `link`, `unlink`) |
| `users` | `search`, `page` | colleagues (id, name, email, role), 200 a page; a search reads on until it finds someone |
| `records` | `module`, `fields` (≤50 API names; default the first 50), `sort_by` (`id`, `Created_Time`, `Modified_Time`), `sort_order`, `per_page` (≤200), `page` (≤10), `next_page_token` | records, a page at a time; past 2,000 use `next_page_token` from the last answer |
| `record` | `module`, `id` | one record, every field |
| `search` | `module`, one of `criteria`, `word`, `email`, `phone`; `per_page`, `page` | matches (at most 2,000). `criteria`: `(Last_Name:equals:Smith)and(City:starts_with:Bos)`. Just-changed records can take a while to show up: use `query` for those |
| `query` | `query` (one COQL select, without LIMIT), `page` | 200 records per page, e.g. `select Deal_Name, Amount from Deals where Amount > 10000 and Closing_Date between '2026-12-01' and '2026-12-31'` |
| `related` | `module`, `id`, `related`, `fields`, `per_page`, `page`, `next_page_token` | the record's related records (e.g. a contact's `Deals`) |
| `notes` | `module`, `id`, `page` | its notes |
| `attachments` | `module`, `id` | its attachments (files and links) |
| `download` | `module`, `id`, `attachment` | the file |
| `deleted` | `module`, `page` | records in the recycle bin (ids for `restore`) |

Lists cut long text fields short; `record` gives them whole.

## Changing (Work)

| Action | Fields |
| --- | --- |
| `create_record` | `module`, `fields` (by API name) |
| `update_record` | `module`, `id`, `fields` (only what changes). Handing a record to a colleague: `"fields": {"Owner": {"id": "<user id>"}}` |
| `convert_lead` | `lead`; optionally `account` / `contact` (existing ones to add to), `deal` (`Deal_Name`, `Closing_Date`, `Stage`; `Pipeline` where the organisation uses pipelines; `Amount`; plus any other Deals fields its layout requires, by API name — see `fields` for Deals), `owner`, `overwrite`, `move_attachments_to` (`Contacts`, `Accounts`, `Deals`), `notify_lead_owner`, `notify_new_owner` |
| `add_note` | `module`, `id`, `title`, `content` |
| `update_note` | `note`, `title`, `content` |
| `add_attachment` | `module`, `id`, plus `--file`, or `link` (with `title`) |
| `link` / `unlink` | `module`, `id`, `related`, `related_id` (`link` may take `fields` for the link itself, e.g. a campaign member's status). Not for notes or attachments |
| `delete_record` | `module`, `id` — into the recycle bin, 60 days. Modules that would delete for good are refused, and so is an account that still has contacts or deals (deleting it would take them too) |
| `restore` | `id` (from `deleted`) — brings back the record with its notes and attachments. A big one may come back `scheduled`: CRM finishes it in the background |

**Converting a lead can't be undone.** The lead becomes a contact (and account, and a deal if you give one) and is gone. Convert only when the person asked for it.

**Changes are the person's work.** CRM runs the organisation's own rules on them as it would on the person's (assignment rules, workflows, automatic emails). Change only what you were asked to, or clearly agreed.

## Email (Work and email)

| Action | Fields |
| --- | --- |
| `from_addresses` | — (the person's own addresses you may send from) |
| `email_templates` | `module` (the organisation's CRM email templates) |
| `send_email` | `module`, `id`, `subject` + `content` (with `format` `text` or `html`) or `template`; `from` (one of their own addresses; default their primary), `to` (up to 10; default the record's own email), `cc` (up to 10), plus `--file` (up to five) to attach |

The email is logged on the record, as CRM does. It goes to whoever `to` names, usually a customer outside the organisation. **It's the person speaking.** Send only what they asked for or clearly agreed to; when unsure, draft it in your answer and ask. Each person's agents can send only so many an hour (`send_limit`, with `next_free`).

**Approval for outside sends.** Where the instance requires it, an email to anyone outside the organisation (the person's own domain and the ones an admin listed count as inside) isn't done straight away. You get `awaiting_approval` with an `approval` id: nothing has gone out yet, and the person sees exactly what would (every recipient, everything you wrote, your files) in your conversation, with Send and Don't send. Don't send it again, and don't ask them to approve it in chat: the card is the only way it goes. When they decide, a message tells you the outcome: sent (with the usual answer), not sent, or refused at the press (`changed_since_shown` when the recipients, text or files changed after they saw it; ask again if it still should go). To replace one still waiting, withdraw it first (`fleet-service call outside-send-withdraw --input '{"approval":"<id>"}'`), then send the new version.

## The daily cap

The organisation's daily CRM allowance is shared by everything connected to it, so each person's agents may make only so many CRM requests a day (most actions are one request; listing records without `fields`, deleting and emailing take a few). At the cap you get `daily_limit` with `next_free`: stop and tell the user. Ask for only what the task needs: name `fields`, page only as far as needed.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level (or a module that would delete for good). Say what you'd need; an admin sets levels in Admin → Services. |
| not_connected | They haven't connected Zoho CRM. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed (or Zoho cancelled the connection); they reconnect in Preferences → Services. |
| daily_limit | Stop until `next_free`; tell the user. |
| send_limit | Wait until `next_free`, or ask the user. Nothing was sent. |
| awaiting_approval | Held for the person's press (see "Approval for outside sends"). Nothing was sent yet; don't resend. |
| needs_conversation | It reaches outside the organisation and can only be approved in a conversation the person can see; it can't come from an app, a sensor or a script. Nothing was sent. |
| too_many_waiting | The person already has too many sends waiting for approval. Nothing was sent; ask again once they've decided some. |
| no_address | The record has no email address (give `to`), or the person has no from-address in CRM. |
| no_access | Their role or profile doesn't allow it, or the record is locked (e.g. waiting for approval). |
| not_found | Wrong module, record, list or id. Check `modules`, `related_lists`. |
| conflict | Changed meanwhile, a duplicate, or already converted. Read it again. |
| too_large | Too big for CRM. |
| invalid_request / malformed | Fix the fields (the message says which). |
| zoho_rejected | CRM refused; `zoho_says` names the code and the field's API name. Check `fields`. |
| rate_limited | CRM is limiting requests; wait a few minutes. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| zoho_unavailable / account_unavailable | Zoho is down or not answering. Retry later. If it was `send_email`, check the record's emails before sending again. |
| zoho_forbidden | Their CRM edition or admin doesn't allow it. Tell the user. |
| ambiguous_user | Several people registered this machine; retry with `--as <username>`. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/zoho-crm-outputs` (the id is in `message`). Never resend a `send_email` that timed out: collect it first. |
| unreachable / not_set_up / revoked | This machine can't reach the app or has no service credential. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- CRM holds personal information about customers, and may hold health information. Read only what the task needs. Don't copy records or files anywhere the user didn't ask for, and delete downloaded files in `~/fleet/zoho-crm-outputs/` you no longer need.
