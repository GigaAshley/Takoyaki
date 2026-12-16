/**
 * zoho-workdrive against a stand-in WorkDrive: the two levels and what each
 * asks Zoho for, what's never sent (deleting for good, anything outside the
 * organisation), uploads whose name is taken, downloads and exports, regions,
 * times, and that nothing from a file reaches the log.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});
vi.mock("../../../utils/person-time-zone.js", () => ({ getPersonTimeZone: vi.fn() }));

import { createZohoWorkDriveService } from "./service.js";
import { zohoWorkDriveInput, actionLevel } from "./input.js";
import { fail, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { RequestInitLike, ResponseLike } from "./workdrive-api.js";

const TEAM = "ly9zmteam00000000000000000000000000001";
const TMID = `${TEAM}-2774428000000002001`;
const MYF = "ly9zmmyfolders00000000000000000000000001";
const FOLDER = "ly9zmfolder000000000000000000000000001";
const FILE = "cjrrrfile0000000000000000000000000001";
const DOC = "cjrrrwriter000000000000000000000000001";
const SHEET = "cjrrrsheet0000000000000000000000000001";
const TF = "ly9zmteamfolder00000000000000000000001";
const LEVEL_ORDER = ["read", "work"];
const API = "https://www.zohoapis.com/workdrive/api/v1";

interface Call {
  method: string;
  url: URL;
  body: string | FormData | undefined;
}
type Answer = { status?: number; json?: unknown; bytes?: Buffer; headers?: Record<string, string> };

const file = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "files",
  attributes: {
    name,
    is_folder: false,
    extn: name.split(".").pop(),
    service_type: "upload",
    parent_id: FOLDER,
    modified_time_in_millisecond: 1795789800000,
    created_time_in_millisecond: 1795789800000,
    modified_by: "Sam Lee",
    created_by: "Sam Lee",
    storage_info: { size_in_bytes: 5 },
    ...extra,
  },
});

/** A stand-in WorkDrive: answers by method and path; tests can add routes. */
function standIn(overrides: Record<string, (c: Call) => Answer> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, (c: Call) => Answer> = {
    "GET /workdrive/api/v1/users/me": () => ({
      json: { data: { id: "747938014", type: "users", attributes: { zuid: "747938014", email_id: "pat@org.example", display_name: "Pat Lee", preferred_team_id: TEAM } } },
    }),
    [`GET /workdrive/api/v1/teams/${TEAM}/currentuser`]: () => ({ json: { data: { id: TMID, type: "users", attributes: {} } } }),
    [`GET /workdrive/api/v1/users/${TMID}/privatespace`]: () => ({ json: { data: [{ id: MYF, type: "privatespace", attributes: {} }] } }),
    [`GET /workdrive/api/v1/teams/${TEAM}/teamfolders`]: () => ({
      json: { data: [{ id: TF, type: "teamfolders", attributes: { name: "Clinic", role_id: 1, status: 1 } }] },
    }),
    [`GET /workdrive/api/v1/privatespace/${MYF}/files`]: () => ({ json: { data: [file(FILE, "notes.txt")] } }),
    [`GET /workdrive/api/v1/privatespace/${MYF}/trashedfiles`]: () => ({ json: { data: [file(FILE, "Report.pdf", { status: 51 })] } }),
    [`GET /workdrive/api/v1/files/${FOLDER}/files`]: () => ({ json: { data: [file(FILE, "Report.pdf")] } }),
    [`GET /workdrive/api/v1/files/${FILE}`]: () => ({ json: { data: file(FILE, "Report.pdf") } }),
    [`GET /workdrive/api/v1/files/${DOC}`]: () => ({ json: { data: file(DOC, "Plan", { service_type: "zw", extn: "" }) } }),
    [`GET /workdrive/api/v1/files/${SHEET}`]: () => ({ json: { data: file(SHEET, "Budget", { service_type: "zohosheet", extn: "" }) } }),
    [`GET /workdrive/api/v1/files/${FOLDER}`]: () => ({
      json: { data: { id: FOLDER, type: "files", attributes: { name: "Clients", is_folder: true, type: "folder", storage_info: { size_in_bytes: 10 } } } },
    }),
    [`GET /workdrive/api/v1/files/${FILE}/breadcrumbs`]: () => ({ json: { data: [{ id: TF, type: "files", attributes: { name: "Clinic" } }] } }),
    [`GET /workdrive/api/v1/teams/${TEAM}/records`]: () => ({ json: { data: [file(FILE, "Report.pdf")] } }),
    [`GET /v1/workdrive/download/${FILE}`]: () => ({ bytes: Buffer.from("PDF!!"), headers: { "content-type": "application/pdf" } }),
    [`GET /writer/api/v1/download/${DOC}`]: () => ({ bytes: Buffer.from("DOCX"), headers: { "content-type": "application/octet-stream" } }),
    [`POST /api/v2/download/${SHEET}`]: () => ({ bytes: Buffer.from("XLSX"), headers: { "content-type": "application/octet-stream" } }),
    "POST /workdrive/api/v1/upload": () => ({ json: { data: [{ attributes: { resource_id: "newfile0000000000000000000000000000001", FileName: "Report.pdf" } }] } }),
    "PATCH /workdrive/api/v1/files": () => ({ json: { data: [] } }),
    "POST /workdrive/api/v1/permissions": (c) => ({
      json: { data: { id: "perm-1", type: "permissions", attributes: { ...JSON.parse(String(c.body)).data.attributes } } },
    }),
    "POST /workdrive/api/v1/members": () => ({ json: { data: { id: "member-1", type: "members", attributes: {} } } }),
    "POST /workdrive/api/v1/multizip": () => ({ json: { totalSize: 9, wmsKey: "TD_DLD_1", direct_download: true } }),
    "GET /workdrive/downloadprogress": () => ({ json: { download_link: "https://download.zoho.com/v1/workdrive/download/zipfile0000000000000000000000000001" } }),
    "GET /v1/workdrive/download/zipfile0000000000000000000000000001": () => ({ bytes: Buffer.from("ZIP") }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const c: Call = { method: init.method, url: u, body: init.body };
    calls.push(c);
    const route = routes[`${init.method} ${u.pathname}`];
    const a = route ? route(c) : { status: 404, json: { errors: [{ id: "R004", title: "no route" }] } };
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
  return { fetch, calls, route: (key: string, answer: (c: Call) => Answer) => void (routes[key] = answer) };
}

function setup(opts: { level?: string; zone?: string | null; region?: string; settings?: Record<string, string>; routes?: Parameters<typeof standIn>[0] } = {}) {
  const z = standIn(opts.routes);
  const svc = createZohoWorkDriveService({ fetch: z.fetch, personTimeZone: async () => (opts.zone === undefined ? "America/New_York" : opts.zone) });
  const rejected = vi.fn();
  const level = opts.level ?? "work";
  const log = { info: vi.fn(), warn: vi.fn() };
  const now = Date.UTC(2026, 11, 10, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext => ({
    requestId: "r",
    host: { id: "1", idNum: 1 },
    attachments,
    secrets: {},
    settings: { inside_domains: "", ...opts.settings },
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
  });
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(zohoWorkDriveInput.parse(input), ctx(attachments));
  return { z, svc, call, log, rejected };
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
const sent = (name: string, bytes = Buffer.from("PDF!!")) => ({ file: { filename: `file.${name.split(".").pop()}`, ext: name.split(".").pop()!, bytes } });

describe("zoho-workdrive: levels and what Zoho is asked for", () => {
  const svc = createZohoWorkDriveService({ fetch: standIn().fetch, personTimeZone: async () => null });
  const [read, work] = svc.account!.levels;

  it("has two levels, Read and Work", () => {
    expect(svc.account!.levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
  });

  it("Read asks for no permission to change anything in WorkDrive", () => {
    const changing = read.scopes.filter((s) => /CREATE|UPDATE|DELETE/.test(s));
    expect(changing).toEqual([]);
    // Nothing whole: Writer's export (only offered as "everything in Writer") is for Work.
    expect(read.scopes.filter((s) => s.endsWith(".ALL"))).toEqual([]);
    expect(work.scopes).toContain("ZohoWriter.documentEditor.ALL");
    expect(read.scopes).toEqual(expect.arrayContaining(["WorkDrive.files.READ", "ZohoSearch.securesearch.READ", "ZohoSheet.dataAPI.READ"]));
  });

  it("Work never asks to delete files or team folders, or for links and upload links", () => {
    for (const s of work.scopes) {
      expect(s).not.toMatch(/^WorkDrive\.files\.DELETE$|^WorkDrive\.teamfolders\.DELETE$|links|Collection|collection/i);
    }
    expect(work.scopes).toEqual(expect.arrayContaining(read.scopes));
  });

  it("refuses work at Read before asking Zoho anything", async () => {
    const t = setup({ level: "read" });
    for (const input of [
      { action: "trash_items", items: [FILE] },
      { action: "rename", item: FILE, name: "x" },
      { action: "share", item: FILE, with_team: true, role: "viewer" },
      { action: "favorite", items: [FILE], on: true },
      { action: "comment", file: FILE, text: "hi" },
    ]) {
      expect(failed(await t.call(input)).code).toBe("not_allowed");
    }
    expect(t.z.calls).toEqual([]);
  });

  it("everything Read does is a look", async () => {
    const t = setup({ level: "read" });
    okResult(await t.call({ action: "me" }));
    okResult(await t.call({ action: "list" }));
    okResult(await t.call({ action: "search", query: "report" }));
    okResult(await t.call({ action: "info", item: FILE }));
    okResult(await t.call({ action: "download", item: FILE }));
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("every action has a level, and only lookups are Read", () => {
    const reads = ["me", "team_folders", "list", "search", "info", "versions", "shares", "comments", "labels", "members", "trash", "download", "changes", "stats"];
    for (const option of zohoWorkDriveInput.options) {
      const action = option.shape.action.value;
      expect(actionLevel(action)).toBe(reads.includes(action) ? "read" : "work");
    }
  });

  it("offers nothing that deletes for good or reaches outside", () => {
    const actions = zohoWorkDriveInput.options.map((o) => o.shape.action.value);
    for (const no of ["delete", "empty_trash", "delete_version", "delete_team_folder", "link", "create_link", "publish", "collect"]) {
      expect(actions).not.toContain(no);
    }
    expect(() => zohoWorkDriveInput.parse({ action: "share", item: FILE, with_everyone: true, role: "viewer" })).toThrow();
  });
});

describe("zoho-workdrive: looking", () => {
  it("finds the person's place in WorkDrive once, then reuses it", async () => {
    const t = setup();
    const me = okResult(await t.call({ action: "me" }));
    expect(me.result).toMatchObject({ address: "pat@org.example", level: "work", my_folders: MYF, team_folders: [{ id: TF, name: "Clinic", role: "admin" }] });
    const before = t.z.calls.filter((c) => c.url.pathname.endsWith("/users/me")).length;
    okResult(await t.call({ action: "list" }));
    expect(t.z.calls.filter((c) => c.url.pathname.endsWith("/users/me")).length).toBe(before);
  });

  it("lists in the person's zone, and pages by 50", async () => {
    const t = setup({ zone: "America/Los_Angeles" });
    const r = okResult(await t.call({ action: "list", folder: FOLDER, kind: "documents", sort: "last_modified", descending: true, limit: 10 }));
    expect(r.result.items[0]).toMatchObject({ id: FILE, name: "Report.pdf", kind: "file", size: 5, modified: "2026-11-27T06:30:00-08:00" });
    const q = t.z.calls.at(-1)!.url.searchParams;
    expect(q.get("filter[type]")).toBe("documents");
    expect(q.get("sort")).toBe("-last_modified");
    expect(q.get("page[limit]")).toBe("10");
  });

  it("says when times are UTC because no zone is set", async () => {
    const t = setup({ zone: null });
    const r = okResult(await t.call({ action: "list" }));
    expect(r.result.time_zone_note).toMatch(/hasn't set a time zone/);
  });

  it("searches across everything, or one folder", async () => {
    const t = setup();
    okResult(await t.call({ action: "search", query: "budget", match: "content", folder: FOLDER }));
    const q = t.z.calls.at(-1)!.url.searchParams;
    expect(t.z.calls.at(-1)!.url.pathname).toBe(`/workdrive/api/v1/teams/${TEAM}/records`);
    expect(q.get("search[content]")).toBe("budget");
    expect(q.get("filter[parentId]")).toBe(FOLDER);
  });

  it("gives an item's path", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "info", item: FILE }));
    expect(r.result.item.path).toBe("Clinic / Report.pdf");
  });

  it("refuses changes from further back than a month", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "changes", folder: "my_folders", since: "2026-10-01T00:00:00Z" })).code).toBe("bad_time");
  });

  it("carries on from a change token, sending only the token", async () => {
    const t = setup({ routes: { "GET /workdrive/api/v1/changes": () => ({ json: { data: [file(FILE, "Report.pdf", { change_type: "modified" })], links: { cursor: { next: `${API}/changes?page[next]=abc123`, has_next: false } } } }) } });
    const r = okResult(await t.call({ action: "changes", folder: "my_folders", next: "tok42" }));
    expect(t.z.calls.at(-1)!.url.searchParams.get("page[next]")).toBe("tok42");
    expect(r.result).toMatchObject({ next: "abc123", changes: [{ id: FILE, change: "modified" }] });
  });
});

describe("zoho-workdrive: downloads and exports", () => {
  it("downloads a file from the region's download host", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "download", item: FILE }));
    expect(r.files?.[0]).toMatchObject({ ext: "pdf" });
    expect(r.files?.[0].bytes.toString()).toBe("PDF!!");
    expect(t.z.calls.at(-1)!.url.origin).toBe("https://download.zoho.com");
  });

  it("exports a Writer document, as Word by default", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "download", item: DOC }));
    expect(r.result).toMatchObject({ kind: "writer", exported_as: "docx" });
    expect(t.z.calls.at(-1)!.url.href).toBe(`https://www.zohoapis.com/writer/api/v1/download/${DOC}?format=docx`);
  });

  it("at Read, downloads a Writer document as WorkDrive gives it, and refuses a chosen format", async () => {
    const t = setup({ level: "read", routes: { [`GET /v1/workdrive/download/${DOC}`]: () => ({ bytes: Buffer.from("DOC"), headers: { "content-disposition": 'attachment; filename="Plan.docx"' } }) } });
    const r = okResult(await t.call({ action: "download", item: DOC }));
    expect(r.files?.[0]).toMatchObject({ ext: "docx" });
    expect(t.z.calls.some((c) => c.url.pathname.startsWith("/writer/"))).toBe(false);
    expect(failed(await t.call({ action: "download", item: DOC, as: "pdf" })).code).toBe("not_allowed");
  });

  it("exports a Sheet spreadsheet, falling back to WorkDrive's own download if Sheet won't", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "download", item: SHEET, as: "csv" }));
    expect(r.result).toMatchObject({ exported_as: "csv" });
    expect(t.z.calls.at(-1)!.url.origin).toBe("https://sheet.zoho.com");
    const t2 = setup({
      routes: {
        [`POST /api/v2/download/${SHEET}`]: () => ({ status: 400, json: { error_message: "no" } }),
        [`GET /v1/workdrive/download/${SHEET}`]: () => ({ bytes: Buffer.from("RAW"), headers: { "content-disposition": 'attachment; filename="Budget.xlsx"' } }),
      },
    });
    const r2 = okResult(await t2.call({ action: "download", item: SHEET }));
    expect(r2.files?.[0]).toMatchObject({ ext: "xlsx" });
    // Another format Sheet won't make is refused, never handed over as xlsx.
    const r3 = failed(await t2.call({ action: "download", item: SHEET, as: "csv" }));
    expect(r3.code).toBe("zoho_rejected");
    expect(t2.z.calls.filter((c) => c.url.pathname.startsWith("/v1/workdrive/download"))).toHaveLength(1);
  });

  it("refuses an export format for an ordinary file", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "download", item: FILE, as: "pdf" })).code).toBe("invalid_request");
  });

  it("refuses files over 250 MB before downloading", async () => {
    const t = setup({ routes: { [`GET /workdrive/api/v1/files/${FILE}`]: () => ({ json: { data: file(FILE, "big.mov", { storage_info: { size_in_bytes: 300 * 1024 * 1024 } }) } }) } });
    expect(failed(await t.call({ action: "download", item: FILE })).code).toBe("too_large");
    expect(t.z.calls.some((c) => c.url.pathname.startsWith("/v1/workdrive/download"))).toBe(false);
  });

  it("zips a folder, fetching the zip only from the region's own hosts", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "download", item: FOLDER }));
    expect(r.files?.[0]).toMatchObject({ ext: "zip" });
    expect(t.z.calls.find((c) => c.url.pathname === "/workdrive/downloadprogress")!.url.searchParams.get("progressid")).toBe("747938014_TD_DLD_1");
    // Zoho's accelerated download host is the region's own.
    const fast = setup({ routes: { "GET /workdrive/downloadprogress": () => ({ json: { download_link: "https://download-accl.zoho.com/v1/workdrive/download/zipfile1" } }), "GET /v1/workdrive/download/zipfile1": () => ({ bytes: Buffer.from("PK") }) } });
    okResult(await fast.call({ action: "download", item: FOLDER }));
    expect(fast.z.calls.at(-1)!.url.hostname).toBe("download-accl.zoho.com");
    const t2 = setup({ routes: { "GET /workdrive/downloadprogress": () => ({ json: { download_link: "https://evil.example/zip" } }) } });
    const z2 = failed(await t2.call({ action: "download", item: FOLDER }));
    expect(z2.code).toBe("zoho_unavailable");
    expect(z2.details).toEqual({ host: "evil.example" });
    expect(t2.z.calls.some((c) => c.url.hostname === "evil.example")).toBe(false);
  });
});

describe("zoho-workdrive: uploads", () => {
  it("uploads a new name without asking", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "upload", folder: FOLDER, file: { slot: "file", name: "New.pdf" } }, sent("New.pdf")));
    expect(r.result.uploaded).toMatchObject({ folder: FOLDER, size: 5 });
    const up = t.z.calls.find((c) => c.url.pathname.endsWith("/upload"))!;
    const form = up.body as FormData;
    expect(form.get("parent_id")).toBe(FOLDER);
    expect(form.get("override-name-exist")).toBeNull();
  });

  it("never picks silently when the name is taken", async () => {
    const t = setup();
    const r = failed(await t.call({ action: "upload", folder: FOLDER, file: { slot: "file", name: "report.PDF" } }, sent("report.PDF")));
    expect(r.code).toBe("name_taken");
    expect(r.details?.existing).toMatchObject({ id: FILE, name: "Report.pdf" });
    expect(t.z.calls.some((c) => c.url.pathname.endsWith("/upload"))).toBe(false);
  });

  it("makes a new version, or a dated copy, when told", async () => {
    for (const [choice, override] of [["new_version", "true"], ["copy", "false"]] as const) {
      const t = setup();
      okResult(await t.call({ action: "upload", folder: FOLDER, file: { slot: "file", name: "Report.pdf" }, if_exists: choice }, sent("Report.pdf")));
      const form = t.z.calls.find((c) => c.url.pathname.endsWith("/upload"))!.body as FormData;
      expect(form.get("override-name-exist")).toBe(override);
    }
  });

  it("treats Zoho's own name clash as name_taken", async () => {
    const t = setup({ routes: { "POST /workdrive/api/v1/upload": () => ({ status: 409, json: { errors: [{ id: "F001", title: "exists" }] } }) } });
    expect(failed(await t.call({ action: "upload", folder: FOLDER, file: { slot: "file", name: "Other.pdf" } }, sent("Other.pdf"))).code).toBe("name_taken");
  });
});

describe("zoho-workdrive: removing, and never for good", () => {
  it("trash moves to Trash; restore brings back; nothing ever sends 61", async () => {
    const t = setup();
    okResult(await t.call({ action: "trash_items", items: [FILE] }));
    // Like Zoho: a trashed item can't be looked up, only found in its Trash.
    t.z.route(`GET /workdrive/api/v1/files/${FILE}`, () => ({ status: 401, json: { errors: [{ id: "R008", title: "Unauthorized access" }] } }));
    okResult(await t.call({ action: "restore", items: [FILE] }));
    expect(failed(await t.call({ action: "restore", items: ["not-in-trash"] })).code).toBe("not_found");
    const patches = t.z.calls.filter((c) => c.method === "PATCH").map(bodyOf);
    expect(patches[0].data[0].attributes).toEqual({ status: "51" });
    expect(patches[1].data[0].attributes).toEqual({ status: "1" });
    expect(JSON.stringify(patches)).not.toContain('"61"');
  });

  it("never sends a DELETE for files, versions or team folders", async () => {
    const t = setup({
      routes: {
        "DELETE /workdrive/api/v1/labels/lbl-1": () => ({ json: {} }),
        "DELETE /workdrive/api/v1/comments/cmt-1": () => ({ json: {} }),
        "DELETE /workdrive/api/v1/permissions/perm-1": () => ({ json: {} }),
        "DELETE /workdrive/api/v1/members/member-1": () => ({ json: {} }),
        [`PATCH /workdrive/api/v1/teamfolders/${TF}`]: () => ({ json: {} }),
      },
    });
    okResult(await t.call({ action: "delete_label", label: "lbl-1" }));
    okResult(await t.call({ action: "delete_comment", comment: "cmt-1" }));
    okResult(await t.call({ action: "unshare", share: "perm-1" }));
    okResult(await t.call({ action: "remove_member", member: "member-1" }));
    okResult(await t.call({ action: "update_team_folder", team_folder: TF, archived: true }));
    for (const c of t.z.calls.filter((x) => x.method === "DELETE")) {
      expect(c.url.pathname).not.toMatch(/\/(files|versions|teamfolders|actions)\b/);
    }
  });
});

describe("zoho-workdrive: sharing stays inside", () => {
  it("shares with a colleague, the team or a group", async () => {
    const t = setup();
    okResult(await t.call({ action: "share", item: FILE, with_address: "ann@org.example", role: "editor", until: "2026-12-31" }));
    okResult(await t.call({ action: "share", item: FILE, with_team: true, role: "viewer" }));
    okResult(await t.call({ action: "share", item: FILE, with_group: "grp-1", role: "commenter" }));
    const bodies = t.z.calls.filter((c) => c.url.pathname.endsWith("/permissions")).map((c) => bodyOf(c).data.attributes);
    expect(bodies[0]).toMatchObject({ shared_type: "personal", email_id: "ann@org.example", role_id: 5, expiration_date: "2026-12-31 23:59:59" });
    expect(bodies[1]).toMatchObject({ shared_type: "teammembers", role_id: 34 });
    expect(bodies[2]).toMatchObject({ shared_type: "groupmembers", share_to: "grp-1", role_id: 6 });
    for (const b of bodies) expect(["everyone", "publish"]).not.toContain(b.shared_type);
  });

  it("refuses an outside address, sharing nothing", async () => {
    const t = setup();
    const r = failed(await t.call({ action: "share", item: FILE, with_address: "sam@client.example", role: "viewer" }));
    expect(r.code).toBe("outside_recipients");
    expect(r.details?.outside).toEqual(["sam@client.example"]);
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("counts the admin's extra domains as inside", async () => {
    const t = setup({ settings: { inside_domains: "partner.example" } });
    okResult(await t.call({ action: "share", item: FILE, with_address: "Kim@Partner.example", role: "viewer" }));
  });

  it("keeps team folder members inside too", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "add_member", team_folder: TF, address: "sam@client.example", role: "viewer" })).code).toBe("outside_recipients");
    okResult(await t.call({ action: "add_member", team_folder: TF, address: "ann@org.example", role: "organizer" }));
    expect(bodyOf(t.z.calls.at(-1)!).data.attributes).toMatchObject({ shared_type: "workspace", role_id: 2 });
  });
});

describe("zoho-workdrive: regions", () => {
  it("talks only to the account's own region", async () => {
    const t = setup({ region: "eu" });
    okResult(await t.call({ action: "list" }));
    expect(new Set(t.z.calls.map((c) => c.url.origin))).toEqual(new Set(["https://www.zohoapis.eu"]));
  });

  it("refuses a region it doesn't know", async () => {
    const t = setup({ region: "xx" });
    expect(failed(await t.call({ action: "me" })).code).toBe("zoho_unavailable");
    expect(t.z.calls).toEqual([]);
  });
});

describe("zoho-workdrive: when Zoho says no, and what the log keeps", () => {
  it("turns Zoho's no-access answer into no_access", async () => {
    const t = setup({ routes: { [`GET /workdrive/api/v1/files/${FILE}`]: () => ({ status: 403, json: { errors: [{ id: "R008", title: "Insufficient permissions" }] } }) } });
    expect(failed(await t.call({ action: "info", item: FILE })).code).toBe("no_access");
  });

  it("drops a refused access so the next request fetches a fresh one", async () => {
    const t = setup({ routes: { "GET /workdrive/api/v1/users/me": () => ({ status: 401, json: { errors: [{ id: "F7003", title: "Invalid OAuth token" }] } }) } });
    expect(failed(await t.call({ action: "me" })).code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
  });

  it("never logs names, addresses or contents", async () => {
    const t = setup();
    await t.call({ action: "search", query: "secret diagnosis" });
    await t.call({ action: "download", item: FILE });
    await t.call({ action: "share", item: FILE, with_address: "sam@client.example", role: "viewer" });
    await t.call({ action: "upload", folder: FOLDER, file: { slot: "file", name: "Patient chart.pdf" } }, sent("Patient chart.pdf"));
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    for (const s of ["secret", "diagnosis", "Report", "sam@", "Patient", "PDF!!"]) expect(logged).not.toContain(s);
  });
});

describe("zoho-workdrive: fixes from review", () => {
  it("takes only one plain address, so nothing slips past the inside check", async () => {
    const t = setup();
    for (const a of ["sam@client.example,ann@org.example", "sam@client.example ann@org.example", "Sam <ann@org.example>", "ann@org.example\nsam@client.example"]) {
      const r = failed(await t.call({ action: "share", item: FILE, with_address: a, role: "viewer" }));
      expect(r.code).toBe("invalid_request");
      expect(failed(await t.call({ action: "add_member", team_folder: TF, address: a, role: "viewer" })).code).toBe("invalid_request");
    }
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("won't put anything into a folder that reaches outside, through a link or a share above it", async () => {
    const PARENT = "ly9zmparent000000000000000000000000001";
    const linked = setup({ routes: { [`GET /workdrive/api/v1/files/${FOLDER}/links`]: () => ({ json: { data: [{ id: "lnk-1", type: "links", attributes: {} }] } }) } });
    const r = failed(await linked.call({ action: "move", items: [FILE], to_folder: FOLDER }));
    expect(r.code).toBe("destination_shared_outside");
    expect(writes(linked.z.calls)).toEqual([]);
    const above = setup({
      routes: {
        [`GET /workdrive/api/v1/files/${FOLDER}/breadcrumbs`]: () => ({ json: { data: [{ id: PARENT, type: "files", attributes: { name: "Top" } }] } }),
        [`GET /workdrive/api/v1/files/${PARENT}/permissions`]: () => ({
          json: { data: [{ id: "perm-9", type: "permissions", attributes: { shared_type: "personal", email_id: "sam@client.example" } }] },
        }),
      },
    });
    expect(failed(await above.call({ action: "copy", items: [FILE], to_folder: FOLDER })).details?.folder).toBe(PARENT);
    expect(failed(await above.call({ action: "upload", folder: FOLDER, file: { slot: "file", name: "New.pdf" } }, sent("New.pdf"))).code).toBe(
      "destination_shared_outside",
    );
    expect(above.z.calls.some((c) => c.url.pathname.endsWith("/upload"))).toBe(false);
    // The person's own entry on their My Folders top reaches no one.
    const own = setup({
      routes: {
        [`GET /workdrive/api/v1/files/${MYF}/permissions`]: () => ({ json: { data: [{ id: `${MYF}-747938014`, type: "permissions", attributes: { shared_type: "15" } }] } }),
        [`POST /workdrive/api/v1/files/${MYF}/copy`]: () => ({ json: { data: [file("copy-1", "notes.txt")] } }),
      },
    });
    okResult(await own.call({ action: "copy", items: [FILE], to_folder: "my_folders" }));
    // Inside shares above are fine.
    const fine = setup({
      routes: {
        [`GET /workdrive/api/v1/files/${FOLDER}/permissions`]: () => ({
          json: { data: [{ id: "p", type: "permissions", attributes: { shared_type: "personal", email_id: "ann@org.example" } }, { id: "q", type: "permissions", attributes: { shared_type: "teammembers" } }] },
        }),
      },
    });
    okResult(await fine.call({ action: "move", items: [FILE], to_folder: FOLDER }));
  });

  it("restores only into folders that stay inside", async () => {
    const t = setup({ routes: { [`GET /workdrive/api/v1/files/${FOLDER}/links`]: () => ({ json: { data: [{ id: "lnk-1", type: "links", attributes: {} }] } }) } });
    expect(failed(await t.call({ action: "restore", items: [FILE] })).code).toBe("destination_shared_outside");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("changes only inside shares", async () => {
    const t = setup({
      routes: {
        "GET /workdrive/api/v1/permissions/out-1": () => ({ json: { data: { id: "out-1", type: "permissions", attributes: { shared_type: "personal", email_id: "sam@client.example", resource_id: FILE } } } }),
        "GET /workdrive/api/v1/permissions/pub-1": () => ({ json: { data: { id: "pub-1", type: "permissions", attributes: { shared_type: "everyone", resource_id: FILE } } } }),
        "GET /workdrive/api/v1/permissions/in-1": () => ({ json: { data: { id: "in-1", type: "permissions", attributes: { shared_type: "personal", email_id: "ann@org.example", resource_id: FILE } } } }),
        "PATCH /workdrive/api/v1/permissions/in-1": () => ({ json: {} }),
      },
    });
    expect(failed(await t.call({ action: "update_share", share: "out-1", role: "editor" })).code).toBe("outside_share");
    expect(failed(await t.call({ action: "update_share", share: "pub-1", until: "2027-06-01" })).code).toBe("outside_share");
    expect(writes(t.z.calls)).toEqual([]);
    okResult(await t.call({ action: "update_share", share: "in-1", role: "commenter" }));
    expect(bodyOf(t.z.calls.at(-1)!).data.attributes).toEqual({ role_id: 6 });
  });

  it("uses Zoho's folder roles for folders", async () => {
    const t = setup();
    okResult(await t.call({ action: "share", item: FOLDER, with_team: true, role: "viewer" }));
    expect(bodyOf(t.z.calls.at(-1)!).data.attributes.role_id).toBe(6);
    expect(failed(await t.call({ action: "share", item: FOLDER, with_team: true, role: "commenter" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "share", item: FILE, with_team: true, role: "uploader" })).code).toBe("invalid_request");
  });

  it("treats WorkDrive's other 401s as no access, keeping the connection", async () => {
    const t = setup({ routes: { [`GET /workdrive/api/v1/files/${FILE}`]: () => ({ status: 401, json: { errors: [{ id: "U038", title: "can't give more than your own" }] } }) } });
    expect(failed(await t.call({ action: "info", item: FILE })).code).toBe("no_access");
    expect(t.rejected).not.toHaveBeenCalled();
  });

  it("doesn't count a sign-up-anywhere domain as inside", async () => {
    const t = setup({ routes: { "GET /workdrive/api/v1/users/me": () => ({ json: { data: { id: "1", type: "users", attributes: { zuid: "1", email_id: "pat@gmail.com", preferred_team_id: TEAM } } } }) } });
    expect(failed(await t.call({ action: "share", item: FILE, with_address: "anyone@gmail.com", role: "viewer" })).code).toBe("outside_recipients");
  });

  it("reads a file name with % in it", async () => {
    const t = setup({ routes: { [`GET /v1/workdrive/download/${FILE}`]: () => ({ bytes: Buffer.from("x"), headers: { "content-disposition": 'attachment; filename="100% plan.xlsx"' } }) } });
    expect(okResult(await t.call({ action: "download", item: FILE })).files?.[0].ext).toBe("xlsx");
  });

  it("stops reading a download as soon as it passes 250 MB", async () => {
    const z = standIn();
    let read = 0;
    const big = (url: string, init: RequestInitLike) =>
      url.includes("/v1/workdrive/download/")
        ? Promise.resolve({
            status: 200,
            ok: true,
            headers: { get: () => null },
            text: async () => "",
            arrayBuffer: async () => new ArrayBuffer(0),
            body: new ReadableStream<Uint8Array>({
              pull(c) {
                read += 64 * 1024 * 1024;
                c.enqueue(new Uint8Array(64 * 1024 * 1024));
              },
            }),
          } as ResponseLike)
        : z.fetch(url, init);
    const svc = createZohoWorkDriveService({ fetch: big, personTimeZone: async () => null });
    const ctx = {
      requestId: "r",
      host: { id: "1", idNum: 1 },
      attachments: {},
      secrets: {},
      settings: {},
      userSecrets: {},
      user: { id: "u1", username: "pat" },
      account: { level: "read", allowedLevel: "read", accessToken: "tok", region: "us", accountsServer: "", apiDomain: null, address: null, require: () => null, rejected: () => {} },
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => Date.now(),
    } as unknown as ServiceContext;
    const r = failed(await svc.handle(zohoWorkDriveInput.parse({ action: "download", item: FILE }), ctx));
    expect(r.code).toBe("too_large");
    expect(read).toBeLessThanOrEqual(320 * 1024 * 1024);
  });
});
