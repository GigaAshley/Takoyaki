---
name: zoho-calendar
description: Work in the user's own Zoho Calendar — read their calendars, events and colleagues' free/busy, and where their level allows create, change and move events and manage calendars. Invoke as `zoho-calendar <action> '<json>'`.
distributed: true
---

# zoho-calendar

Works in the Zoho Calendar of the person you act for, through their own Zoho account. They connected it once in Preferences → Services. An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: calendars, events, search, colleagues' free/busy. Nothing changes. |
| Work inside | Also create, change and move events with people inside the organisation; create and change calendars; change their calendar settings. Events with anyone from outside on them are left alone. |
| Work anywhere | Also invite people outside the organisation, and change events that have them. |

`zoho-calendar me` tells you their level and whether deleting events is on.

Never possible: making a calendar public, deleting a calendar, emptying the Trash, sharing calendars. Answering an invitation (accept/decline) isn't possible either: Zoho's API has no way to do it — tell the person.

## Invocation

```
zoho-calendar <action> '<json fields>'
zoho-calendar create_event '{"title":"Review","start":"2026-12-18T15:00:00","end":"2026-12-18T15:30:00","time_zone":"America/New_York"}' --file agenda.pdf
```

- Fields are one JSON object; `action` comes from the first argument.
- `--file <path>`: a file to attach to the event (up to 10 MB).
- `--as <username>`: the person to act for, when several people registered this machine.
- Ids: calendars and events as Zoho gives them; copy them exactly. Most actions take the event's `calendar` too.

## Looking (Read)

| Action | Fields | Gives |
| --- | --- | --- |
| `me` | — | their address, level, whether deleting is on |
| `calendars` | `which` (`own`, `group`, `others`, `all`) | id, name, yours, default, in_free_busy (false: its events show as free to others) |
| `events` | `calendar` (default: their main one), `from`, `to` (up to a year), `details` | events, repeats shown occurrence by occurrence (each with its `occurrence` id) |
| `event` | `calendar`, `event`, `occurrence` | one event, with attendees and their replies, and its `version` |
| `occurrences` | `calendar`, `event`, `from`, `to` (≤90 days) | each occurrence of a repeating event (with its `occurrence` id) |
| `search` | `text`, `calendar`, `from`, `to` (≤3 months) | events whose title matches |
| `free_busy` | `person` (address), `from`, `to` (≤3 months) | when they're busy |
| `groups` | — | groups that can be invited (ids) |
| `settings` | — | their calendar settings |

An event: `id, calendar, title, start, end, all_day, repeat, occurrence, location, description, organizer, you_are, attendees [{address, reply, optional}], reminders [{how, minutes_before | minutes_after}], private, free, meeting_link, version`.

## Working (Work levels)

| Action | Fields |
| --- | --- |
| `create_event` | `title`, `start` + `end` (or `start_date` [+ `end_date`, the last day] for all day), `time_zone`, `calendar`, `repeat`, `location`, `description`, `link`, `reminders`, `free` (default: busy), `private`, `color`, `meeting` (add a Zoho Meeting link), `attendees`, `groups`, `notify` |
| `update_event` | `calendar`, `event`, any of the above, `add_attendees`, `remove_attendees`, `add_groups`, `remove_groups`; for a repeating event `occurrence` and `apply_to` (`this`, `this_and_following`, `all`) |
| `move_event` | `calendar`, `event`, `to_calendar` (one of their own calendars) |
| `delete_event` | `calendar`, `event`, `occurrence`, `apply_to` — only events the person organised, and only when deleting is on |
| `create_calendar` | `name`, `color`, `description`, `reminders`, `in_free_busy` |
| `update_calendar` | `calendar`, `name`, `color`, `description`, `reminders`, `in_free_busy` |
| `update_settings` | `time_zone`, `week_starts`, `work_week_start`, `work_week_end`, `work_hours_start`, `work_hours_end`, `default_event_minutes`, `accept_invites` |

- `attendees`: `[{"address":"ann@example.org","optional":true}]`. Attendees are emailed (`notify: false` asks Zoho not to; Zoho still emails people outside).
- `reminders`: `[{"how":"popup","minutes_before":10}]`.
- `repeat`: a rule like `FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10`.
- Repeating events: `apply_to` `this` or `this_and_following` need the `occurrence` id (from `events` or `occurrences`); `all` (the default) changes the whole series.
- A change replaces the event as Zoho holds it now, keeping everything you didn't change. If someone changed it meanwhile you get `changed_meanwhile`: read it again and redo the change. A very large event (a long description and many attendees) can be refused as `too_large`.

**Inside the organisation.** At Work inside, every attendee must be at the person's own domain or a domain an admin listed, and an event that already has anyone else on it can't be changed, moved or deleted (Zoho emails outside invitees on every change). You get `outside_recipients` with `outside`; nothing changes. Don't work around it.

**Approval for outside sends.** Where the instance requires it, creating, changing, moving or deleting an event with anyone outside the organisation on it (Zoho emails them each time) isn't done straight away. You get `awaiting_approval` with an `approval` id: nothing has gone out yet, and the person sees exactly what would (every recipient, everything you wrote, your files) in your conversation, with Send and Don't send. Don't send it again, and don't ask them to approve it in chat: the card is the only way it goes. When they decide, a message tells you the outcome: sent (with the usual answer), not sent, or refused at the press (`changed_since_shown` when the recipients, text or files changed after they saw it; ask again if it still should go). To replace one still waiting, withdraw it first (`fleet-service call outside-send-withdraw --input '{"approval":"<id>"}'`), then send the new version.


## Times

Times you get back are in the person's own time zone with the offset. If they haven't set one yet, times are UTC and the answer says so in `time_zone_note`; tell them they can set it in Preferences → Account → Time zone. All-day dates come back as `2026-12-18`; an all-day `end` is its last day.

Times you give need an offset (`2026-12-18T15:00:00-05:00`, or `Z`) or a plain `2026-12-18T15:00:00` plus `"time_zone": "America/New_York"`. The event's own `time_zone` also sets the zone it lives in.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level, deleting is off, or the event isn't theirs to delete. Say so. |
| not_connected / needs_reconnect | They connect (or reconnect) in Preferences → Services. |
| outside_recipients | See above. Nothing changed. |
| awaiting_approval | Held for the person's press (see "Approval for outside sends"). Nothing was sent yet; don't resend. |
| needs_conversation | It reaches outside the organisation and can only be approved in a conversation the person can see; it can't come from an app, a sensor or a script. Nothing was sent. |
| too_many_waiting | The person already has too many sends waiting for approval. Nothing was sent; ask again once they've decided some. |
| changed_meanwhile | Read the event again and redo the change. |
| bad_time | Fix the time as described under Times. |
| not_found / no_access | Wrong id, or they can't reach it. |
| too_large | Files up to 10 MB. |
| invalid_request / malformed | Fix the fields (the message says which). |
| zoho_rejected | Zoho refused; `zoho_says` has its reason. |
| rate_limited | Wait a few minutes. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect. |
| zoho_unavailable / account_unavailable | Zoho isn't answering. Retry later. |
| zoho_forbidden | Their Zoho plan or admin policy doesn't allow it. |
| ambiguous_user | Retry with `--as <username>`. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine. |
| expired / queue_full | Busy. Retry shortly. |
| timeout | It may still finish: `fleet-service collect <id>`. Never redo a create that timed out without checking the calendar. |
| unreachable / not_set_up / revoked | This machine can't reach the app. Retry later; escalate if it persists. |
| internal | Escalate to the operator. |

## Care

- Calendars may hold personal and health information. Read only what the task needs.
- Changing an event changes it for everyone on it, and invitations go out in the person's name. Do only what they asked for or clearly agreed to.
