/**
 * zoho-crm/input.ts — what agents may ask for, one shape per action, and the
 * level each action needs.
 *
 * Every change names one record: nothing here takes a list of records to
 * change at once.
 */

import { z } from "zod";
import { plainAddress } from "../../zoho/domains.js";

export const LEVELS = ["read", "work", "work_email"] as const;
export type Level = (typeof LEVELS)[number];

/** A module's or related list's API name, e.g. Leads, Deals, My_Custom_Module. */
const apiName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/, "must be an API name like Leads or Deals (see modules)");
/** A record, note, attachment, user, template or file id: digits. */
const id = z.string().regex(/^\d{1,30}$/, "must be an id (digits)");
const fieldName = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/, "must be a field's API name (see fields)");
const fieldList = z.array(fieldName).min(1).max(50);
const perPage = z.number().int().min(1).max(200).optional();
const pageToken = z.string().regex(/^[A-Za-z0-9_\-.=]{1,500}$/, "must be the next_page_token from the last answer").optional();
const address = z.string().refine((a) => plainAddress(a) !== null, "must be one plain email address");
/** Files sent with the request (--file, up to five), in slots file1..file5, with their real names; the command fills this in. */
const sentFiles = z
  .array(z.strictObject({ slot: z.string().regex(/^file[1-5]$/), name: z.string().min(1).max(200) }))
  .min(1)
  .max(5)
  .refine((f) => new Set(f.map((x) => x.slot)).size === f.length, "each file has its own slot");

/**
 * A record's fields to set, by API name. Never the record's id or CRM's own
 * $-prefixed fields; at most 200 fields and 100 KB.
 */
const recordFields = z
  .record(fieldName, z.unknown())
  .refine((f) => Object.keys(f).length >= 1 && Object.keys(f).length <= 200, "give between 1 and 200 fields")
  .refine((f) => !Object.keys(f).some((k) => k.toLowerCase() === "id"), "a record's id can't be set")
  .refine((f) => JSON.stringify(f).length <= 100_000, "the fields are too large (100 KB at most)");

export const zohoCrmInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("me") }),
  z.strictObject({ action: z.literal("modules") }),
  z.strictObject({ action: z.literal("fields"), module: apiName }),
  z.strictObject({ action: z.literal("related_lists"), module: apiName }),
  z.strictObject({ action: z.literal("users"), search: z.string().min(1).max(100).optional(), page: z.number().int().min(1).max(50).optional() }),
  z.strictObject({
    action: z.literal("records"),
    module: apiName,
    fields: fieldList.optional(),
    sort_by: z.enum(["id", "Created_Time", "Modified_Time"]).optional(),
    sort_order: z.enum(["asc", "desc"]).optional(),
    per_page: perPage,
    page: z.number().int().min(1).max(10).optional(),
    next_page_token: pageToken,
  }),
  z.strictObject({ action: z.literal("record"), module: apiName, id }),
  z.strictObject({
    action: z.literal("search"),
    module: apiName,
    criteria: z.string().min(3).max(2000).optional(),
    word: z.string().min(2).max(200).optional(),
    email: address.optional(),
    phone: z.string().regex(/^[0-9+()\-. ]{3,30}$/, "must be a phone number").optional(),
    per_page: perPage,
    page: z.number().int().min(1).max(10).optional(),
  }),
  z.strictObject({
    action: z.literal("query"),
    /** A COQL select, without LIMIT: pages of 200 come from `page`. */
    query: z.string().min(10).max(5000),
    page: z.number().int().min(1).max(500).optional(),
  }),
  z.strictObject({
    action: z.literal("related"),
    module: apiName,
    id,
    related: apiName,
    fields: fieldList.optional(),
    per_page: perPage,
    page: z.number().int().min(1).max(10).optional(),
    next_page_token: pageToken,
  }),
  z.strictObject({ action: z.literal("notes"), module: apiName, id, page: z.number().int().min(1).max(10).optional() }),
  z.strictObject({ action: z.literal("attachments"), module: apiName, id }),
  z.strictObject({ action: z.literal("download"), module: apiName, id, attachment: id }),
  z.strictObject({ action: z.literal("deleted"), module: apiName, page: z.number().int().min(1).max(50).optional() }),

  // ── work ──
  z.strictObject({ action: z.literal("create_record"), module: apiName, fields: recordFields }),
  z.strictObject({ action: z.literal("update_record"), module: apiName, id, fields: recordFields }),
  z.strictObject({
    action: z.literal("convert_lead"),
    lead: id,
    /** Add to an existing account or contact instead of making new ones. */
    account: id.optional(),
    contact: id.optional(),
    /** Also make a deal: these plus any other Deals fields its layout needs (see fields). */
    deal: z
      .object({
        Deal_Name: z.string().min(1).max(255),
        Closing_Date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date like 2026-12-31"),
        Stage: z.string().min(1).max(120),
        Pipeline: z.string().min(1).max(120).optional(),
        Amount: z.number().min(0).optional(),
      })
      .catchall(z.unknown())
      .refine((d) => Object.keys(d).every((k) => fieldName.safeParse(k).success), "each deal field must be a field's API name")
      .refine((d) => !Object.keys(d).some((k) => k.toLowerCase() === "id"), "a record's id can't be set")
      .refine((d) => Object.keys(d).length <= 200 && JSON.stringify(d).length <= 100_000, "the deal's fields are too large")
      .optional(),
    /** The colleague (user id) who owns what's made. */
    owner: id.optional(),
    overwrite: z.boolean().optional(),
    move_attachments_to: z.enum(["Contacts", "Accounts", "Deals"]).optional(),
    notify_lead_owner: z.boolean().optional(),
    notify_new_owner: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("add_note"),
    module: apiName,
    id,
    title: z.string().min(1).max(120).optional(),
    content: z.string().min(1).max(32_000),
  }),
  z.strictObject({
    action: z.literal("update_note"),
    note: id,
    title: z.string().min(1).max(120).optional(),
    content: z.string().min(1).max(32_000).optional(),
  }),
  z.strictObject({
    action: z.literal("add_attachment"),
    module: apiName,
    id,
    /** A link to attach instead of a file. */
    link: z.string().url().max(1000).refine((u) => /^https?:\/\//i.test(u), "must be an http(s) link").optional(),
    title: z.string().min(1).max(200).optional(),
    /** The file to attach (one, sent with --file). */
    files: sentFiles.optional(),
  }),
  z.strictObject({ action: z.literal("link"), module: apiName, id, related: apiName, related_id: id, fields: recordFields.optional() }),
  z.strictObject({ action: z.literal("unlink"), module: apiName, id, related: apiName, related_id: id }),
  z.strictObject({ action: z.literal("delete_record"), module: apiName, id }),
  z.strictObject({ action: z.literal("restore"), id }),

  // ── work and email ──
  z.strictObject({ action: z.literal("from_addresses") }),
  z.strictObject({ action: z.literal("email_templates"), module: apiName.optional() }),
  z.strictObject({
    action: z.literal("send_email"),
    module: apiName,
    id,
    /** One of the person's own from_addresses (default: their primary). */
    from: address.optional(),
    /** Default: the record's own email address. */
    to: z.array(address).min(1).max(10).optional(),
    cc: z.array(address).max(10).optional(),
    subject: z.string().min(1).max(500).optional(),
    content: z.string().min(1).max(100_000).optional(),
    format: z.enum(["html", "text"]).optional(),
    template: id.optional(),
    /** Files to attach (up to five, 10 MB in all, sent with --file). */
    files: sentFiles.optional(),
  }),
]);

export type ZohoCrmInput = z.infer<typeof zohoCrmInput>;
export type Action = ZohoCrmInput["action"];
export type In<A extends Action> = Extract<ZohoCrmInput, { action: A }>;

const READ_ACTIONS = new Set<Action>([
  "me",
  "modules",
  "fields",
  "related_lists",
  "users",
  "records",
  "record",
  "search",
  "query",
  "related",
  "notes",
  "attachments",
  "download",
  "deleted",
]);
const EMAIL_ACTIONS = new Set<Action>(["from_addresses", "email_templates", "send_email"]);

export const actionLevel = (a: Action): Level => (READ_ACTIONS.has(a) ? "read" : EMAIL_ACTIONS.has(a) ? "work_email" : "work");
