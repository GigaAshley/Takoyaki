/**
 * zoho-calendar/input.ts — what agents may ask for, one shape per action, and
 * the level each action needs.
 */

import { z } from "zod";
import { plainAddress } from "../../zoho/domains.js";

export const LEVELS = ["read", "work_inside", "work_anywhere"] as const;
export type Level = (typeof LEVELS)[number];

/** Calendar ids (hex or base64-ish) and event ids ("<hex>@zoho.com"). */
const calId = z.string().regex(/^[A-Za-z0-9_\-+/=]{1,100}$/, "must be a calendar id");
const eventId = z.string().regex(/^[A-Za-z0-9_\-.]{1,100}(@[A-Za-z0-9.\-]{1,100})?$/, "must be an event id");
const time = z.string().min(1).max(64);
const zone = z.string().min(1).max(64).optional();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date like 2026-12-31");
const address = z.string().refine((a) => plainAddress(a) !== null, "must be one plain email address");
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a colour like #8cbf40");
/** One occurrence of a repeating event: its start as Zoho names it (yyyyMMddTHHmmssZ, or yyyyMMdd). */
const occurrence = z.string().regex(/^\d{8}(T\d{6}Z)?$/, "must be an occurrence id like 20261218T150000Z (from occurrences)");
/** A repeat rule, as in calendars (FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10). */
const rrule = z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;(INTERVAL|COUNT|BYDAY|UNTIL|BYSETPOS|BYMONTHDAY|BYMONTH)=[A-Z0-9,\-]{1,40}){0,7}$/, "must be a repeat rule like FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10");
const reminders = z.array(z.strictObject({ how: z.enum(["email", "popup", "notification"]), minutes_before: z.number().int().min(0).max(40_320) })).max(5);
const attendees = z.array(z.strictObject({ address, optional: z.boolean().optional() })).max(100);

/** The parts of an event an agent can set. */
const eventFields = {
  title: z.string().min(1).max(255).optional(),
  /** Timed events: start/end with an offset, or plain plus time_zone. All-day: start_date/end_date. */
  start: time.optional(),
  end: time.optional(),
  start_date: date.optional(),
  end_date: date.optional(),
  time_zone: zone,
  repeat: rrule.optional(),
  location: z.string().max(255).optional(),
  description: z.string().max(10_000).optional(),
  link: z.string().url().max(1000).refine((u) => /^https?:\/\//i.test(u), "must be an http(s) link").optional(),
  reminders: reminders.optional(),
  /** Shows as free in free/busy. */
  free: z.boolean().optional(),
  private: z.boolean().optional(),
  color: color.optional(),
  /** Add a Zoho Meeting link. */
  meeting: z.boolean().optional(),
  /** A file to attach (sent with --file; the command fills this in). */
  file: z.strictObject({ slot: z.literal("file"), name: z.string().min(1).max(200) }).optional(),
};

export const zohoCalendarInput = z.discriminatedUnion("action", [
  // ── read ──
  z.strictObject({ action: z.literal("me") }),
  z.strictObject({ action: z.literal("calendars"), which: z.enum(["own", "group", "others", "all"]).optional() }),
  z.strictObject({ action: z.literal("events"), calendar: calId.optional(), from: time, to: time, time_zone: zone, details: z.boolean().optional() }),
  z.strictObject({ action: z.literal("event"), calendar: calId, event: eventId, occurrence: occurrence.optional() }),
  z.strictObject({ action: z.literal("occurrences"), calendar: calId, event: eventId, from: time, to: time, time_zone: zone }),
  z.strictObject({ action: z.literal("search"), calendar: calId.optional(), text: z.string().min(1).max(200), from: time, to: time, time_zone: zone }),
  z.strictObject({ action: z.literal("free_busy"), person: address, from: time, to: time, time_zone: zone }),
  z.strictObject({ action: z.literal("groups") }),
  z.strictObject({ action: z.literal("settings") }),

  // ── work ──
  z.strictObject({
    action: z.literal("create_event"),
    calendar: calId.optional(),
    ...eventFields,
    attendees: attendees.optional(),
    groups: z.array(z.string().regex(/^\d{1,30}$/)).max(20).optional(),
    notify: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("update_event"),
    calendar: calId,
    event: eventId,
    /** For a repeating event: which part changes (default the whole series). */
    occurrence: occurrence.optional(),
    apply_to: z.enum(["this", "this_and_following", "all"]).optional(),
    ...eventFields,
    add_attendees: attendees.optional(),
    remove_attendees: z.array(address).max(100).optional(),
    add_groups: z.array(z.string().regex(/^\d{1,30}$/)).max(20).optional(),
    remove_groups: z.array(z.string().regex(/^\d{1,30}$/)).max(20).optional(),
    notify: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("move_event"), calendar: calId, event: eventId, to_calendar: calId }),
  z.strictObject({
    action: z.literal("delete_event"),
    calendar: calId,
    event: eventId,
    occurrence: occurrence.optional(),
    apply_to: z.enum(["this", "this_and_following", "all"]).optional(),
    notify: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("create_calendar"),
    name: z.string().min(1).max(50),
    color: color.optional(),
    description: z.string().max(1000).optional(),
    reminders: reminders.optional(),
    in_free_busy: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("update_calendar"),
    calendar: calId,
    name: z.string().min(1).max(50).optional(),
    color: color.optional(),
    description: z.string().max(1000).optional(),
    reminders: reminders.optional(),
    in_free_busy: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("update_settings"),
    time_zone: z.string().min(1).max(64).optional(),
    week_starts: z.enum(["sunday", "monday", "saturday"]).optional(),
    work_week_start: z.enum(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]).optional(),
    work_week_end: z.enum(["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]).optional(),
    work_hours_start: z.number().int().min(0).max(23).optional(),
    work_hours_end: z.number().int().min(1).max(24).optional(),
    default_event_minutes: z.preprocess((v) => (typeof v === "number" ? String(v) : v), z.enum(["15", "30", "45", "60", "90", "120"])).optional(),
    accept_invites: z.enum(["allow", "dont_allow", "allow_iffree"]).optional(),
  }),
]);

export type ZohoCalendarInput = z.infer<typeof zohoCalendarInput>;
export type Action = ZohoCalendarInput["action"];
export type In<A extends Action> = Extract<ZohoCalendarInput, { action: A }>;

const READ_ACTIONS = new Set<Action>(["me", "calendars", "events", "event", "occurrences", "search", "free_busy", "groups", "settings"]);

/** The level each action needs; reaching outsiders also needs work_anywhere (checked when it happens). */
export const actionLevel = (a: Action): Level => (READ_ACTIONS.has(a) ? "read" : "work_inside");
