/**
 * zoho-connect/input.ts — what agents may ask for, one shape per action, and
 * the level each action needs.
 *
 * Nothing here deletes, and nothing takes a network admin's or moderator's
 * job: those actions simply don't exist.
 */

import { z } from "zod";

export const LEVELS = ["read", "work", "work_announce"] as const;
export type Level = (typeof LEVELS)[number];

/** A Connect id: a network, post, comment, group, board, task, manual, person… */
const id = z.string().regex(/^\d{1,30}$/, "must be an id (digits)");
/** Which network; the organisation's own when left out (see networks). */
const network = id.optional();
const page = z.number().int().min(1).max(100).optional();
/** The `next` cursor from the last answer. */
const cursor = z.string().regex(/^\d{1,20}$/, "must be the next cursor from the last answer").optional();
/** A day. */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a day like 2026-12-31");
/**
 * A day and time: as the clock reads in the person's Connect time zone
 * (2026-12-31T09:30), or an exact moment with its offset
 * (2026-12-31T09:30-05:00, …Z), which needs `time_zone`.
 */
const moment = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})?$/, "must be a day and time like 2026-12-31T09:30, or with its offset like 2026-12-31T09:30-05:00");
/** A day, or a day and time (see moment). */
const when = z.union([day, moment], { message: "must be a day like 2026-12-31, or a day and time like 2026-12-31T09:30 (or with its offset, 2026-12-31T09:30-05:00)" });
/** The person's Connect time zone (an IANA name such as America/New_York), for times given with an offset. */
const time_zone = z
  .string()
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "must be a time zone name like America/New_York")
  .optional();
const people = z.array(id).min(1).max(20);
const content = (max: number) => z.string().min(1).max(max);
const title = z.string().min(1).max(300);
/** Files sent with the request (--file, up to five), in slots file1..file5, with their real names; the command fills this in. */
const sentFiles = z
  .array(z.strictObject({ slot: z.string().regex(/^file[1-5]$/), name: z.string().min(1).max(200) }))
  .min(1)
  .max(5)
  .refine((f) => new Set(f.map((x) => x.slot)).size === f.length, "each file has its own slot");
/** A post or a comment, for the actions that work on either. */
const postOrComment = { network, post: id.optional(), comment: id.optional() };

export const zohoConnectInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("me"), network }),
  z.strictObject({ action: z.literal("networks") }),
  z.strictObject({ action: z.literal("people"), network, search: z.string().min(1).max(100).optional(), page }),
  z.strictObject({ action: z.literal("person"), network, person: id.optional(), email: z.string().email().max(200).optional() }),
  z.strictObject({
    action: z.literal("feed"),
    network,
    type: z.enum(["STATUS", "QUESTION", "IDEA", "ANNOUNCEMENT", "POLL", "BLOG"]).optional(),
    sort: z.enum(["createdTimeDesc", "mostUpvoted", "mostDiscussed"]).optional(),
    cursor,
  }),
  z.strictObject({ action: z.literal("group_posts"), network, group: id, type: z.string().regex(/^[A-Z_]{2,20}$/).optional(), page, cursor }),
  z.strictObject({ action: z.literal("post"), network, post: id }),
  z.strictObject({ action: z.literal("posts"), network, posts: z.array(id).min(1).max(30) }),
  z.strictObject({ action: z.literal("comments"), network, post: id }),
  z.strictObject({ action: z.literal("comment"), network, comment: id }),
  z.strictObject({ action: z.literal("private_posts"), network, cursor }),
  z.strictObject({ action: z.literal("followed_posts"), network, cursor }),
  z.strictObject({ action: z.literal("bookmarked_posts"), network, cursor }),
  z.strictObject({ action: z.literal("mentions"), network, page }),
  z.strictObject({ action: z.literal("must_reads"), network, cursor }),
  z.strictObject({ action: z.literal("scheduled_posts"), network, cursor }),
  z.strictObject({
    action: z.literal("search"),
    network,
    in: z.enum(["posts", "forum_posts", "tasks", "manuals", "articles", "town_halls", "files"]),
    query: z.string().min(1).max(200),
    group: id.optional(),
    board: id.optional(),
    sort: z.enum(["date", "relevance"]).optional(),
    page,
  }),
  z.strictObject({ action: z.literal("groups"), network, all: z.boolean().optional() }),
  z.strictObject({ action: z.literal("group_members"), network, group: id, page }),
  z.strictObject({ action: z.literal("boards"), network, shared: z.boolean().optional(), page }),
  z.strictObject({ action: z.literal("board"), network, board: id }),
  z.strictObject({ action: z.literal("board_tasks"), network, board: id, section: id.optional(), archived: z.boolean().optional(), page }),
  /** A task's post (its streamId, the `post` add_task gives back). */
  z.strictObject({ action: z.literal("task"), network, post: id }),
  z.strictObject({ action: z.literal("my_tasks"), network, query: z.string().min(1).max(200).optional(), page }),
  z.strictObject({ action: z.literal("all_tasks"), network, query: z.string().min(1).max(200).optional(), page }),
  z.strictObject({ action: z.literal("checklist"), network, task: id }),
  z.strictObject({ action: z.literal("time_sheet"), network, task: id, person: id }),
  z.strictObject({ action: z.literal("events"), network, group: id.optional(), from: day.optional(), to: day.optional(), page }),
  z.strictObject({ action: z.literal("event"), network, event: id }),
  z.strictObject({ action: z.literal("forum_posts"), network, category: id.optional(), page }),
  z.strictObject({ action: z.literal("forum_post"), network, forum_post: id }),
  z.strictObject({ action: z.literal("town_halls"), network, when: z.enum(["live", "upcoming", "completed"]), cursor }),
  z.strictObject({ action: z.literal("town_hall"), network, town_hall: id }),
  z.strictObject({ action: z.literal("town_hall_posts"), network, town_hall: id, cursor }),
  z.strictObject({ action: z.literal("surveys"), network, group: id.optional(), status: z.enum(["all", "published", "closed", "draft"]).optional(), page }),
  z.strictObject({ action: z.literal("manuals"), network, mine: z.boolean().optional() }),
  z.strictObject({ action: z.literal("manual"), network, manual: id }),
  z.strictObject({ action: z.literal("chapters"), network, manual: id }),
  z.strictObject({ action: z.literal("article"), network, article: id, manual: id.optional() }),
  z.strictObject({ action: z.literal("my_articles"), network }),
  z.strictObject({ action: z.literal("tags"), network, search: z.string().min(1).max(100).optional(), page }),
  z.strictObject({ action: z.literal("notifications"), network, cursor }),
  z.strictObject({ action: z.literal("notification_count"), network }),
  z.strictObject({
    action: z.literal("download"),
    network,
    /** A file's download address from an earlier answer (its downloadUrl or url), or its fileId. */
    url: z.string().min(2).max(2000).optional(),
    file: id.optional(),
  }),

  // ── work ──
  z.strictObject({
    action: z.literal("write_post"),
    network,
    content: content(30_000),
    title: title.optional(),
    group: id.optional(),
    /** Publish later, at this time. */
    at: moment.optional(),
    time_zone,
    link: z.string().url().max(1000).optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({ action: z.literal("ask"), network, title, content: content(30_000).optional(), group: id.optional(), at: moment.optional(), time_zone, files: sentFiles.optional() }),
  z.strictObject({
    action: z.literal("private_post"),
    network,
    content: content(30_000),
    title: title.optional(),
    people,
    at: moment.optional(),
    time_zone,
    files: sentFiles.optional(),
  }),
  z.strictObject({ action: z.literal("idea"), network, title, content: content(30_000).optional(), group: id.optional(), categories: z.array(id).max(10).optional(), files: sentFiles.optional() }),
  z.strictObject({ action: z.literal("edit_post"), network, post: id, content: content(30_000), title: title.optional() }),
  z.strictObject({
    action: z.literal("write_comment"),
    network,
    post: id,
    content: content(10_000),
    reply_to: id.optional(),
    /** A private comment, seen only by these colleagues. */
    private_to: people.optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({ action: z.literal("edit_comment"), network, comment: id, content: content(10_000) }),
  z.strictObject({ action: z.literal("like"), ...postOrComment }),
  z.strictObject({ action: z.literal("unlike"), ...postOrComment }),
  z.strictObject({ action: z.literal("follow"), network, post: id }),
  z.strictObject({ action: z.literal("unfollow"), network, post: id }),
  z.strictObject({ action: z.literal("bookmark"), network, post: id }),
  z.strictObject({ action: z.literal("unbookmark"), network, post: id }),
  z.strictObject({ action: z.literal("pin"), ...postOrComment, until: day.optional() }),
  z.strictObject({ action: z.literal("unpin"), ...postOrComment }),
  z.strictObject({ action: z.literal("share"), network, post: id, group: id.optional(), content: content(5_000).optional() }),
  z.strictObject({ action: z.literal("create_board"), network, name: z.string().min(1).max(50), description: z.string().max(200).optional(), members: people.optional() }),
  z.strictObject({ action: z.literal("add_section"), network, board: id, name: z.string().min(1).max(50), position: z.number().int().min(0).max(1000).optional() }),
  z.strictObject({
    action: z.literal("add_task"),
    network,
    board: id,
    section: id,
    title: z.string().min(1).max(3000),
    description: z.string().max(50_000).optional(),
    assignees: people.optional(),
    priority: z.enum(["None", "Low", "Medium", "High"]).optional(),
    start: when.optional(),
    due: when.optional(),
    time_zone,
    files: sentFiles.optional(),
  }),
  z.strictObject({
    action: z.literal("update_task"),
    network,
    task: id,
    /** One change per call, as Connect takes them. */
    title: z.string().min(1).max(3000).optional(),
    description: z.string().min(1).max(50_000).optional(),
    start: when.optional(),
    due: when.optional(),
    time_zone,
    priority: z.enum(["None", "Low", "Medium", "High"]).optional(),
    status: z.enum(["open", "started", "in_progress", "for_review"]).optional(),
    assign: people.optional(),
  }),
  z.strictObject({ action: z.literal("complete_task"), network, task: id }),
  z.strictObject({ action: z.literal("reopen_task"), network, task: id }),
  z.strictObject({ action: z.literal("move_task"), network, task: id, section: id, board: id.optional() }),
  z.strictObject({ action: z.literal("archive_task"), network, task: id }),
  z.strictObject({ action: z.literal("add_checklist"), network, task: id, items: z.array(z.string().min(1).max(3000)).min(1).max(25) }),
  z.strictObject({ action: z.literal("log_time"), network, task: id, from: moment, to: moment, time_zone, billable: z.boolean().optional() }),
  /** Files go on the task's post (its streamId, the `post` add_task gives back). */
  z.strictObject({ action: z.literal("attach_to_task"), network, post: id, files: sentFiles }),
  z.strictObject({ action: z.literal("follow_task"), network, task: id }),
  z.strictObject({ action: z.literal("add_task_follower"), network, task: id, person: id }),
  z.strictObject({
    action: z.literal("add_event"),
    network,
    title: z.string().min(1).max(3000),
    start: when,
    end: when.optional(),
    time_zone,
    all_day: z.boolean().optional(),
    description: z.string().max(10_000).optional(),
    location: z.string().max(250).optional(),
    group: id.optional(),
    invite: people.optional(),
    rsvp: z.boolean().optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({
    action: z.literal("update_event"),
    network,
    event: id,
    title: z.string().min(1).max(3000).optional(),
    start: when.optional(),
    end: when.optional(),
    time_zone,
    all_day: z.boolean().optional(),
    description: z.string().max(10_000).optional(),
    location: z.string().max(250).optional(),
    invite: people.optional(),
    rsvp: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("write_forum_post"),
    network,
    title: z.string().min(1).max(255),
    content: content(1_000_000),
    categories: z.array(id).max(10).optional(),
    /** Publish now; otherwise it's kept as a draft. */
    publish: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("edit_forum_post"), network, forum_post: id, title: z.string().min(1).max(255).optional(), content: content(1_000_000).optional() }),
  z.strictObject({ action: z.literal("publish_forum_post"), network, forum_post: id }),
  z.strictObject({ action: z.literal("create_manual"), network, name: z.string().min(1).max(100), description: z.string().max(500).optional() }),
  z.strictObject({ action: z.literal("publish_article"), network, article: id, publish: z.boolean(), note: z.string().max(5000).optional() }),
  z.strictObject({ action: z.literal("tag_article"), network, article: id, tag: id }),
  z.strictObject({ action: z.literal("untag_article"), network, article: id, tag: id }),
  z.strictObject({ action: z.literal("follow_manual"), network, manual: id }),
  z.strictObject({ action: z.literal("unfollow_manual"), network, manual: id }),
  z.strictObject({ action: z.literal("follow_article"), network, article: id }),
  z.strictObject({ action: z.literal("unfollow_article"), network, article: id }),
  z.strictObject({
    action: z.literal("create_group"),
    network,
    name: z.string().min(1).max(50),
    description: z.string().max(200).optional(),
    private: z.boolean().optional(),
    members: people.optional(),
  }),
  z.strictObject({ action: z.literal("join_group"), network, group: id }),
  z.strictObject({ action: z.literal("leave_group"), network, group: id }),
  z.strictObject({ action: z.literal("add_to_group"), network, group: id, people }),
  z.strictObject({ action: z.literal("add_to_board"), network, board: id, people }),
  z.strictObject({ action: z.literal("mark_notification_read"), network, notification: id }),
  z.strictObject({ action: z.literal("mark_all_notifications_read"), network }),

  // ── work and announce ──
  z.strictObject({
    action: z.literal("announce"),
    network,
    group: id,
    title,
    content: content(30_000),
    /** The last day it shows as an announcement. */
    until: day.optional(),
    no_comments: z.boolean().optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({
    action: z.literal("must_read"),
    network,
    post: id,
    due: day.optional(),
    button: z.string().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
  }),
  z.strictObject({ action: z.literal("remind_must_read"), network, post: id, person: id.optional() }),
  z.strictObject({
    action: z.literal("create_town_hall"),
    network,
    title: z.string().min(1).max(100),
    description: z.string().max(1000).optional(),
    start: moment,
    end: moment,
    time_zone,
    invite: people.optional(),
    invite_groups: z.array(id).min(1).max(20).optional(),
    panel: people.optional(),
    group: id.optional(),
    anyone_can_answer: z.boolean().optional(),
  }),
]);

export type ZohoConnectInput = z.infer<typeof zohoConnectInput>;
export type Action = ZohoConnectInput["action"];
export type In<A extends Action> = Extract<ZohoConnectInput, { action: A }>;

const READ_ACTIONS = new Set<Action>([
  "me",
  "networks",
  "people",
  "person",
  "feed",
  "group_posts",
  "post",
  "posts",
  "comments",
  "comment",
  "private_posts",
  "followed_posts",
  "bookmarked_posts",
  "mentions",
  "must_reads",
  "scheduled_posts",
  "search",
  "groups",
  "group_members",
  "boards",
  "board",
  "board_tasks",
  "task",
  "my_tasks",
  "all_tasks",
  "checklist",
  "time_sheet",
  "events",
  "event",
  "forum_posts",
  "forum_post",
  "town_halls",
  "town_hall",
  "town_hall_posts",
  "surveys",
  "manuals",
  "manual",
  "chapters",
  "article",
  "my_articles",
  "tags",
  "notifications",
  "notification_count",
  "download",
]);
const ANNOUNCE_ACTIONS = new Set<Action>(["announce", "must_read", "remind_must_read", "create_town_hall"]);

export const actionLevel = (a: Action): Level => (READ_ACTIONS.has(a) ? "read" : ANNOUNCE_ACTIONS.has(a) ? "work_announce" : "work");
