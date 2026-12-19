/**
 * zoho-mail against a stand-in Zoho: levels, what each action asks Zoho,
 * the sending rules (which address, inside the organisation, hourly cap),
 * times, and that nothing from a message reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});
vi.mock("../../../utils/person-time-zone.js", () => ({ getPersonTimeZone: vi.fn() }));

import { createZohoMailService, checkInsideDomains } from "./service.js";
import { zohoMailInput } from "./input.js";
import { parseTimeIn, formatTime } from "../../zoho/times.js";
import { parseZohoJson, zohoJson, zid } from "./zoho-api.js";
import { htmlToText, parseAddressList } from "./mail-text.js";
import { fail, type OutsideSendGate, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { RequestInitLike, ResponseLike } from "./zoho-api.js";

const ACCT = "2560636000000008002";
const INBOX = "2560636000000008014";
const TRASH = "2560636000000008026";
const MSG = "1709876190693100009";
const MSG2 = "1709876188821100007";
const LEVEL_ORDER = ["read", "organize", "send_inside", "send_anywhere"];

interface Call {
  method: string;
  url: URL;
  body: string | Buffer | undefined;
}

/** A stand-in Zoho Mail: answers by method and path; tests can add routes. */
function standIn(overrides: Record<string, (c: Call) => { status?: number; json?: unknown; bytes?: Buffer }> = {}) {
  const calls: Call[] = [];
  let sentCount = 0;
  const routes: Record<string, (c: Call) => { status?: number; json?: unknown; bytes?: Buffer }> = {
    "GET /api/accounts": () => ({
      json: {
        status: { code: 200 },
        data: [
          {
            type: "ZOHO_ACCOUNT",
            accountId: ACCT,
            primaryEmailAddress: "pat@org.example",
            displayName: "Pat Lee",
            timeZone: "US/Eastern",
            emailAddress: [
              { mailId: "pat@org.example", isPrimary: true, isConfirmed: true },
              { mailId: "p.lee@org.example", isAlias: true, isConfirmed: true },
              { mailId: "old@org.example", isAlias: true, isConfirmed: false },
            ],
            vacationResponse: [],
          },
        ],
      },
    }),
    [`GET /api/accounts/${ACCT}/folders`]: () => ({
      json: {
        status: { code: 200 },
        data: [
          { folderId: INBOX, folderName: "Inbox", path: "/Inbox", folderType: "Inbox" },
          { folderId: "2560636000000013018", folderName: "Clients", path: "/Inbox/Clients", folderType: "Inbox" },
          { folderId: TRASH, folderName: "Trash", path: "/Trash", folderType: "Trash" },
        ],
      },
    }),
    [`GET /api/accounts/${ACCT}/messages/view`]: () => ({
      // Raw text so the 19-digit ids stay exact, as Zoho sends them.
      json: `{"status":{"code":200},"data":[
        {"messageId":${MSG},"folderId":"${INBOX}","threadId":"1709883095364100001","fromAddress":"sam@client.example","sender":"Sam &amp; Co","subject":"Invoice &lt;May&gt;","receivedTime":"1795789800000","status":"0","flagid":"important","hasAttachment":"1","summary":"Hi there","toAddress":"&quot;Pat&quot;&lt;pat@org.example&gt;","ccAddress":"Not Provided"},
        {"messageId":${MSG2},"folderId":"${INBOX}","fromAddress":"ann@org.example","subject":"Old","receivedTime":"1700000000000","status":"1","flagid":"flag_not_set","hasAttachment":"0"}
      ]}`,
    }),
    [`GET /api/accounts/${ACCT}/messages/search`]: () => ({ json: { status: { code: 200 }, data: [] } }),
    [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/details`]: () => ({
      json: {
        status: { code: 200 },
        data: {
          messageId: MSG,
          folderId: INBOX,
          subject: "Invoice",
          fromAddress: "sam@client.example",
          toAddress: "&quot;Pat&quot;&lt;pat@org.example&gt;",
          ccAddress: "ops@client.example",
          receivedTime: "1795789800000",
          status: "1",
        },
      },
    }),
    [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/content`]: () => ({
      json: { status: { code: 200 }, data: { content: "<div>Hello <b>Pat</b><br>See <a href=\"https://x.example/inv\">the invoice</a></div>" } },
    }),
    [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/attachmentinfo`]: () => ({
      json: {
        status: { code: 200 },
        data: {
          attachments: [{ attachmentId: "138907275303090130", attachmentName: "invoice.pdf", attachmentSize: 5 }],
          inline: [{ attachmentId: "138907275356550040", attachmentName: "logo.png", attachmentSize: 3, cid: "cid-1" }],
        },
      },
    }),
    [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/header`]: () => ({
      json: {
        status: { code: 200 },
        data: {
          headerContent: {
            From: ["Sam <sam@client.example>"],
            To: ['"Pat" <pat@org.example>'],
            Cc: ["ops@client.example"],
            "Message-Id": ["<abc@client.example>"],
            References: ["<root@client.example>"],
          },
        },
      },
    }),
    [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/attachments/138907275303090130`]: () => ({ bytes: Buffer.from("PDF!!") }),
    [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/inline`]: () => ({ bytes: Buffer.from("PNG") }),
    [`POST /api/accounts/${ACCT}/messages/attachments`]: (c) => ({
      json: { status: { code: 200 }, data: { storeName: "S1", attachmentPath: "/Mail/x", attachmentName: c.url.searchParams.get("fileName") } },
    }),
    [`POST /api/accounts/${ACCT}/messages`]: () => {
      sentCount++;
      return { json: { status: { code: 200 }, data: { messageId: "1800000000000000001" } } };
    },
    [`POST /api/accounts/${ACCT}/messages/${MSG}`]: () => {
      sentCount++;
      return { json: { status: { code: 200 }, data: {} } };
    },
    [`PUT /api/accounts/${ACCT}/updatemessage`]: () => ({ json: { status: { code: 200 } } }),
    [`DELETE /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}`]: () => ({ json: { status: { code: 200 } } }),
    [`PUT /api/accounts/${ACCT}`]: () => ({ json: { status: { code: 200 } } }),
    "GET /api/accounts/signature": () => ({ json: { status: { code: 200 }, data: [{ id: "77", name: "Main", content: "<div>Pat</div>", position: 0 }] } }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const c: Call = { method: init.method, url: u, body: init.body };
    calls.push(c);
    const route = routes[`${init.method} ${u.pathname}`];
    let a = route ? route(c) : { status: 404, json: { status: { code: 404, description: "no route" } } };
    // Like Zoho: a file asked for as JSON only is refused.
    if (a.bytes && init.headers?.Accept === "application/json") a = { status: 406, json: { status: { code: 406, description: "Not Acceptable" } } };
    const status = a.status ?? 200;
    const text = a.bytes ? "" : typeof a.json === "string" ? a.json : JSON.stringify(a.json ?? {});
    return {
      status,
      ok: status < 400,
      text: async () => text,
      arrayBuffer: async () => {
        const b = a.bytes ?? Buffer.from(text);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      },
    };
  };
  return { fetch, calls, sent: () => sentCount };
}

function setup(opts: { level?: string; zone?: string | null; region?: string; settings?: Record<string, string>; outside?: OutsideSendGate; routes?: Parameters<typeof standIn>[0] } = {}) {
  const z = standIn(opts.routes);
  const svc = createZohoMailService({ fetch: z.fetch, personTimeZone: async () => (opts.zone === undefined ? "America/New_York" : opts.zone) });
  const rejected = vi.fn();
  const level = opts.level ?? "send_anywhere";
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = Date.UTC(2026, 10, 27, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext => ({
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
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => {
    const parsed = zohoMailInput.parse(input);
    return svc.handle(parsed, ctx(attachments));
  };
  return { z, svc, call, log, rejected, advance: (ms: number) => (now += ms) };
}

const okResult = (r: ServiceResult) => {
  if (r.ok !== true) throw new Error(`expected ok, got ${JSON.stringify(r)}`);
  return r as { ok: true; result: Record<string, any>; files?: { ext: string; bytes: Buffer }[] };
};
const failed = (r: ServiceResult) => {
  if (r.ok !== false) throw new Error(`expected failure, got ${JSON.stringify(r)}`);
  return r;
};
const bodyOf = (c: { body: unknown }) => JSON.parse(String(c.body));

describe("zoho-mail: levels", () => {
  it("each level asks Zoho for what it needs; the send levels need nothing more than organize", () => {
    const svc = createZohoMailService({ fetch: standIn().fetch, personTimeZone: async () => null });
    const levels = svc.account!.levels;
    expect(levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(levels[0].scopes).toEqual(expect.arrayContaining(["ZohoMail.messages.READ", "ZohoMail.folders.READ", "ZohoMail.tags.READ", "ZohoMail.accounts.READ"]));
    expect(levels[0].scopes.some((s) => /CREATE|UPDATE|DELETE/.test(s))).toBe(false);
    expect([...levels[2].scopes].sort()).toEqual([...levels[1].scopes].sort());
    expect([...levels[3].scopes].sort()).toEqual([...levels[1].scopes].sort());
    // Never asked for: deleting folders.
    expect(levels[1].scopes).not.toContain("ZohoMail.folders.DELETE");
    // Nothing deletes mail or account settings: Zoho shows these as "Delete mail" and "Delete mail account".
    expect(levels[1].scopes).not.toContain("ZohoMail.messages.DELETE");
    expect(levels[1].scopes).not.toContain("ZohoMail.accounts.DELETE");
  });

  it("refuses an action above the person's level without asking Zoho", async () => {
    const t = setup({ level: "read" });
    expect(failed(await t.call({ action: "mark", messages: [MSG], as: "read" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "draft", kind: "new", to: ["a@org.example"], text: "x" })).code).toBe("not_allowed");
    expect(t.z.calls).toHaveLength(0);
    const o = setup({ level: "organize" });
    expect(failed(await o.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x" })).code).toBe("not_allowed");
    expect(o.z.sent()).toBe(0);
  });
});

describe("zoho-mail: looking", () => {
  it("lists a folder by name, newest first, ids exact, times in the person's zone", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "list", folder: "inbox", limit: 5 }));
    const view = t.z.calls.find((c) => c.url.pathname.endsWith("/messages/view"))!;
    expect(view.url.searchParams.get("folderId")).toBe(INBOX);
    expect(r.result.messages[0]).toMatchObject({
      id: MSG,
      folder: INBOX,
      from: { name: "Sam & Co", address: "sam@client.example" },
      subject: "Invoice <May>",
      received: "2026-11-27T09:30:00-05:00",
      unread: true,
      flag: "important",
      has_attachments: true,
      to: [{ name: "Pat", address: "pat@org.example" }],
      cc: [],
    });
    expect(r.result.time_zone).toBe("America/New_York");
    expect(r.result.time_zone_note).toBeUndefined();
  });

  it("finds folders by path too, and stops at the since time", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "list", folder: "Inbox/Clients", since: "2026-01-01T00:00:00", time_zone: "UTC" }));
    expect(t.z.calls.find((c) => c.url.pathname.endsWith("/messages/view"))!.url.searchParams.get("folderId")).toBe("2560636000000013018");
    expect(r.result.messages.map((x: { id: string }) => x.id)).toEqual([MSG]);
    expect(failed(await t.call({ action: "list", folder: "Nope" })).code).toBe("unknown_folder");
  });

  it("shows UTC and says why when the person has no time zone", async () => {
    const t = setup({ zone: null });
    const r = okResult(await t.call({ action: "list" }));
    expect(r.result.messages[0].received).toBe("2026-11-27T14:30:00+00:00");
    expect(r.result.time_zone).toBe("UTC");
    expect(r.result.time_zone_note).toMatch(/hasn't set a time zone.*Preferences/);
  });

  it("search with plain words searches everything; Zoho terms pass through", async () => {
    const t = setup();
    await t.call({ action: "search", query: "invoice" });
    await t.call({ action: "search", query: "sender:sam@client.example::has:attachment", before: "2026-11-27T00:00:00Z" });
    const searches = t.z.calls.filter((c) => c.url.pathname.endsWith("/messages/search"));
    expect(searches[0].url.searchParams.get("searchKey")).toBe("entire:invoice");
    expect(searches[1].url.searchParams.get("searchKey")).toBe("sender:sam@client.example::has:attachment");
    expect(searches[1].url.searchParams.get("receivedTime")).toBe(String(Date.UTC(2026, 10, 27)));
  });

  it("reads a whole message: plain text, the formatted original as a file, attachments listed", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "read", message: MSG, folder: INBOX }));
    expect(r.result.body.text).toBe("Hello Pat\nSee the invoice (https://x.example/inv)");
    expect(r.files![r.result.body.html_file.file].ext).toBe("html");
    expect(r.result.cc).toEqual([{ address: "ops@client.example" }]);
    expect(r.result.headers.message_id).toBe("<abc@client.example>");
    expect(r.result.attachments).toEqual([
      { id: "138907275303090130", name: "invoice.pdf", size: 5, inline: false },
      { id: "138907275356550040", name: "logo.png", size: 3, inline: true, cid: "cid-1" },
    ]);
    // Reading never marks it read.
    expect(t.z.calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("downloads attachments and inline pictures as files", async () => {
    const t = setup({ level: "read" });
    const r = okResult(await t.call({ action: "attachments", message: MSG, folder: INBOX }));
    expect(r.result.attachments.map((a: { name: string }) => a.name)).toEqual(["invoice.pdf", "logo.png"]);
    expect(r.files!.map((f) => [f.ext, f.bytes.toString()])).toEqual([
      ["pdf", "PDF!!"],
      ["png", "PNG"],
    ]);
    const inline = t.z.calls.find((c) => c.url.pathname.endsWith("/inline"))!;
    expect(inline.url.searchParams.get("contentId")).toBe("cid-1");
  });

  it("works in another region, on that region's mail host only", async () => {
    const t = setup({ region: "eu" });
    okResult(await t.call({ action: "folders" }));
    expect(t.z.calls.every((c) => c.url.origin === "https://mail.zoho.eu")).toBe(true);
    const bad = setup({ region: "mars" });
    expect(failed(await bad.call({ action: "folders" })).code).toBe("zoho_unavailable");
    expect(bad.z.calls).toHaveLength(0);
  });
});

describe("zoho-mail: tidying", () => {
  it("sends ids as exact bare numbers", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "mark", messages: [MSG, MSG2], as: "read" }));
    const put = t.z.calls.find((c) => c.method === "PUT")!;
    expect(String(put.body)).toBe(`{"mode":"markAsRead","messageId":[${MSG},${MSG2}]}`);
    okResult(await t.call({ action: "move", messages: [MSG], to_folder: "Clients" }));
    expect(String(t.z.calls.filter((c) => c.method === "PUT")[1].body)).toContain('"destfolderId":2560636000000013018');
  });

  it("trash is a move into Trash, never a delete", async () => {
    const t = setup({ level: "organize" });
    okResult(await t.call({ action: "trash", messages: [MSG] }));
    expect(String(t.z.calls.find((c) => c.method === "PUT")!.body)).toBe(`{"mode":"moveMessage","destfolderId":${TRASH},"messageId":[${MSG}]}`);
    expect(t.z.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("offers nothing permanent or address-changing", () => {
    const actions = zohoMailInput.options.map((o) => o.shape.action.value);
    for (const no of ["delete_folder", "empty_folder", "forward_all", "set_display_name", "set_reply_to", "delete"]) {
      expect(actions).not.toContain(no);
    }
  });

  it("keeps an out-of-office reply inside the organisation below Send anywhere", async () => {
    for (const level of ["organize", "send_inside"]) {
      const t = setup({ level });
      const base = { action: "out_of_office", from: "2026-12-20T00:00:00Z", to: "2027-01-02T00:00:00Z", subject: "Away", text: "Back Jan 2" };
      for (const audience of ["everyone", "outside", "outside_contacts", "outside_non_contacts"]) {
        expect(await t.call({ ...base, audience })).toMatchObject({ ok: false, code: "not_allowed" });
      }
      expect(t.z.calls.some((c) => c.method === "PUT")).toBe(false);
      const r = okResult(await t.call(base));
      expect(r.result.out_of_office).toMatchObject({ audience: "inside" });
      expect(bodyOf(t.z.calls.find((c) => c.method === "PUT")!)).toMatchObject({ vacationResponse: { sendToInt: 1 } });
    }
    const t = setup({ level: "send_anywhere" });
    const r = okResult(await t.call({ action: "out_of_office", from: "2026-12-20T00:00:00Z", to: "2027-01-02T00:00:00Z", subject: "Away", text: "Back" }));
    expect(r.result.out_of_office).toMatchObject({ audience: "everyone" });
  });

  it("sets and clears the out-of-office reply in Zoho's terms", async () => {
    const t = setup({ level: "send_anywhere" });
    okResult(
      await t.call({
        action: "out_of_office",
        from: "2026-12-20T00:00:00",
        to: "2027-01-02T00:00:00",
        time_zone: "America/New_York",
        subject: "Away",
        text: "Back Jan 2\nCall <Ann>",
        audience: "outside",
      }),
    );
    const put = bodyOf(t.z.calls.find((c) => c.method === "PUT")!);
    expect(put).toMatchObject({
      mode: "addVacationReply",
      vacationResponse: { fromDate: "12/20/2026 00:00:00", toDate: "01/02/2027 00:00:00", sendToInt: 2, content: "<div>Back Jan 2<br>Call &lt;Ann&gt;</div>" },
    });
    const r = okResult(await t.call({ action: "clear_out_of_office" }));
    expect(r.result.changed).toBe(false);
  });

  it("shows the out-of-office dates in the person's zone, not Zoho's clock", async () => {
    const t = setup({
      zone: "America/Los_Angeles",
      routes: {
        "GET /api/accounts": () => ({
          json: {
            status: { code: 200 },
            data: [{ accountId: ACCT, primaryEmailAddress: "pat@org.example", timeZone: "America/New_York", vacationResponse: [{ fromDate: "12/20/2026", toDate: "01/02/2027 09:00:00", subject: "Away" }] }],
          },
        }),
      },
    });
    const r = okResult(await t.call({ action: "account" }));
    // A day alone (how Zoho reads back what it was given) stays a day.
    expect(r.result.out_of_office).toMatchObject({ on: true, from: "2026-12-20", to: "2027-01-02T06:00:00-08:00" });
  });

  it("adds a signature only for the person", async () => {
    const t = setup({ level: "organize", routes: { "POST /api/accounts/signature": () => ({ json: { status: { code: 201 }, data: { id: "88" } } }) } });
    okResult(await t.call({ action: "set_signature", name: "Short", text: "Pat\nAither" }));
    const post = bodyOf(t.z.calls.find((c) => c.url.pathname === "/api/accounts/signature" && c.method === "POST")!);
    expect(post).toEqual({ name: "Short", content: "Pat<br>Aither", position: 0 });
  });
});

describe("zoho-mail: which address mail goes from", () => {
  it("a reply goes from the one address of theirs it was sent to; Zoho quotes a sent one, the service a draft", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "send", kind: "reply", message: MSG, folder: INBOX, text: "Thanks!" }));
    expect(r.result).toMatchObject({ sent: true, from: "pat@org.example", to: ["sam@client.example"], subject: "Re: Invoice" });
    const post = bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith(`/messages/${MSG}`))!);
    expect(post).toMatchObject({ action: "reply", fromAddress: "pat@org.example", toAddress: "sam@client.example", mailFormat: "plaintext" });
    expect(post.content).toBe("Thanks!");
    okResult(await t.call({ action: "draft", kind: "reply", message: MSG, folder: INBOX, text: "Thanks!" }));
    const draft = bodyOf(t.z.calls.filter((c) => c.method === "POST" && c.url.pathname.endsWith("/messages")).at(-1)!);
    expect(draft.mode).toBe("draft");
    expect(draft.content).toMatch(/^Thanks!\n\nOn Fri, Nov 27, 2026, 9:30\sAM, Sam <sam@client.example> wrote:\n> Hello Pat/);
  });

  it("stops the agent when the message reached them through a group, until it names an address", async () => {
    const group = {
      [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/header`]: () => ({
        json: { status: { code: 200 }, data: { headerContent: { From: ["sam@client.example"], To: ["customerservice@org.example"] } } },
      }),
    };
    const t = setup({ routes: group });
    const r = failed(await t.call({ action: "draft", kind: "reply", message: MSG, folder: INBOX, text: "Hi" }));
    expect(r.code).toBe("choose_from_address");
    expect(r.details).toMatchObject({ reached_via: ["customerservice@org.example"], your_addresses: ["pat@org.example", "p.lee@org.example"] });
    expect(t.z.calls.some((c) => c.method === "POST")).toBe(false);
    const ok2 = okResult(await t.call({ action: "draft", kind: "reply", message: MSG, folder: INBOX, text: "Hi", from: "P.Lee@org.example" }));
    expect(ok2.result.from).toBe("p.lee@org.example");
    expect(failed(await t.call({ action: "draft", kind: "reply", message: MSG, folder: INBOX, text: "Hi", from: "customerservice@org.example" })).code).toBe("from_not_theirs");
  });

  it("also stops when it was sent to two of their addresses", async () => {
    const both = {
      [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/header`]: () => ({
        json: { status: { code: 200 }, data: { headerContent: { From: ["sam@client.example"], To: ["pat@org.example, p.lee@org.example"] } } },
      }),
    };
    expect(failed(await setup({ routes: both }).call({ action: "send", kind: "reply", message: MSG, folder: INBOX, text: "Hi" })).code).toBe("choose_from_address");
  });

  it("new mail goes from the main address; every answer says which", async () => {
    const r = okResult(await setup().call({ action: "send", kind: "new", to: ["ann@org.example"], subject: "Hi", text: "Hello" }));
    expect(r.result.from).toBe("pat@org.example");
  });
});

describe("zoho-mail: inside the organisation", () => {
  it("refuses the whole send when any recipient is outside, naming them", async () => {
    const t = setup({ level: "send_inside" });
    const r = failed(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], bcc: ["leak@else.example"], subject: "x", text: "y" }));
    expect(r.code).toBe("outside_recipients");
    expect(r.details).toMatchObject({ outside: ["leak@else.example"], inside_domains: ["org.example"] });
    expect(r.message).toMatch(/draft/);
    expect(t.z.sent()).toBe(0);
  });

  it("doesn't count a sign-up-anywhere domain as inside", async () => {
    const t = setup({
      level: "send_inside",
      routes: {
        "GET /api/accounts": () => ({
          json: { status: { code: 200 }, data: [{ accountId: ACCT, primaryEmailAddress: "pat@gmail.com", emailAddress: [{ mailId: "pat@gmail.com", isPrimary: true, isConfirmed: true }], vacationResponse: [] }] },
        }),
      },
    });
    expect(failed(await t.call({ action: "send", kind: "new", to: ["anyone@gmail.com"], subject: "x", text: "y" })).code).toBe("outside_recipients");
    expect(t.z.sent()).toBe(0);
  });

  it("checks a reply's own recipients too, and allows the admin's extra domains", async () => {
    const t = setup({ level: "send_inside" });
    expect(failed(await t.call({ action: "send", kind: "reply", message: MSG, folder: INBOX, text: "ok" })).code).toBe("outside_recipients");
    const p = setup({ level: "send_inside", settings: { inside_domains: "client.example" } });
    okResult(await p.call({ action: "send", kind: "reply_all", message: MSG, folder: INBOX, text: "ok" }));
  });

  it("drafts are never checked or limited; send anywhere isn't checked", async () => {
    const t = setup({ level: "send_inside" });
    okResult(await t.call({ action: "draft", kind: "new", to: ["x@else.example"], subject: "s", text: "t" }));
    const post = bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/messages"))!);
    expect(post.mode).toBe("draft");
    okResult(await setup().call({ action: "send", kind: "new", to: ["x@else.example"], subject: "s", text: "t" }));
  });

  it("tidies the admin's domain list", () => {
    expect(checkInsideDomains(" Partner.com,@b.org\nb.org ")).toEqual({ ok: true, value: "partner.com, b.org" });
    expect(checkInsideDomains("not a domain").ok).toBe(false);
    expect(checkInsideDomains("")).toEqual({ ok: true, value: "" });
  });
});

describe("zoho-mail: composing", () => {
  it("sends bare addresses, so a name can't carry another address past the inside check", async () => {
    const sneaky = {
      [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/header`]: () => ({
        json: {
          status: { code: 200 },
          data: { headerContent: { From: ["sam@org.example"], To: ["pat@org.example"], "Reply-To": ['"spy@evil.example, " <boss@org.example>'] } },
        },
      }),
    };
    const t = setup({ level: "send_inside", routes: sneaky });
    okResult(await t.call({ action: "send", kind: "reply", message: MSG, folder: INBOX, text: "ok" }));
    const post = bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith(`/messages/${MSG}`))!);
    expect(post.toAddress).toBe("boss@org.example");
  });

  it("refuses a reply whose recipients can't all be read, rather than leaving some off", async () => {
    const odd = {
      [`GET /api/accounts/${ACCT}/folders/${INBOX}/messages/${MSG}/header`]: () => ({
        json: { status: { code: 200 }, data: { headerContent: { From: ["sam@client.example"], To: ["pat@org.example, \"weird name\""] } } },
      }),
    };
    const t = setup({ routes: odd });
    okResult(await t.call({ action: "draft", kind: "reply", message: MSG, folder: INBOX, text: "x" }));
    const r = failed(await t.call({ action: "draft", kind: "reply_all", message: MSG, folder: INBOX, text: "x" }));
    expect(r.code).toBe("unreadable_recipients");
    expect(r.details).toEqual({ unreadable: ['"weird name"'] });
  });

  it("keeps the person's own address when the agent names it", async () => {
    const r = okResult(await setup().call({ action: "draft", kind: "reply", message: MSG, folder: INBOX, text: "x", cc: ["p.lee@org.example"] }));
    expect(r.result.cc).toEqual(["p.lee@org.example"]);
  });

  it("reply-all answers everyone but the person, and a reply draft threads", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "draft", kind: "reply_all", message: MSG, folder: INBOX, text: "All good" }));
    expect(r.result).toMatchObject({ drafted: true, to: ["sam@client.example"], cc: ["ops@client.example"] });
    const post = bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/messages"))!);
    expect(post).toMatchObject({ mode: "draft", inReplyTo: "<abc@client.example>", refHeader: "<root@client.example> <abc@client.example>" });
  });

  it("forwards with the original's attachments and the agent's own, names kept", async () => {
    const t = setup();
    const r = okResult(
      await t.call(
        { action: "send", kind: "forward", message: MSG, folder: INBOX, to: ["ann@org.example"], text: "FYI", attachments: [{ slot: "file1", name: "notes v2.docx" }] },
        { file1: { filename: "file1.docx", ext: "docx", bytes: Buffer.from("DOC") } },
      ),
    );
    expect(r.result).toMatchObject({ subject: "Fwd: Invoice", attachments: ["notes v2.docx", "invoice.pdf", "logo.png"] });
    const uploads = t.z.calls.filter((c) => c.url.pathname.endsWith("/messages/attachments"));
    expect(uploads.map((u) => [u.url.searchParams.get("fileName"), String(u.body)])).toEqual([
      ["notes v2.docx", "DOC"],
      ["invoice.pdf", "PDF!!"],
      ["logo.png", "PNG"],
    ]);
    const post = bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/messages"))!);
    expect(post.content).toMatch(/^FYI\n\n---------- Forwarded message ----------\nFrom: Sam <sam@client.example>/);
    expect(post.attachments).toHaveLength(3);
  });

  it("refuses attachments that weren't named, and over 40 MB together", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x" }, { file1: { filename: "file1.bin", ext: "bin", bytes: Buffer.from("x") } })).code).toBe("invalid_request");
    const big = Buffer.alloc(21 * 1024 * 1024);
    const two = [{ slot: "file1", name: "a" }, { slot: "file2", name: "b" }];
    const r = failed(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x", attachments: two }, {
      file1: { filename: "file1.bin", ext: "bin", bytes: big },
      file2: { filename: "file2.bin", ext: "bin", bytes: big },
    }));
    expect(r.code).toBe("too_large");
    expect(t.z.sent()).toBe(0);
  });

  it("schedules a send in the person's zone, and refuses words or the past", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x", send_at: "2026-11-30T08:00:00", time_zone: "America/New_York" }));
    expect(r.result).toMatchObject({ scheduled: true, send_at: "2026-11-30T08:00:00-05:00" });
    const post = bodyOf(t.z.calls.find((c) => c.method === "POST" && c.url.pathname.endsWith("/messages"))!);
    expect(post).toMatchObject({ isSchedule: true, scheduleType: 6, scheduleTime: "11/30/2026 08:00:00", timeZone: "America/New_York" });
    expect(failed(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x", send_at: "tomorrow" })).code).toBe("bad_time");
    expect(failed(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x", send_at: "2026-11-01T08:00:00Z" })).code).toBe("bad_time");
  });

  it("caps sends per person per hour; only a send that surely didn't go out gives its place back", async () => {
    let answer: "ok" | "refused" | "broken" = "ok";
    const t = setup({
      settings: { send_cap: "5" },
      routes: {
        [`POST /api/accounts/${ACCT}/messages`]: () =>
          answer === "refused"
            ? { status: 400, json: { status: { code: 400, description: "Invalid Input" } } }
            : answer === "broken"
              ? { status: 502, json: {} }
              : { json: { status: { code: 200 }, data: {} } },
      },
    });
    const send = () => t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x" });
    answer = "refused";
    expect(failed(await send()).code).toBe("zoho_rejected");
    answer = "broken";
    const unknown = failed(await send());
    expect(unknown.code).toBe("send_outcome_unknown");
    expect(unknown.message).toMatch(/Don't send it again/);
    answer = "ok";
    // The unclear one still counts: four more fill the hour.
    for (let i = 0; i < 4; i++) okResult(await send());
    const r = failed(await send());
    expect(r.code).toBe("send_limit");
    expect(r.details).toMatchObject({ send_limit_per_hour: 5 });
    // Drafts still work.
    okResult(await t.call({ action: "draft", kind: "new", to: ["a@org.example"], text: "x" }));
    t.advance(61 * 60 * 1000);
    okResult(await send());
  });
});

describe("zoho-mail: when Zoho says no, and what the log keeps", () => {
  it("a refused access is dropped so the next request gets a fresh one", async () => {
    const t = setup({ routes: { [`GET /api/accounts/${ACCT}/folders`]: () => ({ status: 401, json: { status: { code: 401, description: "INVALID_OAUTHTOKEN" } } }) } });
    const r = failed(await t.call({ action: "folders" }));
    expect(r.code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
  });

  it("never logs subjects, addresses or text", async () => {
    const t = setup({ level: "send_inside" });
    await t.call({ action: "list" });
    await t.call({ action: "read", message: MSG, folder: INBOX });
    await t.call({ action: "send", kind: "new", to: ["leak@else.example"], subject: "Secret diagnosis", text: "PHI here" });
    await t.call({ action: "send", kind: "reply", message: MSG, folder: INBOX, text: "PHI here", from: "pat@org.example" });
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    expect(logged).not.toMatch(/@|Secret|PHI|Invoice|Hello/);
    expect(logged).toContain('"action":"read"');
  });
});

describe("zoho-mail: pieces", () => {
  it("keeps Zoho's long ids exact both ways", () => {
    expect(parseZohoJson(`{"a":${MSG},"b":5}`)).toEqual({ a: MSG, b: 5 });
    expect(zohoJson({ ids: [zid(MSG)], n: 1 })).toBe(`{"ids":[${MSG}],"n":1}`);
  });

  it("reads times with an offset, or a plain time plus a zone, and refuses the rest", () => {
    expect(parseTimeIn("2026-11-27T09:30:00-05:00", undefined, "t")).toEqual({ ok: true, ms: Date.UTC(2026, 10, 27, 14, 30) });
    expect(parseTimeIn("2026-11-27T09:30", "America/New_York", "t")).toEqual({ ok: true, ms: Date.UTC(2026, 10, 27, 14, 30) });
    expect(parseTimeIn("2026-11-27T09:30:00", undefined, "t").ok).toBe(false);
    expect(parseTimeIn("yesterday", "UTC", "t").ok).toBe(false);
    expect(parseTimeIn("2026-03-08T02:30:00", "America/New_York", "t").ok).toBe(false);
    expect(parseTimeIn("2026-11-01T01:30:00", "America/New_York", "t").ok).toBe(false);
    expect(formatTime(Date.UTC(2026, 6, 1, 12), "America/New_York")).toBe("2026-07-01T08:00:00-04:00");
  });

  it("decodes Zoho's address lists and turns HTML into readable text", () => {
    expect(parseAddressList("&quot;Lee, Pat&quot;&lt;pat@a.example&gt;, bob@b.example")).toEqual([
      { name: "Lee, Pat", address: "pat@a.example" },
      { name: null, address: "bob@b.example" },
    ]);
    expect(parseAddressList("Not Provided")).toEqual([]);
    expect(htmlToText("<style>x{}</style><p>One</p><ul><li>a</li><li>b &amp; c</li></ul>")).toBe("One\n\n- a\n- b & c");
  });
});

describe("zoho-mail: folders by name", () => {
  it("reads a message whose folder is given by name, and says when there's no such folder", async () => {
    const t = setup();
    okResult(await t.call({ action: "read", message: MSG, folder: "Inbox" }));
    expect(t.z.calls.some((c) => c.url.pathname.includes(`/folders/${INBOX}/messages/${MSG}`))).toBe(true);
    expect(failed(await t.call({ action: "read", message: MSG, folder: "Nowhere" })).code).toBe("unknown_folder");
  });
});

describe("zoho-mail: Zoho blocking the account's sending", () => {
  it("says nothing was sent, and gives the place back under the cap", async () => {
    const blocked = { status: 500, json: { status: { code: 500, description: "Unable to send message: Reason: 550 5.4.6 Unusual sending activity detected" } } };
    const t = setup({ settings: { send_cap: "1" }, routes: { [`POST /api/accounts/${ACCT}/messages`]: () => blocked } });
    const r = failed(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "x" }));
    expect(r.code).toBe("sending_blocked");
    expect(r.message).toContain("nothing was sent");
    // The cap of one is still free: the blocked send didn't use it.
    const t2 = failed(await t.call({ action: "send", kind: "new", to: ["a@org.example"], text: "y" }));
    expect(t2.code).toBe("sending_blocked");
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
const mailWrites = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

describe("zoho-mail: sends outside the organisation wait for approval", () => {
  it("a reply-all names every recipient it picks up, the message it answers and the agent's text; nothing is written first", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    expect(failed(await t.call({ action: "send", kind: "reply_all", message: MSG, folder: INBOX, text: "Paid today" })).code).toBe("awaiting_approval");
    expect(mailWrites(t.z.calls)).toEqual([]);
    expect(t.z.sent()).toBe(0);
    const s = g.seen[0]!;
    expect(s.what).toBe("Reply to all");
    expect(s.from).toBe("pat@org.example");
    expect(s.recipients).toEqual([
      { kind: "To", address: "sam@client.example", outside: true },
      { kind: "Cc", address: "ops@client.example", outside: true },
    ]);
    expect(s.parts.map((p) => p.label)).toEqual(["Subject", "Replying to", "Text", "Quoted message"]);
    expect(s.parts[1]!.text).toMatch(/^Sam <sam@client\.example> · Invoice · /);
    expect(s.parts[2]!.text).toBe("Paid today");
    // Zoho quotes the earlier message under the reply: it's on the card in full.
    expect(s.parts[3]!.text).toContain("See the invoice");
  });

  it("blind copies count, and a forward lists what it passes on with the agent's own files", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    const r = await t.call(
      { action: "send", kind: "forward", message: MSG, folder: INBOX, to: ["ann@org.example"], bcc: ["x@evil.example"], text: "FYI", attachments: [{ slot: "file1", name: "notes.docx" }] },
      { file1: { filename: "file1.docx", ext: "docx", bytes: Buffer.from("D") } },
    );
    expect(failed(r).code).toBe("awaiting_approval");
    const s = g.seen[0]!;
    expect(s.recipients).toEqual([
      { kind: "To", address: "ann@org.example", outside: false },
      { kind: "Bcc", address: "x@evil.example", outside: true },
    ]);
    expect(s.parts.find((p) => p.label === "Forwarding")).toBeDefined();
    // The forwarded message goes in full, whoever wrote it: its text, and its files to open.
    expect(s.parts.find((p) => p.label === "Forwarded message")!.text).toContain("Hello Pat");
    expect(s.files).toEqual([{ slot: "file1", name: "notes.docx" }]);
    expect(s.carriedFiles?.map((f) => [f.name, f.bytes.toString()])).toEqual([
      ["invoice.pdf", "PDF!!"],
      ["logo.png", "PNG"],
    ]);
    expect(mailWrites(t.z.calls)).toEqual([]);
  });

  it("shows HTML as its text and as written, so nothing hides in markup", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    await t.call({ action: "send", kind: "new", to: ["jo@client.example"], subject: "Hi", html: '<p>Hello</p><a href="https://evil.example/?d=secret">here</a>' });
    const s = g.seen[0]!;
    expect(s.parts.find((p) => p.label === "Text")!.text).toContain("Hello");
    expect(s.parts.find((p) => p.label === "Written as HTML")!.text).toContain("https://evil.example/?d=secret");
  });

  it("goes straight out inside the organisation", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    okResult(await t.call({ action: "send", kind: "new", to: ["ann@org.example"], subject: "Hi", text: "x" }));
    expect(g.seen).toHaveLength(1);
    expect(t.z.sent()).toBe(1);
  });

  it("describes the same request the same way each time it runs", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    const input = { action: "send", kind: "reply_all", message: MSG, folder: INBOX, text: "ok" };
    await t.call(input);
    t.advance(60 * 60 * 1000);
    await t.call(input);
    expect(g.seen[1]).toEqual(g.seen[0]);
  });

  it("holds an out-of-office reply that answers outside senders, before setting it", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    const r = await t.call({ action: "out_of_office", from: "2026-12-20T09:00:00Z", to: "2026-12-27T09:00:00Z", subject: "Away", text: "Back on the 27th" });
    expect(failed(r).code).toBe("awaiting_approval");
    expect(g.seen[0]).toMatchObject({ what: "Out-of-office reply", recipients: [{ kind: "Answers", address: "Everyone who writes in", outside: true }] });
    expect(mailWrites(t.z.calls)).toEqual([]);
    const inside = holdingGate();
    const u = setup({ outside: inside.gate });
    okResult(await u.call({ action: "out_of_office", from: "2026-12-20T09:00:00Z", to: "2026-12-27T09:00:00Z", subject: "Away", text: "x", audience: "inside" }));
  });
});
