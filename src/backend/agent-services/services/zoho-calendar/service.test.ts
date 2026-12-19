/**
 * zoho-calendar against a stand-in Zoho Calendar: the three levels and what
 * each asks Zoho for, outsiders only at Work anywhere, deleting only when
 * switched on and only the person's own events, never a public calendar,
 * whole-event changes that keep what's there, times, regions, and that
 * nothing from a calendar reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});
vi.mock("../../../utils/person-time-zone.js", () => ({ getPersonTimeZone: vi.fn() }));

import { createZohoCalendarService } from "./service.js";
import { zohoCalendarInput, actionLevel } from "./input.js";
import { readZohoTime, zohoUtc } from "./calendar.js";
import { fail, type OutsideSendGate, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { RequestInitLike, ResponseLike } from "./calendar-api.js";

const CAL = "1683be4ab6c74d2ab02e6450a0b34d4a";
const EV = "05bc508fac974ba4b99f56390137bcb4@zoho.com";
const OUTEV = "0355da9f49884db8bef8c8f22c976dfc@zoho.com";
const NOTMINE = "aaaa508fac974ba4b99f56390137bcb4@zoho.com";
const LEVEL_ORDER = ["read", "work_inside", "work_anywhere"];

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
}
type Answer = { status?: number; json?: unknown };

const event = (uid: string, extra: Record<string, unknown> = {}) => ({
  uid,
  caluid: CAL,
  title: "Planning",
  description: "Agenda: budget",
  location: "Room 4",
  isallday: false,
  dateandtime: { timezone: "America/New_York", start: "20261218T150000-0500", end: "20261218T153000-0500" },
  organizer: "pat@org.example",
  role: "organizer",
  attendees: [
    { email: "pat@org.example", status: "ACCEPTED", attendance: 1 },
    { email: "ann@org.example", status: "NEEDS-ACTION", attendance: 2 },
  ],
  reminders: [{ action: "popup", minutes: "-10" }],
  etag: 1500358633876,
  ...extra,
});

function standIn(overrides: Record<string, (c: Call) => Answer> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, (c: Call) => Answer> = {
    "GET /api/v1/calendars": () => ({ json: { calendars: [{ uid: CAL, name: "Pat", privilege: "owner", isdefault: true }] } }),
    [`GET /api/v1/calendars/${CAL}/events`]: () => ({ json: { events: [event(EV)] } }),
    [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [event(EV)] } }),
    [`GET /api/v1/calendars/${CAL}/events/${OUTEV}`]: () => ({
      json: { events: [event(OUTEV, { attendees: [{ email: "pat@org.example" }, { email: "sam@client.example" }] })] },
    }),
    [`GET /api/v1/calendars/${CAL}/events/${NOTMINE}`]: () => ({ json: { events: [event(NOTMINE, { organizer: "ann@org.example", role: "participant" })] } }),
    [`POST /api/v1/calendars/${CAL}/events`]: (c) => ({ json: { events: [{ ...event("new@zoho.com"), ...JSON.parse(c.url.searchParams.get("eventdata")!) }] } }),
    [`PUT /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [event(EV, { etag: 1500358633999 })] } }),
    [`PUT /api/v1/calendars/${CAL}/events/${OUTEV}`]: () => ({ json: { events: [event(OUTEV)] } }),
    [`DELETE /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [{ estatus: "deleted" }] } }),
    "GET /api/v1/calendars/freebusy": () => ({
      json: {
        freebusy: [
          { startTime: "20261218T200000Z", endTime: "20261218T203000Z", fbtype: "busy" },
          { startTime: "20261230T200000Z", endTime: "20261230T203000Z", fbtype: "busy" },
        ],
      },
    }),
    "POST /api/v1/calendars": (c) => ({ json: { calendars: [{ uid: "newcal", name: JSON.parse(c.url.searchParams.get("calendarData")!).name }] } }),
    [`PUT /api/v1/calendars/${CAL}`]: () => ({ json: { calendars: [{ uid: CAL }] } }),
    "POST /api/v1/attachment": () => ({ json: { attachments: [{ fileId: "1669355207679000001" }] } }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const c: Call = { method: init.method, url: u, headers: init.headers ?? {} };
    calls.push(c);
    const route = routes[`${init.method} ${decodeURIComponent(u.pathname)}`];
    const a = route ? route(c) : { status: 404, json: { error: [{ error_code: "NOT_FOUND", message: "no route" }] } };
    const status = a.status ?? 200;
    const text = JSON.stringify(a.json ?? {});
    return { status, ok: status < 400, text: async () => text };
  };
  return { fetch, calls };
}

function setup(opts: { level?: string; zone?: string | null; region?: string; settings?: Record<string, string>; outside?: OutsideSendGate; routes?: Parameters<typeof standIn>[0] } = {}) {
  const z = standIn(opts.routes);
  const svc = createZohoCalendarService({ fetch: z.fetch, personTimeZone: async () => (opts.zone === undefined ? "America/New_York" : opts.zone) });
  const rejected = vi.fn();
  const level = opts.level ?? "work_inside";
  const log = { info: vi.fn(), warn: vi.fn() };
  const now = Date.UTC(2026, 11, 15, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext => ({
    requestId: "r",
    host: { id: "1", idNum: 1 },
    attachments,
    secrets: {},
    settings: { allow_delete: "off", inside_domains: "", ...opts.settings },
    userSecrets: {},
    user: { id: "u1", username: "pat" },
    account: {
      level,
      allowedLevel: level,
      accessToken: "tok",
      region: opts.region ?? "us",
      accountsServer: "https://accounts.zoho.com",
      apiDomain: null,
      address: "pat@org.example",
      require: (need: string) =>
        LEVEL_ORDER.indexOf(need) <= LEVEL_ORDER.indexOf(level) ? null : (fail("not_allowed", "above their level") as ServiceResult<never>),
      rejected,
    },
    log,
    now: () => now,
    ...(opts.outside ? { outside: opts.outside } : {}),
  }) as ServiceContext;
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(zohoCalendarInput.parse(input), ctx(attachments));
  return { z, svc, call, log, rejected };
}

const okResult = (r: ServiceResult) => {
  if (r.ok !== true) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as { ok: true; result: Record<string, any> };
};
const failed = (r: ServiceResult) => {
  if (r.ok !== false) throw new Error(`expected failure, got ${JSON.stringify(r)}`);
  return r as { ok: false; code: string; message?: string; details?: Record<string, any> };
};
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const sentData = (c: Call, key = "eventdata") => JSON.parse(c.url.searchParams.get(key)!);

describe("zoho-calendar: levels and what Zoho is asked for", () => {
  const svc = createZohoCalendarService({ fetch: standIn().fetch, personTimeZone: async () => null });
  const [read, inside, anywhere] = svc.account!.levels;

  it("has three levels; Read asks for nothing that changes anything", () => {
    expect(svc.account!.levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(read.scopes.filter((s) => /CREATE|UPDATE|DELETE|ALL/.test(s))).toEqual([]);
  });

  it("both work levels ask for the same, so moving between them needs no reconnect", () => {
    expect([...anywhere.scopes].sort()).toEqual([...inside.scopes].sort());
    expect(inside.scopes).not.toContain("ZohoCalendar.calendar.DELETE");
    expect(inside.scopes.filter((s) => /^ZohoCalendar\..*\.ALL$/.test(s))).toEqual([]);
  });

  it("refuses work at Read before asking Zoho, and reading changes nothing", async () => {
    const t = setup({ level: "read" });
    expect(failed(await t.call({ action: "create_event", title: "x", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z" })).code).toBe("not_allowed");
    expect(t.z.calls).toEqual([]);
    okResult(await t.call({ action: "events", from: "2026-12-15T00:00:00Z", to: "2026-12-22T00:00:00Z" }));
    okResult(await t.call({ action: "event", calendar: CAL, event: EV }));
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("every lookup is Read and everything else Work", () => {
    const reads = ["me", "calendars", "events", "event", "occurrences", "search", "free_busy", "groups", "settings"];
    for (const o of zohoCalendarInput.options) expect(actionLevel(o.shape.action.value)).toBe(reads.includes(o.shape.action.value) ? "read" : "work_inside");
  });
});

describe("zoho-calendar: reading", () => {
  it("shows times in the person's zone and pages through long ranges a month at a time", async () => {
    const t = setup({ zone: "America/Los_Angeles" });
    const r = okResult(await t.call({ action: "events", from: "2026-12-01T00:00:00Z", to: "2027-02-09T00:00:00Z" }));
    expect(r.result.events[0]).toMatchObject({ id: EV, start: "2026-12-18T12:00:00-08:00", end: "2026-12-18T12:30:00-08:00", attendees: [{ address: "pat@org.example" }, { address: "ann@org.example", optional: true }] });
    expect(t.z.calls.filter((c) => c.url.pathname.endsWith("/events")).length).toBe(3);
    expect(failed(await t.call({ action: "events", from: "2026-01-01T00:00:00Z", to: "2027-06-01T00:00:00Z" })).code).toBe("bad_time");
  });

  it("keeps free/busy to the range asked", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "free_busy", person: "ann@org.example", from: "2026-12-18T00:00:00Z", to: "2026-12-19T00:00:00Z" }));
    expect(r.result.busy).toEqual([{ from: "2026-12-18T15:00:00-05:00", to: "2026-12-18T15:30:00-05:00" }]);
  });

  it("reads Zoho's time forms", () => {
    expect(readZohoTime("20221130T233000+0530")).toEqual({ ms: Date.parse("2022-11-30T18:00:00Z") });
    expect(readZohoTime("20221130")).toEqual({ day: "2022-11-30" });
    expect(zohoUtc(Date.parse("2026-12-18T20:00:00Z"))).toBe("20261218T200000Z");
  });
});

describe("zoho-calendar: outsiders only at Work anywhere", () => {
  it("won't invite outsiders at Work inside, and keeps invitees from forwarding", async () => {
    const t = setup();
    const base = { action: "create_event", title: "Review", start: "2026-12-18T15:00:00", end: "2026-12-18T15:30:00", time_zone: "America/New_York" };
    const r = failed(await t.call({ ...base, attendees: [{ address: "sam@client.example" }] }));
    expect(r.code).toBe("outside_recipients");
    expect(writes(t.z.calls)).toEqual([]);
    okResult(await t.call({ ...base, attendees: [{ address: "ann@org.example", optional: true }] }));
    expect(sentData(t.z.calls.at(-1)!)).toMatchObject({
      title: "Review",
      dateandtime: { start: "20261218T200000Z", end: "20261218T203000Z", timezone: "America/New_York" },
      attendees: [{ email: "ann@org.example", attendance: 2 }],
      allowForwarding: false,
      notify_attendee: 1,
    });
  });

  it("leaves events that have outsiders alone at Work inside", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "update_event", calendar: CAL, event: OUTEV, title: "x" })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "move_event", calendar: CAL, event: OUTEV, to_calendar: CAL })).code).toBe("outside_recipients");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("allows them at Work anywhere", async () => {
    const t = setup({ level: "work_anywhere" });
    okResult(await t.call({ action: "update_event", calendar: CAL, event: OUTEV, title: "x" }));
    okResult(await t.call({ action: "create_event", title: "Client call", start: "2026-12-18T15:00:00Z", end: "2026-12-18T15:30:00Z", attendees: [{ address: "sam@client.example" }] }));
    expect(sentData(t.z.calls.at(-1)!).allowForwarding).toBeUndefined();
  });
});

describe("zoho-calendar: changes keep what's there", () => {
  it("sends the whole event back with its version, changing only what was asked", async () => {
    const t = setup();
    okResult(await t.call({ action: "update_event", calendar: CAL, event: EV, location: "Room 9", add_attendees: [{ address: "kim@org.example" }], remove_attendees: ["ann@org.example"] }));
    const sent = sentData(t.z.calls.at(-1)!);
    expect(sent).toMatchObject({
      title: "Planning",
      description: "Agenda: budget",
      location: "Room 9",
      dateandtime: { start: "20261218T200000Z", end: "20261218T203000Z", timezone: "America/New_York" },
      reminders: [{ action: "popup", minutes: -10 }],
      etag: 1500358633876,
    });
    expect(sent.attendees.map((a: { email: string }) => a.email)).toEqual(["pat@org.example", "kim@org.example"]);
    expect(t.z.calls.find((c) => c.method === "GET" && decodeURIComponent(c.url.pathname).endsWith(EV))!.headers.Accept).toBe("application/json+large");
  });

  it("adds and removes groups on an existing event (Zoho lists them keyed by group)", async () => {
    const t = setup({ routes: { [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [event(EV, { group_attendees: { "111": [{ email: "ann@org.example" }] } })] } }) } });
    okResult(await t.call({ action: "update_event", calendar: CAL, event: EV, add_groups: ["222"], remove_groups: ["111"] }));
    expect(sentData(t.z.calls.at(-1)!).group_attendees).toEqual([{ zid: 222 }]);
  });

  it("says when someone changed it meanwhile", async () => {
    const t = setup({ routes: { [`PUT /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ status: 409, json: { error: [{ error_code: "CONFLICT" }] } }) } });
    expect(failed(await t.call({ action: "update_event", calendar: CAL, event: EV, title: "x" })).code).toBe("changed_meanwhile");
  });

  it("attaches a file sent with the request", async () => {
    const t = setup();
    okResult(
      await t.call(
        { action: "create_event", title: "Review", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z", file: { slot: "file", name: "agenda.pdf" } },
        { file: { filename: "file.pdf", ext: "pdf", bytes: Buffer.from("PDF") } },
      ),
    );
    expect(sentData(t.z.calls.at(-1)!).attach).toEqual({ fileId: "1669355207679000001" });
  });
});

describe("zoho-calendar: fixes from review", () => {
  it("sends reminders as minutes before (negative to Zoho) and shows them that way", async () => {
    const t = setup();
    okResult(await t.call({ action: "create_event", title: "x", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z", reminders: [{ how: "popup", minutes_before: 15 }] }));
    expect(sentData(t.z.calls.at(-1)!).reminders).toEqual([{ action: "popup", minutes: -15 }]);
    const r = okResult(await t.call({ action: "event", calendar: CAL, event: EV }));
    expect(r.result.event.reminders).toEqual([{ how: "popup", minutes_before: 10 }]);
  });

  it("checks an occurrence against the series' attendees, and refuses when nobody can be vouched for", async () => {
    const OCC = "20261218T200000Z";
    const t = setup({
      routes: {
        [`GET /api/v1/calendars/${CAL}/events/${OUTEV}`]: (c) =>
          c.url.searchParams.get("recurrenceid")
            ? { json: { events: [{ ...event(OUTEV), attendees: undefined, recurrenceid: OCC }] } }
            : { json: { events: [event(OUTEV, { rrule: "FREQ=WEEKLY", attendees: [{ email: "pat@org.example" }, { email: "sam@client.example" }] })] } },
      },
    });
    expect(failed(await t.call({ action: "update_event", calendar: CAL, event: OUTEV, occurrence: OCC, title: "x" })).code).toBe("outside_recipients");
    // No list on someone else's event: nobody can vouch for who's on it.
    const u = setup({
      routes: { [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [{ ...event(EV), attendees: undefined, organizer: "ann@org.example", role: "participant" }] } }) },
    });
    expect(failed(await u.call({ action: "update_event", calendar: CAL, event: EV, title: "x" })).code).toBe("outside_recipients");
    expect(writes([...t.z.calls, ...u.z.calls])).toEqual([]);
    // Zoho leaves the list out of the person's own event with no guests: theirs alone, so it can change.
    const own = setup({
      routes: {
        [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [{ ...event(EV), attendees: undefined, reminders: undefined }] } }),
        [`POST /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [event(EV)] } }),
      },
    });
    okResult(await own.call({ action: "update_event", calendar: CAL, event: EV, title: "x" }));
    // Zoho refuses empty lists (ARRAY_SIZE_OUT_OF_RANGE): none are sent.
    const sent = sentData(own.z.calls.find((c) => c.method === "PUT")!);
    expect(sent).not.toHaveProperty("attendees");
    expect(sent).not.toHaveProperty("reminders");
    okResult(await own.call({ action: "move_event", calendar: CAL, event: EV, to_calendar: CAL }));
    // ...but not when groups are invited.
    const grouped = setup({
      routes: { [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [{ ...event(EV), attendees: undefined, group_list: [{ id: "77" }] }] } }) },
    });
    expect(failed(await grouped.call({ action: "update_event", calendar: CAL, event: EV, title: "x" })).code).toBe("outside_recipients");
  });

  it("needs an occurrence for this / this-and-following, and edits the series for all", async () => {
    const t = setup({ settings: { allow_delete: "on" } });
    expect(failed(await t.call({ action: "update_event", calendar: CAL, event: EV, apply_to: "this", title: "x" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "delete_event", calendar: CAL, event: EV, apply_to: "this" })).code).toBe("invalid_request");
    okResult(await t.call({ action: "update_event", calendar: CAL, event: EV, occurrence: "20261218T200000Z", apply_to: "all", title: "y" }));
    const sent = sentData(t.z.calls.at(-1)!);
    expect(sent.recurrenceid).toBeUndefined();
    expect(t.z.calls.filter((c) => c.method === "GET" && c.url.searchParams.get("recurrenceid")).length).toBe(0);
  });

  it("refuses a change without a version from Zoho", async () => {
    const t = setup({ routes: { [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [event(EV, { etag: undefined })] } }) } });
    expect(failed(await t.call({ action: "update_event", calendar: CAL, event: EV, title: "x" })).code).toBe("zoho_unavailable");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("keeps replies, formatted descriptions and alarms on a change", async () => {
    const t = setup({
      routes: { [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [event(EV, { richtext_description: "<b>Agenda</b>", calendar_alarm: true })] } }) },
    });
    okResult(await t.call({ action: "update_event", calendar: CAL, event: EV, location: "Room 2" }));
    const sent = sentData(t.z.calls.at(-1)!);
    expect(sent.richtext_description).toBe("<b>Agenda</b>");
    expect(sent.description).toBeUndefined();
    expect(sent.calendar_alarm).toBe(true);
    expect(sent.attendees[0]).toMatchObject({ email: "pat@org.example", status: "ACCEPTED" });
  });

  it("moves only into the person's own calendars", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "move_event", calendar: CAL, event: EV, to_calendar: "someonesgroupcal" })).code).toBe("not_allowed");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("reads settings from Zoho's list, and sends default length as Zoho's code", async () => {
    const t = setup({
      routes: {
        "GET /api/v1/settings": () => ({ json: { settings: [{ timezone: "Asia/Kolkata", weekstart: 0, workweek_start: 1, workweek_end: 5, hourstart: 9, hourend: 18, event_duration: 1, allow_eventinvite: "allow" }] } }),
        "PUT /api/v1/settings": () => ({ json: {} }),
      },
    });
    const r = okResult(await t.call({ action: "settings" }));
    expect(r.result.settings).toMatchObject({ time_zone: "Asia/Kolkata", week_starts: "sunday", work_week: ["monday", "friday"], default_event_minutes: 30 });
    okResult(await t.call({ action: "update_settings", default_event_minutes: "60" }));
    expect(sentData(t.z.calls.at(-1)!, "settingsdata")).toEqual({ event_duration: "3" });
    expect(failed(await t.call({ action: "update_settings", time_zone: "Mars/Olympus" })).code).toBe("invalid_request");
  });

  it("lists each event once across windows, with occurrence ids for repeats", async () => {
    const t = setup({ routes: { [`GET /api/v1/calendars/${CAL}/events`]: () => ({ json: { events: [event(EV, { isrep: true })] } }) } });
    const r = okResult(await t.call({ action: "events", from: "2026-12-01T00:00:00Z", to: "2027-02-09T00:00:00Z" }));
    expect(r.result.events).toHaveLength(1);
    expect(r.result.events[0].occurrence).toBe("20261218T200000Z");
  });

  it("only takes http(s) links and plain addresses", () => {
    const base = { action: "create_event", title: "x", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z" };
    expect(() => zohoCalendarInput.parse({ ...base, link: "javascript:alert(1)" })).toThrow();
    expect(() => zohoCalendarInput.parse({ ...base, attendees: [{ address: "a\\b@org.example" }] })).toThrow();
  });
});

describe("zoho-calendar: deleting, and never a public calendar", () => {
  it("is off until an admin switches it on", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "delete_event", calendar: CAL, event: EV })).code).toBe("not_allowed");
    expect(t.z.calls).toEqual([]);
  });

  it("when on, deletes only events the person organised, with the version", async () => {
    const t = setup({ settings: { allow_delete: "on" } });
    expect(failed(await t.call({ action: "delete_event", calendar: CAL, event: NOTMINE })).code).toBe("not_allowed");
    okResult(await t.call({ action: "delete_event", calendar: CAL, event: EV }));
    const del = t.z.calls.at(-1)!;
    expect(del.method).toBe("DELETE");
    expect(del.headers.etag).toBe("1500358633876");
    expect(sentData(del)).toMatchObject({ uid: EV, notify_attendee: 1 });
  });

  it("never sends public or private settings for a calendar, and has no way to delete one", async () => {
    const t = setup();
    okResult(await t.call({ action: "create_calendar", name: "Clinic", color: "#112233" }));
    okResult(await t.call({ action: "update_calendar", calendar: CAL, name: "Clinic 2" }));
    for (const c of writes(t.z.calls)) {
      const data = sentData(c, "calendarData");
      expect(data).not.toHaveProperty("public");
      expect(data).not.toHaveProperty("private");
    }
    expect(() => zohoCalendarInput.parse({ action: "update_calendar", calendar: CAL, public: "view" })).toThrow();
    expect(zohoCalendarInput.options.map((o) => o.shape.action.value)).not.toContain("delete_calendar");
  });
});

describe("zoho-calendar: regions, failures and the log", () => {
  it("talks only to the account's own region", async () => {
    const t = setup({ region: "ca" });
    okResult(await t.call({ action: "calendars" }));
    expect(new Set(t.z.calls.map((c) => c.url.origin))).toEqual(new Set(["https://calendar.zohocloud.ca"]));
    expect(failed(await setup({ region: "xx" }).call({ action: "calendars" })).code).toBe("zoho_unavailable");
  });

  it("drops a refused token", async () => {
    const t = setup({ routes: { "GET /api/v1/calendars": () => ({ status: 401, json: { error: [{ error_code: "INVALID_OAUTHTOKEN" }] } }) } });
    expect(failed(await t.call({ action: "calendars" })).code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
  });

  it("never logs titles, descriptions or attendees", async () => {
    const t = setup();
    await t.call({ action: "events", from: "2026-12-15T00:00:00Z", to: "2026-12-22T00:00:00Z" });
    await t.call({ action: "create_event", title: "Biopsy results", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z", attendees: [{ address: "sam@client.example" }] });
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    for (const s of ["Biopsy", "Planning", "Agenda", "sam@", "ann@"]) expect(logged).not.toContain(s);
  });
});

describe("zoho-calendar: fixes from live testing", () => {
  it("finds the event among the stubs, changed occurrences and series Zoho sends back", async () => {
    const series = event(EV, { rrule: "FREQ=WEEKLY;COUNT=10", title: "Series" });
    const changed = event(EV, { recurrenceid: "20261225T200000Z", title: "Moved one" });
    const cancelled = { uid: EV, estatus: "cancelled", caluid: CAL, recurrenceid: "20261218T200000Z" };
    const t = setup({ routes: { [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [cancelled, changed, series] } }) } });
    expect(okResult(await t.call({ action: "event", calendar: CAL, event: EV })).result.event).toMatchObject({ id: EV, title: "Series" });
    expect(okResult(await t.call({ action: "event", calendar: CAL, event: EV, occurrence: "20261225T200000Z" })).result.event).toMatchObject({ title: "Moved one" });
  });

  it("lists no events for an empty range, not Zoho's message", async () => {
    const t = setup({ routes: { [`GET /api/v1/calendars/${CAL}/events`]: () => ({ json: { events: [{ message: "No events found." }] } }) } });
    expect(okResult(await t.call({ action: "events", calendar: CAL, from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" })).result.events).toEqual([]);
  });

  it("takes end_date as the last day, and shows it that way", async () => {
    const t = setup({ level: "work_inside" });
    const r = okResult(await t.call({ action: "create_event", title: "Off", start_date: "2026-12-23", end_date: "2026-12-24" }));
    expect(sentData(t.z.calls.at(-1)!).dateandtime).toMatchObject({ start: "20261223", end: "20261225" });
    expect(r.result.created).toMatchObject({ all_day: true, start: "2026-12-23", end: "2026-12-24" });
  });

  it("makes new events busy unless told they're free", async () => {
    const t = setup({ level: "work_inside" });
    okResult(await t.call({ action: "create_event", title: "Busy", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z" }));
    expect(sentData(t.z.calls.at(-1)!).transparency).toBe(0);
    okResult(await t.call({ action: "create_event", title: "Free", start: "2026-12-18T15:00:00Z", end: "2026-12-18T16:00:00Z", free: true }));
    expect(sentData(t.z.calls.at(-1)!).transparency).toBe(1);
  });

  it("takes the default event length as a number too", () => {
    expect(zohoCalendarInput.parse({ action: "update_settings", default_event_minutes: 45 })).toMatchObject({ default_event_minutes: "45" });
  });
});

describe("zoho-calendar: splitting a counted series", () => {
  it("gives the part from an occurrence on only the occurrences left", async () => {
    const OCC = "20270111T150000Z";
    const series = event(EV, {
      rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=3",
      dateandtime: { timezone: "UTC", start: "20261228T150000Z", end: "20261228T153000Z" },
    });
    const t = setup({
      routes: {
        [`GET /api/v1/calendars/${CAL}/events/${EV}`]: () => ({ json: { events: [series] } }),
        [`GET /api/v1/calendars/${CAL}/events/${EV}/byinstance`]: () => ({
          json: {
            events: ["20261228", "20270104"].map((d) => event(EV, { dateandtime: { start: `${d}T150000Z`, end: `${d}T153000Z` } })),
          },
        }),
      },
    });
    okResult(await t.call({ action: "update_event", calendar: CAL, event: EV, occurrence: OCC, apply_to: "this_and_following", title: "Later" }));
    expect(sentData(t.z.calls.find((c) => c.method === "PUT")!)).toMatchObject({ rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=1", recurrence_edittype: "following" });
  });
});


/** A stand-in for the approval gate: records each send, holds any that reaches outside. */
function holdingGate() {
  const seen: OutsideSend[] = [];
  const gate: OutsideSendGate = {
    active: async () => true,
    async check(s) {
      seen.push(s);
      return s.recipients.some((r) => r.outside) ? (fail("awaiting_approval", "held") as ServiceResult<never>) : null;
    },
  };
  return { seen, gate };
}

describe("zoho-calendar: changes that email outsiders wait for approval", () => {
  it("an invitation names its attendees and what the agent set, and uploads nothing first", async () => {
    const g = holdingGate();
    const t = setup({ level: "work_anywhere", outside: g.gate });
    const r = await t.call(
      {
        action: "create_event",
        title: "Client call",
        start: "2026-12-18T15:00:00Z",
        end: "2026-12-18T15:30:00Z",
        description: "Pricing",
        attendees: [{ address: "sam@client.example" }, { address: "ann@org.example", optional: true }],
        file: { slot: "file", name: "deck.pdf" },
      },
      { file: { filename: "file.pdf", ext: "pdf", bytes: Buffer.from("PDF") } },
    );
    expect(failed(r).code).toBe("awaiting_approval");
    expect(writes(t.z.calls)).toEqual([]);
    expect(g.seen[0]).toMatchObject({
      what: "Calendar invitation",
      recipients: [
        { kind: "Attendee", address: "sam@client.example", outside: true },
        { kind: "Optional attendee", address: "ann@org.example", outside: false },
      ],
      files: [{ slot: "file", name: "deck.pdf" }],
    });
    expect(g.seen[0]!.parts).toEqual(expect.arrayContaining([{ label: "Title", text: "Client call" }, { label: "Description", text: "Pricing" }]));
  });

  it("changing, moving or deleting an event with an outsider on it waits too", async () => {
    const g = holdingGate();
    const t = setup({ level: "work_anywhere", outside: g.gate, settings: { allow_delete: "on" } });
    expect(failed(await t.call({ action: "update_event", calendar: CAL, event: OUTEV, title: "Moved" })).code).toBe("awaiting_approval");
    expect(failed(await t.call({ action: "move_event", calendar: CAL, event: OUTEV, to_calendar: CAL })).code).toBe("awaiting_approval");
    expect(failed(await t.call({ action: "delete_event", calendar: CAL, event: OUTEV })).code).toBe("awaiting_approval");
    expect(writes(t.z.calls)).toEqual([]);
    expect(g.seen.map((s) => s.what)).toEqual(["Event change", "Event move", "Event cancellation"]);
    expect(g.seen[0]!.recipients).toContainEqual({ kind: "Attendee", address: "sam@client.example", outside: true });
  });

  it("a change shows the whole event as attendees will get it, not just what changed", async () => {
    const g = holdingGate();
    const t = setup({ level: "work_anywhere", outside: g.gate });
    await t.call({ action: "update_event", calendar: CAL, event: EV, title: "Planning v2", add_attendees: [{ address: "jo@client.example" }] });
    const parts = Object.fromEntries(g.seen[0]!.parts.map((p) => [p.label, p.text]));
    expect(parts).toMatchObject({ Event: "Planning v2", Description: "Agenda: budget", Location: "Room 4" });
    expect(g.seen[0]!.recipients).toContainEqual({ kind: "Added", address: "jo@client.example", outside: true });
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("an event with only people inside goes straight through", async () => {
    const g = holdingGate();
    const t = setup({ level: "work_anywhere", outside: g.gate });
    okResult(await t.call({ action: "update_event", calendar: CAL, event: EV, title: "x", add_attendees: [{ address: "kim@org.example" }] }));
  });
});
