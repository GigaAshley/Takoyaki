---
name: zoho-workdrive
description: Work in the user's own Zoho WorkDrive — find, search, read and download files, and where their level allows upload, organise, comment and share inside the organisation. Invoke as `zoho-workdrive <action> '<json>'`.
distributed: true
---

# zoho-workdrive

Works in the WorkDrive of the person you act for, through their own Zoho account. They connected it once in Preferences → Services. You reach exactly what they can reach in WorkDrive: their own folders, the team folders they're in, and what's shared with them. An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: find, search, read details, download. Nothing changes. |
| Work | Also upload, create folders and documents, rename, move, copy, Trash and restore, restore versions, comment, label, favourite, share inside the organisation, and run team folders the person administers. |

`zoho-workdrive me` tells you their level. Asking for more than it allows gets `not_allowed`.

Never possible, at any level: deleting anything for good (files, versions, a Trash, team folders), and anything reaching outside the organisation (links, public files, sharing with outside addresses).

## Invocation

```
zoho-workdrive <action> '<json fields>'
zoho-workdrive <action> --input-file fields.json
zoho-workdrive upload '{"folder":"<folder id>"}' --file report.pdf
```

- Fields are one JSON object; `action` comes from the first argument.
- `--file <path>`: the file to upload (one per request, up to 250 MB). Its name is kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout. Any `file` in it is a path under `~/fleet/zoho-workdrive-outputs/`.
- Ids are WorkDrive's own strings of letters and digits. Copy them exactly. `my_folders` stands for the person's own folders wherever a folder is taken.

## Looking (Read)

| Action | Fields | Gives |
| --- | --- | --- |
| `me` | — | their address, level, `my_folders` id, the team folders they're in |
| `team_folders` | `limit`, `offset` | all their team folders (id, name, role) |
| `list` | `folder` (id, `my_folders`, `shared_with_me`, `recent`, `favorites`; default `my_folders`), `kind`, `sort` (`name`, `last_modified`, `created_time`, `size`), `descending`, `limit` (≤50), `offset` | files and folders; `next_offset` when there are more |
| `search` | `query`, `match` (`all`, `name`, `content`), `folder`, `team_folder`, `shared_with_me`, `kind`, `limit`, `offset` | matches across everything they can reach, or within one folder or team folder |
| `info` | `item` | details, and where it sits (`path`) |
| `versions` | `file` | its versions |
| `shares` | `item` | who it's shared with (share ids, roles, until) |
| `comments` | `file` | its comments |
| `labels` | — | their labels |
| `members` | `team_folder` | its members (member ids, roles) |
| `trash` | `team_folder` (default: their own Trash), `limit`, `offset` | what's in Trash (a team folder's only for its admins) |
| `download` | `item`, `version`, `as` | the file; a folder comes as one zip |
| `changes` | `folder`, `since`, `next` | what changed in a folder |
| `stats` | `item` | view and download counts |

- `kind`: `all`, `files`, `folders`, `documents`, `spreadsheets`, `presentations`, `pdf`, `images`, `audio`, `video`.
- An item: `id, name, kind (folder, file, writer, sheet, show), extension, size, parent, modified, modified_by, created, created_by`.
- Zoho's own documents download readable: Writer as `docx` (or `as`: `pdf`, `txt`, `html`, `odt`, `rtf`; at Read, Writer documents download only as WorkDrive gives them, without `as`), Sheet as `xlsx` (or `csv`, `pdf`, `ods`, `tsv`). Show presentations download as WorkDrive gives them.
- `changes`: with `since` (up to a month back), what changed since then; without, a starting point. Pass the answer's `next` to see what changed after it.
- Files and folders up to 250 MB. Bigger ones get `too_large`.

## Working (Work)

| Action | Fields |
| --- | --- |
| `upload` | `folder`, `if_exists` (`new_version` / `copy`), plus `--file` |
| `create_folder` | `parent`, `name` |
| `create_document` | `parent`, `name`, `kind` (`writer`, `sheet`, `show`) |
| `rename` | `item`, `name` |
| `move`, `copy` | `items`, `to_folder` |
| `trash_items` | `items` |
| `restore` | `items` (from Trash), `team_folder` (the team folder whose Trash they are in; default My Folders) |
| `restore_version` | `file`, `version` (makes it the top version; the others are kept) |
| `favorite` | `items`, `on` |
| `label` | `items`, `add` / `remove` (label ids) |
| `create_label` / `update_label` / `delete_label` | `name`, `color` (`#rrggbb`) / `label` |
| `comment` | `file`, `text`, `reply_to` |
| `edit_comment` | `comment`, `text` and/or `resolved` |
| `delete_comment` | `comment` |
| `share` | `item`, one of `with_address` / `with_group` / `with_team: true`, `role`, `until` (a date), `notify` |
| `update_share` | `share`, `role`, `until` |
| `unshare` | `share` |
| `create_team_folder` | `name`, `description`, `open_to_team` |
| `update_team_folder` | `team_folder`, `name`, `description`, `archived` |
| `add_member` | `team_folder`, `address` or `group`, `role` (`admin`, `organizer`, `editor`, `commenter`, `viewer`) |
| `update_member` / `remove_member` | `member`, `role` |

`items` is a list of ids (up to 50). Share roles: a file `viewer`, `commenter` or `editor`; a folder `viewer`, `editor`, `organizer` or `uploader`. `label` makes at most 100 changes (items × labels) per request.

**A name that's taken.** If the folder already has a file of the upload's name, nothing is uploaded and you get `name_taken` with the `existing` file. Choose and retry with `if_exists`: `new_version` replaces what everyone sees (the old one stays as a version), `copy` adds a second file with a dated name. Ask the user when it isn't obvious.

**Inside the organisation.** `share` and `add_member` take one plain address, and only at the person's own domain or the domains an admin listed (a domain anyone can sign up at, like gmail.com, only counts if an admin listed it). Otherwise nothing is shared and you get `outside_recipients`. Don't work around it.

**Folders that reach outside.** `upload`, `move`, `copy` and `restore` refuse a destination that is, or sits inside, a folder shared outside the organisation (a link, a public share, or an outside address): you get `destination_shared_outside` naming the folder, and nothing changes. A share that reaches outside can be ended with `unshare` but not changed (`outside_share`). Tell the user; don't look for another way in.

**Removing.** `trash_items` moves to Trash; `restore` brings back. Nothing can be deleted for good.

## Times

Times you get back are in the person's own time zone with the offset, e.g. `2026-11-27T09:30:00-05:00`. If they haven't set one yet, times are UTC and the answer says so in `time_zone_note`. Tell them they can set it in Preferences → Account → Time zone.

`since` needs either an offset (`2026-11-27T09:30:00-05:00`, or `Z`) or a plain `2026-11-27T09:30:00` plus `"time_zone": "America/New_York"`. `until` is a date (`2026-12-31`), the share ending at that day's end.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level. Say what you'd need; an admin sets levels in Admin → Services. |
| not_connected | They haven't connected Zoho WorkDrive. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed (or Zoho cancelled the connection); they reconnect in Preferences → Services. |
| name_taken | See above. Nothing was uploaded. |
| outside_recipients | See above. Nothing was shared. |
| destination_shared_outside | See above. Nothing was changed. |
| outside_share | That share reaches outside; it can only be ended. |
| no_access | They can't reach that in WorkDrive, or it doesn't exist. Check the id. |
| not_found | Wrong id, or it's gone. |
| too_large | Over 250 MB. |
| locked | Checked out or locked in WorkDrive. Tell the user. |
| storage_full | WorkDrive is full. Tell the user. |
| bad_time | Fix the time as described under Times. |
| invalid_request / malformed | Fix the fields (the message says which). |
| zoho_rejected | Zoho refused the request; `zoho_says` has its reason. |
| rate_limited | Wait a minute and retry. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| zoho_unavailable / account_unavailable | Zoho is down or not answering. Retry later. |
| zoho_forbidden | Their Zoho plan or admin policy doesn't allow it. Tell the user. |
| no_workdrive | Their Zoho account has no WorkDrive. Tell the user. |
| ambiguous_user | Several people registered this machine; retry with `--as <username>` for the one you act for. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/zoho-workdrive-outputs` (the id is in `message`). Never resend an `upload` that timed out: collect it, or `list` the folder. A large download or folder zip can take minutes: collect it rather than asking again. |
| unreachable / not_set_up / revoked | This machine can't reach the app or has no service credential. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- Files may hold personal and health information. Read only what the task needs. Don't copy files anywhere the user didn't ask for, and delete downloaded files in `~/fleet/zoho-workdrive-outputs/` you no longer need.
- Much of what you can reach belongs to other people. Change other people's files only when the task clearly calls for it; when unsure, ask.
- Sharing gives people access in the person's name. Share only what they asked for or clearly agreed to.
