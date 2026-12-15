/**
 * zoho-calendar/calendar.ts — every action, against one person's Zoho
 * Calendar.
 *
 * Never offered, at any level: making a calendar public (or changing its
 * public/private setting at all), deleting a calendar, emptying Trash,
 * sharing calendars, admin powers. Deleting events only when the person
 * organised them and an admin has switched deleting on.
 *
 * Below Work anywhere, an event with anyone from outside the organisation on
 * it can't be created, changed, moved or deleted: Zoho emails outside
 * invitees on every change, even when asked not to.
 */

import { fail, type ServiceResult } from "../../engine/types.js";
import { formatTime, parseTimeIn, wallClock } from "../../zoho/times.js";
import { domainOf } from "../../zoho/domains.js";
import type { In, ZohoCalendarInput } from "./input.js";
import { ZohoError, type CalendarApi } from "./calendar-api.js";

/** Zoho takes event files up to 10 MB. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DAY = 864e5;
/** Zoho lists at most 31 days per request; the service pages up to a year. */
const LIST_WINDOW_DAYS = 31;
const MAX_LIST_DAYS = 366;

export interface CalCtx {
  api: CalendarApi;
  address: string | null;
  zone: string;
  zoneNote: string | null;
  insideDomains: readonly string[];
  /** Work anywhere: outsiders allowed. */
  anywhere: boolean;
  deleteOn: boolean;
  sentFile: { bytes: Buffer; name: string } | null;
  now(): number;
}

export type Outcome = { ok: true; result: Record<string, unknown> } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: Record<string, unknown>): Outcome => ({ ok: true, result });
type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null);
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter((x): x is Raw => !!x && typeof x === "object") : []);
const note = (m: CalCtx) => (m.zoneNote ? { time_zone_note: m.zoneNote } : {});

// ── Zoho's times ────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");
/** yyyyMMddTHHmmssZ, in UTC: how Zoho takes a time. */
export function zohoUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}
const zohoDate = (day: string) => day.replace(/-/g, "");

/** A time Zoho wrote: yyyyMMddTHHmmss with Z or ±hhmm (an instant), or yyyyMMdd (a day). */
export function readZohoTime(v: unknown): { ms: number } | { day: string } | null {
  const s = str(v);
  if (!s) return null;
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (day) return { day: `${day[1]}-${day[2]}-${day[3]}` };
  const t = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|([+-])(\d{2})(\d{2}))$/.exec(s);
  if (!t) return null;
  const base = Date.UTC(+t[1], +t[2] - 1, +t[3], +t[4], +t[5], +t[6]);
  if (t[7] === "Z") return { ms: base };
  const off = (t[8] === "-" ? -1 : 1) * (+t[9] * 60 + +t[10]) * 60_000;
  return { ms: base - off };
}

function shown(v: unknown, zone: string): string | null {
  const t = readZohoTime(v);
  if (!t) return null;
  return "day" in t ? t.day : formatTime(t.ms, zone);
}

/** A time the agent gave, as an instant. */
function instant(value: string, zone: string | undefined, field: string): { ok: true; ms: number } | { ok: false; out: Outcome } {
  const t = parseTimeIn(value, zone, field);
  return t.ok === true ? { ok: true, ms: t.ms } : { ok: false, out: fail("bad_time", t.error) };
}

// ── how events are shown ────────────────────────────────────────────────

function eventView(e: Raw, zone: string): Record<string, unknown> {
  const dt = (e.dateandtime ?? {}) as Raw;
  const reminders = arr(e.reminders).map((r) => ({ how: str(r.action), minutes_before: Math.abs(Number(r.minutes) || 0) }));
  const link = str(((e.conference_data as Raw | undefined)?.meetingdata as Raw | undefined)?.meeting_link);
  return {
    id: str(e.uid),
    calendar: str(e.caluid),
    title: str(e.title),
    start: shown(dt.start, zone),
    end: shown(dt.end, zone),
    all_day: e.isallday === true,
    ...(str(e.rrule) ? { repeat: str(e.rrule) } : {}),
    ...(str(e.recurrenceid) ? { occurrence: str(e.recurrenceid) } : {}),
    ...(str(e.location) ? { location: str(e.location) } : {}),
    ...(str(e.description) ? { description: str(e.description) } : {}),
    organizer: str(e.organizer),
    you_are: str(e.role),
    attendees: arr(e.attendees).map((a) => ({ address: str(a.email), reply: str(a.status), ...(Number(a.attendance) === 2 ? { optional: true } : {}) })),
    ...(reminders.length ? { reminders } : {}),
    ...(e.isprivate === true ? { private: true } : {}),
    ...(Number(e.transparency) === 1 ? { free: true } : {}),
    ...(link ? { meeting_link: link } : {}),
    version: str(e.etag),
  };
}

// ── inside the organisation ─────────────────────────────────────────────

const inside = (m: CalCtx, address: string | null) => {
  const d = address ? domainOf(address) : "";
  return d !== "" && m.insideDomains.includes(d);
};

/** Below Work anywhere: refused when any of these people is outside. */
function insideOnly(m: CalCtx, addresses: Array<string | null>, why: string): Outcome | null {
  if (m.anywhere) return null;
  const outside = addresses.filter((a) => !inside(m, a)).map((a) => a ?? "someone");
  if (outside.length === 0) return null;
  return fail("outside_recipients", `${why}; that needs the Work anywhere level`, { outside: [...new Set(outside)].slice(0, 20), inside_domains: [...m.insideDomains] });
}

const peopleOn = (e: Raw): Array<string | null> => [str(e.organizer), ...arr(e.attendees).map((a) => str(a.email))];

// ── read ────────────────────────────────────────────────────────────────

async function defaultCalendar(m: CalCtx): Promise<string> {
  const body = await m.api.call({ method: "GET", path: "/calendars", query: { category: "own" } });
  const cals = arr(body.calendars);
  const id = str((cals.find((c) => c.isdefault === true) ?? cals[0])?.uid);
  if (!id) throw new ZohoError("not_found", "no calendar", null);
  return id;
}

async function getEvent(m: CalCtx, calendar: string, event: string, occurrence?: string): Promise<Raw | null> {
  const body = await m.api.call({
    method: "GET",
    path: `/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(event)}`,
    query: { recurrenceid: occurrence },
    headers: { Accept: "application/json+large" },
  });
  return arr(body.events)[0] ?? null;
}

function rangeOf(input: { from: string; to: string; time_zone?: string }, maxDays: number): { ok: true; from: number; to: number } | { ok: false; out: Outcome } {
  const from = instant(input.from, input.time_zone, "from");
  if (from.ok === false) return from;
  const to = instant(input.to, input.time_zone, "to");
  if (to.ok === false) return to;
  if (to.ms <= from.ms) return { ok: false, out: fail("bad_time", "to must be after from") };
  if (to.ms - from.ms > maxDays * DAY) return { ok: false, out: fail("bad_time", `at most ${maxDays} days at a time`) };
  return { ok: true, from: from.ms, to: to.ms };
}

export async function readAction(m: CalCtx, input: ZohoCalendarInput, level: string): Promise<Outcome> {
  switch (input.action) {
    case "me":
      return done({ address: m.address, level, deleting_events: m.deleteOn ? "on (events the person organised)" : "off", inside_domains: [...m.insideDomains] });
    case "calendars": {
      const body = await m.api.call({ method: "GET", path: "/calendars", query: { category: input.which ?? "all" } });
      return done({
        calendars: arr(body.calendars).map((c) => ({
          id: str(c.uid),
          name: str(c.name),
          yours: str(c.privilege) === "owner",
          default: c.isdefault === true,
          color: str(c.color),
          time_zone: str(c.timezone),
        })),
      });
    }
    case "events": {
      const r = rangeOf(input, MAX_LIST_DAYS);
      if (r.ok === false) return r.out;
      const calendar = input.calendar ?? (await defaultCalendar(m));
      const out: Record<string, unknown>[] = [];
      for (let start = r.from; start < r.to; start += LIST_WINDOW_DAYS * DAY) {
        const end = Math.min(r.to, start + LIST_WINDOW_DAYS * DAY);
        const body = await m.api.call({
          method: "GET",
          path: `/calendars/${encodeURIComponent(calendar)}/events`,
          query: { range: JSON.stringify({ start: zohoUtc(start), end: zohoUtc(end) }), byinstance: true },
          headers: input.details ? { Accept: "application/json+large" } : undefined,
        });
        out.push(...arr(body.events).map((e) => eventView(e, m.zone)));
      }
      return done({ calendar, events: out, ...note(m) });
    }
    case "event": {
      const e = await getEvent(m, input.calendar, input.event, input.occurrence);
      if (!e) return fail("not_found", "no such event");
      return done({ event: eventView(e, m.zone), ...note(m) });
    }
    case "occurrences": {
      const r = rangeOf(input, 90);
      if (r.ok === false) return r.out;
      const body = await m.api.call({
        method: "GET",
        path: `/calendars/${encodeURIComponent(input.calendar)}/events/${encodeURIComponent(input.event)}/byinstance`,
        query: { range: JSON.stringify({ start: zohoUtc(r.from), end: zohoUtc(r.to) }) },
      });
      return done({ occurrences: arr(body.events).map((e) => eventView(e, m.zone)), ...note(m) });
    }
    case "search": {
      const r = rangeOf(input, 92);
      if (r.ok === false) return r.out;
      const calendar = input.calendar ?? (await defaultCalendar(m));
      const body = await m.api.call({
        method: "GET",
        path: `/calendars/${encodeURIComponent(calendar)}/search`,
        query: { searchtext: input.text, start: zohoUtc(r.from), end: zohoUtc(r.to) },
      });
      return done({ calendar, events: arr(body.search).map((e) => eventView(e, m.zone)), ...note(m) });
    }
    case "free_busy": {
      const r = rangeOf(input, 92);
      if (r.ok === false) return r.out;
      // Zoho reads these bare times on its own clock: ask a day wider, keep what overlaps.
      const body = await m.api.call({
        method: "GET",
        path: "/calendars/freebusy",
        query: {
          uemail: input.person,
          sdate: wallClock(r.from - DAY, "UTC").replace(/[-:]/g, ""),
          edate: wallClock(r.to + DAY, "UTC").replace(/[-:]/g, ""),
          ftype: "eventbased",
        },
      });
      const busy = arr(body.freebusy)
        .map((x) => ({ from: readZohoTime(x.startTime), to: readZohoTime(x.endTime), type: str(x.fbtype) }))
        .filter((x): x is { from: { ms: number }; to: { ms: number }; type: string | null } => !!x.from && "ms" in x.from && !!x.to && "ms" in x.to)
        .filter((x) => x.to.ms > r.from && x.from.ms < r.to)
        .map((x) => ({ from: formatTime(x.from.ms, m.zone), to: formatTime(x.to.ms, m.zone), ...(x.type && x.type !== "busy" ? { type: x.type } : {}) }));
      return done({ person: input.person, busy, ...note(m) });
    }
    case "groups": {
      const body = await m.api.call({ method: "GET", path: "/groups" });
      return done({ groups: arr(body.groups).map((g) => ({ id: str(g.entityid)?.replace(/^pgroup-/, "") ?? null, name: str(g.name) })) });
    }
    case "settings": {
      const body = await m.api.call({ method: "GET", path: "/settings" });
      const s = ((body.settings as Raw | undefined) ?? body) as Raw;
      return done({
        settings: {
          time_zone: str(s.timezone),
          week_starts: str(s.weekstart),
          work_week: [str(s.workweek_start), str(s.workweek_end)],
          work_hours: [s.hourstart ?? null, s.hourend ?? null],
          default_event_minutes: str(s.event_duration),
          accept_invites: str(s.allow_eventinvite),
        },
      });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}

// ── building an event ───────────────────────────────────────────────────

type EventFields = Pick<
  In<"create_event">,
  "title" | "start" | "end" | "start_date" | "end_date" | "time_zone" | "repeat" | "location" | "description" | "link" | "reminders" | "free" | "private" | "color" | "meeting" | "file"
>;

/** The event's time block from what the agent gave, or null when it gave none. */
function timesFrom(f: EventFields): { ok: true; value: Raw | null } | { ok: false; out: Outcome } {
  const timed = f.start !== undefined || f.end !== undefined;
  const allDay = f.start_date !== undefined || f.end_date !== undefined;
  if (timed && allDay) return { ok: false, out: fail("invalid_request", "give start/end (a timed event) or start_date/end_date (all day), not both") };
  if (timed) {
    if (!f.start || !f.end) return { ok: false, out: fail("invalid_request", "a timed event needs both start and end") };
    const s = instant(f.start, f.time_zone, "start");
    if (s.ok === false) return s;
    const e = instant(f.end, f.time_zone, "end");
    if (e.ok === false) return e;
    if (e.ms <= s.ms) return { ok: false, out: fail("bad_time", "end must be after start") };
    return { ok: true, value: { isallday: false, dateandtime: { start: zohoUtc(s.ms), end: zohoUtc(e.ms), ...(f.time_zone ? { timezone: f.time_zone } : {}) } } };
  }
  if (allDay) {
    if (!f.start_date) return { ok: false, out: fail("invalid_request", "an all-day event needs start_date") };
    const end = f.end_date ?? f.start_date;
    if (end < f.start_date) return { ok: false, out: fail("bad_time", "end_date must not be before start_date") };
    return { ok: true, value: { isallday: true, dateandtime: { start: zohoDate(f.start_date), end: zohoDate(end), ...(f.time_zone ? { timezone: f.time_zone } : {}) } } };
  }
  return { ok: true, value: null };
}

function fieldsFrom(f: EventFields): Raw {
  return {
    ...(f.title !== undefined ? { title: f.title } : {}),
    ...(f.repeat !== undefined ? { rrule: f.repeat } : {}),
    ...(f.location !== undefined ? { location: f.location } : {}),
    ...(f.description !== undefined ? { description: f.description } : {}),
    ...(f.link !== undefined ? { url: f.link } : {}),
    ...(f.reminders !== undefined ? { reminders: f.reminders.map((r) => ({ action: r.how, minutes: r.minutes_before })) } : {}),
    ...(f.free !== undefined ? { transparency: f.free ? 1 : 0 } : {}),
    ...(f.private !== undefined ? { isprivate: f.private } : {}),
    ...(f.color !== undefined ? { color: f.color } : {}),
    ...(f.meeting !== undefined ? { conference: f.meeting ? "zmeeting" : "none" } : {}),
  };
}

async function uploadFile(m: CalCtx): Promise<string | Outcome> {
  if (!m.sentFile) return fail("invalid_request", "the file to attach didn't arrive; send it with --file");
  if (m.sentFile.bytes.byteLength > MAX_FILE_BYTES) return fail("too_large", "Zoho Calendar takes files up to 10 MB");
  const form = new FormData();
  form.append("zcl_attachFile", new Blob([m.sentFile.bytes as Uint8Array<ArrayBuffer>]), m.sentFile.name);
  const body = await m.api.call({ method: "POST", path: "/attachment", form });
  const id = str(arr(body.attachments)[0]?.fileId);
  return id ?? fail("zoho_rejected", "Zoho didn't take the file");
}

const EDIT_TYPE = { this: "only", this_and_following: "following", all: "all" } as const;

// ── work ────────────────────────────────────────────────────────────────

export async function workAction(m: CalCtx, input: ZohoCalendarInput): Promise<Outcome> {
  switch (input.action) {
    case "create_event": {
      const times = timesFrom(input);
      if (times.ok === false) return times.out;
      if (!times.value) return fail("invalid_request", "give start and end (or start_date for all day)");
      if (!input.title) return fail("invalid_request", "give a title");
      const people = (input.attendees ?? []).map((a) => a.address.toLowerCase());
      const out = insideOnly(m, people, "an event with people outside the organisation emails them");
      if (out) return out;
      let fileId: string | null = null;
      if (input.file) {
        const f = await uploadFile(m);
        if (typeof f !== "string") return f;
        fileId = f;
      }
      const calendar = input.calendar ?? (await defaultCalendar(m));
      const eventdata: Raw = {
        ...times.value,
        ...fieldsFrom(input),
        ...(people.length ? { attendees: (input.attendees ?? []).map((a) => ({ email: a.address.toLowerCase(), permission: 1, attendance: a.optional ? 2 : 1 })) } : {}),
        ...(input.groups?.length ? { group_attendees: input.groups.map((g) => ({ zid: Number(g) })) } : {}),
        ...(fileId ? { attach: { fileId } } : {}),
        // Below Work anywhere, invitees can't pass the event on.
        ...(m.anywhere ? {} : { allowForwarding: false }),
        notify_attendee: people.length || input.groups?.length ? (input.notify === false ? 0 : 1) : 0,
      };
      const body = await m.api.call({ method: "POST", path: `/calendars/${encodeURIComponent(calendar)}/events`, query: { eventdata: JSON.stringify(eventdata) } });
      const e = arr(body.events)[0];
      return done({ created: e ? eventView(e, m.zone) : null, ...note(m) });
    }
    case "update_event": {
      const current = await getEvent(m, input.calendar, input.event, input.occurrence);
      if (!current) return fail("not_found", "no such event");
      const removing = new Set((input.remove_attendees ?? []).map((a) => a.toLowerCase()));
      const adding = (input.add_attendees ?? []).map((a) => ({ address: a.address.toLowerCase(), optional: a.optional }));
      const out =
        insideOnly(m, peopleOn(current), "this event has people outside the organisation, and Zoho emails them on every change") ??
        insideOnly(m, adding.map((a) => a.address), "inviting people outside the organisation emails them");
      if (out) return out;
      const times = timesFrom(input);
      if (times.ok === false) return times.out;
      let fileId: string | null = null;
      if (input.file) {
        const f = await uploadFile(m);
        if (typeof f !== "string") return f;
        fileId = f;
      }
      // Zoho replaces the whole event on a change: start from what's there.
      const kept = arr(current.attendees)
        .filter((a) => !removing.has((str(a.email) ?? "").toLowerCase()))
        .map((a) => ({ email: str(a.email), attendance: Number(a.attendance) === 2 ? 2 : 1, permission: Math.min(3, Number(a.permission ?? a.privilege) || 1) }));
      const have = new Set(kept.map((a) => (a.email ?? "").toLowerCase()));
      const attendees = [...kept, ...adding.filter((a) => !have.has(a.address)).map((a) => ({ email: a.address, attendance: a.optional ? 2 : 1, permission: 1 }))];
      const dt = (current.dateandtime ?? {}) as Raw;
      const currentTimes = (() => {
        const s = readZohoTime(dt.start);
        const e = readZohoTime(dt.end);
        if (!s || !e) return null;
        const conv = (t: { ms: number } | { day: string }) => ("day" in t ? zohoDate(t.day) : zohoUtc(t.ms));
        return { isallday: current.isallday === true, dateandtime: { start: conv(s), end: conv(e), ...(str(dt.timezone) ? { timezone: str(dt.timezone) } : {}) } };
      })();
      const when = times.value ?? currentTimes;
      if (!when) return fail("zoho_unavailable", "Zoho didn't give this event's times, so it can't be changed safely");
      const existingFiles = arr(current.attachments).map((a) => str(a.fileId)).filter(Boolean) as string[];
      const files = [...existingFiles, ...(fileId ? [fileId] : [])];
      const droppedGroups = new Set((input.remove_groups ?? []).map(Number));
      const groups = [
        ...arr(current.group_attendees).map((g) => ({ zid: Number(g.zid) })),
        ...(input.add_groups ?? []).map((g) => ({ zid: Number(g) })),
      ].filter((g, i, all) => Number.isFinite(g.zid) && !droppedGroups.has(g.zid) && all.findIndex((x) => x.zid === g.zid) === i);
      const eventdata: Raw = {
        title: str(current.title) ?? "",
        ...when,
        ...(str(current.rrule) ? { rrule: str(current.rrule) } : {}),
        ...(str(current.location) ? { location: str(current.location) } : {}),
        ...(str(current.description) ? { description: str(current.description) } : {}),
        ...(str(current.url) ? { url: str(current.url) } : {}),
        ...(str(current.color) ? { color: str(current.color) } : {}),
        isprivate: current.isprivate === true,
        transparency: Number(current.transparency) === 1 ? 1 : 0,
        reminders: arr(current.reminders).map((r) => ({ action: str(r.action), minutes: Math.abs(Number(r.minutes) || 0) })),
        ...(str(current.conference) ? { conference: str(current.conference) } : {}),
        ...fieldsFrom(input),
        attendees,
        ...(groups.length ? { group_attendees: groups } : {}),
        ...(files.length ? { attach: { fileId: files.join(",") } } : {}),
        ...(m.anywhere ? {} : { allowForwarding: false }),
        etag: Number(current.etag),
        ...(input.occurrence ? { recurrenceid: input.occurrence } : {}),
        ...(input.occurrence || input.apply_to ? { recurrence_edittype: EDIT_TYPE[input.apply_to ?? (input.occurrence ? "this" : "all")] } : {}),
        notify_attendee: attendees.length || groups.length ? (input.notify === false ? 0 : 1) : 0,
      };
      try {
        const body = await m.api.call({
          method: "PUT",
          path: `/calendars/${encodeURIComponent(input.calendar)}/events/${encodeURIComponent(input.event)}`,
          query: { eventdata: JSON.stringify(eventdata) },
        });
        const e = arr(body.events)[0];
        return done({ updated: e ? eventView(e, m.zone) : { id: input.event }, ...note(m) });
      } catch (err) {
        if (err instanceof ZohoError && err.kind === "conflict") {
          return fail("changed_meanwhile", "someone changed this event since it was read; read it again and redo the change", { event: input.event });
        }
        throw err;
      }
    }
    case "move_event": {
      const current = await getEvent(m, input.calendar, input.event);
      if (!current) return fail("not_found", "no such event");
      const out = insideOnly(m, peopleOn(current), "this event has people outside the organisation, and Zoho emails them on every change");
      if (out) return out;
      await m.api.call({
        method: "POST",
        path: `/calendars/${encodeURIComponent(input.calendar)}/events/${encodeURIComponent(input.event)}`,
        query: { destinationcaluid: input.to_calendar },
      });
      return done({ moved: input.event, to_calendar: input.to_calendar });
    }
    case "delete_event": {
      if (!m.deleteOn) {
        return fail("not_allowed", "deleting events is switched off for this organisation (an admin switches it on in Admin → Services once Zoho is confirmed to keep deleted events in its Trash)");
      }
      const current = await getEvent(m, input.calendar, input.event, input.occurrence);
      if (!current) return fail("not_found", "no such event");
      const organizer = (str(current.organizer) ?? "").toLowerCase();
      if (str(current.role) !== "organizer" && (!m.address || organizer !== m.address.toLowerCase())) {
        return fail("not_allowed", "only events the person organised can be deleted");
      }
      const out = insideOnly(m, peopleOn(current), "this event has people outside the organisation, and deleting it emails them");
      if (out) return out;
      const eventdata: Raw = {
        uid: input.event,
        etag: Number(current.etag),
        ...(input.occurrence ? { recurrenceid: input.occurrence, recurrence_edittype: EDIT_TYPE[input.apply_to === "this_and_following" ? "this_and_following" : "this"] } : {}),
        notify_attendee: arr(current.attendees).length > 1 ? (input.notify === false ? 0 : 1) : 0,
      };
      try {
        await m.api.call({
          method: "DELETE",
          path: `/calendars/${encodeURIComponent(input.calendar)}/events/${encodeURIComponent(input.event)}`,
          query: { eventdata: JSON.stringify(eventdata) },
          headers: { etag: String(current.etag) },
        });
      } catch (err) {
        if (err instanceof ZohoError && err.kind === "conflict") {
          return fail("changed_meanwhile", "someone changed this event since it was read; read it again first", { event: input.event });
        }
        throw err;
      }
      return done({ deleted: input.event, ...(input.occurrence ? { occurrence: input.occurrence } : {}) });
    }
    case "create_calendar": {
      // Never public, never private-flag changes: only these keys are sent.
      const data = {
        name: input.name,
        color: input.color ?? "#8cbf40",
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.in_free_busy !== undefined ? { include_infreebusy: input.in_free_busy } : {}),
        ...(input.reminders ? { reminders: input.reminders.map((r) => ({ action: r.how, minutes: r.minutes_before })) } : {}),
      };
      const body = await m.api.call({ method: "POST", path: "/calendars", query: { calendarData: JSON.stringify(data) } });
      const c = arr(body.calendars)[0];
      return done({ calendar: c ? { id: str(c.uid), name: str(c.name) } : null });
    }
    case "update_calendar": {
      const data = {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.in_free_busy !== undefined ? { include_infreebusy: input.in_free_busy } : {}),
        ...(input.reminders ? { reminders: input.reminders.map((r) => ({ action: r.how, minutes: r.minutes_before })) } : {}),
      };
      if (Object.keys(data).length === 0) return fail("invalid_request", "give something to change");
      await m.api.call({ method: "PUT", path: `/calendars/${encodeURIComponent(input.calendar)}`, query: { calendarData: JSON.stringify(data) } });
      return done({ calendar: input.calendar, updated: Object.keys(data) });
    }
    case "update_settings": {
      const data = {
        ...(input.time_zone !== undefined ? { timezone: input.time_zone } : {}),
        ...(input.week_starts !== undefined ? { weekstart: input.week_starts } : {}),
        ...(input.work_week_start !== undefined ? { workweek_start: input.work_week_start } : {}),
        ...(input.work_week_end !== undefined ? { workweek_end: input.work_week_end } : {}),
        ...(input.work_hours_start !== undefined ? { hourstart: input.work_hours_start } : {}),
        ...(input.work_hours_end !== undefined ? { hourend: input.work_hours_end } : {}),
        ...(input.default_event_minutes !== undefined ? { event_duration: input.default_event_minutes } : {}),
        ...(input.accept_invites !== undefined ? { allow_eventinvite: input.accept_invites } : {}),
      };
      if (Object.keys(data).length === 0) return fail("invalid_request", "give a setting to change");
      await m.api.call({ method: "PUT", path: "/settings", query: { settingsdata: JSON.stringify(data) } });
      return done({ updated: Object.keys(data) });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}
