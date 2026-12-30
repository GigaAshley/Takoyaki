/**
 * gmail/input.ts — what agents may ask for, one shape per action, and the
 * level each action needs.
 */

import { z } from "zod";

export const LEVELS = ["read", "organize", "send_inside", "send_anywhere"] as const;
export type Level = (typeof LEVELS)[number];

/** Gmail's message and thread ids: hex. */
const id = z.string().regex(/^[0-9a-f]{6,32}$/i, "must be a Gmail message or thread id");
const ids = z.array(id).min(1).max(1000);
/** Draft and filter ids: Google's own short tokens. */
const token = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, "must be an id as Gmail gives it");
const address = z.string().min(3).max(254);
const addresses = z.array(address).max(100);
/** A label: its id ("Label_12", "INBOX") or its name ("Clients/Acme"). */
const labelRef = z.string().min(1).max(225);
const labelRefs = z.array(labelRef).max(50);
const time = z.string().min(1).max(64);
const zone = z.string().min(1).max(64).optional();
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/** Files the agent sent with the request, in slots file1..file8, with their real names. */
const sentFiles = z
  .array(z.strictObject({ slot: z.string().regex(/^file[1-8]$/), name: z.string().min(1).max(255) }))
  .max(8)
  .optional();

/** Messages or whole conversations: exactly one of them. */
const targets = { messages: ids.optional(), threads: ids.optional() };

const compose = {
  kind: z.enum(["new", "reply", "reply_all", "forward"]),
  /** Reply / reply_all / forward: the message answered or forwarded. */
  message: id.optional(),
  to: addresses.optional(),
  cc: addresses.optional(),
  bcc: addresses.optional(),
  subject: z.string().max(998).optional(),
  text: z.string().max(2_000_000).optional(),
  html: z.string().max(2_000_000).optional(),
  /** One of the person's own send-as addresses. */
  from: address.optional(),
  /** Forward: carry the original's attachments (default true). */
  include_attachments: z.boolean().optional(),
  attachments: sentFiles,
  time_zone: zone,
};

export const gmailInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("account"), time_zone: zone }),
  z.strictObject({ action: z.literal("labels") }),
  z.strictObject({
    action: z.literal("list"),
    /** Gmail's own search, as typed in Gmail ("from:sam has:attachment newer_than:7d"). */
    query: z.string().min(1).max(2000).optional(),
    labels: labelRefs.optional(),
    unread: z.boolean().optional(),
    starred: z.boolean().optional(),
    with_attachments: z.boolean().optional(),
    include_spam_trash: z.boolean().optional(),
    /** Conversations instead of single messages. */
    threads: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    page: z.string().min(1).max(500).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("thread"), thread: id, time_zone: zone }),
  z.strictObject({ action: z.literal("read"), message: id, time_zone: zone }),
  z.strictObject({
    action: z.literal("attachments"),
    message: id,
    /** Only these parts (the part ids read lists). */
    only: z.array(z.string().regex(/^[0-9.]{1,40}$/)).min(1).max(50).optional(),
  }),
  z.strictObject({ action: z.literal("original"), message: id }),
  z.strictObject({
    action: z.literal("drafts"),
    query: z.string().min(1).max(2000).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    page: z.string().min(1).max(500).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("filters") }),

  // ── organize ──
  z.strictObject({ action: z.literal("mark"), ...targets, as: z.enum(["read", "unread"]) }),
  z.strictObject({ action: z.literal("star"), ...targets, on: z.boolean() }),
  z.strictObject({ action: z.literal("important"), ...targets, on: z.boolean() }),
  z.strictObject({ action: z.literal("label"), ...targets, add: labelRefs.optional(), remove: labelRefs.optional() }),
  z.strictObject({ action: z.literal("archive"), ...targets }),
  z.strictObject({ action: z.literal("unarchive"), ...targets }),
  z.strictObject({ action: z.literal("spam"), ...targets }),
  z.strictObject({ action: z.literal("not_spam"), ...targets }),
  z.strictObject({ action: z.literal("trash"), ...targets }),
  z.strictObject({ action: z.literal("untrash"), ...targets }),
  z.strictObject({
    action: z.literal("create_label"),
    name: z.string().min(1).max(225),
    text_color: color.optional(),
    background_color: color.optional(),
    show_in_label_list: z.enum(["show", "show_if_unread", "hide"]).optional(),
    show_in_message_list: z.enum(["show", "hide"]).optional(),
  }),
  z.strictObject({
    action: z.literal("update_label"),
    label: labelRef,
    name: z.string().min(1).max(225).optional(),
    text_color: color.optional(),
    background_color: color.optional(),
    show_in_label_list: z.enum(["show", "show_if_unread", "hide"]).optional(),
    show_in_message_list: z.enum(["show", "hide"]).optional(),
  }),
  z.strictObject({ action: z.literal("delete_label"), label: labelRef }),
  z.strictObject({
    action: z.literal("create_filter"),
    match: z.strictObject({
      from: z.string().min(1).max(1000).optional(),
      to: z.string().min(1).max(1000).optional(),
      subject: z.string().min(1).max(1000).optional(),
      /** Gmail search words the mail has. */
      query: z.string().min(1).max(1500).optional(),
      /** Gmail search words it doesn't have. */
      not_query: z.string().min(1).max(1500).optional(),
      has_attachment: z.boolean().optional(),
      exclude_chats: z.boolean().optional(),
      size_over: z.number().int().min(1).optional(),
      size_under: z.number().int().min(1).optional(),
    }),
    then: z.strictObject({
      add_labels: labelRefs.optional(),
      remove_labels: labelRefs.optional(),
      archive: z.boolean().optional(),
      mark_read: z.boolean().optional(),
      star: z.boolean().optional(),
      /** true: always important; false: never important. */
      important: z.boolean().optional(),
      trash: z.boolean().optional(),
      never_spam: z.boolean().optional(),
    }),
  }),
  z.strictObject({ action: z.literal("delete_filter"), filter: token }),
  z.strictObject({
    action: z.literal("out_of_office"),
    subject: z.string().max(500).optional(),
    text: z.string().min(1).max(20_000).optional(),
    html: z.string().min(1).max(100_000).optional(),
    from: time.optional(),
    to: time.optional(),
    /** inside: the organisation only; contacts: the person's contacts; everyone. */
    audience: z.enum(["inside", "contacts", "everyone"]).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("clear_out_of_office") }),
  z.strictObject({
    action: z.literal("set_signature"),
    /** Which of their send-as addresses (default: their main one). */
    address: address.optional(),
    text: z.string().max(10_000).optional(),
    html: z.string().max(10_000).optional(),
  }),
  z.strictObject({ action: z.literal("draft"), ...compose, /** Replace this draft. */ draft: token.optional() }),

  // ── send ──
  z.strictObject({ action: z.literal("send"), ...compose }),
  z.strictObject({ action: z.literal("send_draft"), draft: token, time_zone: zone }),
]);

export type GmailInput = z.output<typeof gmailInput>;
export type Action = GmailInput["action"];
export type ComposeInput = Extract<GmailInput, { action: "draft" | "send" }>;

/** The lowest level each action needs. Sending is checked again per recipient. */
export const ACTION_LEVEL: Record<Action, Level> = {
  account: "read",
  labels: "read",
  list: "read",
  thread: "read",
  read: "read",
  attachments: "read",
  original: "read",
  drafts: "read",
  filters: "read",
  mark: "organize",
  star: "organize",
  important: "organize",
  label: "organize",
  archive: "organize",
  unarchive: "organize",
  spam: "organize",
  not_spam: "organize",
  trash: "organize",
  untrash: "organize",
  create_label: "organize",
  update_label: "organize",
  delete_label: "organize",
  create_filter: "organize",
  delete_filter: "organize",
  out_of_office: "organize",
  clear_out_of_office: "organize",
  set_signature: "organize",
  draft: "organize",
  send: "send_inside",
  send_draft: "send_inside",
};
