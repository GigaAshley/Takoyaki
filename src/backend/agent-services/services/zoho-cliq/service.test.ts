/**
 * zoho-cliq against a stand-in Cliq: the two levels and what each asks Zoho
 * for, the inside-the-organisation check on everything that reaches people,
 * the hourly posting limit, nothing ever deleted, regions, times, and that
 * nothing from a chat reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});
vi.mock("../../../utils/person-time-zone.js", () => ({ getPersonTimeZone: vi.fn() }));

import { createZohoCliqService } from "./service.js";
import { zohoCliqInput, actionLevel } from "./input.js";
import { fail, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { RequestInitLike, ResponseLike } from "./cliq-api.js";

const CHAT = "CT_1001_2002";
const OUTCHAT = "CT_3003_4004";
const THREAD = "CT_5005_6006";
const BOTCHAT = "CT_7007_8008";
const CHANNEL = "O1731000000016";
const EXTCHANNEL = "E1731000000099";
const LEVEL_ORDER = ["read", "work"];

interface Call {
  method: string;
  url: URL;
  body: string | FormData | undefined;
}
type Answer = { status?: number; json?: unknown; bytes?: Buffer; headers?: Record<string, string> };

let GUEST_CHATS: string[] = [];
let EXTERNAL_CHANNELS: Array<{ channel_id: string; chat_id: string }> = [];
const DIRECTORY = [
  { id: "100", email_id: "pat@org.example" },
  { id: "101", email_id: "ann@org.example" },
];
const members = (...emails: string[]) => ({ members: emails.map((e, i) => ({ user_id: String(100 + i), email_id: e, name: e.split("@")[0] })) });

function standIn(overrides: Record<string, (c: Call) => Answer> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, (c: Call) => Answer> = {
    // v3 chat list: also answers "which of these chats have guests" (none here).
    "GET /api/v3/chats": (c) =>
      c.url.searchParams.get("type") === "guests"
        ? { json: { chats: (GUEST_CHATS as string[]).filter((id) => (c.url.searchParams.get("chat_ids") ?? "").split(",").includes(id)).map((id) => ({ chat_id: id })) } }
        : {
            json: {
              chats: [
                { chat_id: CHAT, name: "Ops", chat_type: "group_chat", unread_message_count: 2, last_modified_time: "2026-11-27T14:30:00Z" },
                { chat_id: "CT_9_9", name: "Ann", chat_type: "direct_message", unread_message_count: 0 },
              ].filter((x) => c.url.searchParams.get("type") !== "dm" || x.chat_type === "direct_message"),
            },
          },
    // Like Cliq: a level filter on the list fails; each channel says its own level.
    "GET /api/v3/channels": (c) =>
      c.url.searchParams.has("level")
        ? { status: 400, json: { code: "operation_failed", message: "Sorry, we couldn't process your request due to a technical error." } }
        : { json: { data: EXTERNAL_CHANNELS.map((x) => ({ ...x, level: "external" })) } },
    "GET /api/v2/chats": () => ({
      json: {
        chats: [
          { chat_id: CHAT, name: "Ops", chat_type: "group_chat", unread_count: 2, last_modified_time: 1795789800000 },
          { chat_id: "CT_9_9", name: "Ann", chat_type: "direct_message", unread_count: 0, last_modified_time: 1795789800000 },
        ],
      },
    }),
    [`GET /api/v3/chats/${CHAT}`]: () => ({ json: { data: { chat_id: CHAT, chat_type: "group_chat" } } }),
    [`GET /api/v3/chats/${CHAT}/members`]: () => ({ json: members("pat@org.example", "ann@org.example") }),
    [`GET /api/v3/chats/${OUTCHAT}`]: () => ({ json: { data: { chat_id: OUTCHAT, chat_type: "group_chat" } } }),
    [`GET /api/v3/chats/${OUTCHAT}/members`]: () => ({ json: members("pat@org.example", "sam@client.example") }),
    [`GET /api/v3/chats/${THREAD}`]: () => ({ json: { data: { chat_id: THREAD, chat_type: "thread", parent_chat_id: OUTCHAT } } }),
    [`GET /api/v3/chats/${THREAD}/members`]: () => ({ json: members("pat@org.example") }),
    [`GET /api/v3/chats/${BOTCHAT}`]: () => ({ json: { data: { chat_id: BOTCHAT, chat_type: "bot" } } }),
    [`GET /api/v3/chats/${BOTCHAT}/members`]: () => ({ json: members("pat@org.example") }),
    [`GET /api/v2/chats/${CHAT}/messages`]: () => ({
      json: { data: [{ id: "1795789800000_1", sender: { id: "100", name: "Ann" }, time: 1795789800000, type: "text", content: { text: "Lunch at noon?" } }] },
    }),
    [`POST /api/v2/chats/${CHAT}/message`]: () => ({ json: { message_id: "1795789900000_2" } }),
    [`PUT /api/v2/chats/${CHAT}/messages/1795789800000_1`]: () => ({ json: {} }),
    [`POST /api/v2/chats/${CHAT}/messages/1795789800000_1/reactions`]: () => ({ json: {} }),
    "POST /api/v3/messages": () => ({ json: { data: { forwarded: { chat_ids: [CHAT] }, failures: [] } } }),
    "GET /api/v3/messages/search": () => ({ json: { messages: [], next_token: "n2" } }),
    "GET /api/v2/files/F1": () => ({ bytes: Buffer.from("PNG"), headers: { "content-disposition": 'attachment; filename="pic.png"' } }),
    "GET /api/v2/users/ann%40org.example": () => ({ json: { data: { id: "101", email_id: "ann@org.example" } } }),
    "GET /api/v2/users/101": () => ({ json: { data: { id: "101", email_id: "ann@org.example" } } }),
    "GET /api/v2/users/900": () => ({ json: { data: { id: "900", email_id: "sam@client.example" } } }),
    // The organisation's own people (guests aren't here).
    "GET /api/v2/users": (c) => {
      const want = (c.url.searchParams.get("user_ids") ?? "").split(",").filter(Boolean);
      const hits = DIRECTORY.filter((u) => want.length === 0 || want.includes(u.id) || want.includes(u.email_id));
      return { json: { data: hits } };
    },
    "POST /api/v2/buddies/ann%40org.example/message": () => ({ json: { message_id: "m3" } }),
    "POST /api/v3/channels": () => ({ json: { data: { channel_id: "O99", chat_id: "CT_99_1", name: "launch" } } }),
    [`GET /api/v3/channels/${CHANNEL}`]: () => ({ json: { data: { channel_id: CHANNEL, chat_id: CHAT, level: "organization" } } }),
    [`GET /api/v3/channels/${EXTCHANNEL}`]: () => ({ json: { data: { channel_id: EXTCHANNEL, level: "external" } } }),
    [`POST /api/v3/channels/${CHANNEL}/members`]: () => ({ json: { data: [{ email_id: "ann@org.example" }] } }),
    [`PUT /api/v3/channels/${CHANNEL}/members/me`]: () => ({ json: {} }),
    "POST /api/v3/chats": () => ({ json: { data: { chat_id: "CT_new", name: "Plan" } } }),
    [`PUT /api/v3/chats/${CHAT}`]: () => ({ json: {} }),
    "POST /api/v2/reminders": () => ({ json: { id: "R1" } }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const c: Call = { method: init.method, url: u, body: init.body };
    calls.push(c);
    const route = routes[`${init.method} ${u.pathname}`];
    const a = route ? route(c) : { status: 404, json: { code: "not_found", message: "no route" } };
    const status = a.status ?? 200;
    const text = a.bytes ? "" : JSON.stringify(a.json ?? {});
    const headers = new Map(Object.entries({ "content-type": a.bytes ? "application/octet-stream" : "application/json", ...a.headers }));
    return {
      status,
      ok: status < 400,
      headers: { get: (n: string) => headers.get(n.toLowerCase()) ?? null },
      text: async () => text,
      arrayBuffer: async () => {
        const b = a.bytes ?? Buffer.from(text);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      },
    };
  };
  return { fetch, calls };
}

function setup(opts: { level?: string; zone?: string | null; region?: string; address?: string; settings?: Record<string, string>; routes?: Parameters<typeof standIn>[0] } = {}) {
  const z = standIn(opts.routes);
  const svc = createZohoCliqService({ fetch: z.fetch, personTimeZone: async () => (opts.zone === undefined ? "America/New_York" : opts.zone) });
  const rejected = vi.fn();
  const level = opts.level ?? "work";
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = Date.UTC(2026, 11, 15, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext => ({
    requestId: "r",
    host: { id: "1", idNum: 1 },
    attachments,
    secrets: {},
    settings: { post_cap: "50", inside_domains: "", ...opts.settings },
    userSecrets: {},
    user: { id: "u1", username: "pat" },
    account: {
      level,
      allowedLevel: level,
      accessToken: "tok",
      region: opts.region ?? "us",
      accountsServer: "https://accounts.zoho.com",
      apiDomain: null,
      address: opts.address ?? "pat@org.example",
      require: (need: string) =>
        LEVEL_ORDER.indexOf(need) <= LEVEL_ORDER.indexOf(level) ? null : (fail("not_allowed", "above their level") as ServiceResult<never>),
      rejected,
    },
    log,
    now: () => now,
  });
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(zohoCliqInput.parse(input), ctx(attachments));
  return { z, svc, call, log, rejected, advance: (ms: number) => (now += ms) };
}

const okResult = (r: ServiceResult) => {
  if (r.ok !== true) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as { ok: true; result: Record<string, any>; files?: { ext: string; bytes: Buffer }[] };
};
const failed = (r: ServiceResult) => {
  if (r.ok !== false) throw new Error(`expected failure, got ${JSON.stringify(r)}`);
  return r as { ok: false; code: string; message?: string; details?: Record<string, any> };
};
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const bodyOf = (c: { body: unknown }) => JSON.parse(String(c.body));

describe("zoho-cliq: levels and what Zoho is asked for", () => {
  const svc = createZohoCliqService({ fetch: standIn().fetch, personTimeZone: async () => null });
  const [read, work] = svc.account!.levels;

  it("has two levels; Read asks for nothing that changes anything", () => {
    expect(svc.account!.levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(read.scopes.filter((s) => /CREATE|UPDATE|DELETE|ALL/.test(s))).toEqual([]);
  });

  it("Work never asks to delete messages or channels, or for admin powers", () => {
    for (const s of work.scopes) expect(s).not.toMatch(/Messages\.DELETE|Channels\.DELETE|Attachments\.UPDATE|Organi[sz]ation|Teams|Users\.(CREATE|UPDATE)/);
    expect(work.scopes).toEqual(expect.arrayContaining(read.scopes));
  });

  it("offers nothing that deletes messages or channels or reaches outside", () => {
    const actions = zohoCliqInput.options.map((o) => o.shape.action.value);
    for (const no of ["delete", "delete_message", "delete_channel", "clear_history", "invite", "external"]) expect(actions).not.toContain(no);
    expect(() => zohoCliqInput.parse({ action: "create_channel", name: "x", level: "external" })).toThrow();
  });

  it("every lookup is Read; everything else is Work, refused at Read before Zoho is asked", async () => {
    const reads = ["me", "chats", "channels", "members", "messages", "message", "search", "mentions", "pinned", "starred", "download", "people", "person", "statuses", "reminders"];
    for (const o of zohoCliqInput.options) expect(actionLevel(o.shape.action.value)).toBe(reads.includes(o.shape.action.value) ? "read" : "work");
    const t = setup({ level: "read" });
    expect(failed(await t.call({ action: "post", chat: CHAT, text: "hi" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "mark_read", chat: CHAT, up_to: "1" })).code).toBe("not_allowed");
    expect(t.z.calls).toEqual([]);
  });

  it("reading changes nothing", async () => {
    const t = setup({ level: "read" });
    okResult(await t.call({ action: "chats" }));
    okResult(await t.call({ action: "messages", chat: CHAT }));
    okResult(await t.call({ action: "search", query: "lunch" }));
    okResult(await t.call({ action: "members", chat: CHAT }));
    expect(writes(t.z.calls)).toEqual([]);
  });
});

describe("zoho-cliq: reading", () => {
  it("shows messages in the person's zone, and pages back by time", async () => {
    const t = setup({ zone: "America/Los_Angeles" });
    const r = okResult(await t.call({ action: "messages", chat: CHAT, before: "2026-12-01T00:00:00Z", limit: 20 }));
    expect(r.result.messages[0]).toMatchObject({ id: "1795789800000_1", from: "Ann", at: "2026-11-27T06:30:00-08:00", at_ms: 1795789800000, text: "Lunch at noon?" });
    expect(t.z.calls.at(-1)!.url.searchParams.get("totime")).toBe(String(Date.parse("2026-12-01T00:00:00Z")));
  });

  it("filters chats by kind", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "chats", kind: "direct" }));
    expect(t.z.calls.at(-1)!.url.searchParams.get("type")).toBe("dm");
    expect(r.result.chats.map((c: { chat: string }) => c.chat)).toEqual(["CT_9_9"]);
  });

  it("downloads a file by its id", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "download", file: "F1" }));
    expect(r.files?.[0]).toMatchObject({ ext: "png" });
  });
});

describe("zoho-cliq: nothing reaches outside the organisation", () => {
  it("posts where everyone is inside", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "post", chat: CHAT, text: "On it", reply_to: "1795789800000_1" }));
    expect(r.result).toMatchObject({ posted: true, chat: CHAT });
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ text: "On it", sync_message: true, reply_to: "1795789800000_1" });
  });

  it("posts and sends files into a channel through the channel itself, as Cliq requires", async () => {
    const CH_CHAT = "CT_1423_6923";
    const t = setup({
      routes: {
        [`GET /api/v3/chats/${CH_CHAT}`]: () => ({ json: { data: { chat_id: CH_CHAT, chat_type: "channel" } } }),
        [`GET /api/v3/chats/${CH_CHAT}/members`]: () => ({ json: members("pat@org.example") }),
        "GET /api/v3/channels": (c) => ({
          json: c.url.searchParams.has("level") ? { code: "operation_failed" } : { data: [{ channel_id: "P256", chat_id: CH_CHAT, unique_name: "launchroom", level: "private" }] },
        }),
        "POST /api/v2/channels/P256/message": () => ({ json: { message_id: "1797393110289%2032161551633" } }),
        "POST /api/v2/channelsbyname/launchroom/files": () => ({ json: { message_id: "m2" } }),
      },
    });
    // Cliq hands the new id back address-encoded with a space; the agent gets the real one.
    expect(okResult(await t.call({ action: "post", chat: CH_CHAT, text: "Hello" })).result.message).toBe("1797393110289_32161551633");
    expect(t.z.calls.at(-1)!.url.pathname).toBe("/api/v2/channels/P256/message");
    const file = { file: { filename: "file.pdf", ext: "pdf", bytes: Buffer.from("PDF") } };
    okResult(await t.call({ action: "send_file", chat: CH_CHAT, file: { slot: "file", name: "a.pdf" }, comment: "Here" }, file));
    expect(t.z.calls.at(-1)!.url.pathname).toBe("/api/v2/channelsbyname/launchroom/files");
    // Cliq takes comments as a list.
    expect((t.z.calls.at(-1)!.body as FormData).get("comments")).toBe('["Here"]');
  });

  it("refuses a chat with anyone outside, a thread whose channel has outsiders, and bot chats", async () => {
    const t = setup();
    for (const chat of [OUTCHAT, THREAD, BOTCHAT]) {
      expect(failed(await t.call({ action: "post", chat, text: "hi" })).code).toBe("outside_recipients");
    }
    const r = failed(await t.call({ action: "post", chat: OUTCHAT, text: "hi" }));
    expect(r.details?.outside).toEqual(["sam@client.example"]);
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("checks files, forwards, edits, reactions and pins the same way", async () => {
    const t = setup();
    const file = { file: { filename: "file.pdf", ext: "pdf", bytes: Buffer.from("PDF") } };
    expect(failed(await t.call({ action: "send_file", chat: OUTCHAT, file: { slot: "file", name: "a.pdf" } }, file)).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "forward", chat: CHAT, messages: ["1"], to_chats: [CHAT, OUTCHAT] })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "edit", chat: OUTCHAT, message: "1", text: "x" })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "react", chat: OUTCHAT, message: "1", emoji: ":thumbsup:" })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "pin", chat: OUTCHAT, message: "1" })).code).toBe("outside_recipients");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("refuses a chat too big to check", async () => {
    let page = 0;
    const t = setup({
      routes: {
        [`GET /api/v3/chats/${CHAT}/members`]: () => ({
          json: { members: Array.from({ length: 100 }, (_, i) => ({ user_id: `${page}-${i}`, email_id: `u${page++}x${i}@org.example` })), next_token: "more" },
        }),
      },
    });
    expect(failed(await t.call({ action: "post", chat: CHAT, text: "hi" })).code).toBe("outside_recipients");
  });

  it("posts to a colleague by address only when they're inside, and takes one plain address", async () => {
    const t = setup();
    okResult(await t.call({ action: "post", to: "ann@org.example", text: "hi" }));
    expect(failed(await t.call({ action: "post", to: "sam@client.example", text: "hi" })).code).toBe("outside_recipients");
    expect(() => zohoCliqInput.parse({ action: "post", to: "sam@client.example,ann@org.example", text: "hi" })).toThrow();
  });

  it("doesn't count a sign-up-anywhere domain as inside", async () => {
    const t = setup({ address: "pat@gmail.com", routes: { [`GET /api/v3/chats/${CHAT}/members`]: () => ({ json: members("pat@gmail.com", "x@gmail.com") }) } });
    expect(failed(await t.call({ action: "post", chat: CHAT, text: "hi" })).code).toBe("outside_recipients");
  });

  it("keeps new channels, chats and members inside", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "create_channel", name: "x", level: "organization", members: ["sam@client.example"] })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "create_channel", name: "launch", level: "team", members: ["ann@org.example"] })).code).toBe("invalid_request");
    okResult(await t.call({ action: "create_channel", name: "launch", level: "team", teams: ["42"], members: ["ann@org.example"] }));
    expect(bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/v3/channels")!)).toMatchObject({ level: "team", team_ids: [42], email_ids: ["ann@org.example"] });
    expect(failed(await t.call({ action: "create_group_chat", title: "Plan", members: ["900"] })).code).toBe("outside_recipients");
    okResult(await t.call({ action: "create_group_chat", title: "Plan", members: ["ann@org.example"] }));
    expect(bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname === "/api/v3/chats")!)).toEqual({ chat_type: "group_chat", title: "Plan", user_ids: ["101"] });
    expect(failed(await t.call({ action: "add_members", channel: EXTCHANNEL, members: ["ann@org.example"] })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "join_channel", channel: EXTCHANNEL })).code).toBe("outside_recipients");
    okResult(await t.call({ action: "add_members", channel: CHANNEL, members: ["ann@org.example"] }));
    expect(bodyOf(t.z.calls.at(-1)!)).toMatchObject({ invite_other_org_user: false, send_invite_mail: false });
  });
});

describe("zoho-cliq: guests, external channels, and adding people", () => {
  it("refuses a chat with a guest, even one with an inside address", async () => {
    const t = setup({ routes: { [`GET /api/v3/chats/${CHAT}/members`]: () => ({ json: { members: [{ user_id: "100", email_id: "pat@org.example" }, { user_id: "555", email_id: "guest@org.example" }] } }) } });
    const r = failed(await t.call({ action: "post", chat: CHAT, text: "hi" }));
    expect(r.code).toBe("outside_recipients");
    expect(r.details?.outside).toEqual(["guest@org.example"]);
    expect(failed(await t.call({ action: "post", to: "guest@org.example", text: "hi" })).code).toBe("outside_recipients");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("refuses an external channel even when everyone in it now is inside", async () => {
    EXTERNAL_CHANNELS = [{ channel_id: EXTCHANNEL, chat_id: CHAT }];
    try {
      const t = setup({ routes: { [`GET /api/v3/chats/${CHAT}`]: () => ({ json: { data: { chat_id: CHAT, chat_type: "channel" } } }) } });
      expect(failed(await t.call({ action: "post", chat: CHAT, text: "hi" })).code).toBe("outside_recipients");
      expect(writes(t.z.calls)).toEqual([]);
    } finally {
      EXTERNAL_CHANNELS = [];
    }
  });

  it("refuses a chat Cliq marks as having guests", async () => {
    GUEST_CHATS = [CHAT];
    try {
      const t = setup();
      expect(failed(await t.call({ action: "post", chat: CHAT, text: "hi" })).code).toBe("outside_recipients");
    } finally {
      GUEST_CHATS = [];
    }
  });

  it("lets mentions through only for people in the chat", async () => {
    const t = setup();
    okResult(await t.call({ action: "post", chat: CHAT, text: "{@101} and {@all}, see this" }));
    for (const text of ["see {#O1731000000016}", "ping {@900}", "team {@1234567}"]) {
      expect(failed(await t.call({ action: "post", chat: CHAT, text })).code).toBe("outside_recipients");
    }
    expect(failed(await t.call({ action: "edit", chat: CHAT, message: "1795789800000_1", text: "{#E1}" })).code).toBe("outside_recipients");
    expect(failed(await t.call({ action: "post", to: "ann@org.example", text: "cc {@pat@org.example}" })).code).toBe("outside_recipients");
    okResult(await t.call({ action: "post", to: "ann@org.example", text: "hi {@ann@org.example}" }));
  });

  it("won't add anyone to a channel that has outsiders in it", async () => {
    const t = setup({ routes: { [`GET /api/v3/channels/${CHANNEL}`]: () => ({ json: { data: { channel_id: CHANNEL, chat_id: OUTCHAT, level: "organization" } } }) } });
    expect(failed(await t.call({ action: "add_members", channel: CHANNEL, members: ["ann@org.example"] })).code).toBe("outside_recipients");
    expect(writes(t.z.calls)).toEqual([]);
  });
});

describe("zoho-cliq: requests in Cliq's own shape", () => {
  it("pins without notifying, removes chat members by query, counts forwards per message", async () => {
    const t = setup({
      settings: { post_cap: "20" },
      routes: {
        [`POST /api/v3/chats/${CHAT}/pin-messages`]: () => ({ json: {} }),
        [`DELETE /api/v3/chats/${CHAT}/members`]: () => ({ json: {} }),
      },
    });
    okResult(await t.call({ action: "pin", chat: CHAT, message: "1795789800000_1" }));
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ message_id: "1795789800000_1", expiry_time: -1, notify: false });
    okResult(await t.call({ action: "remove_members", chat: CHAT, members: ["101"] }));
    expect(t.z.calls.at(-1)!.url.searchParams.get("user_ids")).toBe("101");
    expect(t.z.calls.at(-1)!.body).toBeUndefined();
    okResult(await t.call({ action: "forward", chat: CHAT, messages: ["1", "2", "3", "4", "5"], to_chats: [CHAT, CHAT] }));
    expect(failed(await t.call({ action: "forward", chat: CHAT, messages: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"], to_chats: [CHAT] })).code).toBe("post_limit");
  });

  it("checks each chat once per request, whatever the number of targets", async () => {
    const t = setup();
    okResult(await t.call({ action: "forward", chat: CHAT, messages: ["1"], to_chats: [CHAT, CHAT, CHAT] }));
    expect(t.z.calls.filter((c) => c.url.pathname === `/api/v3/chats/${CHAT}/members`).length).toBe(1);
  });

  it("takes only a Cliq id or one plain address for a person", () => {
    for (const bad of ["..", ".", "a,b@org.example", "Sam <s@x.example>"]) expect(() => zohoCliqInput.parse({ action: "person", user: bad })).toThrow();
  });
});

describe("zoho-cliq: the hourly posting limit", () => {
  it("stops at the limit and says when the next post is free", async () => {
    const t = setup({ settings: { post_cap: "20" } });
    for (let i = 0; i < 20; i++) okResult(await t.call({ action: "post", chat: CHAT, text: `n${i}` }));
    const r = failed(await t.call({ action: "post", chat: CHAT, text: "one more" }));
    expect(r.code).toBe("post_limit");
    expect(r.details?.next_free).toBe("2026-12-15T11:00:00-05:00");
    t.advance(60 * 60 * 1000 + 1);
    okResult(await t.call({ action: "post", chat: CHAT, text: "later" }));
  });

  it("gives the place back when Zoho surely didn't post, and keeps it when unsure", async () => {
    let answer: Answer = { status: 400, json: { code: "invalid", message: "bad" } };
    const t = setup({ settings: { post_cap: "20" }, routes: { [`POST /api/v2/chats/${CHAT}/message`]: () => answer } });
    for (let i = 0; i < 25; i++) expect(failed(await t.call({ action: "post", chat: CHAT, text: "x" })).code).toBe("zoho_rejected");
    answer = { status: 502, json: {} };
    expect(failed(await t.call({ action: "post", chat: CHAT, text: "x" })).code).toBe("post_outcome_unknown");
  });
});

describe("zoho-cliq: working", () => {
  it("marks read only when asked, and edits instead of deleting", async () => {
    const t = setup();
    okResult(await t.call({ action: "mark_read", chat: CHAT, up_to: "1795789800000_1" }));
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ operation: "mark_as_read", last_message_id: "1795789800000_1" });
    okResult(await t.call({ action: "edit", chat: CHAT, message: "1795789800000_1", text: "Lunch at 1" }));
    for (const c of t.z.calls) if (c.method === "DELETE") expect(c.url.pathname).not.toMatch(/messages(\/[^/]+)?$|channels\/[^/]+$/);
  });

  it("sets reminders in the person's zone", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "remind", text: "Call Ann", at: "2026-12-16T09:00:00", time_zone: "America/New_York" }));
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ content: "Call Ann", time: Date.parse("2026-12-16T14:00:00Z") });
    okResult(await t.call({ action: "remind", chat: CHAT, message: "1795789800000_1", at: "2026-12-16T15:00:00Z" }));
    // A message reminder: Cliq names the message by when it was sent; it never notifies the chat.
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ chat_id: CHAT, message_id: 1795789800000, time: Date.parse("2026-12-16T15:00:00Z") });
    expect(r.result.at).toBe("2026-12-16T09:00:00-05:00");
    expect(failed(await t.call({ action: "remind", text: "x", at: "2026-12-01T00:00:00Z" })).code).toBe("bad_time");
  });
});

describe("zoho-cliq: regions, failures and the log", () => {
  it("talks only to the account's own region", async () => {
    const t = setup({ region: "eu" });
    okResult(await t.call({ action: "chats" }));
    expect(new Set(t.z.calls.map((c) => c.url.origin))).toEqual(new Set(["https://cliq.zoho.eu"]));
    const x = setup({ region: "xx" });
    expect(failed(await x.call({ action: "chats" })).code).toBe("zoho_unavailable");
  });

  it("drops a refused token, but not for an ordinary no", async () => {
    const t = setup({ routes: { "GET /api/v3/chats": () => ({ status: 401, json: { code: "oauthtoken_invalid" } }) } });
    expect(failed(await t.call({ action: "chats" })).code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
    const u = setup({ routes: { "GET /api/v3/chats": () => ({ status: 401, json: { code: "operation_not_permitted" } }) } });
    expect(failed(await u.call({ action: "chats" })).code).toBe("no_access");
    expect(u.rejected).not.toHaveBeenCalled();
  });

  it("never logs words, names or addresses", async () => {
    const t = setup();
    await t.call({ action: "post", chat: CHAT, text: "secret diagnosis" });
    await t.call({ action: "post", chat: OUTCHAT, text: "secret diagnosis" });
    await t.call({ action: "search", query: "confidential" });
    await t.call({ action: "messages", chat: CHAT });
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    for (const s of ["secret", "diagnosis", "confidential", "Lunch", "sam@", "Ann"]) expect(logged).not.toContain(s);
  });
});

describe("zoho-cliq: ids", () => {
  it("refuses an empty value written as a word", () => {
    expect(() => zohoCliqInput.parse({ action: "mark_read", chat: "CT_1_2", up_to: "null" })).toThrow();
    expect(() => zohoCliqInput.parse({ action: "unreact", chat: "CT_1_2", message: "undefined", emoji: "👍" })).toThrow();
  });
});

