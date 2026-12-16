/**
 * zoho-workdrive/input.ts — what agents may ask for, one shape per action,
 * and the level each action needs.
 */

import { z } from "zod";

export const LEVELS = ["read", "work"] as const;
export type Level = (typeof LEVELS)[number];

/** WorkDrive's ids: opaque letters and digits (some with a "-" part, e.g. comments and labels). */
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,120}$/, "must be a WorkDrive id");
const ids = z.array(id).min(1).max(50);
/** A folder: its id, or one of the places every person has. */
export const PLACES = ["my_folders", "shared_with_me", "recent", "favorites"] as const;
const folderRef = z.union([z.enum(PLACES), id]);
const time = z.string().min(1).max(64);
const zone = z.string().min(1).max(64).optional();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date like 2026-12-31");
const name = z.string().min(1).max(200);
const address = z.string().min(3).max(254);

/** What a list or search may be narrowed to. */
export const KINDS = ["all", "files", "folders", "documents", "spreadsheets", "presentations", "pdf", "images", "audio", "video"] as const;
const kind = z.enum(KINDS).optional();
const page = { limit: z.number().int().min(1).max(50).optional(), offset: z.number().int().min(0).max(100_000).optional() };

/** File share roles, and the two only folders have. */
export const SHARE_ROLES = ["viewer", "commenter", "editor", "organizer", "uploader"] as const;
/** Team folder member roles. */
export const MEMBER_ROLES = ["admin", "organizer", "editor", "commenter", "viewer"] as const;

/** The file the agent sent, in slot "file", with its real name. */
const sentFile = z.strictObject({ slot: z.literal("file"), name: name });

export const zohoWorkDriveInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("me") }),
  z.strictObject({ action: z.literal("team_folders"), ...page }),
  z.strictObject({
    action: z.literal("list"),
    folder: folderRef.optional(),
    kind,
    sort: z.enum(["name", "last_modified", "created_time", "size"]).optional(),
    descending: z.boolean().optional(),
    ...page,
  }),
  z.strictObject({
    action: z.literal("search"),
    query: z.string().min(1).max(500),
    /** What to match: the name, the content, or both (default). */
    match: z.enum(["all", "name", "content"]).optional(),
    /** Only inside this folder or team folder. */
    folder: id.optional(),
    team_folder: id.optional(),
    shared_with_me: z.boolean().optional(),
    kind,
    ...page,
  }),
  z.strictObject({ action: z.literal("info"), item: id }),
  z.strictObject({ action: z.literal("versions"), file: id }),
  z.strictObject({ action: z.literal("shares"), item: id }),
  z.strictObject({ action: z.literal("comments"), file: id }),
  z.strictObject({ action: z.literal("labels") }),
  z.strictObject({ action: z.literal("members"), team_folder: id }),
  z.strictObject({ action: z.literal("trash"), team_folder: id.optional(), ...page }),
  z.strictObject({
    action: z.literal("download"),
    item: id,
    version: z.string().regex(/^\d+(\.\d+)?$/).optional(),
    /** For Zoho's own documents: the format to export to. */
    as: z.enum(["docx", "pdf", "txt", "html", "odt", "rtf", "xlsx", "csv", "ods", "tsv"]).optional(),
  }),
  z.strictObject({
    action: z.literal("changes"),
    folder: z.union([z.literal("my_folders"), id]),
    /** From when (up to a month back). */
    since: time.optional(),
    /** Carry on from an earlier answer's `next`. */
    next: z.string().min(1).max(2000).optional(),
    time_zone: zone,
  }),
  z.strictObject({ action: z.literal("stats"), item: id }),

  // ── work ──
  z.strictObject({
    action: z.literal("upload"),
    folder: z.union([z.literal("my_folders"), id]),
    file: sentFile,
    /** When the folder already holds a file of that name: required then. */
    if_exists: z.enum(["new_version", "copy"]).optional(),
  }),
  z.strictObject({ action: z.literal("create_folder"), parent: z.union([z.literal("my_folders"), id]), name }),
  z.strictObject({
    action: z.literal("create_document"),
    parent: z.union([z.literal("my_folders"), id]),
    name,
    kind: z.enum(["writer", "sheet", "show"]),
  }),
  z.strictObject({ action: z.literal("rename"), item: id, name }),
  z.strictObject({ action: z.literal("move"), items: ids, to_folder: z.union([z.literal("my_folders"), id]) }),
  z.strictObject({ action: z.literal("copy"), items: ids, to_folder: z.union([z.literal("my_folders"), id]) }),
  z.strictObject({ action: z.literal("trash_items"), items: ids }),
  z.strictObject({ action: z.literal("restore"), items: ids, team_folder: id.optional() }),
  z.strictObject({ action: z.literal("restore_version"), file: id, version: z.string().regex(/^\d+(\.\d+)?$/) }),
  z.strictObject({ action: z.literal("favorite"), items: ids, on: z.boolean() }),
  z.strictObject({ action: z.literal("label"), items: ids, add: z.array(id).max(20).optional(), remove: z.array(id).max(20).optional() }),
  z.strictObject({ action: z.literal("create_label"), name: z.string().min(1).max(100), color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional() }),
  z.strictObject({
    action: z.literal("update_label"),
    label: id,
    name: z.string().min(1).max(100).optional(),
    color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional(),
  }),
  z.strictObject({ action: z.literal("delete_label"), label: id }),
  z.strictObject({ action: z.literal("comment"), file: id, text: z.string().min(1).max(10_000), reply_to: id.optional() }),
  z.strictObject({
    action: z.literal("edit_comment"),
    comment: id,
    text: z.string().min(1).max(10_000).optional(),
    resolved: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("delete_comment"), comment: id }),
  z.strictObject({
    action: z.literal("share"),
    item: id,
    /** One of: a person's address, a group's id, or the whole team. */
    with_address: address.optional(),
    with_group: id.optional(),
    with_team: z.literal(true).optional(),
    role: z.enum(SHARE_ROLES),
    until: date.optional(),
    notify: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("update_share"), share: id, role: z.enum(SHARE_ROLES).optional(), until: date.optional() }),
  z.strictObject({ action: z.literal("unshare"), share: id }),
  z.strictObject({
    action: z.literal("create_team_folder"),
    name,
    description: z.string().max(500).optional(),
    /** Everyone in the team can find and join it. */
    open_to_team: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("update_team_folder"),
    team_folder: id,
    name: name.optional(),
    description: z.string().max(500).optional(),
    archived: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("add_member"),
    team_folder: id,
    address: address.optional(),
    group: id.optional(),
    role: z.enum(MEMBER_ROLES),
  }),
  z.strictObject({ action: z.literal("update_member"), member: id, role: z.enum(MEMBER_ROLES) }),
  z.strictObject({ action: z.literal("remove_member"), member: id }),
]);

export type ZohoWorkDriveInput = z.infer<typeof zohoWorkDriveInput>;
export type Action = ZohoWorkDriveInput["action"];
export type In<A extends Action> = Extract<ZohoWorkDriveInput, { action: A }>;

const READ_ACTIONS = new Set<Action>([
  "me",
  "team_folders",
  "list",
  "search",
  "info",
  "versions",
  "shares",
  "comments",
  "labels",
  "members",
  "trash",
  "download",
  "changes",
  "stats",
]);

/** The level each action needs. */
export const actionLevel = (a: Action): Level => (READ_ACTIONS.has(a) ? "read" : "work");
