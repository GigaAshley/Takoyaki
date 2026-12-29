/**
 * zoho-desk/input.ts — what agents may ask for, one shape per action, and the
 * level each action needs.
 *
 * Desk is laid out the same way for every kind of record (tickets, contacts,
 * accounts, products, tasks, calls, events, ...), so reading and changing
 * name a kind and an id rather than having an action per kind. Every change
 * names one record: nothing here takes a list of records to change at once.
 *
 * Some actions sit at Work or at Work and reply depending on what they ask
 * for (a public comment, notifying the contact, publishing an article): the
 * handler checks those against the person's level once the input is known.
 */

import { z } from "zod";
import { plainAddress } from "../../zoho/domains.js";

export const LEVELS = ["read", "work", "work_reply"] as const;
export type Level = (typeof LEVELS)[number];

/** Kinds of record that can be listed, and where Desk keeps each. */
export const LIST_PATHS = {
  tickets: "/tickets",
  archived_tickets: "/tickets/archivedTickets",
  contacts: "/contacts",
  accounts: "/accounts",
  products: "/products",
  tasks: "/tasks",
  calls: "/calls",
  events: "/events",
  articles: "/articles",
  kb_categories: "/kbRootCategories",
  departments: "/departments",
  agents: "/agents",
  teams: "/teams",
  chats: "/im/sessions",
  templates: "/templates",
  views: "/views",
  fields: "/organizationFields",
  recycle_bin: "/recycleBin",
} as const;
export type ListKind = keyof typeof LIST_PATHS;

/** Kinds of record that can be read one at a time. */
export const GET_PATHS = {
  tickets: "/tickets",
  contacts: "/contacts",
  accounts: "/accounts",
  products: "/products",
  tasks: "/tasks",
  calls: "/calls",
  events: "/events",
  articles: "/articles",
  kb_categories: "/kbRootCategories",
  departments: "/departments",
  agents: "/agents",
  teams: "/teams",
  chats: "/im/sessions",
  templates: "/templates",
} as const;
export type GetKind = keyof typeof GET_PATHS;

/** Kinds that have their own search. */
export const SEARCH_PATHS = {
  tickets: "/tickets/search",
  contacts: "/contacts/search",
  accounts: "/accounts/search",
  products: "/products/search",
  tasks: "/tasks/search",
  calls: "/calls/search",
  events: "/events/search",
  activities: "/activities/search",
  articles: "/articles/search",
  tags: "/tags/search",
  chat_messages: "/im/messages/search",
  everything: "/search",
} as const;
export type SearchKind = keyof typeof SEARCH_PATHS;

/** What can be read about one record, by kind, and where Desk keeps it. */
export const RELATED_PATHS = {
  tickets: {
    threads: "threads",
    latest_thread: "latestThread",
    conversations: "conversations",
    comments: "comments",
    attachments: "attachments",
    history: "History",
    time_entries: "timeEntry",
    time_summary: "timeEntrySummation",
    timer: "timer",
    approvals: "approvals",
    followers: "followers",
    tasks: "tasks",
    calls: "calls",
    events: "events",
    activities: "activities",
    resolution: "resolution",
    resolution_history: "resolutionHistory",
    blueprint: "blueprint",
    tags: "tags",
    article_suggestions: "articleSuggestion",
  },
  contacts: {
    tickets: "tickets",
    accounts: "accounts",
    products: "products",
    comments: "comments",
    attachments: "attachments",
    history: "history",
    followers: "followers",
    time_entries: "timeEntry",
    statistics: "statistics",
  },
  accounts: {
    tickets: "tickets",
    contacts: "contacts",
    products: "products",
    comments: "comments",
    attachments: "attachments",
    history: "history",
    followers: "followers",
    time_entries: "timeEntry",
    contracts: "contracts",
  },
  products: { tickets: "tickets", accounts: "accounts", contacts: "contacts", attachments: "attachments" },
  tasks: { comments: "comments", attachments: "attachments", time_entries: "timeEntry", timer: "timer" },
  calls: { comments: "comments", attachments: "attachments" },
  events: { comments: "comments", attachments: "attachments" },
  articles: { translations: "translations", history: "history" },
  kb_categories: { tree: "categoryTree", sections: "sections" },
  departments: { agents: "agents", teams: "teams" },
  teams: { members: "members" },
  chats: { messages: "messages", attachments: "attachments", tickets: "tickets" },
} as const;
export type RelatedKind = keyof typeof RELATED_PATHS;

/** Kinds that agents create, change and delete into the Recycle Bin. */
export const RECORD_KINDS = ["tickets", "contacts", "accounts", "products", "tasks", "calls", "events"] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];
/** Kinds whose records take comments. */
export const COMMENT_KINDS = ["tickets", "contacts", "accounts", "tasks", "calls", "events"] as const;
/** Kinds whose records take attachments. */
export const ATTACH_KINDS = ["tickets", "contacts", "accounts", "products", "tasks", "calls", "events"] as const;
/** Kinds a person follows. */
export const FOLLOW_KINDS = ["tickets", "contacts", "accounts"] as const;
/** Kinds with time entries and timers. */
export const TIMED_KINDS = ["tickets", "tasks"] as const;

/** A record, thread, comment, attachment, agent, department or other id: digits. */
const id = z.string().regex(/^\d{1,30}$/, "must be an id (digits)");
/** Desk's own query parameters for a list or search, by name, e.g. {"departmentId":"…","status":"Open","limit":50}. */
const params = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,60}$/, "must be a parameter name from Desk's documentation"), z.union([z.string().max(2000), z.number(), z.boolean()]))
  .refine((p) => Object.keys(p).length <= 40, "at most 40 parameters")
  .optional();
const address = z.string().refine((a) => plainAddress(a) !== null, "must be one plain email address");
const addresses = z.array(address).max(20);
/** Files sent with the request (--file, up to five), in slots file1..file5, with their real names; the command fills this in. */
const sentFiles = z
  .array(z.strictObject({ slot: z.string().regex(/^file[1-5]$/), name: z.string().min(1).max(200) }))
  .min(1)
  .max(5)
  .refine((f) => new Set(f.map((x) => x.slot)).size === f.length, "each file has its own slot");

const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/, "must be a field's API name (see fields)");
/**
 * A record's fields to set, by API name (custom fields under "cf"). Never
 * the record's id; at most 200 fields and 100 KB.
 */
const recordFields = z
  .record(fieldName, z.unknown())
  .refine((f) => Object.keys(f).length >= 1 && Object.keys(f).length <= 200, "give between 1 and 200 fields")
  .refine((f) => !Object.keys(f).some((k) => k.toLowerCase() === "id"), "a record's id can't be set")
  .refine((f) => JSON.stringify(f).length <= 100_000, "the fields are too large (100 KB at most)");

const contentType = z.enum(["plainText", "html"]).optional();

export const zohoDeskInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("me") }),
  z.strictObject({ action: z.literal("list"), kind: z.enum(Object.keys(LIST_PATHS) as [ListKind, ...ListKind[]]), params }),
  z.strictObject({ action: z.literal("get"), kind: z.enum(Object.keys(GET_PATHS) as [GetKind, ...GetKind[]]), id, params }),
  z.strictObject({ action: z.literal("search"), kind: z.enum(Object.keys(SEARCH_PATHS) as [SearchKind, ...SearchKind[]]), params }),
  z.strictObject({
    action: z.literal("related"),
    kind: z.enum(Object.keys(RELATED_PATHS) as [RelatedKind, ...RelatedKind[]]),
    id,
    what: z.string().regex(/^[a-z_]{2,40}$/, "must be one of the kind's related lists (see the skill)"),
    params,
  }),
  z.strictObject({ action: z.literal("thread"), ticket: id, thread: id, plain_text: z.boolean().optional() }),
  z.strictObject({ action: z.literal("article"), article: id, locale: z.string().regex(/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})?$/, "must be a locale like en or en-us").optional() }),
  /** A file from an answer: its href (a Desk address on this person's Desk), as Desk gave it. */
  z.strictObject({ action: z.literal("download"), href: z.string().url().max(2000) }),
  z.strictObject({ action: z.literal("from_addresses"), department: id }),

  // ── work (some parts need Work and reply; see the handler) ──
  z.strictObject({
    action: z.literal("create"),
    kind: z.enum(RECORD_KINDS),
    fields: recordFields,
  }),
  z.strictObject({
    action: z.literal("update"),
    kind: z.enum([...RECORD_KINDS, "chats"]),
    id,
    fields: recordFields,
    /** Tickets only: let Desk send its closure email to the contact when this closes the ticket (Work and reply). */
    notify_contact: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("comment"),
    kind: z.enum(COMMENT_KINDS),
    id,
    content: z.string().min(1).max(32_000),
    content_type: contentType,
    /** Tickets only: the contact sees it (Work and reply). */
    public: z.boolean().optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({
    action: z.literal("update_comment"),
    kind: z.enum(COMMENT_KINDS),
    id,
    comment: id,
    content: z.string().min(1).max(32_000),
    content_type: contentType,
  }),
  z.strictObject({
    action: z.literal("attach"),
    kind: z.enum(ATTACH_KINDS),
    id,
    /** Tickets only: the contact sees it (Work and reply). */
    public: z.boolean().optional(),
    files: sentFiles,
  }),
  z.strictObject({ action: z.literal("tag"), ticket: id, tags: z.array(z.string().min(1).max(100)).min(1).max(20) }),
  z.strictObject({ action: z.literal("untag"), ticket: id, tags: z.array(z.string().min(1).max(100)).min(1).max(20) }),
  z.strictObject({
    action: z.literal("add_time"),
    kind: z.enum(TIMED_KINDS),
    id,
    /** executedTime (when the work started) plus hoursSpent, minutesSpent, description, isBillable, ... */
    fields: recordFields,
  }),
  z.strictObject({ action: z.literal("update_time"), kind: z.enum(TIMED_KINDS), id, entry: id, fields: recordFields }),
  z.strictObject({ action: z.literal("timer"), kind: z.enum(TIMED_KINDS), id, timer: z.enum(["start", "pause", "resume", "stop"]) }),
  z.strictObject({
    action: z.literal("resolution"),
    ticket: id,
    content: z.string().min(1).max(65_535),
    /** Desk emails the resolution to the contact (Work and reply). */
    notify_contact: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("follow"), kind: z.enum(FOLLOW_KINDS), id }),
  z.strictObject({ action: z.literal("unfollow"), kind: z.enum(FOLLOW_KINDS), id }),
  z.strictObject({ action: z.literal("move"), ticket: id, department: id }),
  z.strictObject({
    action: z.literal("request_approval"),
    ticket: id,
    approvers: z.array(id).min(1).max(10),
    subject: z.string().min(1).max(1000),
    description: z.string().max(10_000).optional(),
  }),
  z.strictObject({ action: z.literal("answer_approval"), ticket: id, approval: id, answer: z.enum(["Approved", "Rejected"]) }),
  z.strictObject({
    action: z.literal("transition"),
    ticket: id,
    transition: id,
    /** What the step asks for, as its form (related blueprint) describes: FIELD_UPDATE, COMMENT, RESOLUTION, APPROVAL, ATTACHMENT, REPLY. */
    parts: z
      .strictObject(Object.fromEntries(["FIELD_UPDATE", "COMMENT", "RESOLUTION", "APPROVAL", "ATTACHMENT", "REPLY", "SHARING"].map((k) => [k, z.record(z.string(), z.unknown()).optional()])))
      .optional(),
  }),
  z.strictObject({
    action: z.literal("draft_reply"),
    ticket: id,
    /** Update this draft instead of starting one. */
    draft: id.optional(),
    content: z.string().min(1).max(1_000_000),
    content_type: contentType,
    channel: z.string().regex(/^[A-Z_]{2,40}$/).optional(),
    from: address.optional(),
    to: addresses.optional(),
    cc: addresses.optional(),
    bcc: addresses.optional(),
    in_reply_to: id.optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({ action: z.literal("link"), kind: z.enum(["contacts", "accounts"]), id, to: z.enum(["accounts", "products"]), ids: z.array(id).min(1).max(10) }),
  z.strictObject({ action: z.literal("unlink"), kind: z.enum(["contacts", "accounts"]), id, to: z.enum(["accounts", "products"]), ids: z.array(id).min(1).max(10) }),
  z.strictObject({ action: z.literal("delete"), kind: z.enum([...RECORD_KINDS, "articles"]), id }),
  z.strictObject({ action: z.literal("restore"), id }),
  z.strictObject({
    action: z.literal("write_article"),
    /** Change this article instead of writing a new one. */
    article: id.optional(),
    /** Draft or Review at Work; Published (or changing a published article) needs Work and reply. */
    status: z.enum(["Draft", "Review", "Published", "Unpublished"]).optional(),
    /** categoryId, title, answer, permission, tags, ... */
    fields: recordFields,
  }),

  // ── work and reply ──
  z.strictObject({
    action: z.literal("reply"),
    ticket: id,
    content: z.string().min(1).max(1_000_000),
    content_type: contentType,
    /** Default EMAIL; the ticket's own channel otherwise (FACEBOOK, TWITTER, ...). */
    channel: z.string().regex(/^[A-Z_]{2,40}$/).optional(),
    /** One of the department's reply addresses (from_addresses); default its usual one. */
    from: address.optional(),
    /** Default: the ticket's contact. */
    to: addresses.optional(),
    cc: addresses.optional(),
    bcc: addresses.optional(),
    in_reply_to: id.optional(),
    /** Send it on to someone new, rather than answer. */
    forward: z.boolean().optional(),
    /** Set the ticket's status with the reply, e.g. Closed. */
    status: z.string().min(1).max(120).optional(),
    files: sentFiles.optional(),
  }),
  z.strictObject({ action: z.literal("chat_message"), chat: id, message: z.string().min(1).max(5000), reply_to: id.optional() }),
]);

export type ZohoDeskInput = z.infer<typeof zohoDeskInput>;
export type Action = ZohoDeskInput["action"];
export type In<A extends Action> = Extract<ZohoDeskInput, { action: A }>;

const READ_ACTIONS = new Set<Action>(["me", "list", "get", "search", "related", "thread", "article", "download"]);
const REPLY_ACTIONS = new Set<Action>(["reply", "chat_message", "from_addresses"]);

/** The least each action needs; some need more for what they ask (see the handler). */
export const actionLevel = (a: Action): Level => (READ_ACTIONS.has(a) ? "read" : REPLY_ACTIONS.has(a) ? "work_reply" : "work");
