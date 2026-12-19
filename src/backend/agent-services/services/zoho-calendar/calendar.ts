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

import { fail, type OutsideSendGate, type ServiceResult } from "../../engine/types.js";
import { formatTime, parseTimeIn, wallClock, zoneOk } from "../../zoho/times.js";
import { domainOf, plainAddress } from "../../zoho/domains.js";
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
  /** Changes that email people outside the organisation (ServiceContext.outside); absent in some tests. */
  outside?: OutsideSendGate;
}

export type Outcome = { ok: true; result: Record<string, unknown> } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: Record<string, unknown>): Outcome => ({ ok: true, result });
type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null);
const arr = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter((x): x is Raw => !!x && typeof x === "object") : []);
/**
 * The real events in an answer. Zoho answers an empty range with one
 * {"message": "No events found."} entry, and lists a repeating event's
 * cancelled occurrences as stubs with no times.
 */
const eventsOf = (v: unknown): Raw[] => arr(v).filter((e) => typeof e.uid === "string" && e.uid !== "" && e.dateandtime !== undefined);

/**
 * The one event a single-event answer is about. For a repeating event Zoho
 * sends the series, its changed occurrences and its cancelled ones, in no
 * set order: the occurrence asked for, else the series (or plain event).
 */
function pickEvent(v: unknown, occurrence?: string): Raw | null {
  const all = eventsOf(v);
  if (occurrence) {
    const one = all.find((e) => str(e.recurrenceid) === occurrence);
    if (one) return one;
  }
  return all.find((e) => str(e.rrule)) ?? all.find((e) => !str(e.recurrenceid)) ?? all[0] ?? null;
}

const note = (m: CalCtx) => (m.zoneNote ? { time_zone_note: m.zoneNote } : {});

// ── Zoho's times ────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");
/** yyyyMMddTHHmmssZ, in UTC: how Zoho takes a time. */
export function zohoUtc(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}
const zohoDate = (day: string) => day.replace(/-/g, "");
/** A yyyy-mm-dd day moved by whole days. */
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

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

function lastDay(v: unknown): string | null {
  const t = readZohoTime(v);
  return t && "day" in t ? addDays(t.day, -1) : null;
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

/** Zoho's reminder minutes: negative is before the start, positive after. */
function reminderView(r: Raw): Record<string, unknown> {
  const n = Number(r.minutes) || 0;
  return { how: str(r.action), ...(n <= 0 ? { minutes_before: -n } : { minutes_after: n }) };
}
const remindersOut = (list: Array<{ how: string; minutes_before: number }>) => list.map((r) => ({ action: r.how, minutes: -r.minutes_before }));

/** The group ids on an event: Zoho gives an object keyed by group id (and a group list). */
function groupIds(e: Raw): number[] {
  const ids = new Set<number>();
  const ga = e.group_attendees;
  if (ga && typeof ga === "object" && !Array.isArray(ga)) for (const k of Object.keys(ga)) ids.add(Number(k));
  for (const g of arr(ga)) ids.add(Number(g.zid ?? g.id));
  for (const g of arr(e.group_list)) ids.add(Number(g.id));
  return [...ids].filter((n) => Number.isFinite(n) && n > 0);
}

/** Addresses of the members Zoho shows inside an event's groups. */
function groupMemberAddresses(e: Raw): string[] {
  const ga = e.group_attendees;
  if (!ga || typeof ga !== "object" || Array.isArray(ga)) return [];
  return Object.values(ga as Record<string, unknown>).flatMap((v) => arr(v).map((x) => str(x.email)).filter((x): x is string => !!x));
}

function eventView(e: Raw, zone: string): Record<string, unknown> {
  const dt = (e.dateandtime ?? {}) as Raw;
  const reminders = arr(e.reminders).map(reminderView);
  const link = str(((e.conference_data as Raw | undefined)?.meetingdata as Raw | undefined)?.meeting_link);
  return {
    id: str(e.uid),
    calendar: str(e.caluid),
    title: str(e.title),
    start: shown(dt.start, zone),
    // Zoho keeps an all-day event's end as the day after its last: shown as the last day itself.
    end: e.isallday === true ? lastDay(dt.end) : shown(dt.end, zone),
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
    free: Number(e.transparency) === 1,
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

/** What the agent set on an event, as the card lists it. */
const FIELD_LABELS: Array<[string, string]> = [
  ["title", "Title"],
  ["start", "Starts"],
  ["end", "Ends"],
  ["start_date", "Starts on"],
  ["end_date", "Ends on"],
  ["time_zone", "Time zone"],
  ["repeat", "Repeats"],
  ["location", "Location"],
  ["description", "Description"],
  ["link", "Link"],
  ["meeting", "Meeting link"],
  ["private", "Private"],
  ["free", "Shows as free"],
];
function setParts(input: Record<string, unknown>): Array<{ label: string; text: string }> {
  return FIELD_LABELS.filter(([k]) => input[k] !== undefined).map(([k, label]) => ({
    label,
    text: typeof input[k] === "boolean" ? (input[k] ? "Yes" : "No") : String(input[k]),
  }));
}

/** What an event says, as Zoho sends it to its attendees. */
function eventParts(e: Raw): Array<{ label: string; text: string }> {
  const dt = (e.dateandtime ?? {}) as Raw;
  const description = str(e.richtext_description) ?? str(e.description);
  return [
    { label: "Event", text: str(e.title) ?? "(no title)" },
    ...(str(dt.start) ? [{ label: "When", text: `${str(dt.start)} – ${str(dt.end) ?? ""}${str(dt.timezone) ? ` (${str(dt.timezone)})` : ""}` }] : []),
    ...(str(e.rrule) ? [{ label: "Repeats", text: str(e.rrule)! }] : []),
    ...(str(e.location) ? [{ label: "Location", text: str(e.location)! }] : []),
    ...(description ? [{ label: "Description", text: description }] : []),
    ...(str(e.url) ? [{ label: "Link", text: str(e.url)! }] : []),
    ...(str(e.conference) && str(e.conference) !== "none" ? [{ label: "Meeting", text: str(e.conference)! }] : []),
  ];
}

/** The event as Zoho will hold it after a change: what's sent replaces what's there, one description only. */
function afterChange(current: Raw, sent: Raw): Raw {
  const after: Raw = { ...current, ...sent };
  if ("description" in sent && !("richtext_description" in sent)) delete after.richtext_description;
  if ("richtext_description" in sent && !("description" in sent)) delete after.description;
  return after;
}

/** Files already on an event, by name: they go to every attendee too. */
function existingFiles(e: Raw): Array<{ label: string; text: string }> {
  const names = [...arr(e.attachments), ...arr(e.attach)].map((a) => str(a.fileName) ?? str(a.name) ?? str(a.fileId)).filter((n): n is string => !!n);
  return names.length ? [{ label: "Files already on it", text: names.join("\n") }] : [];
}

/**
 * Zoho emails everyone on an event when it's created, changed, moved or
 * deleted: the person approves it first when anyone on it is outside the
 * organisation (or can't be vouched for). Null: go ahead.
 */
async function approveEventMail(
  m: CalCtx,
  what: string,
  people: Array<{ kind: string; address: string | null }>,
  parts: Array<{ label: string; text: string }>,
  /** The name of the file the agent attaches, if it does. */
  file: string | null = null,
): Promise<Outcome | null> {
  if (!m.outside) return null;
  const me = (m.address ?? "").toLowerCase();
  const seen = new Set<string>();
  const recipients = [];
  for (const p of people) {
    const address = p.address ? p.address.toLowerCase() : null;
    if (address && address === me) continue;
    const key = `${p.kind}:${address ?? "?"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push(address ? { kind: p.kind, address, outside: !inside(m, address) } : { kind: p.kind, address: "People Zoho didn't list", outside: true });
  }
  if (recipients.length === 0) return null;
  return m.outside.check({ what, recipients, parts, ...(file ? { files: [{ slot: "file", name: file }] } : {}) });
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
/** Zoho's default event length codes. */
const DURATIONS = [15, 30, 45, 60, 90, 120];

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
  return pickEvent(body.events, occurrence);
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
          // A calendar left out of free/busy shows all its events as free there.
          ...(typeof c.include_infreebusy === "boolean" ? { in_free_busy: c.include_infreebusy } : {}),
          time_zone: str(c.timezone),
        })),
      });
    }
    case "events": {
      const r = rangeOf(input, MAX_LIST_DAYS);
      if (r.ok === false) return r.out;
      const calendar = input.calendar ?? (await defaultCalendar(m));
      const out: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      for (let start = r.from; start < r.to; start += LIST_WINDOW_DAYS * DAY) {
        const end = Math.min(r.to, start + LIST_WINDOW_DAYS * DAY);
        const body = await m.api.call({
          method: "GET",
          path: `/calendars/${encodeURIComponent(calendar)}/events`,
          query: { range: JSON.stringify({ start: zohoUtc(start), end: zohoUtc(end) }), byinstance: true },
          headers: input.details ? { Accept: "application/json+large" } : undefined,
        });
        for (const e of eventsOf(body.events)) {
          const v = eventView(e, m.zone);
          // An occurrence's id is its start in UTC (a day for all-day ones), as Zoho names it.
          if (!v.occurrence && (e.isrep === true || str(e.rrule))) {
            const st = readZohoTime(((e.dateandtime ?? {}) as Raw).start);
            if (st) v.occurrence = "day" in st ? zohoDate(st.day) : zohoUtc(st.ms);
          }
          // Windows share their edges: list each event (occurrence) once.
          const key = `${v.id}|${v.occurrence ?? v.start}`;
          if (!seen.has(key)) {
            seen.add(key);
            out.push(v);
          }
        }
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
      return done({ occurrences: eventsOf(body.events).map((e) => eventView(e, m.zone)), ...note(m) });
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
      return done({ calendar, events: eventsOf(body.search).map((e) => eventView(e, m.zone)), ...note(m) });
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
      const s = (arr(body.settings)[0] ?? (body.settings as Raw | undefined) ?? {}) as Raw;
      const day = (v: unknown) => (typeof v === "number" || /^\d$/.test(String(v)) ? DAYS[Number(v)] ?? null : str(v));
      return done({
        settings: {
          time_zone: str(s.timezone),
          week_starts: day(s.weekstart),
          work_week: [day(s.workweek_start), day(s.workweek_end)],
          work_hours: [s.hourstart ?? null, s.hourend ?? null],
          default_event_minutes: DURATIONS[Number(s.event_duration)] ?? null,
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
    // end_date is the last day; Zoho wants the day after it.
    return { ok: true, value: { isallday: true, dateandtime: { start: zohoDate(f.start_date), end: zohoDate(addDays(end, 1)), ...(f.time_zone ? { timezone: f.time_zone } : {}) } } };
  }
  return { ok: true, value: null };
}

function fieldsFrom(f: EventFields): Raw {
  // (the agent's reminders are "minutes before"; Zoho wants them negative)
  return {
    ...(f.title !== undefined ? { title: f.title } : {}),
    ...(f.repeat !== undefined ? { rrule: f.repeat } : {}),
    ...(f.location !== undefined ? { location: f.location } : {}),
    ...(f.description !== undefined ? { description: f.description } : {}),
    ...(f.link !== undefined ? { url: f.link } : {}),
    ...(f.reminders !== undefined ? { reminders: remindersOut(f.reminders) } : {}),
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

/** An occurrence id (yyyyMMddTHHmmssZ, or yyyyMMdd) as an instant. */
function occurrenceStart(occ: string): number | null {
  const t = readZohoTime(occ);
  if (!t) return null;
  return "day" in t ? Date.parse(`${t.day}T00:00:00Z`) : t.ms;
}

/**
 * A series' rule for the part from `occurrence` on. Zoho starts the split-off
 * part over with the whole rule, so a COUNT would run past where the series
 * ended: it becomes what's left after the occurrences before this one.
 */
async function ruleFromOccurrence(m: CalCtx, calendar: string, event: string, series: Raw, occurrence: string): Promise<string | null | { error: Outcome }> {
  const rule = str(series.rrule);
  if (!rule) return null;
  const count = /(?:^|;)COUNT=(\d+)/.exec(rule);
  if (!count) return rule;
  const first = readZohoTime(((series.dateandtime ?? {}) as Raw).start);
  const firstAt = first ? ("day" in first ? Date.parse(`${first.day}T00:00:00Z`) : first.ms) : null;
  const splitAt = occurrenceStart(occurrence);
  if (firstAt === null || splitAt === null) return { error: fail("zoho_unavailable", "Zoho didn't give the series' start, so its remaining occurrences can't be worked out") };
  let before = 0;
  const windowMs = 90 * DAY;
  for (let from = firstAt, i = 0; from < splitAt && i < 40; from += windowMs, i++) {
    const to = Math.min(splitAt, from + windowMs);
    const body = await m.api.call({
      method: "GET",
      path: `/calendars/${encodeURIComponent(calendar)}/events/${encodeURIComponent(event)}/byinstance`,
      query: { range: JSON.stringify({ start: zohoUtc(from), end: zohoUtc(to) }) },
    });
    for (const e of eventsOf(body.events)) {
      const st = readZohoTime(((e.dateandtime ?? {}) as Raw).start);
      const at = st ? ("day" in st ? Date.parse(`${st.day}T00:00:00Z`) : st.ms) : null;
      if (at !== null && at >= from && at < to) before++;
    }
  }
  const left = Number(count[1]) - before;
  if (left < 1) return { error: fail("invalid_request", "that occurrence is past the end of the series") };
  return rule.replace(/(^|;)COUNT=\d+/, `$1COUNT=${left}`);
}

/**
 * Everyone known to be on an event: organiser, attendees (from the series
 * when an occurrence doesn't list them) and members Zoho shows in its groups.
 * Null when Zoho gave no attendee list at all, so nobody can be vouched for.
 */
function knownPeople(series: Raw, current: Raw, me: string | null): Array<string | null> | null {
  const withList = [current, series].find((e) => Array.isArray(e.attendees));
  if (!withList) {
    // Zoho leaves the list out of an event with no guests. Only one the person
    // organised, with no groups invited, counts as theirs alone; anything else stays unknown.
    const organizer = (str(series.organizer) ?? "").toLowerCase();
    const theirs = str(series.role) === "organizer" || (!!me && organizer === me.toLowerCase());
    const groups = [series, current].some((e) => e.group_attendees !== undefined || e.group_list !== undefined);
    return theirs && !groups ? [str(series.organizer) ?? me] : null;
  }
  return [str(series.organizer), str(current.organizer), ...peopleOn(withList), ...groupMemberAddresses(series), ...groupMemberAddresses(current)];
}

/** An event's version, as Zoho's digits (null if it didn't give one). */
function etagOf(e: Raw): number | null {
  const v = str(e.etag);
  return v && /^\d{1,20}$/.test(v) ? Number(v) : null;
}

/** Calendar takes its JSON in the request's address: refuse before it's too long to send. */
const MAX_DATA_CHARS = 24_000;
function urlTooLong(data: Raw): Outcome | null {
  return encodeURIComponent(JSON.stringify(data)).length > MAX_DATA_CHARS
    ? fail("too_large", "this event is too big to send to Zoho in one change (shorten the description or the attendee list)")
    : null;
}

// ── work ────────────────────────────────────────────────────────────────

export async function workAction(m: CalCtx, input: ZohoCalendarInput): Promise<Outcome> {
  switch (input.action) {
    case "create_event": {
      const times = timesFrom(input);
      if (times.ok === false) return times.out;
      if (!times.value) return fail("invalid_request", "give start and end (or start_date for all day)");
      if (!input.title) return fail("invalid_request", "give a title");
      const people = (input.attendees ?? []).map((a) => plainAddress(a.address)!);
      const out = insideOnly(m, people, "an event with people outside the organisation emails them");
      if (out) return out;
      const held = await approveEventMail(
        m,
        "Calendar invitation",
        [
          ...(input.attendees ?? []).map((a) => ({ kind: a.optional ? "Optional attendee" : "Attendee", address: plainAddress(a.address) })),
          ...(input.groups ?? []).map((g) => ({ kind: "Group", address: `group ${g}` })),
        ],
        setParts(input),
        input.file ? input.file.name : null,
      );
      if (held) return held;
      const calendar = input.calendar ?? (await defaultCalendar(m));
      const eventdata: Raw = {
        ...times.value,
        // Busy unless asked otherwise: Zoho's own default shows the person as free.
        transparency: 0,
        ...fieldsFrom(input),
        ...(people.length ? { attendees: (input.attendees ?? []).map((a) => ({ email: plainAddress(a.address)!, permission: 1, attendance: a.optional ? 2 : 1 })) } : {}),
        ...(input.groups?.length ? { group_attendees: input.groups.map((g) => ({ zid: Number(g) })) } : {}),
        // Below Work anywhere, invitees can't pass the event on.
        ...(m.anywhere ? {} : { allowForwarding: false }),
        notify_attendee: people.length || input.groups?.length ? (input.notify === false ? 0 : 1) : 0,
      };
      const tooBig = urlTooLong(eventdata);
      if (tooBig) return tooBig;
      if (input.file) {
        const f = await uploadFile(m);
        if (typeof f !== "string") return f;
        eventdata.attach = { fileId: f };
      }
      const body = await m.api.call({ method: "POST", path: `/calendars/${encodeURIComponent(calendar)}/events`, query: { eventdata: JSON.stringify(eventdata) } });
      const e = pickEvent(body.events);
      return done({ created: e ? eventView(e, m.zone) : null, ...note(m) });
    }
    case "update_event": {
      const scope = input.apply_to ?? (input.occurrence ? "this" : "all");
      if (scope !== "all" && !input.occurrence) return fail("invalid_request", "changing this occurrence (or this and following) needs occurrence (from occurrences)");
      if (input.time_zone && !input.start && !input.end && !input.start_date && !input.end_date) {
        return fail("invalid_request", "time_zone alone changes nothing: give the new start and end with it");
      }
      // The series carries the attendee list; an occurrence may not show it.
      const series = await getEvent(m, input.calendar, input.event);
      if (!series) return fail("not_found", "no such event");
      const current = scope === "all" ? series : await getEvent(m, input.calendar, input.event, input.occurrence);
      if (!current) return fail("not_found", "no such occurrence");
      const known = knownPeople(series, current, m.address);
      if (known === null && !m.anywhere) {
        return fail("outside_recipients", "Zoho didn't say who's on this event, so it can't be checked that everyone is inside; that needs the Work anywhere level");
      }
      const removing = new Set((input.remove_attendees ?? []).map((a) => a.toLowerCase()));
      const adding = (input.add_attendees ?? []).map((a) => ({ address: plainAddress(a.address)!, optional: a.optional }));
      const out =
        insideOnly(m, known ?? [], "this event has people outside the organisation, and Zoho emails them on every change") ??
        insideOnly(m, adding.map((a) => a.address), "inviting people outside the organisation emails them");
      if (out) return out;
      const times = timesFrom(input);
      if (times.ok === false) return times.out;
      const version = etagOf(current);
      if (!version) return fail("zoho_unavailable", "Zoho didn't give this event's version, so it can't be changed safely");
      // Zoho replaces the whole event on a change: start from what's there.
      const source = arr(current.attendees).length ? current : series;
      const kept = arr(source.attendees)
        .filter((a) => !removing.has((str(a.email) ?? "").toLowerCase()))
        .map((a) => {
          const perm = Number(a.permission ?? a.privilege);
          return {
            email: str(a.email),
            ...(str(a.zid) ? { zid: Number(a.zid) } : {}),
            ...(str(a.status) ? { status: str(a.status) } : {}),
            attendance: Number(a.attendance) === 2 ? 2 : Number(a.attendance) === 0 ? 0 : 1,
            ...(perm >= 0 && perm <= 3 ? { permission: perm } : {}),
          };
        });
      const have = new Set(kept.map((a) => (a.email ?? "").toLowerCase()));
      const attendees = [...kept, ...adding.filter((a) => !have.has(a.address)).map((a) => ({ email: a.address, attendance: a.optional ? 2 : 1, permission: 1 }))];
      const dt = (current.dateandtime ?? {}) as Raw;
      const currentTimes = (() => {
        const st = readZohoTime(dt.start);
        const en = readZohoTime(dt.end);
        if (!st || !en) return null;
        const conv = (t: { ms: number } | { day: string }) => ("day" in t ? zohoDate(t.day) : zohoUtc(t.ms));
        return { isallday: current.isallday === true, dateandtime: { start: conv(st), end: conv(en), ...(str(dt.timezone) ? { timezone: str(dt.timezone) } : {}) } };
      })();
      const when = times.value ?? currentTimes;
      if (!when) return fail("zoho_unavailable", "Zoho didn't give this event's times, so it can't be changed safely");
      const dropped = new Set((input.remove_groups ?? []).map(Number));
      const groups = [...new Set([...groupIds(current), ...groupIds(series), ...(input.add_groups ?? []).map(Number)])].filter((g) => !dropped.has(g));
      // Whichever description Zoho holds, never both.
      const description = input.description !== undefined ? {} : str(current.richtext_description) ? { richtext_description: str(current.richtext_description) } : str(current.description) ? { description: str(current.description) } : {};
      let rule: string | null = null;
      if (scope === "all") rule = str(current.rrule);
      else if (scope === "this_and_following") {
        const r = await ruleFromOccurrence(m, input.calendar, input.event, series, input.occurrence!);
        if (r !== null && typeof r === "object") return r.error;
        rule = r as string | null;
      }
      let fileId: string | null = null;
      const eventdata: Raw = {
        title: str(current.title) ?? "",
        ...when,
        ...(rule ? { rrule: rule } : {}),
        ...(str(current.location) ? { location: str(current.location) } : {}),
        ...description,
        ...(str(current.url) ? { url: str(current.url) } : {}),
        ...(str(current.color) ? { color: str(current.color) } : {}),
        isprivate: current.isprivate === true,
        transparency: Number(current.transparency) === 1 ? 1 : 0,
        // Zoho's own reminder values, passed through unchanged. Zoho refuses an
        // empty list (ARRAY_SIZE_OUT_OF_RANGE), so none is left out.
        ...(arr(current.reminders).length ? { reminders: arr(current.reminders).map((r) => ({ action: str(r.action), minutes: Number(r.minutes) || 0 })) } : {}),
        ...(typeof current.calendar_alarm === "boolean" ? { calendar_alarm: current.calendar_alarm } : {}),
        ...(str(current.conference) ? { conference: str(current.conference) } : {}),
        ...fieldsFrom(input),
        ...(attendees.length ? { attendees } : {}),
        ...(groups.length ? { group_attendees: groups.map((zid) => ({ zid })) } : {}),
        allowForwarding: m.anywhere ? current.allowForwarding === true : false,
        etag: version,
        ...(scope !== "all" ? { recurrenceid: input.occurrence, recurrence_edittype: EDIT_TYPE[scope] } : str(current.rrule) ? { recurrence_edittype: "all" } : {}),
        notify_attendee: attendees.length > 1 || groups.length ? (input.notify === false ? 0 : 1) : 0,
      };
      const tooBig = urlTooLong(eventdata);
      if (tooBig) return tooBig;
      const staying = known === null
        ? [{ kind: "Attendee", address: null }]
        : known.filter((a): a is string => a !== null && !removing.has(a.toLowerCase())).map((a) => ({ kind: "Attendee", address: a }));
      const held = await approveEventMail(
        m,
        "Event change",
        [
          ...staying,
          ...adding.map((a) => ({ kind: "Added", address: a.address })),
          ...[...removing].map((a) => ({ kind: "Removed", address: a })),
          ...groups.map((g) => ({ kind: "Group", address: `group ${g}` })),
        ],
        [
          ...(scope !== "all" ? [{ label: "Changes", text: scope === "this" ? `this occurrence (${input.occurrence})` : `this occurrence (${input.occurrence}) and the ones after it` }] : []),
          // Zoho sends attendees the whole event as it will be: all of it is shown.
          ...eventParts(afterChange(current, eventdata)),
          ...existingFiles(current),
        ],
        input.file ? input.file.name : null,
      );
      if (held) return held;
      if (input.file) {
        const f = await uploadFile(m);
        if (typeof f !== "string") return f;
        fileId = f;
        // Only the new file: Zoho adds it to the ones already there.
        eventdata.attach = { fileId };
      }
      try {
        const body = await m.api.call({
          method: "PUT",
          path: `/calendars/${encodeURIComponent(input.calendar)}/events/${encodeURIComponent(input.event)}`,
          query: { eventdata: JSON.stringify(eventdata) },
        });
        const e = pickEvent(body.events);
        return done({ updated: e ? eventView(e, m.zone) : { id: input.event }, ...note(m) });
      } catch (err) {
        if (err instanceof ZohoError && err.kind === "conflict") {
          return fail("changed_meanwhile", "someone changed this event since it was read; read it again and redo the change", { event: input.event });
        }
        throw err;
      }
    }
    case "move_event": {
      // Only between the person's own calendars.
      const own = await m.api.call({ method: "GET", path: "/calendars", query: { category: "own" } });
      const mine = arr(own.calendars).filter((c) => str(c.privilege) === "owner" || str(c.privilege) === null);
      if (!mine.some((c) => str(c.uid) === input.to_calendar)) return fail("not_allowed", "events can only be moved into the person's own calendars");
      const current = await getEvent(m, input.calendar, input.event);
      if (!current) return fail("not_found", "no such event");
      const known = knownPeople(current, current, m.address);
      if (known === null && !m.anywhere) return fail("outside_recipients", "Zoho didn't say who's on this event, so it can't be checked; that needs the Work anywhere level");
      const out = insideOnly(m, known ?? [], "this event has people outside the organisation, and Zoho emails them on every change");
      if (out) return out;
      const held = await approveEventMail(
        m,
        "Event move",
        known === null ? [{ kind: "Attendee", address: null }] : known.filter((a) => a !== null).map((a) => ({ kind: "Attendee", address: a })),
        [...eventParts(current), ...existingFiles(current), { label: "To calendar", text: input.to_calendar }],
      );
      if (held) return held;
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
      const scope = input.apply_to ?? (input.occurrence ? "this" : "all");
      if (scope !== "all" && !input.occurrence) return fail("invalid_request", "deleting this occurrence (or this and following) needs occurrence (from occurrences)");
      const series = await getEvent(m, input.calendar, input.event);
      if (!series) return fail("not_found", "no such event");
      const current = scope === "all" ? series : await getEvent(m, input.calendar, input.event, input.occurrence);
      if (!current) return fail("not_found", "no such occurrence");
      const organizer = (str(series.organizer) ?? "").toLowerCase();
      if (str(series.role) !== "organizer" && (!m.address || organizer !== m.address.toLowerCase())) {
        return fail("not_allowed", "only events the person organised can be deleted");
      }
      const known = knownPeople(series, current, m.address);
      if (known === null && !m.anywhere) return fail("outside_recipients", "Zoho didn't say who's on this event, so it can't be checked; that needs the Work anywhere level");
      const out = insideOnly(m, known ?? [], "this event has people outside the organisation, and deleting it emails them");
      if (out) return out;
      const held = await approveEventMail(
        m,
        "Event cancellation",
        known === null ? [{ kind: "Attendee", address: null }] : known.filter((a) => a !== null).map((a) => ({ kind: "Attendee", address: a })),
        [
          ...eventParts(current),
          ...(scope !== "all" ? [{ label: "Cancels", text: scope === "this" ? `this occurrence (${input.occurrence})` : `this occurrence (${input.occurrence}) and the ones after it` }] : []),
        ],
      );
      if (held) return held;
      const version = etagOf(current);
      if (!version) return fail("zoho_unavailable", "Zoho didn't give this event's version, so it can't be deleted safely");
      const eventdata: Raw = {
        uid: input.event,
        etag: version,
        ...(scope !== "all" ? { recurrenceid: input.occurrence, recurrence_edittype: EDIT_TYPE[scope] } : {}),
        notify_attendee: arr(series.attendees).length > 1 || groupIds(series).length ? (input.notify === false ? 0 : 1) : 0,
      };
      try {
        await m.api.call({
          method: "DELETE",
          path: `/calendars/${encodeURIComponent(input.calendar)}/events/${encodeURIComponent(input.event)}`,
          query: { eventdata: JSON.stringify(eventdata) },
          headers: { etag: String(version) },
        });
      } catch (err) {
        if (err instanceof ZohoError && err.kind === "conflict") {
          return fail("changed_meanwhile", "someone changed this event since it was read; read it again first", { event: input.event });
        }
        throw err;
      }
      return done({ deleted: input.event, ...(scope !== "all" ? { occurrence: input.occurrence, apply_to: scope } : {}) });
    }
    case "create_calendar": {
      // Never public, never private-flag changes: only these keys are sent.
      const data = {
        name: input.name,
        color: input.color ?? "#8cbf40",
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.in_free_busy !== undefined ? { include_infreebusy: input.in_free_busy } : {}),
        ...(input.reminders ? { reminders: remindersOut(input.reminders) } : {}),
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
        ...(input.reminders ? { reminders: remindersOut(input.reminders) } : {}),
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
        ...(input.default_event_minutes !== undefined ? { event_duration: String(DURATIONS.indexOf(Number(input.default_event_minutes))) } : {}),
        ...(input.accept_invites !== undefined ? { allow_eventinvite: input.accept_invites } : {}),
      };
      if (Object.keys(data).length === 0) return fail("invalid_request", "give a setting to change");
      if (input.time_zone !== undefined && !zoneOk(input.time_zone)) return fail("invalid_request", `time_zone "${input.time_zone}" isn't a time zone name`);
      await m.api.call({ method: "PUT", path: "/settings", query: { settingsdata: JSON.stringify(data) } });
      return done({ updated: Object.keys(data) });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}
