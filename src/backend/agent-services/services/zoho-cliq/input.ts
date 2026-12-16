/**
 * zoho-cliq/input.ts — what agents may ask for, one shape per action, and
 * the level each action needs.
 */

import { z } from "zod";

export const LEVELS = ["read", "work"] as const;
export type Level = (typeof LEVELS)[number];

/** Cliq's ids: digits, or letters, digits and "_" (chats "CT_…", channels "O…"/"T…"/"P…"). */
const id = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/, "must be a Cliq id")
  // An empty value written out as a word ("null") is no id.
  .refine((v) => !/^(null|undefined|none|nan)$/i.test(v), "must be a Cliq id, not an empty value");
/** A person: their Cliq id (digits) or one plain address. */
const userRef = z.string().regex(/^(\d{1,30}|[^\s@,;<>"'{}]{1,64}@[A-Za-z0-9.-]{1,253})$/, "must be a person's Cliq id or one email address");
/** Cliq's file ids are long hex strings. */
const fileId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/, "must be a Cliq file id");
const time = z.string().min(1).max(64);
const zone = z.string().min(1).max(64).optional();
const text = z.string().min(1).max(5000);

export const STAR_TYPES = ["important", "to_do", "note", "manager", "follow_up"] as const;

export const zohoCliqInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("me") }),
  z.strictObject({
    action: z.literal("chats"),
    kind: z.enum(["all", "direct", "group", "channel", "thread"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.strictObject({ action: z.literal("channels"), limit: z.number().int().min(1).max(100).optional(), next: z.string().max(500).optional() }),
  z.strictObject({ action: z.literal("members"), chat: id }),
  z.strictObject({
    action: z.literal("messages"),
    chat: id,
    since: time.optional(),
    before: time.optional(),
    limit: z.number().int().min(1).max(100).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("message"), chat: id, message: id }),
  z.strictObject({
    action: z.literal("search"),
    query: z.string().min(1).max(500),
    chats: z.array(id).max(5).optional(),
    since: time.optional(),
    before: time.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    next: z.string().max(500).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("mentions"), limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ action: z.literal("pinned"), chat: id }),
  z.strictObject({ action: z.literal("starred") }),
  z.strictObject({ action: z.literal("download"), file: fileId }),
  z.strictObject({ action: z.literal("people"), search: z.string().min(1).max(200).optional(), limit: z.number().int().min(1).max(100).optional() }),
  z.strictObject({ action: z.literal("person"), user: userRef }),
  z.strictObject({ action: z.literal("statuses") }),
  z.strictObject({ action: z.literal("reminders") }),

  // ── work ──
  z.strictObject({
    action: z.literal("post"),
    /** A chat (or a channel's chat), or one colleague by address. */
    chat: id.optional(),
    to: userRef.optional(),
    text,
    reply_to: id.optional(),
  }),
  z.strictObject({ action: z.literal("forward"), chat: id, messages: z.array(id).min(1).max(20), to_chats: z.array(id).min(1).max(10) }),
  z.strictObject({
    action: z.literal("send_file"),
    chat: id.optional(),
    to: userRef.optional(),
    file: z.strictObject({ slot: z.literal("file"), name: z.string().min(1).max(200) }),
    comment: z.string().max(5000).optional(),
  }),
  z.strictObject({ action: z.literal("edit"), chat: id, message: id, text }),
  z.strictObject({ action: z.literal("react"), chat: id, message: id, emoji: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal("unreact"), chat: id, message: id, emoji: z.string().min(1).max(64) }),
  z.strictObject({ action: z.literal("star"), chat: id, message: id, as: z.enum(STAR_TYPES).optional() }),
  z.strictObject({ action: z.literal("pin"), chat: id, message: id }),
  z.strictObject({ action: z.literal("mark_read"), chat: id, up_to: id }),
  z.strictObject({ action: z.literal("set_status"), status: id }),
  z.strictObject({
    action: z.literal("remind"),
    text: z.string().min(1).max(512).optional(),
    at: time,
    chat: id.optional(),
    message: id.optional(),
    time_zone: zone,
  }),
  z.strictObject({
    action: z.literal("update_reminder"),
    reminder: id,
    text: z.string().min(1).max(512).optional(),
    at: time.optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("complete_reminder"), reminder: id, done: z.boolean().optional() }),
  z.strictObject({
    action: z.literal("create_channel"),
    name: z.string().min(1).max(100),
    description: z.string().max(1000).optional(),
    /** Never "external". */
    level: z.enum(["organization", "team", "private"]),
    /** Team channels: the teams (ids) it belongs to. */
    teams: z.array(z.string().regex(/^\d{1,30}$/)).min(1).max(10).optional(),
    members: z.array(userRef).max(100).optional(),
  }),
  z.strictObject({ action: z.literal("create_group_chat"), title: z.string().min(1).max(100), members: z.array(userRef).min(1).max(50) }),
  z.strictObject({ action: z.literal("join_channel"), channel: id }),
  z.strictObject({ action: z.literal("leave_channel"), channel: id }),
  z.strictObject({
    action: z.literal("add_members"),
    channel: id.optional(),
    chat: id.optional(),
    members: z.array(userRef).min(1).max(100),
  }),
  z.strictObject({
    action: z.literal("remove_members"),
    channel: id.optional(),
    chat: id.optional(),
    members: z.array(userRef).min(1).max(100),
  }),
]);

export type ZohoCliqInput = z.infer<typeof zohoCliqInput>;
export type Action = ZohoCliqInput["action"];
export type In<A extends Action> = Extract<ZohoCliqInput, { action: A }>;

const READ_ACTIONS = new Set<Action>([
  "me",
  "chats",
  "channels",
  "members",
  "messages",
  "message",
  "search",
  "mentions",
  "pinned",
  "starred",
  "download",
  "people",
  "person",
  "statuses",
  "reminders",
]);

/** The level each action needs. */
export const actionLevel = (a: Action): Level => (READ_ACTIONS.has(a) ? "read" : "work");
