/**
 * zoho-desk against a stand-in Desk: the three levels and what each asks Zoho
 * for, reading that changes nothing, one record per change, deleting only
 * into the Recycle Bin, everything a customer sees only at the top level
 * (held for approval, under its hourly cap), Desk's own closure and
 * resolution emails kept off below it, the daily request cap, regions, and
 * that nothing from a ticket reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});

import { createZohoDeskService } from "./service.js";
import { zohoDeskInput, actionLevel } from "./input.js";
import { fail, type OutsideSendGate, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { RequestInitLike, ResponseLike } from "./desk-api.js";

const LEVEL_ORDER = ["read", "work", "work_reply"];
const SECRET = "Diagnosis-7731";
const HOST = "https://desk.zoho.com";

interface Call {
  method: string;
  url: URL;
  body: string | FormData | undefined;
}
type Answer = { status?: number; json?: unknown; bytes?: Buffer; headers?: Record<string, string> };

function standIn(overrides: Record<string, (c: Call) => Answer> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, (c: Call) => Answer> = {
    "GET /api/v1/myinfo": () => ({
      json: { id: "900", name: "Pat Lee", emailId: "pat@org.example", role: { name: "Agent" }, profile: { name: "Support" }, timeZone: "America/New_York", associatedDepartments: [{ id: "10", name: "Support" }] },
    }),
    "GET /api/v1/tickets": () => ({ json: { data: [{ id: "1001", subject: SECRET }] } }),
    "GET /api/v1/tickets/1001": () => ({ json: { id: "1001", ticketNumber: "77", subject: SECRET, email: "lee@client.example", departmentId: "10", contact: { email: "lee@client.example" } } }),
    "GET /api/v1/tickets/1002": () => ({ json: { id: "1002", ticketNumber: "78", subject: "No mail", departmentId: "10" } }),
    "GET /api/v1/tickets/search": () => ({ json: { data: [{ id: "1001" }], count: 1 } }),
    "GET /api/v1/tickets/1001/threads": () => ({
      json: {
        data: [
          { id: "t2", direction: "out", channel: "EMAIL", to: "lee@client.example" },
          { id: "8101", direction: "in", channel: "EMAIL", to: "support@org.example", fromEmailAddress: "lee@client.example" },
        ],
      },
    }),
    "GET /api/v1/tickets/1002/threads": () => ({ json: {} }),
    "GET /api/v1/tickets/1001/threads/8101": () => ({ json: { id: "8101", content: SECRET } }),
    "GET /api/v1/tickets/1001/comments/8201": () => ({ json: { id: "8201", isPublic: false } }),
    "GET /api/v1/tickets/1001/comments/8202": () => ({ json: { id: "8202", isPublic: true } }),
    "GET /api/v1/tickets/1001/attachments/a1/content": () => ({ bytes: Buffer.from("%PDF-1"), headers: { "content-disposition": 'attachment; filename="scan.pdf"' } }),
    "GET /api/v1/mailReplyAddress": () => ({ json: { data: [{ address: "help@org.example", displayName: "Help", isDepartmentDefault: true }] } }),
    "GET /api/v1/articles/5001": () => ({ json: { id: "5001", status: "Draft", title: "How to", permission: "ALL" } }),
    "GET /api/v1/articles/5002": () => ({ json: { id: "5002", status: "Published", title: "Live one", permission: "ALL" } }),
    "GET /api/v1/im/sessions/6001": () => ({ json: { id: "6001", channel: "WHATSAPP_CHANNEL", actor: { contactName: "Sam", email: null, externalId: "+1555" } } }),
    "POST /api/v1/tickets": () => ({ json: { id: "1010", ticketNumber: "80" } }),
    "PATCH /api/v1/tickets/1001": () => ({ json: { id: "1001" } }),
    "POST /api/v1/tickets/1001/comments": () => ({ json: { id: "c9" } }),
    "PATCH /api/v1/tickets/1001/comments/8201": () => ({ json: { id: "8201" } }),
    "PATCH /api/v1/tickets/1001/comments/8202": () => ({ json: { id: "8202" } }),
    "POST /api/v1/tickets/1001/attachments": () => ({ json: { id: "a9" } }),
    "POST /api/v1/uploads": () => ({ json: { id: "u1" } }),
    "PATCH /api/v1/tickets/1001/resolution": () => ({ json: {} }),
    "POST /api/v1/tickets/1001/transitions/77/perform": () => ({ json: {} }),
    "POST /api/v1/tickets/1001/draftReply": () => ({ json: { id: "d1" } }),
    "POST /api/v1/tickets/moveToTrash": () => ({ json: {} }),
    "POST /api/v1/tasks/moveToTrash": () => ({ json: {} }),
    "POST /api/v1/recycleBin/restore": () => ({ json: {} }),
    "POST /api/v1/articles": () => ({ json: { id: "5003", status: "Draft" } }),
    "PATCH /api/v1/articles/5001": () => ({ json: { id: "5001" } }),
    "PATCH /api/v1/articles/5002": () => ({ json: { id: "5002" } }),
    "POST /api/v1/tickets/1001/sendReply": () => ({ json: { id: "t3", status: "PENDING" } }),
    "POST /api/v1/tickets/1002/sendReply": () => ({ json: { id: "t4", status: "PENDING" } }),
    "POST /api/v1/im/sessions/6001/messages": () => ({ json: { id: "msg1" } }),
    "POST /api/v1/contacts/2001/associateAccounts": () => ({ json: {} }),
    "POST /api/v1/tickets/1001/addFollowers": () => ({ json: {} }),
    "GET /api/v1/tickets/1003": () => ({ json: { id: "1003", ticketNumber: "79", email: "kim@org.example", secondaryContacts: ["2002"] } }),
    "GET /api/v1/contacts/contactsByIds": () => ({ json: { data: [{ id: "2002", email: "cc@client.example" }] } }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const c: Call = { method: init.method, url: u, body: init.body };
    calls.push(c);
    const route = routes[`${init.method} ${u.pathname}`];
    const a = route ? route(c) : { status: 404, json: { errorCode: "URL_NOT_FOUND", message: "no route" } };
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

/** An outside-send gate that holds everything, recording what it was shown. */
function holdingGate() {
  const shown: OutsideSend[] = [];
  const gate: OutsideSendGate = {
    check: async (s) => {
      shown.push(s);
      return s.recipients.some((r) => r.outside) ? (fail("awaiting_approval", "held") as ServiceResult<never>) : null;
    },
    active: async () => true,
  };
  return { gate, shown };
}

function setup(opts: { level?: string; region?: string; settings?: Record<string, string>; outside?: OutsideSendGate; routes?: Parameters<typeof standIn>[0] } = {}) {
  const z = standIn(opts.routes);
  const svc = createZohoDeskService({ fetch: z.fetch });
  const rejected = vi.fn();
  const level = opts.level ?? "work_reply";
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = Date.UTC(2026, 11, 29, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext =>
    ({
      requestId: "r",
      host: { id: "1", idNum: 1 },
      attachments,
      secrets: {},
      settings: { request_cap: "500", reply_cap: "20", ...opts.settings },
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
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(zohoDeskInput.parse(input), ctx(attachments));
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
const last = (calls: Call[], method: string, path: string) => calls.filter((c) => c.method === method && c.url.pathname === path).at(-1)!;
const sent = (n = 1, bytes = Buffer.from("%PDF-1")) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`file${i + 1}`, { filename: `file${i + 1}.pdf`, ext: "pdf", bytes }]));
const slots = (...names: string[]) => names.map((name, i) => ({ slot: `file${i + 1}`, name }));

describe("zoho-desk: levels and what Zoho is asked for", () => {
  const svc = createZohoDeskService({ fetch: standIn().fetch });
  const [read, work, reply] = svc.account!.levels;

  it("has three levels, each with everything the one before has", () => {
    expect(svc.account!.levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(work.scopes).toEqual(expect.arrayContaining(read.scopes));
    expect(reply.scopes).toEqual(expect.arrayContaining(work.scopes));
  });

  it("Read asks for nothing that changes anything", () => {
    expect(read.scopes.filter((s) => /CREATE|UPDATE|DELETE|WRITE|ALL/.test(s))).toEqual([]);
  });

  it("never asks to empty the Recycle Bin, act on all, or change how Desk is set up", () => {
    for (const s of reply.scopes) {
      expect(s).not.toMatch(/\.ALL$|\.WRITE$|recyclebin\.DELETE|settings|layouts|automations|community|organization\.|permissions|profiles|roles|helpcenter|channels\.(?!email\.READ)/i);
    }
  });

  it("chat messages and the reply addresses come only with the top level", () => {
    for (const s of [...read.scopes, ...work.scopes]) expect(s).not.toMatch(/InstantMessages\.CREATE|channels\.email/);
    expect(reply.scopes).toEqual(expect.arrayContaining(["Desk.InstantMessages.CREATE", "Desk.channels.email.READ"]));
  });

  it("offers nothing that merges, marks spam, splits, empties or acts in bulk", () => {
    const actions = zohoDeskInput.options.map((o) => o.shape.action.value);
    for (const no of ["merge", "mark_spam", "split", "empty_spam", "empty_recycle_bin", "purge", "update_many", "delete_time", "delete_comment", "delete_attachment", "invite"]) {
      expect(actions).not.toContain(no);
    }
  });

  it("every change names one record", () => {
    expect(() => zohoDeskInput.parse({ action: "update", kind: "tickets", id: "1,2", fields: { status: "Open" } })).toThrow();
    expect(() => zohoDeskInput.parse({ action: "delete", kind: "tickets", id: ["1", "2"] })).toThrow();
    expect(() => zohoDeskInput.parse({ action: "update", kind: "tickets", id: "1", fields: { id: "2" } })).toThrow();
  });

  it("lookups are Read, replies and chat are Work and reply, everything else Work; refused before Desk is asked", async () => {
    const reads = ["me", "list", "get", "search", "related", "thread", "article", "download"];
    const replies = ["reply", "chat_message", "from_addresses"];
    for (const o of zohoDeskInput.options) {
      const a = o.shape.action.value;
      expect(actionLevel(a)).toBe(reads.includes(a) ? "read" : replies.includes(a) ? "work_reply" : "work");
    }
    const r = setup({ level: "read" });
    expect(failed(await r.call({ action: "update", kind: "tickets", id: "1001", fields: { status: "Open" } })).code).toBe("not_allowed");
    const w = setup({ level: "work" });
    expect(failed(await w.call({ action: "reply", ticket: "1001", content: "Hello" })).code).toBe("not_allowed");
    expect(failed(await w.call({ action: "chat_message", chat: "6001", message: "Hello" })).code).toBe("not_allowed");
    expect([...r.z.calls, ...w.z.calls]).toEqual([]);
  });

  it("reading changes nothing", async () => {
    const t = setup({ level: "read" });
    okResult(await t.call({ action: "me" }));
    okResult(await t.call({ action: "list", kind: "tickets", params: { departmentId: "10", status: "Open", limit: 50 } }));
    okResult(await t.call({ action: "get", kind: "tickets", id: "1001", params: { include: "contacts" } }));
    okResult(await t.call({ action: "search", kind: "tickets", params: { subject: "analysis*" } }));
    okResult(await t.call({ action: "related", kind: "tickets", id: "1001", what: "threads" }));
    okResult(await t.call({ action: "thread", ticket: "1001", thread: "8101" }));
    expect(writes(t.z.calls)).toEqual([]);
  });
});

describe("zoho-desk: reading", () => {
  it("passes Desk's own list and search parameters through", async () => {
    const t = setup();
    okResult(await t.call({ action: "list", kind: "tickets", params: { departmentId: "10", status: "Open", limit: 50 } }));
    const u = t.z.calls.at(-1)!.url;
    expect(u.origin).toBe(HOST);
    expect(Object.fromEntries(u.searchParams)).toEqual({ departmentId: "10", status: "Open", limit: "50" });
    okResult(await t.call({ action: "search", kind: "tickets", params: { customField1: "cf_model:F3*" } }));
    expect(t.z.calls.at(-1)!.url.pathname).toBe("/api/v1/tickets/search");
  });

  it("names a record's related lists, and asks for threads 100 at a time unless told", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "related", kind: "tickets", id: "1001", what: "spam" })).message).toMatch(/threads, latest_thread/);
    okResult(await t.call({ action: "related", kind: "tickets", id: "1001", what: "threads" }));
    expect(t.z.calls.at(-1)!.url.searchParams.get("limit")).toBe("100");
  });

  it("fields and views need a module", async () => {
    expect(failed(await setup().call({ action: "list", kind: "fields" })).code).toBe("invalid_request");
  });

  it("says who the person is, their level and what's left today", async () => {
    const r = okResult(await setup({ level: "work" }).call({ action: "me" }));
    expect(r.result).toMatchObject({ id: "900", name: "Pat Lee", level: "work", departments: [{ id: "10", name: "Support" }], requests_per_day: 500, requests_left_today: 499 });
    expect(r.result.customer_sends_per_hour).toBeUndefined();
  });

  it("downloads a file only from this person's own Desk", async () => {
    const t = setup({ level: "read" });
    const r = okResult(await t.call({ action: "download", href: `${HOST}/api/v1/tickets/1001/attachments/a1/content?orgId=1` }));
    expect(r.files?.[0]).toMatchObject({ ext: "pdf" });
    expect(t.z.calls.at(-1)!.url.searchParams.has("orgId")).toBe(false);
    expect(failed(await t.call({ action: "download", href: "https://desk.zoho.eu/api/v1/tickets/1/attachments/2/content" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "download", href: `${HOST}/api/v1/tickets/1001` })).code).toBe("invalid_request");
  });
});

describe("zoho-desk: changing, inside Desk", () => {
  it("creates a ticket, and says Desk's own rules may acknowledge it", async () => {
    const t = setup({ level: "work" });
    const r = okResult(await t.call({ action: "create", kind: "tickets", fields: { subject: "Printer", departmentId: "10", contactId: "2001" } }));
    expect(r.result).toMatchObject({ created: true, id: "1010", ticket_number: "80" });
    expect(r.result.note).toMatch(/acknowledge/);
  });

  it("updates a ticket with Desk's closure email off, unless the top level allows it after approval", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "update", kind: "tickets", id: "1001", fields: { status: "Closed" } }));
    expect(last(t.z.calls, "PATCH", "/api/v1/tickets/1001").url.searchParams.get("disableClosureNotification")).toBe("true");
    expect(failed(await t.call({ action: "update", kind: "tickets", id: "1001", fields: { status: "Closed" }, notify_contact: true })).code).toBe("not_allowed");

    const g = holdingGate();
    const top = setup({ outside: g.gate });
    expect(failed(await top.call({ action: "update", kind: "tickets", id: "1001", fields: { status: "Closed" }, notify_contact: true })).code).toBe("awaiting_approval");
    expect(g.shown[0].recipients).toEqual([{ kind: "Contact", address: "lee@client.example", outside: true }]);
    expect(writes(top.z.calls)).toEqual([]);
    const open = setup();
    okResult(await open.call({ action: "update", kind: "tickets", id: "1001", fields: { status: "Closed" }, notify_contact: true }));
    expect(last(open.z.calls, "PATCH", "/api/v1/tickets/1001").url.searchParams.get("disableClosureNotification")).toBe("false");
  });

  it("private comments at Work; public ones need the top level and approval", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "comment", kind: "tickets", id: "1001", content: "Internal note" }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1001/comments"))).toEqual({ content: "Internal note", contentType: "plainText", isPublic: false });
    const before = writes(t.z.calls).length;
    expect(failed(await t.call({ action: "comment", kind: "tickets", id: "1001", content: "Hi", public: true })).code).toBe("not_allowed");
    expect(writes(t.z.calls).length).toBe(before);
    expect(failed(await t.call({ action: "comment", kind: "contacts", id: "2001", content: "Hi", public: true })).code).toBe("invalid_request");

    const g = holdingGate();
    const top = setup({ outside: g.gate });
    expect(failed(await top.call({ action: "comment", kind: "tickets", id: "1001", content: "We're on it", public: true })).code).toBe("awaiting_approval");
    expect(g.shown[0]).toMatchObject({ what: "Public comment on a Desk ticket", parts: expect.arrayContaining([{ label: "Text", text: "We're on it" }]) });
    expect(writes(top.z.calls)).toEqual([]);
  });

  it("changing a public comment needs the top level; a private one doesn't", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "update_comment", kind: "tickets", id: "1001", comment: "8201", content: "Fixed typo" }));
    expect(failed(await t.call({ action: "update_comment", kind: "tickets", id: "1001", comment: "8202", content: "Changed" })).code).toBe("not_allowed");
    expect(t.z.calls.filter((c) => c.method === "PATCH").map((c) => c.url.pathname)).toEqual(["/api/v1/tickets/1001/comments/8201"]);
  });

  it("attaches privately at Work; a public attachment needs the top level", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "attach", kind: "tickets", id: "1001", files: slots("scan.pdf") }, sent()));
    expect(last(t.z.calls, "POST", "/api/v1/tickets/1001/attachments").url.searchParams.get("isPublic")).toBe("false");
    expect(failed(await t.call({ action: "attach", kind: "tickets", id: "1001", public: true, files: slots("scan.pdf") }, sent())).code).toBe("not_allowed");
  });

  it("refuses files over 20 MB before anything is sent", async () => {
    const t = setup({ level: "work" });
    expect(failed(await t.call({ action: "attach", kind: "tickets", id: "1001", files: slots("big.pdf") }, sent(1, Buffer.alloc(20 * 1024 * 1024 + 1)))).code).toBe("too_large");
    expect(t.z.calls).toEqual([]);
  });

  it("writes resolution notes without emailing the contact at Work", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "resolution", ticket: "1001", content: "Replaced the toner" }));
    expect(bodyOf(last(t.z.calls, "PATCH", "/api/v1/tickets/1001/resolution"))).toEqual({ content: "Replaced the toner", isNotifyContact: false });
    expect(failed(await t.call({ action: "resolution", ticket: "1001", content: "x", notify_contact: true })).code).toBe("not_allowed");
  });

  it("performs a process step at Work with the resolution email off, and refuses one that replies", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { FIELD_UPDATE: { priority: "High" }, RESOLUTION: { content: "Done" } } }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1001/transitions/77/perform")).RESOLUTION).toEqual({ content: "Done", toNotifyContactForResolution: false });
    expect(failed(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { REPLY: { to: "lee@client.example", content: "Hi" } } })).code).toBe("not_allowed");
  });

  it("drafts a reply from the address the customer wrote to, unsent", async () => {
    const t = setup({ level: "work" });
    const r = okResult(await t.call({ action: "draft_reply", ticket: "1001", content: "Draft text" }));
    expect(r.result).toMatchObject({ drafted: true, draft: "d1" });
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1001/draftReply"))).toMatchObject({ channel: "EMAIL", fromEmailAddress: "support@org.example" });
    expect(t.z.calls.some((c) => c.url.pathname.endsWith("/sendReply"))).toBe(false);
  });

  it("deletes one record into the Recycle Bin, and restores it", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "delete", kind: "tickets", id: "1001" }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/moveToTrash"))).toEqual({ ticketIds: ["1001"] });
    okResult(await t.call({ action: "delete", kind: "tasks", id: "3001" }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tasks/moveToTrash"))).toEqual({ entityIds: ["3001"] });
    okResult(await t.call({ action: "restore", id: "1001" }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/recycleBin/restore"))).toEqual({ ids: ["1001"], isChildNeedToBeRestored: true });
    expect(t.z.calls.some((c) => /recycleBin\/(delete|deleteAll)|emptySpam|deleteSpam/.test(c.url.pathname))).toBe(false);
  });

  it("links a contact to an account", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "link", kind: "contacts", id: "2001", to: "accounts", ids: ["4001"] }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/contacts/2001/associateAccounts"))).toEqual({ data: [{ id: "4001", isAccountTicketsViewable: false }] });
    expect(failed(await t.call({ action: "link", kind: "contacts", id: "2001", to: "products", ids: ["1"] })).code).toBe("invalid_request");
  });
});

describe("zoho-desk: articles", () => {
  it("writes drafts at Work; publishing or changing a published article needs the top level", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "write_article", fields: { title: "How to", answer: "<p>Steps</p>", categoryId: "9" } }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/articles")).status).toBe("Draft");
    okResult(await t.call({ action: "write_article", article: "5001", fields: { answer: "<p>More</p>" } }));
    expect(failed(await t.call({ action: "write_article", article: "5001", status: "Published", fields: { title: "How to" } })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "write_article", article: "5002", fields: { answer: "<p>Edit</p>" } })).code).toBe("not_allowed");
    okResult(await t.call({ action: "write_article", article: "5002", status: "Unpublished", fields: { title: "Live one" } }));
    expect(failed(await t.call({ action: "write_article", fields: { title: "x", status: "Published" } })).code).toBe("invalid_request");
  });

  it("publishing shows the readers it reaches for approval", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "write_article", article: "5001", status: "Published", fields: { title: "How to" } })).code).toBe("awaiting_approval");
    expect(g.shown[0].recipients).toEqual([{ kind: "Readers", address: "Everyone who visits the help centre", outside: true }]);
    expect(t.z.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });
});

describe("zoho-desk: reaching customers", () => {
  it("replies to the ticket's contact from the address they wrote to, after approval", async () => {
    const g = holdingGate();
    const held = setup({ outside: g.gate });
    expect(failed(await held.call({ action: "reply", ticket: "1001", content: "Fixed now" })).code).toBe("awaiting_approval");
    expect(g.shown[0]).toMatchObject({ what: "Reply on a Desk ticket", from: "support@org.example", recipients: [{ kind: "To", address: "lee@client.example", outside: true }] });
    expect(writes(held.z.calls)).toEqual([]);

    const t = setup();
    const r = okResult(await t.call({ action: "reply", ticket: "1001", content: "Fixed now", status: "Closed", files: slots("fix.pdf") }, sent()));
    expect(r.result).toMatchObject({ sent: true, thread: "t3", from: "support@org.example" });
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1001/sendReply"))).toEqual({
      channel: "EMAIL",
      content: "Fixed now",
      contentType: "plainText",
      fromEmailAddress: "support@org.example",
      to: "lee@client.example",
      attachmentIds: ["u1"],
      ticketStatus: "Closed",
    });
  });

  it("falls back to the department's usual reply address, and needs an address to reply to", async () => {
    const t = setup();
    okResult(await t.call({ action: "reply", ticket: "1002", content: "Hi", to: ["sam@client.example"] }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1002/sendReply")).fromEmailAddress).toBe("help@org.example");
    expect(failed(await t.call({ action: "reply", ticket: "1002", content: "Hi" })).code).toBe("no_address");
  });

  it("everything customers see shares one hourly cap; a clear refusal gives its place back", async () => {
    const t = setup({ settings: { reply_cap: "5" } });
    okResult(await t.call({ action: "reply", ticket: "1001", content: "1" }));
    okResult(await t.call({ action: "comment", kind: "tickets", id: "1001", content: "2", public: true }));
    okResult(await t.call({ action: "chat_message", chat: "6001", message: "3" }));
    okResult(await t.call({ action: "resolution", ticket: "1001", content: "4", notify_contact: true }));
    const refusing = setup({ settings: { reply_cap: "1" }, routes: { "POST /api/v1/tickets/1001/sendReply": () => ({ status: 422, json: { errorCode: "INVALID_DATA", message: "bad", errors: [{ fieldName: "/fromEmailAddress", errorType: "invalid" }] } }) } });
    const no = failed(await refusing.call({ action: "reply", ticket: "1001", content: "x" }));
    expect(no.code).toBe("zoho_rejected");
    expect(no.details?.zoho_says).toMatch(/fromEmailAddress invalid/);
    expect(failed(await refusing.call({ action: "reply", ticket: "1001", content: "x" })).code).toBe("zoho_rejected");
    okResult(await t.call({ action: "reply", ticket: "1001", content: "5" }));
    const capped = failed(await t.call({ action: "reply", ticket: "1001", content: "6" }));
    expect(capped.code).toBe("send_limit");
    expect(capped.details?.next_free).toBeDefined();
  });

  it("a chat message shows who it reaches when Desk has no address for them", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "chat_message", chat: "6001", message: "Hello" })).code).toBe("awaiting_approval");
    expect(g.shown[0].recipients).toEqual([{ kind: "Chat", address: "Sam (in a WHATSAPP_CHANNEL)", outside: true }]);
  });

  it("anyone at the person's own domain is inside", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    okResult(await t.call({ action: "reply", ticket: "1001", content: "FYI", to: ["kim@org.example"] }));
    expect(g.shown[0].recipients).toEqual([{ kind: "To", address: "kim@org.example", outside: false }]);
  });
});

describe("zoho-desk: limits, regions, failures and the log", () => {
  it("stops at the daily request cap", async () => {
    const t = setup({ settings: { request_cap: "200" } });
    for (let i = 0; i < 200; i++) okResult(await t.call({ action: "get", kind: "tickets", id: "1001" }));
    const r = failed(await t.call({ action: "get", kind: "tickets", id: "1001" }));
    expect(r.code).toBe("daily_limit");
    expect(t.z.calls.length).toBe(200);
  });

  it("uses the region's own Desk host, and refuses a region it doesn't know", async () => {
    const t = setup({ region: "eu" });
    okResult(await t.call({ action: "me" }));
    expect(t.z.calls[0].url.origin).toBe("https://desk.zoho.eu");
    expect(failed(await setup({ region: "xx" }).call({ action: "me" })).code).toBe("zoho_unavailable");
  });

  it("a refused token is dropped; a scope Desk wants is said plainly", async () => {
    const t = setup({ routes: { "GET /api/v1/myinfo": () => ({ status: 401, json: { errorCode: "INVALID_OAUTH", message: "expired" } }) } });
    expect(failed(await t.call({ action: "me" })).code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
    const s = setup({ routes: { "GET /api/v1/myinfo": () => ({ status: 403, json: { errorCode: "SCOPE_MISMATCH", message: "scope" } }) } });
    expect(failed(await s.call({ action: "me" })).code).toBe("zoho_forbidden");
    const n = setup({ routes: { "GET /api/v1/myinfo": () => ({ status: 403, json: { errorCode: "FORBIDDEN", message: "no" } }) } });
    expect(failed(await n.call({ action: "me" })).code).toBe("no_access");
  });

  it("nothing from a ticket reaches the log", async () => {
    const t = setup();
    okResult(await t.call({ action: "get", kind: "tickets", id: "1001" }));
    okResult(await t.call({ action: "comment", kind: "tickets", id: "1001", content: SECRET }));
    okResult(await t.call({ action: "reply", ticket: "1001", content: SECRET }));
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("lee@client.example");
  });
});

describe("zoho-desk: process steps, chats and the people a ticket reaches", () => {
  it("a step with a public comment or public files needs the top level, however Desk spells it", async () => {
    const t = setup({ level: "work" });
    expect(failed(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { COMMENT: { isPublicComment: true, content: "Hi" } } })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { COMMENT: { isPublic: "true", content: "Hi" } } })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { ATTACHMENT: { uploads: [{ id: "5", isPublic: "true" }] } } })).code).toBe("not_allowed");
    expect(writes(t.z.calls)).toEqual([]);
    okResult(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { COMMENT: { content: "Internal" } } }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1001/transitions/77/perform")).COMMENT).toEqual({ content: "Internal", isPublicComment: false });
  });

  it("a step that replies to a colleague and emails the resolution shows the contact too; odd addresses are refused", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(
      failed(
        await t.call({
          action: "transition",
          ticket: "1001",
          transition: "77",
          parts: { REPLY: { to: "kim@org.example", content: "FYI" }, RESOLUTION: { content: "Done", toNotifyContactForResolution: true } },
        }),
      ).code,
    ).toBe("awaiting_approval");
    expect(g.shown[0].recipients).toEqual([
      { kind: "To", address: "kim@org.example", outside: false },
      { kind: "Contact", address: "lee@client.example", outside: true },
    ]);
    expect(failed(await t.call({ action: "transition", ticket: "1001", transition: "77", parts: { REPLY: { to: "kim@org.example", cc: "Lee<lee@client.example>", content: "x" } } })).code).toBe("invalid_request");
  });

  it("shows a ticket's secondary contacts on the card", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "comment", kind: "tickets", id: "1003", content: "Update", public: true })).code).toBe("awaiting_approval");
    expect(g.shown[0].recipients).toEqual([
      { kind: "Contact", address: "kim@org.example", outside: false },
      { kind: "Secondary contact", address: "cc@client.example", outside: true },
    ]);
  });

  it("a chat visitor is always outside, and a chat can't be handed to a bot", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate, routes: { "GET /api/v1/im/sessions/6001": () => ({ json: { id: "6001", actor: { email: "boss@org.example", type: "ENDUSER" } } }) } });
    expect(failed(await t.call({ action: "chat_message", chat: "6001", message: "Hi" })).code).toBe("awaiting_approval");
    expect(g.shown[0].recipients).toEqual([{ kind: "Chat", address: "boss@org.example", outside: true }]);
    expect(failed(await setup({ level: "work" }).call({ action: "update", kind: "chats", id: "6001", fields: { botId: "9" } })).code).toBe("invalid_request");
  });

  it("follows a ticket as the person", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "follow", kind: "tickets", id: "1001" }));
    expect(bodyOf(last(t.z.calls, "POST", "/api/v1/tickets/1001/addFollowers"))).toEqual({ followerIds: ["900"] });
  });

  it("a public attach that fails part way says what went, and keeps its place under the cap", async () => {
    let n = 0;
    const t = setup({
      settings: { reply_cap: "1" },
      routes: { "POST /api/v1/tickets/1001/attachments": () => (++n === 1 ? { json: { id: "a1" } } : { status: 422, json: { errorCode: "INVALID_DATA", message: "bad" } }) },
    });
    const r = okResult(await t.call({ action: "attach", kind: "tickets", id: "1001", public: true, files: slots("a.pdf", "b.pdf") }, sent(2)));
    expect(r.result).toMatchObject({ partly: true, attachments: ["a1"], not_attached: ["b.pdf"] });
    expect(failed(await t.call({ action: "comment", kind: "tickets", id: "1001", content: "x", public: true })).code).toBe("send_limit");
  });

  it("never replies on the community forum", async () => {
    expect(failed(await setup().call({ action: "reply", ticket: "1001", content: "x", channel: "FORUMS" })).code).toBe("not_allowed");
  });
});
