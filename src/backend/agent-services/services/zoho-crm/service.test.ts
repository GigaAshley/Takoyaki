/**
 * zoho-crm against a stand-in CRM: the three levels and what each asks Zoho
 * for, one record per change, deleting only into the recycle bin, email only
 * at the top level and under its hourly cap, the daily request cap, regions,
 * and that nothing from a record reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});

import { createZohoCrmService } from "./service.js";
import { zohoCrmInput, actionLevel } from "./input.js";
import { fail, type OutsideSendGate, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { RequestInitLike, ResponseLike } from "./crm-api.js";

const LEVEL_ORDER = ["read", "work", "work_email"];
const SECRET = "Diagnosis-7731";

interface Call {
  method: string;
  url: URL;
  body: string | FormData | undefined;
}
type Answer = { status?: number; json?: unknown; bytes?: Buffer; headers?: Record<string, string> };

const success = (id: string, extra: Record<string, unknown> = {}) => ({
  data: [{ code: "SUCCESS", details: { id, ...extra }, message: "done", status: "success" }],
});

function standIn(overrides: Record<string, (c: Call) => Answer> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, (c: Call) => Answer> = {
    "GET /crm/v8/users": (c) =>
      c.url.searchParams.get("type") === "CurrentUser"
        ? { json: { users: [{ id: "900", full_name: "Pat Lee", email: "pat@org.example", role: { name: "Sales" }, profile: { name: "Standard" } }] } }
        : {
            json: {
              users: [
                { id: "900", full_name: "Pat Lee", email: "pat@org.example", role: { name: "Sales" } },
                { id: "901", full_name: "Sam Roe", email: "sam@org.example", role: { name: "Sales" } },
              ],
              info: { more_records: false },
            },
          },
    "GET /crm/v8/settings/modules": () => ({
      json: {
        modules: [
          { api_name: "Leads", plural_label: "Leads", singular_label: "Lead", api_supported: true, creatable: true, editable: true, deletable: true, recycle_bin_on_delete: true },
          { api_name: "Contacts", plural_label: "Contacts", singular_label: "Contact", api_supported: true, creatable: true, editable: true, deletable: true, recycle_bin_on_delete: true },
          { api_name: "Forever", plural_label: "Forever", api_supported: true, deletable: true, recycle_bin_on_delete: false },
          { api_name: "Home", api_supported: false },
        ],
      },
    }),
    "GET /crm/v8/settings/fields": () => ({
      json: {
        fields: [
          { api_name: "Last_Name", field_label: "Last Name", data_type: "text", system_mandatory: true },
          { api_name: "Email", field_label: "Email", data_type: "email" },
          { api_name: "Lead_Status", field_label: "Lead Status", data_type: "picklist", pick_list_values: [{ actual_value: "New" }, { actual_value: "Contacted" }] },
          { api_name: "Account_Name", field_label: "Account", data_type: "lookup", lookup: { module: { api_name: "Accounts" } } },
        ],
      },
    }),
    "GET /crm/v8/Leads": () => ({ json: { data: [{ id: "1001", Last_Name: SECRET }], info: { more_records: true, next_page_token: "tok1", page: 1 } } }),
    "GET /crm/v8/Leads/1001": () => ({ json: { data: [{ id: "1001", Last_Name: SECRET, Email: "lee@client.example" }] } }),
    "GET /crm/v8/Leads/1002": () => ({ json: { data: [{ id: "1002", Last_Name: "NoMail" }] } }),
    "GET /crm/v8/Leads/search": () => ({ json: { data: [{ id: "1001" }], info: { more_records: false } } }),
    "POST /crm/v8/coql": () => ({ json: { data: [{ id: "1001" }], info: { more_records: false, count: 1 } } }),
    "GET /crm/v8/Leads/1001/Notes": () => ({ json: { data: [{ id: "7001", Note_Title: "Call", Note_Content: SECRET, Owner: { name: "Pat" } }] } }),
    "GET /crm/v8/Leads/1001/Attachments": () => ({ json: { data: [{ id: "8001", File_Name: "scan.pdf", Size: "1200" }] } }),
    "GET /crm/v8/Leads/1001/Attachments/8001": () => ({ bytes: Buffer.from("%PDF-1"), headers: { "content-disposition": 'attachment; filename="scan.pdf"' } }),
    "GET /crm/v8/Leads/deleted": () => ({ json: { data: [{ id: "1003", display_name: "Old lead", deleted_by: { name: "Pat" }, deleted_time: "2026-12-10T10:00:00-05:00" }] } }),
    "POST /crm/v8/Leads": () => ({ status: 201, json: success("1010") }),
    "PUT /crm/v8/Leads/1001": () => ({ json: success("1001") }),
    "POST /crm/v8/Leads/1001/actions/convert": () => ({
      json: { data: [{ code: "SUCCESS", details: { Contacts: { id: "2001", name: "Lee" }, Accounts: { id: "3001", name: "Acme" }, Deals: null }, status: "success" }] },
    }),
    "POST /crm/v8/Leads/1001/Notes": () => ({ status: 201, json: success("7002") }),
    "PUT /crm/v8/Notes/7001": () => ({ json: success("7001") }),
    "POST /crm/v8/Leads/1001/Attachments": () => ({ json: success("8002") }),
    "PUT /crm/v8/Leads/1001/Campaigns/4001": () => ({ json: success("4001") }),
    "DELETE /crm/v8/Leads/1001/Campaigns/4001": () => ({ json: success("4001") }),
    "DELETE /crm/v8/Leads/1001": () => ({ json: success("1001") }),
    "POST /crm/v8/settings/recycle_bin/1003/actions/restore": () => ({ json: { recycle_bin: [{ code: "SUCCESS", details: { id: "1003" }, status: "success" }] } }),
    "GET /crm/v8/settings/emails/actions/from_addresses": () => ({
      json: {
        from_addresses: [
          { user_name: "Pat Lee", email: "pat@org.example", type: "primary", id: "1" },
          { user_name: "Sales", email: "sales@org.example", type: "org_email", id: "2" },
        ],
      },
    }),
    "GET /crm/v8/settings/email_templates": () => ({ json: { email_templates: [{ id: "5001", name: "Welcome", subject: "Hi", module: { api_name: "Leads" } }] } }),
    "POST /crm/v8/files": () => ({ json: success("zfs123") }),
    "POST /crm/v8/Leads/1001/actions/send_mail": () => ({ json: success("x", { message_id: "m-1" }) }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const c: Call = { method: init.method, url: u, body: init.body };
    calls.push(c);
    const route = routes[`${init.method} ${u.pathname}`];
    const a = route ? route(c) : { status: 404, json: { code: "INVALID_URL_PATTERN", message: "no route", status: "error" } };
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

function setup(
  opts: { level?: string; region?: string; apiDomain?: string | null; settings?: Record<string, string>; outside?: OutsideSendGate; routes?: Parameters<typeof standIn>[0] } = {},
) {
  const z = standIn(opts.routes);
  const svc = createZohoCrmService({ fetch: z.fetch });
  const rejected = vi.fn();
  const level = opts.level ?? "work_email";
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = Date.UTC(2026, 11, 18, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext => ({
    requestId: "r",
    host: { id: "1", idNum: 1 },
    attachments,
    secrets: {},
    settings: { request_cap: "500", email_cap: "20", ...opts.settings },
    userSecrets: {},
    user: { id: "u1", username: "pat" },
    account: {
      level,
      allowedLevel: level,
      accessToken: "tok",
      region: opts.region ?? "us",
      accountsServer: "https://accounts.zoho.com",
      apiDomain: opts.apiDomain ?? null,
      address: "pat@org.example",
      require: (need: string) =>
        LEVEL_ORDER.indexOf(need) <= LEVEL_ORDER.indexOf(level) ? null : (fail("not_allowed", "above their level") as ServiceResult<never>),
      rejected,
    },
    log,
    now: () => now,
    ...(opts.outside ? { outside: opts.outside } : {}),
  }) as ServiceContext;
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(zohoCrmInput.parse(input), ctx(attachments));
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
const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET" && !c.url.pathname.endsWith("/coql"));
const bodyOf = (c: { body: unknown }) => JSON.parse(String(c.body));
const sent = (n = 1, bytes = Buffer.from("%PDF-1")) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`file${i + 1}`, { filename: `file${i + 1}.pdf`, ext: "pdf", bytes }]));
const slots = (...names: string[]) => names.map((name, i) => ({ slot: `file${i + 1}`, name }));

describe("zoho-crm: levels and what Zoho is asked for", () => {
  const svc = createZohoCrmService({ fetch: standIn().fetch });
  const [read, work, email] = svc.account!.levels;

  it("has three levels, each with everything the one before has", () => {
    expect(svc.account!.levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(work.scopes).toEqual(expect.arrayContaining(read.scopes));
    expect(email.scopes).toEqual(expect.arrayContaining(work.scopes));
  });

  it("Read asks for nothing that changes anything", () => {
    expect(read.scopes.filter((s) => /CREATE|UPDATE|DELETE|WRITE|ALL/.test(s))).toEqual([]);
  });

  it("never asks to delete notes or attachments, empty the bin, act in bulk or change CRM's setup", () => {
    for (const s of email.scopes) {
      expect(s).not.toMatch(/\.ALL$|WRITE|notes\.DELETE|attachments\.DELETE|recycle_bin\.DELETE|bulk|mass|settings\.(?!modules\.READ|fields\.READ|related_lists\.READ|emails\.READ|recycle_bin\.UPDATE)/i);
    }
  });

  it("only the top level may send email", () => {
    for (const s of [...read.scopes, ...work.scopes]) expect(s).not.toMatch(/send_mail|templates\.email|settings\.emails/);
    expect(email.scopes).toContain("ZohoCRM.send_mail.all.CREATE");
  });

  it("offers nothing that merges, purges, acts in bulk or removes notes and attachments", () => {
    const actions = zohoCrmInput.options.map((o) => o.shape.action.value);
    for (const no of ["merge", "mass_delete", "mass_update", "change_owner_mass", "empty_recycle_bin", "purge", "bulk_read", "export", "delete_note", "delete_attachment", "upsert"]) {
      expect(actions).not.toContain(no);
    }
  });

  it("every change names one record: no lists of records, no record id or $ fields to set", () => {
    expect(() => zohoCrmInput.parse({ action: "update_record", module: "Leads", id: "1", fields: [{ Last_Name: "a" }, { Last_Name: "b" }] })).toThrow();
    expect(() => zohoCrmInput.parse({ action: "update_record", module: "Leads", id: "1", fields: { id: "2" } })).toThrow();
    expect(() => zohoCrmInput.parse({ action: "create_record", module: "Leads", fields: { $approval: { delegate: true } } })).toThrow();
    expect(() => zohoCrmInput.parse({ action: "delete_record", module: "Leads", id: "1,2" })).toThrow();
  });

  it("lookups are Read, email is Work and email, everything else Work; refused before Zoho is asked", async () => {
    const reads = ["me", "modules", "fields", "related_lists", "users", "records", "record", "search", "query", "related", "notes", "attachments", "download", "deleted"];
    const mails = ["from_addresses", "email_templates", "send_email"];
    for (const o of zohoCrmInput.options) {
      const a = o.shape.action.value;
      expect(actionLevel(a)).toBe(reads.includes(a) ? "read" : mails.includes(a) ? "work_email" : "work");
    }
    const r = setup({ level: "read" });
    expect(failed(await r.call({ action: "update_record", module: "Leads", id: "1001", fields: { Last_Name: "x" } })).code).toBe("not_allowed");
    const w = setup({ level: "work" });
    expect(failed(await w.call({ action: "send_email", module: "Leads", id: "1001", subject: "Hi", content: "Hello" })).code).toBe("not_allowed");
    expect([...r.z.calls, ...w.z.calls]).toEqual([]);
  });

  it("reading changes nothing", async () => {
    const t = setup({ level: "read" });
    okResult(await t.call({ action: "modules" }));
    okResult(await t.call({ action: "records", module: "Leads" }));
    okResult(await t.call({ action: "record", module: "Leads", id: "1001" }));
    okResult(await t.call({ action: "search", module: "Leads", word: "Acme" }));
    okResult(await t.call({ action: "query", query: "select Last_Name from Leads where Lead_Status = 'New'" }));
    okResult(await t.call({ action: "notes", module: "Leads", id: "1001" }));
    okResult(await t.call({ action: "deleted", module: "Leads" }));
    expect(writes(t.z.calls)).toEqual([]);
  });
});

describe("zoho-crm: reading", () => {
  it("lists the modules the API reaches, with whether each deletes into the bin", async () => {
    const r = okResult(await setup().call({ action: "modules" }));
    expect(r.result.modules.map((m: { module: string }) => m.module)).toEqual(["Leads", "Contacts", "Forever"]);
    expect(r.result.modules[2]).toMatchObject({ module: "Forever", deletes_to_recycle_bin: false });
  });

  it("describes a module's fields: types, required, choices, lookups", async () => {
    const r = okResult(await setup().call({ action: "fields", module: "Leads" }));
    expect(r.result.fields).toEqual([
      { field: "Last_Name", label: "Last Name", type: "text", required: true },
      { field: "Email", label: "Email", type: "email" },
      { field: "Lead_Status", label: "Lead Status", type: "picklist", choices: ["New", "Contacted"] },
      { field: "Account_Name", label: "Account", type: "lookup", lookup: "Accounts" },
    ]);
  });

  it("lists records with the module's own fields when none are named, and pages on", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "records", module: "Leads", next_page_token: "tok1" }));
    const list = t.z.calls.at(-1)!.url;
    expect(list.searchParams.get("fields")).toBe("Last_Name,Email,Lead_Status,Account_Name");
    expect(list.searchParams.get("page_token")).toBe("tok1");
    expect(list.searchParams.get("per_page")).toBe("200");
    expect(r.result).toMatchObject({ more: true, next_page_token: "tok1" });
  });

  it("searches by exactly one of criteria, word, email or phone", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "search", module: "Leads", word: "Acme", email: "a@b.example" })).code).toBe("invalid_request");
    okResult(await t.call({ action: "search", module: "Leads", criteria: "(Last_Name:equals:Smith)" }));
    expect(t.z.calls.at(-1)!.url.searchParams.get("criteria")).toBe("(Last_Name:equals:Smith)");
  });

  it("queries 200 at a time, and keeps LIMIT and anything but one select out", async () => {
    const t = setup();
    okResult(await t.call({ action: "query", query: "select Deal_Name from Deals where Stage = 'Limit reached';", page: 3 }));
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ select_query: "select Deal_Name from Deals where Stage = 'Limit reached' LIMIT 400, 200" });
    expect(failed(await t.call({ action: "query", query: "select Deal_Name from Deals limit 5000" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "query", query: "delete from Deals where id = 1" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "query", query: "select id from Deals; select id from Leads" })).code).toBe("invalid_request");
  });

  it("downloads an attachment with its own extension", async () => {
    const r = okResult(await setup().call({ action: "download", module: "Leads", id: "1001", attachment: "8001" }));
    expect(r.files?.[0]).toMatchObject({ ext: "pdf" });
    expect(r.result.file).toBe(0);
  });

  it("finds a colleague past the first 200, and fills in a related list's own fields", async () => {
    const page = (n: number) => ({
      users: Array.from({ length: 200 }, (_, i) => ({ id: String(n * 1000 + i), full_name: n === 2 && i === 7 ? "Zed Far" : `P${n}-${i}`, email: `p${n}${i}@org.example` })),
      info: { more_records: n < 3, page: n },
    });
    const t = setup({
      routes: {
        "GET /crm/v8/users": (c) => ({ json: page(Number(c.url.searchParams.get("page"))) }),
        "GET /crm/v8/settings/related_lists": () => ({ json: { related_lists: [{ api_name: "Deals", display_label: "Deals", module: { api_name: "Deals" } }] } }),
        "GET /crm/v8/Leads/1001/Deals": () => ({ json: { data: [{ id: "6001" }] } }),
      },
    });
    const r = okResult(await t.call({ action: "users", search: "zed" }));
    expect(r.result.users).toEqual([{ id: "2007", name: "Zed Far", email: "p27@org.example", role: null }]);
    expect(r.result.page).toBe(2);
    okResult(await t.call({ action: "related", module: "Leads", id: "1001", related: "Deals" }));
    expect(t.z.calls.at(-1)!.url.searchParams.get("fields")).toBe("Last_Name,Email,Lead_Status,Account_Name");
  });

  it("says who the person is, their level and what's left today", async () => {
    const t = setup({ level: "work" });
    const r = okResult(await t.call({ action: "me" }));
    expect(r.result).toMatchObject({ id: "900", name: "Pat Lee", level: "work", requests_per_day: 500, requests_left_today: 499 });
    expect(r.result.emails_per_hour).toBeUndefined();
  });
});

describe("zoho-crm: changing, one record at a time", () => {
  it("creates and updates one record, including handing it to a colleague", async () => {
    const t = setup({ level: "work" });
    expect(okResult(await t.call({ action: "create_record", module: "Leads", fields: { Last_Name: "Lee", Company: "Acme" } })).result).toEqual({
      created: true,
      module: "Leads",
      id: "1010",
    });
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ data: [{ Last_Name: "Lee", Company: "Acme" }] });
    okResult(await t.call({ action: "update_record", module: "Leads", id: "1001", fields: { Owner: { id: "901" } } }));
    expect(t.z.calls.at(-1)!.method).toBe("PUT");
    expect(t.z.calls.at(-1)!.url.pathname).toBe("/crm/v8/Leads/1001");
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ data: [{ Owner: { id: "901" } }] });
  });

  it("converts a lead as asked", async () => {
    const t = setup({ level: "work" });
    const r = okResult(
      await t.call({ action: "convert_lead", lead: "1001", account: "3001", owner: "901", deal: { Deal_Name: "Acme renewal", Closing_Date: "2027-01-31", Stage: "Qualification", Agency: { id: "3002" } }, notify_new_owner: true }),
    );
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({
      data: [{ notify_new_entity_owner: true, Accounts: { id: "3001" }, assign_to: { id: "901" }, Deals: { Deal_Name: "Acme renewal", Closing_Date: "2027-01-31", Stage: "Qualification", Agency: { id: "3002" } } }],
    });
    expect(r.result).toEqual({ converted: true, lead: "1001", contact: { id: "2001", name: "Lee" }, account: { id: "3001", name: "Acme" }, deal: null });
  });

  it("never lets a deal's fields set an id or reach past a field name", () => {
    const deal = { Deal_Name: "D", Closing_Date: "2027-01-31", Stage: "S" };
    expect(() => zohoCrmInput.parse({ action: "convert_lead", lead: "1001", deal: { ...deal, Agency: { id: "3" } } })).not.toThrow();
    expect(() => zohoCrmInput.parse({ action: "convert_lead", lead: "1001", deal: { ...deal, id: "9" } })).toThrow();
    expect(() => zohoCrmInput.parse({ action: "convert_lead", lead: "1001", deal: { ...deal, $approval: { delegate: true } } })).toThrow();
  });

  it("adds and changes notes; adds files and links", async () => {
    const t = setup({ level: "work" });
    expect(okResult(await t.call({ action: "add_note", module: "Leads", id: "1001", title: "Call", content: "Spoke today" })).result.note).toBe("7002");
    expect(bodyOf(t.z.calls.at(-1)!).data[0]).toMatchObject({ Parent_Id: { module: { api_name: "Leads" }, id: "1001" }, Note_Content: "Spoke today" });
    okResult(await t.call({ action: "update_note", note: "7001", content: "Spoke twice" }));
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ data: [{ Note_Content: "Spoke twice" }] });

    okResult(await t.call({ action: "add_attachment", module: "Leads", id: "1001", files: slots("quote.pdf") }, sent()));
    const form = t.z.calls.at(-1)!.body as FormData;
    expect((form.get("file") as File).name).toBe("quote.pdf");
    okResult(await t.call({ action: "add_attachment", module: "Leads", id: "1001", link: "https://example.org/doc", title: "Doc" }));
    expect((t.z.calls.at(-1)!.body as FormData).get("attachmentUrl")).toBe("https://example.org/doc");
    expect(failed(await t.call({ action: "add_attachment", module: "Leads", id: "1001" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "add_attachment", module: "Leads", id: "1001", files: slots("a.pdf", "b.pdf") }, sent(2))).code).toBe("invalid_request");
  });

  it("links and unlinks related records", async () => {
    const t = setup({ level: "work" });
    okResult(await t.call({ action: "link", module: "Leads", id: "1001", related: "Campaigns", related_id: "4001", fields: { Member_Status: "Sent" } }));
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({ data: [{ id: "4001", Member_Status: "Sent" }] });
    okResult(await t.call({ action: "unlink", module: "Leads", id: "1001", related: "Campaigns", related_id: "4001" }));
    expect(t.z.calls.at(-1)!.method).toBe("DELETE");
  });

  it("deletes one record only into the recycle bin, and restores it", async () => {
    const t = setup({ level: "work" });
    expect(okResult(await t.call({ action: "delete_record", module: "Leads", id: "1001" })).result).toMatchObject({ deleted: true });
    const del = t.z.calls.at(-1)!;
    expect(del.method).toBe("DELETE");
    expect(del.url.pathname).toBe("/crm/v8/Leads/1001");
    expect(del.url.search).toBe("");
    okResult(await t.call({ action: "restore", id: "1003" }));
    expect(t.z.calls.at(-1)!.url.pathname).toBe("/crm/v8/settings/recycle_bin/1003/actions/restore");
  });

  it("never deletes an account that still has contacts or deals, which would go with it", async () => {
    const t = setup({
      level: "work",
      routes: {
        "GET /crm/v8/settings/modules": () => ({ json: { modules: [{ api_name: "Accounts", api_supported: true, recycle_bin_on_delete: true }] } }),
        "GET /crm/v8/Accounts/3001/Contacts": () => ({ json: { data: [{ id: "2001" }] } }),
        "GET /crm/v8/Accounts/3002/Contacts": () => ({ status: 204 }),
        "GET /crm/v8/Accounts/3002/Deals": () => ({ status: 204 }),
        "DELETE /crm/v8/Accounts/3002": () => ({ json: success("3002") }),
      },
    });
    expect(failed(await t.call({ action: "delete_record", module: "Accounts", id: "3001" })).code).toBe("not_allowed");
    expect(writes(t.z.calls)).toEqual([]);
    okResult(await t.call({ action: "delete_record", module: "Accounts", id: "3002" }));
    expect(writes(t.z.calls).map((c) => c.url.pathname)).toEqual(["/crm/v8/Accounts/3002"]);
  });

  it("never unlinks notes or attachments (that would delete them)", async () => {
    const t = setup({ level: "work" });
    expect(failed(await t.call({ action: "unlink", module: "Leads", id: "1001", related: "Notes", related_id: "7001" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "unlink", module: "Leads", id: "1001", related: "attachments", related_id: "8001" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "link", module: "Leads", id: "1001", related: "Notes", related_id: "7001" })).code).toBe("invalid_request");
    expect(t.z.calls).toEqual([]);
  });

  it("says when CRM only scheduled a restore", async () => {
    const t = setup({
      level: "work",
      routes: { "POST /crm/v8/settings/recycle_bin/1003/actions/restore": () => ({ status: 202, json: { recycle_bin: [{ code: "SCHEDULED", status: "success" }] } }) },
    });
    expect(okResult(await t.call({ action: "restore", id: "1003" })).result).toEqual({ restored: false, scheduled: true, id: "1003" });
  });

  it("refuses files that were named but never came, sending nothing", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "a", content: "b", files: slots("a.pdf", "b.pdf") }, sent(1))).code).toBe("invalid_request");
    expect(t.z.calls).toEqual([]);
  });

  it("refuses to delete in a module that would delete for good, sending nothing", async () => {
    const t = setup({ level: "work" });
    expect(failed(await t.call({ action: "delete_record", module: "Forever", id: "5" })).code).toBe("not_allowed");
    expect(failed(await t.call({ action: "delete_record", module: "Nowhere", id: "5" })).code).toBe("not_found");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("passes on CRM's refusal of one field, naming the field but never the value", async () => {
    const t = setup({
      level: "work",
      routes: {
        "PUT /crm/v8/Leads/1001": () => ({
          status: 207,
          json: { data: [{ code: "INVALID_DATA", details: { api_name: "Email", expected_data_type: "email" }, message: "invalid data", status: "error" }] },
        }),
      },
    });
    const f = failed(await t.call({ action: "update_record", module: "Leads", id: "1001", fields: { Email: SECRET } }));
    expect(f.code).toBe("zoho_rejected");
    expect(f.details?.zoho_says).toContain("Email email");
    expect(f.details?.zoho_says).not.toContain(SECRET);
  });
});

describe("zoho-crm: email from a record", () => {
  it("sends from the person's primary address to the record's own address", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "Hello", content: "Thanks for calling" }));
    expect(r.result).toEqual({ sent: true, from: "pat@org.example", to: ["lee@client.example"], message_id: "m-1" });
    expect(bodyOf(t.z.calls.at(-1)!)).toEqual({
      data: [
        {
          from: { user_name: "Pat Lee", email: "pat@org.example" },
          to: [{ email: "lee@client.example" }],
          org_email: false,
          subject: "Hello",
          content: "Thanks for calling",
          mail_format: "text",
        },
      ],
    });
  });

  it("sends a template to several people, with up to five files in one upload", async () => {
    const t = setup({
      routes: {
        "POST /crm/v8/files": () => ({
          json: { data: ["z1", "z2", "z3"].map((id) => ({ code: "SUCCESS", details: { id }, status: "success" })) },
        }),
      },
    });
    okResult(
      await t.call(
        { action: "send_email", module: "Leads", id: "1001", template: "5001", to: ["ann@client.example", "bo@client.example"], cc: ["sam@org.example"], files: slots("a.pdf", "b.pdf", "c.pdf") },
        sent(3),
      ),
    );
    const uploads = t.z.calls.filter((c) => c.url.pathname === "/crm/v8/files");
    expect(uploads).toHaveLength(1);
    expect(((uploads[0].body as FormData).getAll("file") as File[]).map((f) => f.name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
    expect(bodyOf(t.z.calls.at(-1)!).data[0]).toMatchObject({
      from: { email: "pat@org.example" },
      to: [{ email: "ann@client.example" }, { email: "bo@client.example" }],
      cc: [{ email: "sam@org.example" }],
      org_email: false,
      template: { id: "5001" },
      attachments: [{ id: "z1" }, { id: "z2" }, { id: "z3" }],
    });
    expect(() => zohoCrmInput.parse({ action: "send_email", module: "Leads", id: "1", template: "1", files: slots("1", "2", "3", "4", "5", "6") })).toThrow();
  });

  it("sends only from the person's own addresses, never the organisation's shared one", async () => {
    const t = setup();
    expect(okResult(await t.call({ action: "from_addresses" })).result.from_addresses).toEqual([{ name: "Pat Lee", email: "pat@org.example", type: "primary" }]);
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1001", from: "sales@org.example", subject: "a", content: "b" })).code).toBe("invalid_request");
    expect(t.z.calls.filter((c) => c.url.pathname.endsWith("send_mail"))).toEqual([]);
  });

  it("refuses more than 10 MB of attachments on one email, sending nothing", async () => {
    const t = setup();
    const big = Buffer.alloc(6 * 1024 * 1024);
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "a", content: "b", files: slots("a.bin", "b.bin") }, sent(2, big))).code).toBe("too_large");
    expect(t.z.calls).toEqual([]);
  });

  it("refuses an address that isn't the person's, a record with no address, and an empty email", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1001", from: "boss@org.example", subject: "a", content: "b" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1002", subject: "a", content: "b" })).code).toBe("no_address");
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "a" })).code).toBe("invalid_request");
    expect(t.z.calls.filter((c) => c.url.pathname.endsWith("send_mail"))).toEqual([]);
  });

  it("stops at the hourly cap, and gives back places for emails CRM refused", async () => {
    const t = setup({
      settings: { email_cap: "5" },
      routes: {
        "POST /crm/v8/Leads/1002/actions/send_mail": () => ({ status: 400, json: { data: [{ code: "INVALID_DATA", status: "error", message: "bad" }] } }),
      },
    });
    for (let i = 0; i < 3; i++) failed(await t.call({ action: "send_email", module: "Leads", id: "1002", to: ["x@client.example"], subject: "a", content: "b" }));
    for (let i = 0; i < 5; i++) okResult(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "a", content: "b" }));
    const f = failed(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "a", content: "b" }));
    expect(f.code).toBe("send_limit");
    expect(f.details).toMatchObject({ emails_per_hour: 5 });
    t.advance(61 * 60 * 1000);
    okResult(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "a", content: "b" }));
  });
});

describe("zoho-crm: the daily request cap", () => {
  it("stops a person's agents at the cap until a day has passed", async () => {
    const t = setup({ level: "read", settings: { request_cap: "200" } });
    for (let i = 0; i < 200; i++) okResult(await t.call({ action: "record", module: "Leads", id: "1001" }));
    const f = failed(await t.call({ action: "record", module: "Leads", id: "1001" }));
    expect(f.code).toBe("daily_limit");
    expect(f.details).toMatchObject({ requests_per_day: 200 });
    expect(t.z.calls).toHaveLength(200);
    t.advance(24 * 60 * 60 * 1000 + 1);
    okResult(await t.call({ action: "record", module: "Leads", id: "1001" }));
  });
});

describe("zoho-crm: regions, refusals, and the log", () => {
  it("talks to the person's own region, or the API address their connection named", async () => {
    const eu = setup({ region: "eu" });
    okResult(await eu.call({ action: "modules" }));
    expect(eu.z.calls[0].url.origin).toBe("https://www.zohoapis.eu");
    const named = setup({ region: "us", apiDomain: "https://www.zohoapis.com.au" });
    okResult(await named.call({ action: "modules" }));
    expect(named.z.calls[0].url.origin).toBe("https://www.zohoapis.com.au");
    expect(failed(await setup({ region: "mars" }).call({ action: "modules" })).code).toBe("zoho_unavailable");
  });

  it("a refused token drops the access; a missing permission is the person's", async () => {
    const t = setup({ routes: { "GET /crm/v8/settings/modules": () => ({ status: 401, json: { code: "INVALID_TOKEN", message: "invalid oauth token", status: "error" } }) } });
    expect(failed(await t.call({ action: "modules" })).code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
    const p = setup({ routes: { "GET /crm/v8/Leads/1001": () => ({ status: 403, json: { code: "NO_PERMISSION", message: "permission denied", status: "error" } }) } });
    expect(failed(await p.call({ action: "record", module: "Leads", id: "1001" })).code).toBe("no_access");
    expect(p.rejected).not.toHaveBeenCalled();
  });

  it("names Zoho's privilege and file-size refusals for what they are", async () => {
    const t = setup({
      level: "work",
      routes: {
        "DELETE /crm/v8/Leads/1001": () => ({ status: 400, json: { data: [{ code: "AUTHORIZATION_FAILED", status: "error", message: "insufficient privilege" }] } }),
        "POST /crm/v8/Leads/1001/Attachments": () => ({ status: 415, json: { code: "FILE_SIZE_MORE_THAN_ALLOWED_SIZE", status: "error" } }),
      },
    });
    expect(failed(await t.call({ action: "delete_record", module: "Leads", id: "1001" })).code).toBe("no_access");
    expect(failed(await t.call({ action: "add_attachment", module: "Leads", id: "1001", files: slots("a.pdf") }, sent())).code).toBe("too_large");
  });

  it("keeps everything from records out of the log", async () => {
    const t = setup();
    okResult(await t.call({ action: "record", module: "Leads", id: "1001" }));
    okResult(await t.call({ action: "notes", module: "Leads", id: "1001" }));
    okResult(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: SECRET, content: SECRET }));
    failed(await t.call({ action: "update_record", module: "Nope", id: "1", fields: { Last_Name: SECRET } }));
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("lee@client.example");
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

describe("zoho-crm: emails to outsiders wait for approval", () => {
  it("names the recipients, the template as written and the files; uploads and spends nothing first", async () => {
    const g = holdingGate();
    const t = setup({
      outside: g.gate,
      routes: {
        "GET /crm/v8/settings/email_templates/5001": () => ({
          json: { email_templates: [{ id: "5001", name: "Welcome", subject: "Hi ${Leads.First Name}", content: "<p>Dear ${Leads.First Name}, ${Leads.Description} from ${Users.Full Name}</p>" }] },
        }),
        "GET /crm/v8/Leads/1001": () => ({ json: { data: [{ id: "1001", First_Name: "Ann", Description: "the secret plans", Email: "ann@client.example" }] } }),
      },
    });
    const r = await t.call(
      { action: "send_email", module: "Leads", id: "1001", template: "5001", to: ["ann@client.example"], cc: ["sam@org.example"], files: slots("a.pdf") },
      sent(1),
    );
    expect(failed(r).code).toBe("awaiting_approval");
    expect(writes(t.z.calls)).toEqual([]);
    expect(g.seen[0]).toMatchObject({
      what: "CRM email",
      recipients: [
        { kind: "To", address: "ann@client.example", outside: true },
        { kind: "Cc", address: "sam@org.example", outside: false },
      ],
      files: [{ slot: "file1", name: "a.pdf" }],
    });
    expect(g.seen[0]!.parts).toEqual(
      expect.arrayContaining([
        { label: "Template", text: "Welcome (5001)" },
        { label: "Template subject", text: "Hi ${Leads.First Name}" },
        // The blanks' values come from the record, which the agent can edit: shown.
        { label: "Blanks filled from the record", text: "First Name: Ann\nDescription: the secret plans\nUsers.Full Name: filled by CRM" },
      ]),
    );
    // Held sends don't count against the hourly cap.
    for (let i = 0; i < 25; i++) await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "x", content: "y", to: ["ann@client.example"] });
    expect(failed(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "x", content: "y", to: ["ann@client.example"] })).code).toBe("awaiting_approval");
  });

  it("an email inside the organisation goes straight out", async () => {
    const g = holdingGate();
    const t = setup({ outside: g.gate });
    okResult(await t.call({ action: "send_email", module: "Leads", id: "1001", subject: "Hi", content: "x", to: ["sam@org.example"] }));
  });
});
