/**
 * zoho-mail/input.ts — what agents may ask for, one shape per action, and
 * the level each action needs.
 */

import { z } from "zod";

export const LEVELS = ["read", "organize", "send_inside", "send_anywhere"] as const;
export type Level = (typeof LEVELS)[number];

const id = z.string().regex(/^\d{1,25}$/, "must be a Zoho id (digits)");
const ids = z.array(id).min(1).max(100);
const address = z.string().min(3).max(254);
const addresses = z.array(address).max(100);
/** A folder: its id, its path ("Inbox/Clients") or its name. */
const folderRef = z.string().min(1).max(500);
const time = z.string().min(1).max(64);
const zone = z.string().min(1).max(64).optional();

/** Files the agent sent with the request, in slots file1..file8, with their real names. */
const sentFiles = z
  .array(z.strictObject({ slot: z.string().regex(/^file[1-8]$/), name: z.string().min(1).max(255) }))
  .max(8)
  .optional();

const compose = {
  kind: z.enum(["new", "reply", "reply_all", "forward"]),
  /** Reply / reply_all / forward: the message and its folder. */
  message: id.optional(),
  folder: id.optional(),
  to: addresses.optional(),
  cc: addresses.optional(),
  bcc: addresses.optional(),
  subject: z.string().max(998).optional(),
  text: z.string().max(2_000_000).optional(),
  html: z.string().max(2_000_000).optional(),
  /** One of the person's own addresses. */
  from: address.optional(),
  /** Forward: carry the original's attachments (default true). */
  include_attachments: z.boolean().optional(),
  attachments: sentFiles,
  time_zone: zone,
};

export const zohoMailInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("account"), time_zone: zone }),
  z.strictObject({ action: z.literal("folders") }),
  z.strictObject({ action: z.literal("labels") }),
  z.strictObject({
    action: z.literal("list"),
    folder: folderRef.optional(),
    thread: id.optional(),
    label: id.optional(),
    unread: z.boolean().optional(),
    flagged: z.boolean().optional(),
    with_attachments: z.boolean().optional(),
    include_archived: z.boolean().optional(),
    since: time.optional(),
    limit: z.number().int().min(1).max(200).optional(),
    start: z.number().int().min(1).max(100_000).optional(),
    time_zone: zone,
  }),
  z.strictObject({
    action: z.literal("search"),
    query: z.string().min(1).max(2000),
    before: time.optional(),
    limit: z.number().int().min(1).max(200).optional(),
    start: z.number().int().min(1).max(100_000).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("read"), message: id, folder: id, time_zone: zone }),
  z.strictObject({
    action: z.literal("attachments"),
    message: id,
    folder: id,
    /** Only these attachment ids (default: every attachment and inline picture). */
    only: z.array(z.string().min(1).max(200)).max(50).optional(),
  }),
  z.strictObject({ action: z.literal("original"), message: id }),

  // ── organize ──
  z.strictObject({ action: z.literal("mark"), messages: ids, as: z.enum(["read", "unread"]) }),
  z.strictObject({ action: z.literal("flag"), messages: ids, flag: z.enum(["important", "follow_up", "info", "none"]) }),
  z.strictObject({ action: z.literal("move"), messages: ids, to_folder: folderRef }),
  z.strictObject({ action: z.literal("archive"), messages: ids }),
  z.strictObject({ action: z.literal("unarchive"), messages: ids }),
  z.strictObject({
    action: z.literal("label"),
    messages: ids,
    add: z.array(id).max(50).optional(),
    remove: z.array(id).max(50).optional(),
    remove_all: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("spam"), messages: ids }),
  z.strictObject({ action: z.literal("not_spam"), messages: ids }),
  z.strictObject({ action: z.literal("trash"), messages: ids, folder: id }),
  z.strictObject({ action: z.literal("create_folder"), name: z.string().min(1).max(200), parent: folderRef.optional() }),
  z.strictObject({ action: z.literal("rename_folder"), folder: folderRef, name: z.string().min(1).max(200) }),
  z.strictObject({ action: z.literal("move_folder"), folder: folderRef, parent: folderRef }),
  z.strictObject({
    action: z.literal("create_label"),
    name: z.string().min(1).max(200),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
  z.strictObject({
    action: z.literal("update_label"),
    label: id,
    name: z.string().min(1).max(200).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  }),
  z.strictObject({ action: z.literal("delete_label"), label: id }),
  z.strictObject({
    action: z.literal("out_of_office"),
    from: time,
    to: time,
    subject: z.string().min(1).max(500),
    text: z.string().min(1).max(20_000),
    audience: z.enum(["everyone", "inside", "outside", "outside_contacts", "outside_non_contacts"]).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("clear_out_of_office") }),
  z.strictObject({
    action: z.literal("set_signature"),
    /** Update this signature; absent adds a new one. */
    id: id.optional(),
    name: z.string().min(1).max(200),
    text: z.string().max(20_000).optional(),
    html: z.string().max(100_000).optional(),
    position: z.enum(["below_quote", "above_quote"]).optional(),
  }),
  z.strictObject({ action: z.literal("delete_signature"), id }),
  z.strictObject({ action: z.literal("draft"), ...compose }),

  // ── send ──
  z.strictObject({ action: z.literal("send"), ...compose, send_at: time.optional() }),
]);

export type ZohoMailInput = z.output<typeof zohoMailInput>;
export type Action = ZohoMailInput["action"];
export type ComposeInput = Extract<ZohoMailInput, { action: "draft" | "send" }>;

/** The lowest level each action needs. Sending is checked again per recipient. */
export const ACTION_LEVEL: Record<Action, Level> = {
  account: "read",
  folders: "read",
  labels: "read",
  list: "read",
  search: "read",
  read: "read",
  attachments: "read",
  original: "read",
  mark: "organize",
  flag: "organize",
  move: "organize",
  archive: "organize",
  unarchive: "organize",
  label: "organize",
  spam: "organize",
  not_spam: "organize",
  trash: "organize",
  create_folder: "organize",
  rename_folder: "organize",
  move_folder: "organize",
  create_label: "organize",
  update_label: "organize",
  delete_label: "organize",
  out_of_office: "organize",
  clear_out_of_office: "organize",
  set_signature: "organize",
  delete_signature: "organize",
  draft: "organize",
  send: "send_inside",
};
