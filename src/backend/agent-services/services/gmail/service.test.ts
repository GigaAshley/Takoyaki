/**
 * gmail against a stand-in Gmail: levels, what each action asks Gmail, the
 * sending rules (which address, inside the organisation, approval, hourly
 * cap, saved drafts), out-of-office audiences, rules that never forward,
 * and that nothing from a message reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});
vi.mock("../../../utils/person-time-zone.js", () => ({ getPersonTimeZone: vi.fn() }));

import { createGmailService } from "./service.js";
import { gmailInput } from "./input.js";
import { rawHeaders } from "./compose.js";
import { fail, type OutsideSendGate, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { RequestInitLike } from "./gmail-api.js";

const LEVEL_ORDER = ["read", "organize", "send_inside", "send_anywhere"];
const MSG = "18c2f0a1b2c3d4e5";
const MSG2 = "18c2f0a1b2c3d4e6";
const THREAD = "18c2f0a1b2c3d400";
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

interface Call {
  method: string;
  url: URL;
  /** Path under /gmail/v1/users/me (uploads: prefixed "upload:"). */
  path: string;
  body: string | Buffer | undefined;
  headers: Record<string, string>;
}
type Route = (c: Call) => { status?: number; json?: unknown };

const fullMessage = (over: Record<string, unknown> = {}) => ({
  id: MSG,
  threadId: THREAD,
  labelIds: ["INBOX", "UNREAD", "Label_7"],
  snippet: "Hi there",
  internalDate: "1795789800000",
  sizeEstimate: 900,
  payload: {
    partId: "",
    mimeType: "multipart/mixed",
    headers: [
      { name: "From", value: '"Sam & Co" <sam@client.example>' },
      { name: "To", value: '"Pat" <pat@org.example>' },
      { name: "Cc", value: "ops@client.example" },
      { name: "Subject", value: "Invoice" },
      { name: "Message-ID", value: "<abc@client.example>" },
      { name: "References", value: "<root@client.example>" },
    ],
    parts: [
      {
        partId: "0",
        mimeType: "multipart/alternative",
        parts: [
          { partId: "0.0", mimeType: "text/plain", body: { size: 20, data: b64("Hello Pat\nSee the invoice") } },
          { partId: "0.1", mimeType: "text/html", body: { size: 40, data: b64("<div>Hello <b>Pat</b><br>See the invoice</div>") } },
        ],
      },
      { partId: "1", mimeType: "application/pdf", filename: "invoice.pdf", headers: [{ name: "Content-Disposition", value: "attachment" }], body: { size: 5, attachmentId: "ANGjdJ_big_id" } },
      { partId: "2", mimeType: "image/png", filename: "logo.png", headers: [{ name: "Content-ID", value: "<cid-1>" }], body: { size: 3, data: b64("PNG") } },
    ],
  },
  ...over,
});

/** A stand-in Gmail: answers by method and path; tests can add routes. */
function standIn(overrides: Record<string, Route> = {}, opts: { address?: string } = {}) {
  const calls: Call[] = [];
  const address = opts.address ?? "pat@org.example";
  const routes: Record<string, Route> = {
    "GET /profile": () => ({ json: { emailAddress: address, messagesTotal: 10 } }),
    "GET /settings/sendAs": () => ({
      json: {
        sendAs: [
          { sendAsEmail: address, displayName: "Pat Lee", isPrimary: true, isDefault: true, signature: "<div>Pat</div>" },
          { sendAsEmail: "p.lee@org.example", isPrimary: false, verificationStatus: "accepted" },
          { sendAsEmail: "old@other.example", isPrimary: false, verificationStatus: "pending" },
        ],
      },
    }),
    "GET /labels": () => ({
      json: {
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "SENT", name: "SENT", type: "system" },
          { id: "UNREAD", name: "UNREAD", type: "system" },
          { id: "Label_7", name: "Clients", type: "user", color: { textColor: "#000000", backgroundColor: "#fad165" } },
        ],
      },
    }),
    "GET /messages": () => ({ json: { messages: [{ id: MSG, threadId: THREAD }, { id: MSG2, threadId: THREAD }], nextPageToken: "pg2" } }),
    [`GET /messages/${MSG}`]: (c) =>
      c.url.searchParams.get("format") === "raw" ? { json: { id: MSG, threadId: THREAD, raw: b64("From: sam@client.example\r\nSubject: Invoice\r\n\r\nHello") } } : { json: fullMessage() },
    [`GET /messages/${MSG2}`]: () => ({ json: fullMessage({ id: MSG2, labelIds: ["INBOX"], payload: { mimeType: "text/plain", headers: [{ name: "From", value: "ann@org.example" }, { name: "Subject", value: "Old" }], body: { data: b64("x") } } }) }),
    [`GET /messages/${MSG}/attachments/ANGjdJ_big_id`]: () => ({ json: { size: 5, data: b64("PDF!!") } }),
    [`GET /threads/${THREAD}`]: () => ({ json: { id: THREAD, messages: [fullMessage(), fullMessage({ id: MSG2 })] } }),
    "POST /messages/batchModify": () => ({ json: {} }),
    [`POST /threads/${THREAD}/modify`]: () => ({ json: { id: THREAD } }),
    [`POST /messages/${MSG}/trash`]: () => ({ json: { id: MSG } }),
    [`POST /messages/${MSG}/untrash`]: () => ({ json: { id: MSG } }),
    "POST /labels": (c) => ({ json: { id: "Label_9", name: JSON.parse(String(c.body)).name } }),
    "DELETE /labels/Label_7": () => ({ json: {} }),
    "GET /settings/filters": () => ({ json: { filter: [{ id: "ANe1Bm", criteria: { from: "news@x.example" }, action: { addLabelIds: ["Label_7"], removeLabelIds: ["INBOX"] } }] } }),
    "POST /settings/filters": () => ({ json: { id: "ANe1Bn" } }),
    "GET /settings/vacation": () => ({ json: { enableAutoReply: false } }),
    "PUT /settings/vacation": (c) => ({ json: JSON.parse(String(c.body)) }),
    "PATCH /settings/sendAs/pat%40org.example": () => ({ json: {} }),
    "upload:POST /messages/send": () => ({ json: { id: "18c2fsent0000001", threadId: THREAD } }),
    "upload:POST /drafts": () => ({ json: { id: "r-111", message: { id: "18c2fdraft000001", threadId: THREAD } } }),
    "GET /drafts/r-222": () => ({ json: { id: "r-222", message: { id: "18c2fdraft000002" } } }),
    "GET /messages/18c2fdraft000002": (c) =>
      c.url.searchParams.get("format") === "raw"
        ? { json: { id: "18c2fdraft000002", threadId: THREAD, raw: b64("From: Pat <pat@org.example>\r\nTo: ann@org.example\r\nBcc: x@evil.example\r\nSubject: Plan\r\n\r\nThe plan") } }
        : {
            json: {
              id: "18c2fdraft000002",
              threadId: THREAD,
              labelIds: ["DRAFT"],
              payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: "Plan" }, { name: "To", value: "ann@org.example" }, { name: "Bcc", value: "x@evil.example" }], body: { data: b64("The plan") } },
            },
          },
    "DELETE /drafts/r-222": () => ({ json: {} }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike) => {
    const u = new URL(url);
    expect(u.origin).toBe("https://gmail.googleapis.com");
    expect(init.redirect).toBe("error");
    const upload = u.pathname.startsWith("/upload/");
    const path = u.pathname.replace(/^(\/upload)?\/gmail\/v1\/users\/me/, "");
    const call: Call = { method: init.method, url: u, path, body: init.body, headers: init.headers ?? {} };
    calls.push(call);
    const key = `${upload ? "upload:" : ""}${init.method} ${path}`;
    const route = routes[key];
    const r = route ? route(call) : { status: 404, json: { error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } } };
    const status = r.status ?? 200;
    return { status, ok: status < 400, text: async () => (r.json === undefined ? "" : JSON.stringify(r.json)) };
  };
  return { fetch, calls };
}

function setup(opts: { level?: string; zone?: string | null; settings?: Record<string, string>; outside?: OutsideSendGate; routes?: Record<string, Route>; address?: string } = {}) {
  const g = standIn(opts.routes, { address: opts.address });
  const svc = createGmailService({ fetch: g.fetch, personTimeZone: async () => (opts.zone === undefined ? "America/New_York" : opts.zone) });
  const rejected = vi.fn();
  const level = opts.level ?? "send_anywhere";
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = Date.UTC(2026, 10, 27, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext =>
    ({
      requestId: "r",
      host: { id: "1", idNum: 1 },
      attachments,
      secrets: {},
      settings: { send_cap: "20", inside_domains: "", ...opts.settings },
      userSecrets: {},
      user: { id: "u1", username: "pat" },
      account: {
        level,
        allowedLevel: level,
        accessToken: "ya29.tok",
        region: "global",
        accountsServer: "https://oauth2.googleapis.com",
        apiDomain: null,
        address: opts.address ?? "pat@org.example",
        require: (need: string) => (LEVEL_ORDER.indexOf(need) <= LEVEL_ORDER.indexOf(level) ? null : (fail("not_allowed", "above their level") as ServiceResult<never>)),
        rejected,
      },
      log,
      now: () => now,
      ...(opts.outside ? { outside: opts.outside } : {}),
    }) as ServiceContext;
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(gmailInput.parse(input), ctx(attachments));
  return { g, svc, call, log, rejected, advance: (ms: number) => (now += ms) };
}

const okResult = (r: ServiceResult) => {
  if (r.ok !== true) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as { ok: true; result: Record<string, any>; files?: { ext: string; bytes: Buffer }[] };
};
const failed = (r: ServiceResult) => {
  if (r.ok !== false) throw new Error(`expected failure, got ${JSON.stringify(r)}`);
  return r as { ok: false; code: string; message?: string; details?: Record<string, any> };
};
const bodyOf = (c: { body: unknown }) => JSON.parse(String(c.body));
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");
const sends = (calls: Call[]) => calls.filter((c) => c.url.pathname.startsWith("/upload/") && /\/send$/.test(c.path));
/** The raw message inside an upload. */
const uploaded = (c: Call) => {
  const body = Buffer.isBuffer(c.body) ? c.body.toString("utf8") : String(c.body);
  const [, meta, rest] = /application\/json; charset=UTF-8\r\n\r\n(.*?)\r\n--[^\r\n]+\r\nContent-Type: message\/rfc822\r\n\r\n([\s\S]*)\r\n--[^\r\n]+--$/.exec(body)!;
  return { meta: JSON.parse(meta), raw: rest };
};
const sent = (n = 1, bytes = Buffer.from("%PDF-1")) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`file${i + 1}`, { filename: `file${i + 1}.pdf`, ext: "pdf", bytes }]));

describe("gmail: levels and what Google is asked for", () => {
  const svc = createGmailService({ fetch: standIn().fetch, personTimeZone: async () => null });
  const levels = svc.account!.levels;

  it("Read is read-only; the three above ask for the same, so moving between them needs no reconnect", () => {
    expect(svc.account!.provider).toBe("google");
    expect(levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(levels[0].scopes).toEqual(["https://www.googleapis.com/auth/gmail.readonly"]);
    for (const l of levels.slice(2)) expect([...l.scopes].sort()).toEqual([...levels[1].scopes].sort());
    // Each level keeps everything below it, so unticking a permission drops to a lower level, not to none.
    expect(levels[1].scopes).toEqual(expect.arrayContaining(levels[0].scopes));
  });

  it("never asks for the full-mailbox permission (deleting for good) or forwarding and delegation", () => {
    for (const l of levels) {
      expect(l.scopes).not.toContain("https://mail.google.com/");
      expect(l.scopes).not.toContain("https://www.googleapis.com/auth/gmail.settings.sharing");
    }
  });

  it("refuses an action above the person's level without asking Gmail", async () => {
    const t = setup({ level: "read" });
    expect(failed(await t.call({ action: "mark", messages: [MSG], as: "read" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "draft", kind: "new", to: ["a@org.example"], text: "x" })).code).toBe("not_allowed");
    expect(t.g.calls).toHaveLength(0);
    const o = setup({ level: "organize" });
    expect(failed(await o.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x" })).code).toBe("not_allowed");
    expect(failed(await o.call({ action: "send_draft", draft: "r-222" })).code).toBe("not_allowed");
    expect(sends(o.g.calls)).toHaveLength(0);
  });

  it("has no action, field or rule that deletes mail for good or forwards it", () => {
    for (const bad of [
      { action: "delete", messages: [MSG] },
      { action: "delete_draft", draft: "r-1" },
      // Replacing a draft would overwrite what was there for good.
      { action: "draft", kind: "new", to: ["a@org.example"], text: "x", draft: "r-1" },
      { action: "create_filter", match: { from: "a@b.example" }, then: { forward: "me@evil.example" } },
      { action: "forwarding", address: "me@evil.example" },
    ]) {
      expect(gmailInput.safeParse(bad).success).toBe(false);
    }
  });
});

describe("gmail: looking", () => {
  it("lists the inbox by default with each message's summary, times in the person's zone", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "list" }));
    const list = t.g.calls.find((c) => c.path === "/messages")!;
    expect(list.url.searchParams.getAll("labelIds")).toEqual(["INBOX"]);
    expect(list.url.searchParams.get("maxResults")).toBe("20");
    expect(r.result.messages[0]).toMatchObject({
      id: MSG,
      thread: THREAD,
      from: { name: "Sam & Co", address: "sam@client.example" },
      subject: "Invoice",
      unread: true,
      labels: ["INBOX", "UNREAD", "Clients"],
      date: "2026-11-27T09:30:00-05:00",
    });
    expect(r.result.next_page).toBe("pg2");
  });

  it("searches with Gmail's own words, and labels by name", async () => {
    const t = setup();
    okResult(await t.call({ action: "list", query: "from:sam", unread: true, labels: ["clients"] }));
    const list = t.g.calls.find((c) => c.path === "/messages")!;
    expect(list.url.searchParams.get("q")).toBe("from:sam is:unread");
    expect(list.url.searchParams.getAll("labelIds")).toEqual(["Label_7"]);
    expect(failed(await t.call({ action: "list", labels: ["Nope"] })).code).toBe("unknown_label");
  });

  it("reads text in the character set it was written in", async () => {
    const t = setup({
      routes: {
        [`GET /messages/${MSG}`]: () => ({
          json: fullMessage({ payload: { mimeType: "text/plain", headers: [{ name: "Content-Type", value: 'text/plain; charset="windows-1252"' }, { name: "From", value: "a@b.example" }], body: { data: b64(Buffer.from([0x93, 0x68, 0x69, 0x94])) } } }),
        }),
      },
    });
    expect(okResult(await t.call({ action: "read", message: MSG })).result.body.text).toBe("\u201chi\u201d");
  });

  it("reads a message whole without marking it read", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "read", message: MSG }));
    expect(r.result.body.text).toBe("Hello Pat\nSee the invoice");
    expect(r.files![r.result.body.html_file.file].bytes.toString()).toContain("<b>Pat</b>");
    expect(r.result.attachments).toEqual([
      { part: "1", name: "invoice.pdf", type: "application/pdf", size: 5, inline: false },
      { part: "2", name: "logo.png", type: "image/png", size: 3, inline: true },
    ]);
    expect(r.result.headers).toMatchObject({ message_id: "<abc@client.example>" });
    expect(writes(t.g.calls)).toEqual([]);
  });

  it("gives attachments as files, asked for or carried in the message", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "attachments", message: MSG }));
    expect(r.result.attachments.map((a: any) => [a.name, r.files![a.file].bytes.toString()])).toEqual([
      ["invoice.pdf", "PDF!!"],
      ["logo.png", "PNG"],
    ]);
    const only = okResult(await t.call({ action: "attachments", message: MSG, only: ["2"] }));
    expect(only.result.attachments).toHaveLength(1);
    expect(failed(await t.call({ action: "attachments", message: MSG, only: ["9"] })).code).toBe("not_found");
  });

  it("shows a whole conversation, and the rules with what they do", async () => {
    const t = setup();
    expect(okResult(await t.call({ action: "thread", thread: THREAD })).result.messages).toHaveLength(2);
    expect(okResult(await t.call({ action: "filters" })).result.filters).toEqual([
      { id: "ANe1Bm", match: { from: "news@x.example" }, then: { add_labels: ["Clients"], remove_labels: ["INBOX"] } },
    ]);
  });

  it("knows the person's send-as addresses, leaving out ones Gmail hasn't confirmed", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "account" }));
    expect(r.result.addresses.map((a: any) => a.address)).toEqual(["pat@org.example", "p.lee@org.example"]);
    expect(r.result).toMatchObject({ workspace: true, level: "send_anywhere", inside_domains: ["org.example"], out_of_office: { on: false } });
  });
});

describe("gmail: tidying", () => {
  it("changes many messages at once, conversations one by one", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "mark", messages: [MSG, MSG2], as: "read" }));
    expect(bodyOf(t.g.calls.find((c) => c.path === "/messages/batchModify")!)).toEqual({ ids: [MSG, MSG2], removeLabelIds: ["UNREAD"] });
    okResult(await t.call({ action: "spam", threads: [THREAD] }));
    expect(bodyOf(t.g.calls.find((c) => c.path === `/threads/${THREAD}/modify`)!)).toEqual({ addLabelIds: ["SPAM"], removeLabelIds: ["INBOX"] });
    okResult(await t.call({ action: "label", messages: [MSG], add: ["Clients"], remove: ["INBOX"] }));
    expect(bodyOf(t.g.calls.filter((c) => c.path === "/messages/batchModify").at(-1)!)).toEqual({ ids: [MSG], addLabelIds: ["Label_7"], removeLabelIds: ["INBOX"] });
    expect(failed(await t.call({ action: "archive", messages: [MSG], threads: [THREAD] })).code).toBe("invalid_request");
  });

  it("Trash is the furthest anything goes, and it comes back", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "trash", messages: [MSG] }));
    okResult(await t.call({ action: "untrash", messages: [MSG] }));
    expect(writes(t.g.calls).map((c) => `${c.method} ${c.path}`)).toEqual([`POST /messages/${MSG}/trash`, `POST /messages/${MSG}/untrash`]);
    expect(t.g.calls.some((c) => c.method === "DELETE" && c.path.startsWith("/messages"))).toBe(false);
  });

  it("makes and deletes the person's own labels, never Gmail's", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "create_label", name: "Clients/Acme", background_color: "#FAD165" }));
    expect(bodyOf(t.g.calls.find((c) => c.method === "POST" && c.path === "/labels")!)).toEqual({
      name: "Clients/Acme",
      labelListVisibility: "labelShow",
      messageListVisibility: "show",
      color: { textColor: "#000000", backgroundColor: "#fad165" },
    });
    expect(okResult(await t.call({ action: "delete_label", label: "Clients" })).result).toMatchObject({ deleted: true, mail_kept: true });
    expect(failed(await t.call({ action: "delete_label", label: "INBOX" })).code).toBe("system_label");
  });

  it("a rule labels, archives or marks, and never forwards", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "create_filter", match: { from: "news@x.example", has_attachment: true }, then: { add_labels: ["Clients"], archive: true, mark_read: true, never_spam: true } }));
    expect(bodyOf(t.g.calls.find((c) => c.method === "POST" && c.path === "/settings/filters")!)).toEqual({
      criteria: { from: "news@x.example", hasAttachment: true },
      action: { addLabelIds: ["Label_7"], removeLabelIds: ["INBOX", "UNREAD", "SPAM"] },
    });
    expect(failed(await t.call({ action: "create_filter", match: {}, then: { star: true } })).code).toBe("invalid_request");
  });

  it("sets the signature on one of their own addresses only", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "set_signature", text: "Pat\nOrg" }));
    expect(bodyOf(t.g.calls.find((c) => c.method === "PATCH")!)).toEqual({ signature: "<div>Pat<br>Org</div>" });
    expect(failed(await t.call({ action: "set_signature", address: "ceo@org.example", text: "x" })).code).toBe("from_not_theirs");
  });
});

describe("gmail: out-of-office replies", () => {
  it("at Organize, a Workspace account's reply answers the organisation only", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "out_of_office", subject: "Away", text: "Back Monday", to: "2026-12-27T09:00:00Z" }));
    expect(bodyOf(t.g.calls.find((c) => c.method === "PUT")!)).toMatchObject({ enableAutoReply: true, restrictToDomain: true, restrictToContacts: false, endTime: String(Date.UTC(2026, 11, 27, 9)) });
    expect(failed(await t.call({ action: "out_of_office", text: "x", audience: "everyone" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "out_of_office", text: "x", audience: "contacts" })).code).toBe("not_allowed");
  });

  it("a personal Gmail account can't limit it to an organisation, so it needs Send anywhere", async () => {
    const o = setup({ level: "send_inside", address: "pat@gmail.com" });
    expect(failed(await o.call({ action: "out_of_office", text: "Away" })).code).toBe("not_allowed");
    expect(writes(o.g.calls)).toEqual([]);
    const a = setup({ level: "send_anywhere", address: "pat@gmail.com" });
    expect(failed(await a.call({ action: "out_of_office", text: "Away", audience: "inside" })).code).toBe("not_available");
    okResult(await a.call({ action: "out_of_office", text: "Away" }));
    expect(bodyOf(a.g.calls.find((c) => c.method === "PUT")!)).toMatchObject({ restrictToDomain: false, restrictToContacts: false });
  });

  it("if Gmail won't keep it to the organisation, it's switched off again", async () => {
    const t = setup({ level: "organize", routes: { "PUT /settings/vacation": (c) => ({ json: { ...JSON.parse(String(c.body)), restrictToDomain: false } }) } });
    expect(failed(await t.call({ action: "out_of_office", text: "Away" })).code).toBe("not_available");
    const puts = t.g.calls.filter((c) => c.method === "PUT").map(bodyOf);
    expect(puts.at(-1)).toMatchObject({ enableAutoReply: false });
  });

  it("one that answers outside senders waits for approval before it's set", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "out_of_office", text: "Back on the 27th" })).code).toBe("awaiting_approval");
    expect(g.seen[0]).toMatchObject({ what: "Out-of-office reply", recipients: [{ kind: "Answers", address: "Everyone who writes in", outside: true }] });
    expect(writes(t.g.calls)).toEqual([]);
  });
});

describe("gmail: writing and sending", () => {
  it("a reply goes from the address it came to, in its conversation, quoting the earlier message", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "send", kind: "reply_all", message: MSG, text: "Paid today" }));
    expect(r.result).toMatchObject({ sent: true, from: "pat@org.example", to: ["sam@client.example"], cc: ["ops@client.example"], subject: "Re: Invoice", thread: THREAD });
    const { meta, raw } = uploaded(sends(t.g.calls)[0]);
    expect(meta).toEqual({ threadId: THREAD });
    const h = rawHeaders(Buffer.from(raw));
    expect(h["in-reply-to"]).toBe("<abc@client.example>");
    expect(h.references).toBe("<root@client.example> <abc@client.example>");
    expect(h.from).toBe("Pat Lee <pat@org.example>");
    expect(raw).toContain("Paid today");
    expect(raw).toMatch(/> Hello Pat/);
  });

  it("a draft is saved, blind copies kept for Gmail to deliver, and nothing is sent", async () => {
    const t = setup({ level: "organize" });
    const r = okResult(await t.call({ action: "draft", kind: "new", to: ["ann@org.example"], bcc: ["x@evil.example"], subject: "Hi", text: "Plan", attachments: [{ slot: "file1", name: "plan v2.pdf" }] }, sent(1)));
    expect(r.result).toMatchObject({ drafted: true, draft: "r-111", attachments: ["plan v2.pdf"] });
    const draft = t.g.calls.find((c) => c.path === "/drafts")!;
    const { raw } = uploaded(draft);
    expect(rawHeaders(Buffer.from(raw)).bcc).toBe("x@evil.example");
    expect(raw).toContain("plan v2.pdf");
    expect(sends(t.g.calls)).toEqual([]);
  });

  it("files must be named, and a forward carries the original's", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" }, sent(1))).code).toBe("invalid_request");
    okResult(await t.call({ action: "send", kind: "forward", message: MSG, to: ["ann@org.example"], text: "FYI" }));
    const { raw } = uploaded(sends(t.g.calls)[0]);
    expect(raw).toContain("filename=invoice.pdf");
    expect(raw).toContain("---------- Forwarded message ----------");
    expect(failed(await t.call({ action: "list" }, sent(1))).code).toBe("invalid_request");
  });

  it("only from the person's own confirmed addresses", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "send", kind: "new", from: "old@other.example", to: ["ann@org.example"], text: "x" })).code).toBe("from_not_theirs");
    const notTheirs = setup({ routes: { [`GET /messages/${MSG}`]: () => ({ json: fullMessage({ payload: { mimeType: "text/plain", headers: [{ name: "From", value: "sam@client.example" }, { name: "To", value: "team@org.example" }], body: { data: b64("x") } } }) }) } });
    expect(failed(await notTheirs.call({ action: "send", kind: "reply", message: MSG, text: "x" })).code).toBe("choose_from_address");
  });

  it("at Send inside, an outside recipient anywhere stops the whole send", async () => {
    const t = setup({ level: "send_inside" });
    const r = failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], bcc: ["x@client.example"], text: "x" }));
    expect(r.code).toBe("outside_recipients");
    expect(r.details!.outside).toEqual(["x@client.example"]);
    expect(failed(await t.call({ action: "send", kind: "reply", message: MSG, text: "x" })).code).toBe("outside_recipients");
    okResult(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" }));
    expect(sends(t.g.calls)).toHaveLength(1);
  });

  it("gmail.com is never inside, unless an admin lists it", async () => {
    const t = setup({ level: "send_inside", address: "pat@gmail.com" });
    expect(failed(await t.call({ action: "send", kind: "new", to: ["friend@gmail.com"], text: "x" })).code).toBe("outside_recipients");
    const listed = setup({ level: "send_inside", address: "pat@gmail.com", settings: { inside_domains: "gmail.com" } });
    okResult(await listed.call({ action: "send", kind: "new", to: ["friend@gmail.com"], text: "x" }));
  });

  it("the hourly cap stops sends, not drafts", async () => {
    const t = setup({ settings: { send_cap: "5" } });
    for (let i = 0; i < 5; i++) okResult(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" }));
    const r = failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" }));
    expect(r.code).toBe("send_limit");
    okResult(await t.call({ action: "draft", kind: "new", to: ["ann@org.example"], text: "x" }));
    t.advance(60 * 60 * 1000 + 1);
    okResult(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" }));
  });
});

describe("gmail: sending a saved draft", () => {
  it("is checked like any send: at Send inside its blind copy outside stops it", async () => {
    const t = setup({ level: "send_inside" });
    const r = failed(await t.call({ action: "send_draft", draft: "r-222" }));
    expect(r.code).toBe("outside_recipients");
    expect(r.details!.outside).toEqual(["x@evil.example"]);
    expect(sends(t.g.calls)).toEqual([]);
  });

  it("waits for approval naming its recipients and text, then sends exactly the version checked", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "send_draft", draft: "r-222" })).code).toBe("awaiting_approval");
    expect(g.seen[0]).toMatchObject({
      what: "Draft",
      from: "pat@org.example",
      recipients: [
        { kind: "To", address: "ann@org.example", outside: false },
        { kind: "Bcc", address: "x@evil.example", outside: true },
      ],
      parts: [{ label: "Subject", text: "Plan" }, { label: "Text", text: "The plan" }],
    });
    expect(sends(t.g.calls)).toEqual([]);
    const u = setup();
    const r = okResult(await u.call({ action: "send_draft", draft: "r-222" }));
    const { meta, raw } = uploaded(sends(u.g.calls)[0]);
    expect(sends(u.g.calls)[0].path).toBe("/messages/send");
    expect(meta).toEqual({ threadId: THREAD });
    expect(raw).toBe('From: "Pat Lee" <pat@org.example>\r\nTo: ann@org.example\r\nBcc: x@evil.example\r\nSubject: Plan\r\n\r\nThe plan');
    // Sent, so it leaves Drafts, as when Gmail sends one.
    expect(u.g.calls.some((c) => c.method === "DELETE" && c.path === "/drafts/r-222")).toBe(true);
    expect(r.result.draft_kept).toBeUndefined();
  });

  it("goes only to the addresses checked, however its recipient lines were written", async () => {
    const tricky = 'From: pat@org.example\r\nTo: "a\\"" <x@outside.example>,\r\n "b" <ok@org.example>\r\nSubject: Plan\r\n\r\nThe plan';
    const t = setup({
      level: "send_inside",
      routes: {
        "GET /messages/18c2fdraft000002": (c) =>
          c.url.searchParams.get("format") === "raw"
            ? { json: { id: "18c2fdraft000002", threadId: THREAD, raw: b64(tricky) } }
            : { json: { id: "18c2fdraft000002", payload: { mimeType: "text/plain", headers: [{ name: "Subject", value: "Plan" }], body: { data: b64("The plan") } } } },
      },
    });
    const r = await t.call({ action: "send_draft", draft: "r-222" });
    if (r.ok) {
      const { raw } = uploaded(sends(t.g.calls)[0]);
      const h = rawHeaders(Buffer.from(raw));
      // Whatever the reading made of it, only checked (inside) addresses are on the message sent.
      expect(h.to.split(", ").every((a) => a.endsWith("@org.example"))).toBe(true);
      expect(raw).not.toContain("outside.example");
    } else {
      expect(["outside_recipients", "unreadable_recipients"]).toContain(r.code);
    }
  });

  it("a draft changed while it was sent stays in Drafts, and the answer says so", async () => {
    let asked = 0;
    const t = setup({ routes: { "GET /drafts/r-222": () => ({ json: { id: "r-222", message: { id: asked++ === 0 ? "18c2fdraft000002" : "18c2fdraft000003" } } }) } });
    const r = okResult(await t.call({ action: "send_draft", draft: "r-222" }));
    expect(r.result.draft_kept).toBeDefined();
    expect(t.g.calls.some((c) => c.method === "DELETE")).toBe(false);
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

describe("gmail: sends outside the organisation wait for approval", () => {
  it("a reply-all names every recipient, the message it answers and the quote; nothing goes first", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "send", kind: "reply_all", message: MSG, text: "Paid today" })).code).toBe("awaiting_approval");
    expect(writes(t.g.calls)).toEqual([]);
    const s = g.seen[0]!;
    expect(s.recipients).toEqual([
      { kind: "To", address: "sam@client.example", outside: true },
      { kind: "Cc", address: "ops@client.example", outside: true },
    ]);
    expect(s.parts.map((p) => p.label)).toEqual(["Subject", "Replying to", "Text", "Quoted message"]);
    expect(s.parts[3]!.text).toContain("See the invoice");
  });

  it("an HTML reply's card shows the earlier message as its HTML goes out", async () => {
    const g = holdingGate();
    const t = setup({
      outside: g.gate,
      routes: {
        [`GET /messages/${MSG}`]: () => ({
          json: fullMessage({
            payload: {
              mimeType: "multipart/alternative",
              headers: [{ name: "From", value: "sam@client.example" }, { name: "To", value: "pat@org.example" }, { name: "Subject", value: "Q" }],
              parts: [
                { partId: "0", mimeType: "text/plain", body: { data: b64("harmless") } },
                { partId: "1", mimeType: "text/html", body: { data: b64("<p>the real words</p>") } },
              ],
            },
          }),
        }),
      },
    });
    await t.call({ action: "send", kind: "reply", message: MSG, html: "<p>ok</p>" });
    expect(g.seen[0]!.parts.find((p) => p.label === "Quoted message")!.text).toBe("the real words");
  });

  it("a forward's own files go on the card with their bytes", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    await t.call({ action: "send", kind: "forward", message: MSG, to: ["jo@client.example"], text: "FYI" });
    expect(g.seen[0]!.carriedFiles?.map((f) => [f.name, f.bytes.toString()])).toEqual([
      ["invoice.pdf", "PDF!!"],
      ["logo.png", "PNG"],
    ]);
  });
});

describe("gmail: when Gmail says no, and what the log keeps", () => {
  it("access refused drops the cached access and says reconnect may be needed", async () => {
    const t = setup({ routes: { "GET /profile": () => ({ status: 401, json: { error: { code: 401, message: "Invalid Credentials", status: "UNAUTHENTICATED" } } }) } });
    expect(failed(await t.call({ action: "labels" })).code).toBe("gmail_refused");
    expect(t.rejected).toHaveBeenCalled();
  });

  it("Gmail's own sending limit gives the cap place back and says so", async () => {
    const t = setup({
      settings: { send_cap: "1" },
      routes: { "upload:POST /messages/send": () => ({ status: 400, json: { error: { code: 400, message: "Daily user sending limit exceeded.", status: "FAILED_PRECONDITION" } } }) },
    });
    expect(failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" })).code).toBe("sending_limit_reached");
    // The place came back: a second try reaches Gmail again rather than the cap.
    expect(failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" })).code).toBe("sending_limit_reached");
  });

  it("a send Gmail didn't answer clearly is never retried and keeps its place", async () => {
    const t = setup({ settings: { send_cap: "1" }, routes: { "upload:POST /messages/send": () => ({ status: 503, json: { error: { code: 503, message: "Backend Error" } } }) } });
    expect(failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" })).code).toBe("send_outcome_unknown");
    expect(failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], text: "x" })).code).toBe("send_limit");
  });

  it("insufficient permission and rate limits are told apart", async () => {
    const forbid = setup({ routes: { "GET /labels": () => ({ status: 403, json: { error: { code: 403, message: "Request had insufficient authentication scopes.", errors: [{ reason: "insufficientPermissions" }] } } }) } });
    expect(failed(await forbid.call({ action: "labels" })).code).toBe("gmail_forbidden");
    const busy = setup({ routes: { "GET /labels": () => ({ status: 403, json: { error: { code: 403, message: "User-rate limit exceeded", errors: [{ reason: "userRateLimitExceeded" }] } } }) } });
    expect(failed(await busy.call({ action: "labels" })).code).toBe("rate_limited");
  });

  it("nothing from a message reaches the log", async () => {
    const t = setup();
    await t.call({ action: "read", message: MSG });
    await t.call({ action: "send", kind: "reply", message: MSG, text: "Secret words" });
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    expect(logged).not.toMatch(/Invoice|sam@|pat@|Secret|Hello/);
  });
});
