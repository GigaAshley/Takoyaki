/**
 * zoho-connect against a stand-in Connect: the three levels and what each
 * asks Zoho for, nothing ever deleted, changes only in the organisation's own
 * network and never reaching outsiders, only the person's own words edited,
 * the hourly and daily caps, files, regions, and that nothing from a post
 * reaches the log.
 */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../../../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub, authLogger: stub };
});

import { createZohoConnectService } from "./service.js";
import { zohoConnectInput, actionLevel } from "./input.js";
import { fail, type ServiceContext, type ServiceResult } from "../../engine/types.js";
import type { RequestInitLike, ResponseLike } from "./connect-api.js";

const LEVEL_ORDER = ["read", "work", "work_announce"];
const SECRET = "Diagnosis-7731";
const OWN = "3000000000008";
const PARTNER = "4000000000008";
const ME = "700000001";
const COLLEAGUE = "700000002";
const CLIENT = "800000009";
const GROUP = "3000000256092";
const CLIENT_GROUP = "3000000256093";

interface Call {
  method: string;
  url: URL;
  /** The named values sent: from the address, or the form body. */
  params: URLSearchParams;
  body: string | FormData | undefined;
}
type Answer = { status?: number; json?: unknown; bytes?: Buffer; headers?: Record<string, string> };

const stream = (id: string, author: string, extra: Record<string, unknown> = {}) => ({ stream: { id, type: "STATUS", author: { zuid: author }, content: SECRET, ...extra } });

function standIn(overrides: Record<string, (c: Call) => Answer> = {}, opts: { clients?: boolean } = {}) {
  const calls: Call[] = [];
  const routes: Record<string, (c: Call) => Answer> = {
    "GET /pulse/api/allScopes": () => ({
      json: {
        allScopes: {
          scopes: [
            { id: OWN, name: "Org", isDefault: "true", zoid: "15065798", url: "https://connect.zoho.com/portal/org" },
            { id: PARTNER, name: "Org Partners", url: "https://connect.zoho.com/portal/orgpartners" },
          ],
        },
      },
    }),
    "GET /pulse/api/myProfile": () => ({ json: { userDetails: { zuid: ME, name: "Pat Lee", type: "C" } } }),
    "GET /pulse/api/scopeMembers": () => ({
      json: {
        scopeMembers: {
          usersData: [
            { id: ME, type: "C" },
            { id: COLLEAGUE, type: "C" },
          ],
          ...(opts.clients ? { clientsData: [{ id: CLIENT, type: "CL" }], clientIds: [CLIENT] } : {}),
        },
      },
    }),
    "GET /pulse/api/groupMembers": (c) =>
      c.params.get("partitionId") === CLIENT_GROUP
        ? { json: { usersDetails: [{ zuid: ME, type: "C" }, { zuid: CLIENT, type: "CL" }], count: 2 } }
        : { json: { usersDetails: [{ zuid: ME, type: "C" }, { zuid: COLLEAGUE, type: "C" }], count: 2 } },
    "GET /pulse/api/v1/singleStream": (c) =>
      c.params.get("streamId") === "5001"
        ? { json: stream("5001", ME, { partition: { id: GROUP, type: "GROUP" } }) }
        : c.params.get("streamId") === "5003"
          ? { json: stream("5003", COLLEAGUE, { partition: { id: CLIENT_GROUP, type: "GROUP" } }) }
          : { json: stream(c.params.get("streamId") ?? "", COLLEAGUE) },
    "GET /pulse/api/comment": (c) => ({ json: { comment: { id: c.params.get("commentId"), userDetails: { zuid: c.params.get("commentId") === "6001" ? ME : COLLEAGUE }, content: SECRET } } }),
    "GET /pulse/api/singleEventStream": (c) => ({ json: { stream: { id: c.params.get("streamId"), type: "EVENT", author: { zuid: c.params.get("streamId") === "7001" ? ME : COLLEAGUE } } } }),
    "GET /pulse/api/singleBlog": (c) => ({ json: { singleBlog: { id: c.params.get("blogId"), userDetails: { zuid: c.params.get("blogId") === "8001" ? ME : COLLEAGUE } } } }),
    "GET /pulse/api/boardSections": () => ({ json: { boardSections: { sections: [{ id: "1" }, { id: "2" }] } } }),
    "POST /pulse/api/uploadFiles": (c) => ({ json: { uploadedFiles: (c.body as FormData).getAll("previewFile").map((_, i) => ({ attachmentId: `90${i}` })), notUploadedFiles: [] } }),
    "POST /pulse/api/addTask": () => ({ json: { addTask: { stream: { id: "9101", task: { id: "9100", streamId: "9101", title: "T", section: { id: "1" } } } } } }),
    "GET /pulse/viewFile.do": () => ({ bytes: Buffer.from("%PDF-1"), headers: { "content-disposition": 'attachment; filename="plan.pdf"' } }),
    ...overrides,
  };
  const fetch = async (url: string, init: RequestInitLike): Promise<ResponseLike> => {
    const u = new URL(url);
    const params = new URLSearchParams(u.searchParams);
    if (typeof init.body === "string") for (const [k, v] of new URLSearchParams(init.body)) params.set(k, v);
    const c: Call = { method: init.method, url: u, params, body: init.body };
    calls.push(c);
    const route = routes[`${init.method} ${u.pathname}`];
    // Anything else answers as Connect does: success, in an object named after the call.
    const a = route ? route(c) : { json: { [u.pathname.split("/").pop()!]: { result: "success" } } };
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

function setup(opts: { level?: string; region?: string; settings?: Record<string, string>; routes?: Parameters<typeof standIn>[0]; clients?: boolean } = {}) {
  const z = standIn(opts.routes, { clients: opts.clients });
  const svc = createZohoConnectService({ fetch: z.fetch });
  const rejected = vi.fn();
  const level = opts.level ?? "work_announce";
  const log = { info: vi.fn(), warn: vi.fn() };
  let now = Date.UTC(2026, 11, 18, 15, 0, 0);
  const ctx = (attachments: ServiceContext["attachments"] = {}): ServiceContext => ({
    requestId: "r",
    host: { id: "1", idNum: 1 },
    attachments,
    secrets: {},
    settings: { post_cap: "50", announce_cap: "3", ...opts.settings },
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
  const call = async (input: unknown, attachments: ServiceContext["attachments"] = {}) => svc.handle(zohoConnectInput.parse(input), ctx(attachments));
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
const to = (calls: Call[], path: string) => calls.filter((c) => c.url.pathname === `/pulse/api${path}`);
const sent = (n = 1, bytes = Buffer.from("%PDF-1")) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`file${i + 1}`, { filename: `file${i + 1}.pdf`, ext: "pdf", bytes }]));
const slots = (...names: string[]) => names.map((name, i) => ({ slot: `file${i + 1}`, name }));

describe("zoho-connect: levels and what Zoho is asked for", () => {
  const svc = createZohoConnectService({ fetch: standIn().fetch });
  const [read, work, announce] = svc.account!.levels;

  it("has three levels, each with everything the one before has", () => {
    expect(svc.account!.levels.map((l) => l.value)).toEqual(LEVEL_ORDER);
    expect(work.scopes).toEqual(expect.arrayContaining(read.scopes));
    expect(announce.scopes).toEqual(expect.arrayContaining(work.scopes));
  });

  it("Read asks for nothing that changes anything", () => {
    expect(read.scopes.filter((s) => /CREATE|UPDATE|DELETE|WRITE|ALL/.test(s))).toEqual([]);
  });

  it("never asks to run the network, audiences, channels, the profile, surveys, or to delete tasks, events or files", () => {
    for (const s of announce.scopes) {
      expect(s).not.toMatch(/networkAdmin|audience|chatrooms|userDetail\.(CREATE|UPDATE|DELETE)|survey\.(CREATE|UPDATE|DELETE)|tasks\.DELETE|events\.DELETE|attachments\.DELETE|\.ALL$|WRITE/);
    }
  });

  it("puts every action at the level the shape gives it", () => {
    expect(actionLevel("article")).toBe("read");
    expect(actionLevel("download")).toBe("read");
    expect(actionLevel("write_post")).toBe("work");
    expect(actionLevel("create_manual")).toBe("work");
    for (const a of ["announce", "must_read", "remind_must_read", "create_town_hall"] as const) expect(actionLevel(a)).toBe("work_announce");
  });

  it("asks each region's own Connect", async () => {
    const t = setup({ region: "eu" });
    okResult(await t.call({ action: "feed" }));
    expect(t.z.calls.every((c) => c.url.origin === "https://connect.zoho.eu")).toBe(true);
  });
});

describe("zoho-connect: nothing is ever deleted", () => {
  const source = readFileSync(new URL("./connect.ts", import.meta.url), "utf8");

  it("no action sends a deletion, or an update's remove-files or remove-invitees fields", () => {
    expect(source).not.toMatch(/"\/delete[A-Za-z]*"|\/deleteStream|\/deleteComment|\/deleteTask|\/deleteArticle|\/deleteManual|\/deleteGroup|\/deleteEvent|\/removeUserFromGroup|\/deleteMemberFromBoard/);
    expect(source).not.toMatch(/removedFileIds|deleteMemInvitees|deleteGrpInvitees|removeAssigneeId|isClearDueDate|isClearStartDate/);
  });

  it("never makes network-wide groups, Cliq channels, public manuals or town halls, broadcasts, admins or invitations by address", () => {
    expect(source).not.toMatch(/isNetworkGroup|createOrgGroup|createChannel|isPublic|enableBroadcast|startRecording|adminIds|userEmailIds|lockStream|moveStream|markPostAsRead|mustReadButtonText/);
  });

  it("offers no delete, lock, move-post, moderation or admin action at all", () => {
    const actions = zohoConnectInput.options.map((o) => o.shape.action.value as string);
    expect(actions.filter((a) => /delete|remove|lock|approve|reject|moderat|audience|admin|role|profile|video/.test(a))).toEqual([]);
  });
});

describe("zoho-connect: Read changes nothing", () => {
  it("every read action only reads, in any of the person's networks", async () => {
    const t = setup({ level: "read" });
    const reads = [
      { action: "me" },
      { action: "networks" },
      { action: "people", search: "lee" },
      { action: "person", person: COLLEAGUE },
      { action: "feed", type: "QUESTION" },
      { action: "group_posts", group: GROUP },
      { action: "post", post: "5002" },
      { action: "posts", posts: ["5001", "5002"] },
      { action: "comments", post: "5002" },
      { action: "comment", comment: "6002" },
      { action: "private_posts" },
      { action: "followed_posts" },
      { action: "bookmarked_posts" },
      { action: "mentions" },
      { action: "must_reads" },
      { action: "scheduled_posts" },
      { action: "search", in: "articles", query: "leave policy" },
      { action: "groups", all: true },
      { action: "group_members", group: GROUP },
      { action: "boards" },
      { action: "board", board: "11" },
      { action: "board_tasks", board: "11" },
      { action: "task", post: "12" },
      { action: "my_tasks" },
      { action: "all_tasks" },
      { action: "checklist", task: "12" },
      { action: "time_sheet", task: "12", person: ME },
      { action: "events", from: "2026-12-01", to: "2026-12-31" },
      { action: "event", event: "7002" },
      { action: "forum_posts" },
      { action: "forum_post", forum_post: "8002" },
      { action: "town_halls", when: "upcoming" },
      { action: "town_hall", town_hall: "13" },
      { action: "town_hall_posts", town_hall: "13" },
      { action: "surveys" },
      { action: "manuals" },
      { action: "manual", manual: "14" },
      { action: "chapters", manual: "14" },
      { action: "article", article: "15" },
      { action: "my_articles" },
      { action: "tags" },
      { action: "notifications" },
      { action: "notification_count" },
      { action: "feed", network: PARTNER },
    ];
    for (const r of reads) okResult(await t.call(r));
    expect(writes(t.z.calls)).toEqual([]);
    expect(to(t.z.calls, "/v1/recentStreams").at(-1)!.params.get("scopeID")).toBe(PARTNER);
    expect(to(t.z.calls, "/v1/recentStreams")[0].params.get("scopeID")).toBe(OWN);
  });

  it("refuses changes at Read, and announcing at Work", async () => {
    expect(failed(await setup({ level: "read" }).call({ action: "write_post", content: "hi" })).code).toBe("not_allowed");
    expect(failed(await setup({ level: "read" }).call({ action: "like", post: "5002" })).code).toBe("not_allowed");
    const w = setup({ level: "work" });
    for (const a of [
      { action: "announce", group: GROUP, title: "Closed", content: "x" },
      { action: "must_read", post: "5001" },
      { action: "remind_must_read", post: "5001" },
      { action: "create_town_hall", title: "Q1", start: "2027-01-10T15:00", end: "2027-01-10T16:00" },
    ]) {
      expect(failed(await w.call(a)).code).toBe("not_allowed");
    }
    expect(w.z.calls).toEqual([]);
  });

  it("counts no network as the organisation's own unless Zoho flags it as the person's intranet", async () => {
    const t = setup({
      routes: { "GET /pulse/api/allScopes": () => ({ json: { allScopes: { scopes: [{ id: "5000000000008", name: "Other Co", zoid: "999" }, { id: PARTNER, name: "Partners" }] } } }) },
    });
    expect(failed(await t.call({ action: "write_post", content: "hi" })).code).toBe("no_network");
    expect(failed(await t.call({ action: "write_post", network: "5000000000008", content: "hi" })).code).toBe("outside");
    okResult(await t.call({ action: "feed", network: "5000000000008" }));
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("says so plainly when the person is in no network", async () => {
    const t = setup({ routes: { "GET /pulse/api/allScopes": () => ({ json: { allScopes: { result: "failure", errorCode: "NO_NETWORKS_FOUND" } } }) } });
    expect(failed(await t.call({ action: "feed" })).code).toBe("no_network");
  });

  it("refuses a network the person isn't in", async () => {
    expect(failed(await setup({ level: "read" }).call({ action: "feed", network: "999" })).code).toBe("not_found");
  });
});

describe("zoho-connect: only inside the organisation", () => {
  it("reads in a partner network but changes nothing there", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "write_post", network: PARTNER, content: "hi" })).code).toBe("outside");
    expect(failed(await t.call({ action: "like", network: PARTNER, post: "5002" })).code).toBe("outside");
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("names only the organisation's own people", async () => {
    const t = setup({ clients: true });
    const r = failed(await t.call({ action: "private_post", content: SECRET, people: [COLLEAGUE, CLIENT] }));
    expect(r.code).toBe("outside");
    expect(r.details!.not_colleagues).toEqual([CLIENT]);
    for (const a of [
      { action: "add_task", board: "11", section: "1", title: "T", assignees: [CLIENT] },
      { action: "add_to_group", group: GROUP, people: [CLIENT] },
      { action: "add_event", title: "E", start: "2027-01-10", invite: [CLIENT] },
      { action: "write_comment", post: "5002", content: "x", private_to: [CLIENT] },
      { action: "update_task", task: "12", assign: [CLIENT] },
    ]) {
      expect(failed(await t.call(a)).code).toBe("outside");
    }
    expect(writes(t.z.calls)).toEqual([]);
  });

  it("leaves a group with clients in it alone, and its posts too", async () => {
    const t = setup({ clients: true });
    expect(failed(await t.call({ action: "write_post", group: CLIENT_GROUP, content: "hi" })).code).toBe("outside");
    expect(failed(await t.call({ action: "write_comment", post: "5003", content: "hi" })).code).toBe("outside");
    expect(failed(await t.call({ action: "share", post: "5002", group: CLIENT_GROUP })).code).toBe("outside");
    expect(writes(t.z.calls)).toEqual([]);
    okResult(await t.call({ action: "write_post", group: GROUP, content: "hi" }));
    okResult(await t.call({ action: "write_comment", post: "5001", content: "hi" }));
  });

  it("skips the group check when the network has no one from outside", async () => {
    const t = setup();
    okResult(await t.call({ action: "write_post", group: CLIENT_GROUP, content: "hi" }));
    expect(to(t.z.calls, "/groupMembers")).toEqual([]);
  });
});

describe("zoho-connect: only the person's own words", () => {
  it("edits their own post, never someone else's, and never touches its files", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "edit_post", post: "5002", content: "new" })).code).toBe("not_own");
    okResult(await t.call({ action: "edit_post", post: "5001", content: "new words", title: "T" }));
    const [u] = to(t.z.calls, "/updateStream");
    expect(u.params.get("streamId")).toBe("5001");
    expect(u.params.get("streamContent")).toBe("new words");
    expect([...u.params.keys()].sort()).toEqual(["scopeID", "streamContent", "streamId", "streamTitle", "version"]);
  });

  it("the same for comments, events and forum posts", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "edit_comment", comment: "6002", content: "x" })).code).toBe("not_own");
    expect(failed(await t.call({ action: "update_event", event: "7002", title: "x" })).code).toBe("not_own");
    expect(failed(await t.call({ action: "edit_forum_post", forum_post: "8002", title: "x" })).code).toBe("not_own");
    expect(writes(t.z.calls)).toEqual([]);
    okResult(await t.call({ action: "edit_comment", comment: "6001", content: "x" }));
    okResult(await t.call({ action: "update_event", event: "7001", title: "x" }));
    okResult(await t.call({ action: "edit_forum_post", forum_post: "8001", title: "x" }));
    expect(writes(t.z.calls).map((c) => c.url.pathname)).toEqual(["/pulse/api/updateComment", "/pulse/api/updateEvent", "/pulse/api/updateBlog"]);
  });

  it("publishes only the person's own forum drafts", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "publish_forum_post", forum_post: "8002" })).code).toBe("not_own");
    okResult(await t.call({ action: "publish_forum_post", forum_post: "8001" }));
    expect(writes(t.z.calls).map((c) => c.url.pathname)).toEqual(["/pulse/api/publishBlog"]);
  });

  it("never blanks a task's description", () => {
    expect(zohoConnectInput.safeParse({ action: "update_task", task: "12", description: "" }).success).toBe(false);
  });

  it("checks only groups for outsiders, not a post's board or town hall", async () => {
    const t = setup({ clients: true, routes: { "GET /pulse/api/v1/singleStream": () => ({ json: stream("5004", COLLEAGUE, { partition: { id: "11", type: "BOARD" } }) }) } });
    okResult(await t.call({ action: "write_comment", post: "5004", content: "on it" }));
    expect(to(t.z.calls, "/groupMembers")).toEqual([]);
  });

  it("updates anyone's task, one change at a time", async () => {
    const t = setup();
    expect(failed(await t.call({ action: "update_task", task: "12", title: "a", priority: "High" })).code).toBe("invalid_request");
    okResult(await t.call({ action: "update_task", task: "12", status: "in_progress" }));
    okResult(await t.call({ action: "update_task", task: "12", due: "2027-01-31T17:00" }));
    okResult(await t.call({ action: "complete_task", task: "12" }));
    const u = to(t.z.calls, "/updateTask");
    expect(u[0].params.get("status")).toBe("2");
    expect(Object.fromEntries(["eyear", "emonth", "edate", "ehour", "eminute"].map((k) => [k, u[1].params.get(k)]))).toEqual({ eyear: "2027", emonth: "1", edate: "31", ehour: "17", eminute: "0" });
    expect(u[2].params.get("status")).toBe("4");
  });
});

describe("zoho-connect: the caps", () => {
  it("stops posts and new items at the hourly cap; likes and edits don't count", async () => {
    const t = setup({ settings: { post_cap: "20" } });
    for (let i = 0; i < 20; i++) okResult(await t.call({ action: i % 2 ? "write_comment" : "write_post", ...(i % 2 ? { post: "5002" } : {}), content: `n${i}` }));
    okResult(await t.call({ action: "like", post: "5002" }));
    const r = failed(await t.call({ action: "add_task", board: "11", section: "1", title: "T" }));
    expect(r.code).toBe("post_limit");
    expect(r.details!.next_free).toBe(new Date(Date.UTC(2026, 11, 18, 16, 0, 0)).toISOString());
    t.advance(60 * 60 * 1000 + 1);
    okResult(await t.call({ action: "add_task", board: "11", section: "1", title: "T" }));
  });

  it("gives the place back when Connect clearly refused", async () => {
    const t = setup({ settings: { post_cap: "20" }, routes: { "POST /pulse/api/v2/addStream": () => ({ json: { addStream: { result: "failure", reason: "Access denied" } } }) } });
    for (let i = 0; i < 25; i++) expect(failed(await t.call({ action: "write_post", content: "x" })).code).toBe("no_access");
  });

  it("stops announcements, must-reads, reminders and town halls at the daily cap", async () => {
    const t = setup({ settings: { announce_cap: "3" } });
    okResult(await t.call({ action: "announce", group: GROUP, title: "Closed", content: "Office closed", until: "2027-01-02" }));
    okResult(await t.call({ action: "must_read", post: "5001", due: "2027-01-05" }));
    okResult(await t.call({ action: "remind_must_read", post: "5001" }));
    const r = failed(await t.call({ action: "create_town_hall", title: "Q1", start: "2027-01-10T15:00", end: "2027-01-10T16:00" }));
    expect(r.code).toBe("announce_limit");
    expect(r.details!.announcements_per_day).toBe(3);
    const [a] = to(t.z.calls, "/addAnnouncement");
    expect(a.params.get("isAnnouncement")).toBe("true");
    expect(a.params.get("partitionID")).toBe(GROUP);
    expect(a.params.get("expiryDate")).toBe("2");
    t.advance(24 * 60 * 60 * 1000 + 1);
    okResult(await t.call({ action: "create_town_hall", title: "Q1", start: "2027-01-10T15:00", end: "2027-01-10T16:00" }));
    expect([...to(t.z.calls, "/createTownhall")[0].params.keys()]).not.toContain("isPublic");
  });
});

describe("zoho-connect: posting, files and downloads", () => {
  it("sends changes as a form, not in the address, and schedules in Connect's fields", async () => {
    const t = setup();
    okResult(await t.call({ action: "write_post", group: GROUP, content: SECRET, at: "2026-12-24T09:05" }));
    const [p] = to(t.z.calls, "/v2/addStream");
    expect(p.url.search).toBe("");
    expect(p.params.get("streamContent")).toBe(SECRET);
    expect(p.params.get("partitionType")).toBe("GROUP");
    expect(["createdYear", "createdMonth", "createdDate", "createdHour", "createdMin"].map((k) => p.params.get(k))).toEqual(["2026", "12", "24", "9", "5"]);
  });

  it("uploads files for a post first, and refuses ones over 10 MB", async () => {
    const t = setup();
    okResult(await t.call({ action: "write_post", content: "see attached", files: slots("a.pdf", "b.pdf") }, sent(2)));
    expect(to(t.z.calls, "/v2/addStream")[0].params.get("fileIds")).toBe("900,901");
    expect(failed(await t.call({ action: "write_post", content: "x", files: slots("big.pdf") }, sent(1, Buffer.alloc(11 * 1024 * 1024)))).code).toBe("too_large");
    expect(failed(await t.call({ action: "write_post", content: "x", files: slots("a.pdf", "b.pdf") }, sent(1))).code).toBe("invalid_request");
  });

  it("attaches files up to 50 MB to a task it makes", async () => {
    const t = setup();
    const r = okResult(await t.call({ action: "add_task", board: "11", section: "1", title: "T", files: slots("big.zip") }, sent(1, Buffer.alloc(20 * 1024 * 1024))));
    expect(r.result).toMatchObject({ task: "9100", post: "9101", files_attached: true });
    const [att] = to(t.z.calls, "/addTaskAttachment");
    expect(att.url.searchParams.get("streamId")).toBe("9101");
    expect((att.body as FormData).getAll("attachment")).toHaveLength(1);
  });

  it("reads a time with an offset as the person's Connect clock, given their zone", async () => {
    const t = setup();
    okResult(await t.call({ action: "add_task", board: "11", section: "1", title: "T", due: "2026-12-22T15:00:00-05:00", time_zone: "America/Chicago" }));
    const p = to(t.z.calls, "/addTask")[0].params;
    expect(["eyear", "emonth", "edate", "ehour", "eminute"].map((k) => p.get(k))).toEqual(["2026", "12", "22", "14", "0"]);
    okResult(await t.call({ action: "add_task", board: "11", section: "1", title: "T", due: "2026-12-22T15:00" }));
    expect(to(t.z.calls, "/addTask")[1].params.get("ehour")).toBe("15");
    expect(failed(await t.call({ action: "add_task", board: "11", section: "1", title: "T", due: "2026-12-22T15:00Z" })).code).toBe("invalid_request");
    expect(to(t.z.calls, "/addTask")).toHaveLength(2);
  });

  it("finds uploaded files inside Connect's wrapper, and passes on why one wasn't kept", async () => {
    const t = setup({
      routes: {
        "POST /pulse/api/uploadFiles": () => ({ json: { uploadFiles: { uploadedFiles: [{ attachmentId: "900" }], notUploadedFiles: [{ fileIndex: 1, message: "File type not allowed" }] } } }),
      },
    });
    okResult(await t.call({ action: "write_post", content: "x", files: slots("a.txt") }, sent(1)));
    expect(to(t.z.calls, "/v2/addStream")[0].params.get("fileIds")).toBe("900");
    const f = failed(await t.call({ action: "write_post", content: "x", files: slots("a.txt", "b.exe") }, sent(2)));
    expect(f.code).toBe("zoho_rejected");
    expect(JSON.stringify(f)).toContain("File type not allowed");
  });

  it("finds a private post among the person's private posts, for editing and comments", async () => {
    const t = setup({
      clients: true,
      routes: {
        "GET /pulse/api/v1/singleStream": () => ({ json: {} }),
        "GET /pulse/api/privateStreams": (c) =>
          c.params.get("modifiedTime")
            ? { json: { modifiedTime: "2", streams: [{ id: "5009", type: "STATUS", author: { zuid: ME } }] } }
            : { json: { modifiedTime: "1", streams: [{ id: "5008", type: "STATUS", author: { zuid: ME } }] } },
      },
    });
    okResult(await t.call({ action: "edit_post", post: "5009", content: "new words" }));
    expect(to(t.z.calls, "/updateStream")[0].params.get("streamId")).toBe("5009");
    okResult(await t.call({ action: "write_comment", post: "5009", content: "hi" }));
    expect(to(t.z.calls, "/privateStreams")[0].params.get("commentLimit")).toBe("1");
    expect(failed(await t.call({ action: "edit_post", post: "5010", content: "x" })).code).toBe("not_found");
  });

  it("sends a comment or edit all in the address, and long words in the form", async () => {
    const t = setup();
    okResult(await t.call({ action: "write_comment", post: "5001", content: "hi" }));
    okResult(await t.call({ action: "edit_post", post: "5001", content: "new words" }));
    for (const [path, words, said] of [["/v2/addComment", "commentContent", "hi"], ["/updateStream", "streamContent", "new words"]]) {
      const [c] = to(t.z.calls, path);
      expect(c.url.searchParams.get("streamId")).toBe("5001");
      expect(c.url.searchParams.get(words)).toBe(said);
      expect(c.body).toBe("");
    }
    const long = "x".repeat(7000);
    okResult(await t.call({ action: "write_comment", post: "5001", content: long }));
    const c = to(t.z.calls, "/v2/addComment")[1];
    expect(c.url.searchParams.get("streamId")).toBe("5001");
    expect(c.url.searchParams.has("commentContent")).toBe(false);
    expect(new URLSearchParams(c.body as string).get("commentContent")).toBe(long);
  });

  it("calls an empty download nothing, not a file", async () => {
    const t = setup({ level: "read", routes: { "GET /connect/downloadFile.do": () => ({ bytes: Buffer.alloc(0) }) } });
    expect(failed(await t.call({ action: "download", file: "327" })).code).toBe("not_found");
  });

  it("says when the network has switched an app off", async () => {
    const t = setup({ level: "read", routes: { "GET /pulse/api/searchFiles": () => ({ json: { result: "failure", errorCode: "15006", reason: "Files has been disabled in this network." } }) } });
    expect(failed(await t.call({ action: "search", in: "files", query: "cx" })).code).toBe("zoho_forbidden");
  });

  it("reads uploaded files given as plain ids", async () => {
    const t = setup({ routes: { "POST /pulse/api/uploadFiles": () => ({ json: { uploadFiles: { uploadedFiles: ["950"] } } }) } });
    okResult(await t.call({ action: "private_post", content: "x", people: [COLLEAGUE], files: slots("cx.txt") }, sent(1)));
    expect(to(t.z.calls, "/addPrivatePost")[0].params.get("fileIds")).toBe("950");
  });

  it("gives back the ids of what it makes", async () => {
    const t = setup({ routes: { "POST /pulse/api/addBoard": () => ({ json: { addBoard: { board: { id: "77", name: "B", sections: [{ id: "78", name: "To do" }] } } } }) } });
    const b = okResult(await t.call({ action: "create_board", name: "B" }));
    expect(b.result).toMatchObject({ board: "77", sections: [{ section: "78", name: "To do" }] });
  });

  it("adds a section at the end of the board", async () => {
    const t = setup();
    okResult(await t.call({ action: "add_section", board: "11", name: "Done" }));
    expect(to(t.z.calls, "/addBoardSection")[0].params.get("position")).toBe("2");
  });

  it("downloads only from the person's own Connect", async () => {
    const t = setup({ level: "read" });
    const r = okResult(await t.call({ action: "download", url: "/pulse/viewFile.do?id=1" }));
    expect(r.files![0]).toEqual({ ext: "pdf", bytes: Buffer.from("%PDF-1") });
    expect(failed(await t.call({ action: "download", url: "https://evil.example/pulse/viewFile.do" })).code).toBe("invalid_request");
    expect(failed(await t.call({ action: "download", url: "//evil.example/x" })).code).toBe("invalid_request");
  });

  it("never sends one of Connect's own actions dressed as a download", async () => {
    const t = setup();
    for (const url of [
      "/pulse/api/deleteStream?scopeID=3000000000008&streamId=5002",
      "https://connect.zoho.com/pulse/api/addAnnouncement?partitionID=1",
      "/pulse/API/deleteArticle?articleId=1",
      "/pulse/%61pi/deleteStream?streamId=1",
      "/pulse/viewFile.do/../api/deleteStream",
      "/community/api/deleteArticle",
      "/pulse/sendDraftReminder",
    ]) {
      expect(failed(await t.call({ action: "download", url })).code).toBe("invalid_request");
    }
    // Only the person's networks were looked up; nothing else was sent.
    expect(t.z.calls.map((c) => c.url.pathname)).toEqual(["/pulse/api/allScopes"]);
  });

  it("downloads a file by its id through Connect's own download page", async () => {
    const t = setup({ level: "read", routes: { "GET /connect/downloadFile.do": () => ({ bytes: Buffer.from("hello"), headers: { "content-disposition": 'attachment; filename="cx.txt"' } }) } });
    const r = okResult(await t.call({ action: "download", file: "327" }));
    expect(r.files![0]).toEqual({ ext: "txt", bytes: Buffer.from("hello") });
    const [c] = t.z.calls.filter((x) => x.url.pathname === "/connect/downloadFile.do");
    expect(Object.fromEntries(c.url.searchParams)).toEqual({ fileId: "327", scopeID: "3000000000008" });
    expect(failed(await t.call({ action: "download" })).code).toBe("invalid_request");
  });

  it("reads Connect's refusal of a download as a refusal, not a file", async () => {
    const t = setup({ routes: { "GET /pulse/viewFile.do": () => ({ json: { result: "failure", reason: "Access denied" } }) } });
    expect(failed(await t.call({ action: "download", url: "/pulse/viewFile.do?id=1" })).code).toBe("no_access");
  });

  it("says a task was made even when its files couldn't be attached, and keeps it counted", async () => {
    const t = setup({ settings: { post_cap: "20" }, routes: { "POST /pulse/api/addTaskAttachment": () => ({ status: 429, json: {} }) } });
    const r = okResult(await t.call({ action: "add_task", board: "11", section: "1", title: "T", files: slots("a.pdf") }, sent(1)));
    expect(r.result.files_attached).toBe(false);
    expect(r.result.attach_failed.reason).toBe("rate_limited");
    for (let i = 0; i < 19; i++) okResult(await t.call({ action: "write_post", content: "x" }));
    expect(failed(await t.call({ action: "write_post", content: "x" })).code).toBe("post_limit");
  });

  it("makes groups as ordinary groups, and adds people only as members", async () => {
    const t = setup();
    okResult(await t.call({ action: "create_group", name: "Book club", members: [COLLEAGUE] }));
    okResult(await t.call({ action: "add_to_group", group: GROUP, people: [COLLEAGUE] }));
    expect([...to(t.z.calls, "/addGroup")[0].params.keys()].sort()).toEqual(["isPrivate", "name", "scopeID", "userIds"]);
    expect([...to(t.z.calls, "/addUsersToGroup")[0].params.keys()].sort()).toEqual(["memberIds", "partitionId", "scopeID"]);
  });

  it("publishes, unpublishes and tags articles, and makes empty manuals", async () => {
    const t = setup();
    okResult(await t.call({ action: "create_manual", name: "Handbook" }));
    okResult(await t.call({ action: "publish_article", article: "15", publish: false }));
    okResult(await t.call({ action: "tag_article", article: "15", tag: "16" }));
    expect(to(t.z.calls, "/publishArticle")[0].params.get("isPublish")).toBe("false");
    expect(to(t.z.calls, "/addPage")[0].params.get("name")).toBe("Handbook");
  });
});

describe("zoho-connect: failures and the log", () => {
  it("reads a refusal inside a 200 as one", async () => {
    const t = setup({ routes: { "POST /pulse/api/addBoard": () => ({ json: { addBoard: { result: "failure", errorCode: "CREATE_BOARD_LIMIT_NATIVEAPI" } } }) } });
    const r = failed(await t.call({ action: "create_board", name: "B" }));
    expect(r.code).toBe("zoho_rejected");
    expect(r.details!.zoho_says).toContain("CREATE_BOARD_LIMIT_NATIVEAPI");
  });

  it("drops a refused access so the next request renews it", async () => {
    const t = setup({ routes: { "GET /pulse/api/v1/recentStreams": () => ({ status: 401, json: { code: "INVALID_OAUTHTOKEN" } }) } });
    expect(failed(await t.call({ action: "feed" })).code).toBe("zoho_refused");
    expect(t.rejected).toHaveBeenCalled();
  });

  it("names Connect's per-minute limit", async () => {
    const t = setup({ routes: { "GET /pulse/api/v1/recentStreams": () => ({ status: 429, json: {} }) } });
    expect(failed(await t.call({ action: "feed" })).code).toBe("rate_limited");
  });

  it("asks about the person's networks once in a while, not every time", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) okResult(await t.call({ action: "feed" }));
    expect(to(t.z.calls, "/allScopes")).toHaveLength(1);
    t.advance(11 * 60 * 1000);
    okResult(await t.call({ action: "feed" }));
    expect(to(t.z.calls, "/allScopes")).toHaveLength(2);
  });

  it("never logs what posts say", async () => {
    const t = setup({ clients: true });
    await t.call({ action: "write_post", content: SECRET, group: GROUP });
    await t.call({ action: "post", post: "5002" });
    await t.call({ action: "edit_post", post: "5002", content: SECRET });
    const logged = JSON.stringify([...t.log.info.mock.calls, ...t.log.warn.mock.calls]);
    expect(logged).not.toContain(SECRET);
  });
});
