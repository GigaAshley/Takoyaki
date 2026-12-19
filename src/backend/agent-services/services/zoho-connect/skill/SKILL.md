---
name: zoho-connect
description: Take part in the user's own Zoho Connect — read the feed, posts and comments, groups, boards and tasks, events, forums, town halls, surveys, Manuals and their articles, people and notifications, and where their level allows post, comment, work on tasks and boards, add events, write forum posts, create manuals and publish or tag articles, and send announcements. Invoke as `zoho-connect <action> '<json>'`.
distributed: true
---

# zoho-connect

Works in the Zoho Connect of the person you act for, through their own Zoho account. They connected it once in Preferences → Services. You see exactly what they can see in Connect. An admin decides how far you may go:

| Level | You may |
| --- | --- |
| Read | Look only: the feed, posts and comments, groups, boards and tasks, events, forums, town halls, surveys, Manuals and articles, people, notifications; search; download files. Nothing changes (opening a post or article may count as a view in Zoho). |
| Work | Also post, ask, post ideas, comment, edit what the person wrote, like, follow, bookmark, pin, share; boards, sections and tasks; events; forum posts; new manuals, publishing and tagging articles; groups; marking notifications read. Only in the organisation's own network. |
| Work and announce | Also announcements, must-read posts, reminders to read them, and town halls. These reach everyone at once. |

`zoho-connect me` tells you who they are, their level, their networks and their limits. Asking for more than the level allows gets `not_allowed`.

Never possible, at any level:
- Deleting anything (Connect has no bin): posts, comments, tasks, boards, groups, manuals, articles, events or files. Archive a task, unpublish an article, or edit a post instead.
- Writing an article's text, or making an article or chapter. Zoho offers no way to; the person writes them in Connect. You can create an empty manual, and publish, unpublish, tag, comment on and follow articles.
- Editing what someone else wrote, even when the person is an admin (`not_own`). Tasks are the exception: you may update any task on a board they work on.
- Marking a must-read post as read for the person. Only they can say they've read it.
- Running the network: people, roles, audiences, approving posts, locking or moving posts, group or network settings, removing anyone from a group or board. Also the person's own profile, and video calls.

## Networks and outside people

A person can be in several networks. One is the organisation's own; the others (partner or client networks) have people from outside in them. Every action takes an optional `network` (an id from `networks`); without it you're in the organisation's own. **In any other network you can only read** (`outside`).

In the organisation's own network, everyone you name (in a private post, a private comment, as an assignee, invitee, follower or new member) must be one of the organisation's own people, and a group with clients or guests in it is left alone (`outside`).

## Invocation

```
zoho-connect <action> '<json fields>'
zoho-connect <action> --input-file fields.json
zoho-connect write_post '{"group":"3000000256092","content":"Notes from today"}' --file notes.pdf
```

- Fields are one JSON object; `action` comes from the first argument.
- `--file <path>`: a file to attach; repeat for up to five. Posts, comments, events and announcements take up to 10 MB each; tasks up to 50 MB each. Its name is kept.
- `--as <username>`: the person to act for, when several people registered this machine (you get `ambiguous_user` naming them otherwise).
- Answer: JSON on stdout, Connect's own answer. Any top-level `file` in it is a path under `~/fleet/zoho-connect-outputs/`.

Ids are digits, given as strings. Days are `2026-12-31`; times are `2026-12-31T09:30`, as the clock reads in the person's own Connect time zone (Connect doesn't say which zone that is; ask if you don't know). A time with its offset (`2026-12-31T09:30-05:00`) also works if you add `time_zone`, the person's Connect time zone (`America/New_York`). Write post and comment content as plain text: Connect shows HTML tags as typed. Lists come a page at a time: pass `page` (from 1), or `cursor` (the `modifiedTime` of the last item in the previous answer) where an action takes one.

## Looking (Read)

| Action | Fields | Gives |
| --- | --- | --- |
| `me` | — | the person, level, networks, limits |
| `networks` | — | every network they're in; `own` marks the organisation's own |
| `people` | `search`, `page` | the network's people (ids for naming them) |
| `person` | `person` or `email` | one person's profile |
| `feed` | `type` (`STATUS`, `QUESTION`, `IDEA`, `ANNOUNCEMENT`, `POLL`, `BLOG`), `sort`, `cursor` | recent posts across the network |
| `group_posts` | `group`, `type`, `page`, `cursor` | a group's posts |
| `post` | `post` | one post with its comments |
| `posts` | `posts` (up to 30 ids) | several posts |
| `comments` / `comment` | `post` / `comment` | a post's comments / one comment |
| `private_posts`, `followed_posts`, `bookmarked_posts`, `must_reads`, `scheduled_posts` | `cursor` | those lists of the person's |
| `mentions` | `page` | posts and comments mentioning them |
| `search` | `in` (`posts`, `forum_posts`, `tasks`, `manuals`, `articles`, `town_halls`, `files`), `query`, `group`, `board`, `sort` (`date`, `relevance`), `page` | matches |
| `groups` | `all` (every group, not just theirs) | groups |
| `group_members` | `group`, `page` | a group's members |
| `boards` | `shared`, `page` | their boards (or ones shared with them) |
| `board` | `board` | a board: sections (ids for tasks), members, tags |
| `board_tasks` | `board`, `section`, `archived`, `page` | a board's tasks |
| `task` | `post` (the task's post) | one task with its comments |
| `my_tasks` / `all_tasks` | `query`, `page` | tasks assigned to them / every task they can see |
| `checklist` | `task` | a task's checklist |
| `time_sheet` | `task`, `person` | time logged on a task |
| `events` / `event` | `group`, `from`, `to` (days, counted in UTC), `page` / `event` | upcoming events / one event |
| `forum_posts` / `forum_post` | `category`, `page` / `forum_post` | forum posts / one |
| `town_halls` | `when` (`live`, `upcoming`, `completed`), `cursor` | town halls |
| `town_hall` / `town_hall_posts` | `town_hall` (+ `cursor`) | one town hall / its questions and posts |
| `surveys` | `group`, `status`, `page` | surveys |
| `manuals` | `mine` | manuals they can see (or their own) |
| `manual` / `chapters` | `manual` | a manual's chapters and articles / its chapters |
| `article` | `article`, `manual` | an article's full text. Its `streamId` is the post id for commenting on it |
| `my_articles` | — | articles they wrote |
| `tags` | `search`, `page` | tags (ids for `tag_article`) |
| `notifications` / `notification_count` | `cursor` / — | their notifications / how many are unread |
| `download` | `url` (a file's `downloadUrl` or `url` from an answer) or `file` (its `fileId`) — where the network has Connect's Files app off, files on tasks and posts have no address and Connect doesn't hand them to apps by id (`not_found`); say so rather than retry | the file, from their own Connect only; only file addresses |

## Taking part (Work)

| Action | Fields |
| --- | --- |
| `write_post` | `content`, `title`, `group` (none: the network's feed), `link`, `at` (publish later), `--file` |
| `ask` | `title`, `content`, `group`, `at`, `--file` — a question |
| `private_post` | `content`, `title`, `people` (up to 20 colleagues), `at`, `--file` — seen only by them |
| `idea` | `title`, `content`, `group`, `categories`, `--file` |
| `edit_post` | `post`, `content` (the whole new text), `title` — their own conversations, questions and ideas |
| `write_comment` | `post`, `content`, `reply_to` (a comment id), `private_to` (colleagues), `--file` |
| `edit_comment` | `comment`, `content` — their own |
| `like` / `unlike`, `pin` / `unpin` | `post` or `comment` (`pin` takes `until`, a day) |
| `follow` / `unfollow`, `bookmark` / `unbookmark` | `post` |
| `share` | `post`, `group` (none: the network's feed), `content` |
| `create_board` | `name`, `description`, `members` |
| `add_section` | `board`, `name`, `position` (default: last) |
| `add_task` | `board`, `section`, `title`, `description`, `assignees`, `priority` (`None`, `Low`, `Medium`, `High`), `start`, `due`, `--file` |
|  | A task has two ids, both in add_task's answer (in task lists they are `id` and `streamId`): `task` (its own id, which every task action below takes) and `post` (its post's id, for `task`, `attach_to_task` and comments). |
| `update_task` | `task` and one of `title`, `description`, `start`, `due`, `priority`, `status` (`open`, `started`, `in_progress`, `for_review`), `assign` (adds assignees) |
| `complete_task` / `reopen_task` / `archive_task` | `task` |
| `move_task` | `task`, `section` (+ `board` to move it to another board) |
| `add_checklist` | `task`, `items` (up to 25 titles) |
| `log_time` | `task`, `from`, `to` (day and time), `billable` |
| `attach_to_task` | `post` (the task's post), `--file` |
| `follow_task` / `add_task_follower` | `task` (+ `person`) |
| `add_event` | `title`, `start`, `end`, `all_day`, `description`, `location`, `group`, `invite` (colleagues), `rsvp`, `--file` |
| `update_event` | `event` and what changes (their own events) |
| `write_forum_post` | `title`, `content`, `categories`, `publish` (default: kept as a draft) |
| `edit_forum_post` / `publish_forum_post` | `forum_post` (+ `title`, `content`) — their own |
| `create_manual` | `name`, `description` — an empty manual; the person writes its articles in Connect |
| `publish_article` | `article`, `publish` (`true` or `false` to unpublish), `note` |
| `tag_article` / `untag_article` | `article`, `tag` |
| `follow_manual` / `unfollow_manual`, `follow_article` / `unfollow_article` | `manual` / `article` |
| `create_group` | `name`, `description`, `private`, `members` |
| `join_group` / `leave_group` | `group` |
| `add_to_group` / `add_to_board` | `group` / `board`, `people` (as members) |
| `mark_notification_read` / `mark_all_notifications_read` | `notification` / — |

**It's the person speaking.** Everything you post, comment or create appears under their name, and followers are notified. Post only what they asked for or clearly agreed to; when unsure, draft it in your answer and ask.

## Announcing (Work and announce)

| Action | Fields |
| --- | --- |
| `announce` | `group`, `title`, `content`, `until` (last day it shows), `no_comments`, `--file` — emails every member of the group |
| `must_read` | `post`, `due`, `button`, `description` — asks everyone to confirm they've read it |
| `remind_must_read` | `post`, `person` (default: everyone who hasn't read it) |
| `create_town_hall` | `title`, `start`, `end`, `description`, `invite`, `invite_groups`, `panel`, `group`, `anyone_can_answer` |

These reach everyone at once. Send one only when the person asked for that very thing.

## Limits

Each person's agents can make only so many posts, comments and new items an hour (`post_limit`), and only so many announcements, must-reads, reminders and town halls a day (`announce_limit`). Both come with `next_free`: stop and tell the user. Connect itself allows only a few of each kind of request a minute (`rate_limited`): wait a minute.

## Failure handling

Failure: non-zero exit, `{reason, message?, ...}` on **stderr**.

| reason | caller action |
| --- | --- |
| not_allowed | Above the person's level, or not offered at all. Say what you'd need; an admin sets levels in Admin → Services. |
| outside | That network, group or person is outside the organisation (or a group has outsiders in it). Only reading is possible there. |
| not_own | Someone else wrote it; only its author changes it. |
| no_network | They're not in their organisation's own network; name one from `networks` to read. |
| not_connected | They haven't connected Zoho Connect. Ask them to connect in Preferences → Services. |
| needs_reconnect | Their level changed (or Zoho cancelled the connection); they reconnect in Preferences → Services. |
| post_limit / announce_limit | Wait until `next_free`, or ask the user. Nothing was sent. |
| no_access | Their role in the network, group or board doesn't allow it. |
| not_found | Wrong id or network. |
| too_large | Too big for Connect. |
| invalid_request / malformed | Fix the fields (the message says which). |
| zoho_rejected | Connect refused; `zoho_says` has its words. |
| rate_limited | Wait a minute and retry. |
| zoho_refused | Retry once shortly; if it repeats, they reconnect in Preferences → Services. |
| zoho_unavailable / account_unavailable | Zoho is down or not answering. Retry later. If you were posting, check whether it went up before posting again. |
| `OUT_OF_RANGE` ("Oops, something went wrong here") on `write_comment`, `edit_post` or `edit_comment` | Some Connect networks refuse comments and edits from apps this way, on every post. Retrying won't help. Tell the person, and offer to make a new post or private post instead, or leave the comment for them to add. |
| zoho_forbidden | Their Connect plan or admin doesn't allow it. Tell the user. |
| ambiguous_user | Several people registered this machine; retry with `--as <username>`. |
| not_configured / not_enabled | An admin hasn't set up Zoho or switched the service on for this machine (Admin → Services). |
| expired / queue_full | Busy. Retry shortly. |
| timeout | No answer within the wait; it may still finish. Get the answer with `fleet-service collect <id> --out-dir ~/fleet/zoho-connect-outputs` (the id is in `message`). Never repeat a post that timed out: collect it first. |
| unreachable / not_set_up / revoked | This machine can't reach the app or has no service credential. Retry later; if it persists, escalate to the operator. |
| internal | Escalate to the operator. |

## Care

- Connect may hold personal and health information. Read only what the task needs. Don't copy posts or files anywhere the user didn't ask for, and delete downloaded files in `~/fleet/zoho-connect-outputs/` you no longer need.
