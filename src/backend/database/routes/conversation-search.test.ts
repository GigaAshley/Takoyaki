/**
 * Tests for POST /conversation-search.
 *
 * Each mocked host is a throwaway home folder holding real transcripts; the
 * host's commands run for real in a local shell with HOME pointed at it. So
 * every request goes through the real search index (search-index.py, catch-up,
 * the conversation's own bubble rules, query) and the real cancelled-message
 * pass — only the network, the database and the frontmatter reads are mocked.
 *
 *   T-01  empty JWT (mockUserId=null) → 401 from auth middleware
 *   T-02  { query: "" } → 200 { results: [], hasMore: false } — no host work
 *   T-03  aggregation across 2 hosts
 *   T-04  results sorted by transcriptMtime desc (recency-first, D-10)
 *   T-05  offset/limit slicing
 *   T-06  one host's commands fail → other host's rows still returned, skip logged
 *   T-07  one host never answers within PER_HOST_TIMEOUT_MS → [] for it, 200
 *   T-08  isArchived true for agents only in identities-archive
 *   T-09  shell-injection safety: query with metacharacters creates nothing
 *   T-10  query > MAX_QUERY_LEN (500) → 400 { error: "query_too_long" }
 *   T-11  every result row has the fields the frontend expects
 *   T-12  only the agent's newest /id file is searched
 *   T-13  a message said after the last search is found by the next one
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------------------
// Auth manager mock — flips between authenticated and 401 via mockUserId
// ---------------------------------------------------------------------------

let mockUserId: string | null = "test-user";

vi.mock("../../utils/auth-manager.js", () => {
  const AuthManager = {
    getInstance: () => ({
      createAuthMiddleware: () =>
        (
          req: express.Request,
          res: express.Response,
          next: express.NextFunction,
        ) => {
          if (mockUserId === null) {
            return res.status(401).json({ error: "Unauthorized" });
          }
          (req as express.Request & { userId: string }).userId = mockUserId;
          next();
        },
    }),
  };
  return { AuthManager };
});

// ---------------------------------------------------------------------------
// Logger mock — silent, with the warn/debug calls the tests assert on.
// ---------------------------------------------------------------------------

const { systemLoggerWarnMock, systemLoggerDebugMock, sshLoggerWarnMock } = vi.hoisted(() => ({
  systemLoggerWarnMock: vi.fn(),
  systemLoggerDebugMock: vi.fn(),
  sshLoggerWarnMock: vi.fn(),
}));

vi.mock("../../utils/logger.js", () => ({
  sshLogger: { error: vi.fn(), info: vi.fn(), warn: sshLoggerWarnMock, debug: vi.fn() },
  databaseLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  systemLogger: {
    error: vi.fn(),
    info: vi.fn(),
    warn: systemLoggerWarnMock,
    debug: systemLoggerDebugMock,
  },
}));

// ---------------------------------------------------------------------------
// Database — the caller's host list comes from SimpleDBOps.select
// ---------------------------------------------------------------------------

vi.mock("drizzle-orm", () => ({
  eq: () => ({ __type: "eq" }),
  and: (...c: unknown[]) => ({ __type: "and", c }),
}));

vi.mock("../db/schema.js", () => ({
  hosts: {
    id: { _colName: "id" },
    userId: { _colName: "userId" },
    name: { _colName: "name" },
    ip: { _colName: "ip" },
    enableSsh: { _colName: "enableSsh" },
    terminalConfig: { _colName: "terminalConfig" },
  },
  users: { id: { _colName: "id" } },
}));

vi.mock("../db/index.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    limit: () => [],
    all: () => [],
  };
  return { db: chain };
});

const simpleDbSelectMock = vi.fn();

vi.mock("../../utils/simple-db-ops.js", () => ({
  SimpleDBOps: {
    select: (...args: unknown[]) => simpleDbSelectMock(...args),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    isUserDataUnlocked: () => true,
  },
}));

// ---------------------------------------------------------------------------
// SSH — each host is a home folder; its commands run locally against it.
// ---------------------------------------------------------------------------

const resolveHostByIdMock = vi.fn();
const connectOneShotMock = vi.fn();
const execMock = vi.fn();
const execStdinMock = vi.fn();

vi.mock("../../ssh/host-resolver.js", () => ({
  resolveHostById: (hostId: number, userId: string) => resolveHostByIdMock(hostId, userId),
}));

vi.mock("../../ssh/ssh-one-shot.js", () => ({
  connectOneShot: (host: unknown, timeout: number) => connectOneShotMock(host, timeout),
}));

vi.mock("../../ssh/tmux-helper.js", () => ({
  execCommand: (conn: unknown, cmd: string) => execMock(conn, cmd),
  execCommandWithStdin: (conn: unknown, cmd: string, stdin: Buffer) => execStdinMock(conn, cmd, stdin),
}));

interface FakeConn {
  hostId: number;
  home: string;
  end: () => void;
}

/** Run a host command locally with HOME at the host's folder — the shape of an SSH exec. */
function runOnHost(conn: FakeConn, cmd: string, stdin?: Buffer): string {
  const r = spawnSync("bash", ["-c", cmd], {
    input: stdin,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: conn.home },
    maxBuffer: 256 * 1024 * 1024,
  });
  const out = r.stdout.toString("utf8");
  if (r.status !== 0 && out === "") throw new Error(r.stderr.toString("utf8") || `exit ${r.status}`);
  return out.trim();
}

// ---------------------------------------------------------------------------
// Frontmatter reads (the visibility gate) — mocked per identity
// ---------------------------------------------------------------------------

const { readIdentityFileMock, readRoleFileByNameMock, readIdentityBatchMock, readRoleBatchMock } =
  vi.hoisted(() => ({
    readIdentityFileMock: vi.fn(),
    readRoleFileByNameMock: vi.fn(),
    readIdentityBatchMock: vi.fn(),
    readRoleBatchMock: vi.fn(),
  }));

vi.mock("../../claude-session/search-frontmatter-batch.js", () => ({
  readIdentityFrontmattersBatch: (conn: unknown, keys: string[], archived: ReadonlySet<string>) =>
    readIdentityBatchMock(conn, keys, archived),
  readRoleFrontmattersBatch: (conn: unknown, roles: string[]) => readRoleBatchMock(conn, roles),
}));

function installDelegatingBatchMocks(): void {
  readIdentityBatchMock.mockImplementation(async (conn: unknown, keys: string[]) => {
    const out = new Map<string, string>();
    for (const k of keys) out.set(k, (await readIdentityFileMock(conn, k)).markdown);
    return out;
  });
  readRoleBatchMock.mockImplementation(async (conn: unknown, roles: string[]) => {
    const out = new Map<string, { markdown: string; archived: boolean }>();
    for (const r of roles) {
      out.set(r, { markdown: (await readRoleFileByNameMock(conn, r)).markdown, archived: false });
    }
    return out;
  });
}

const { getUsernameForUserIdMock } = vi.hoisted(() => ({
  getUsernameForUserIdMock: vi.fn(),
}));

vi.mock("../../utils/host-user-counter.js", () => ({
  getUsernameForUserId: (userId: string) => getUsernameForUserIdMock(userId),
  isHostMultiUser: vi.fn().mockResolvedValue(false),
}));

// ---------------------------------------------------------------------------
// Import router AFTER all mocks are declared
// ---------------------------------------------------------------------------

import conversationSearchRoutes, { relayHitShown } from "./conversation-search.js";

// ---------------------------------------------------------------------------
// Host folders and transcripts
// ---------------------------------------------------------------------------

const homes = new Map<number, string>();

function homeFor(hostId: number): string {
  let h = homes.get(hostId);
  if (!h) {
    h = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `conv-search-h${hostId}-`)));
    homes.set(hostId, h);
  }
  return h;
}

const idLine = (name: string) =>
  JSON.stringify({
    type: "user",
    message: { role: "user", content: `<command-name>/id</command-name>\n<command-args>${name}</command-args>` },
  });

function jsonlLine(content: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content } });
}

/** Write an agent's transcript on a host: its /id load, then `lines`. */
function seedAgent(
  hostId: number,
  name: string,
  lines: string[],
  opts: { archived?: boolean; mtime?: number; file?: string } = {},
): string {
  const home = homeFor(hostId);
  fs.mkdirSync(path.join(home, "fleet", opts.archived ? "identities-archive" : "identities", name), {
    recursive: true,
  });
  const launch = `${home}/fleet/identities/${name}/workspace`;
  const dir = path.join(home, ".claude", "projects", launch.replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, opts.file ?? "t.jsonl");
  fs.writeFileSync(file, [idLine(name), ...lines].join("\n") + "\n");
  if (opts.mtime !== undefined) fs.utimesSync(file, opts.mtime, opts.mtime);
  return file;
}

/** One user message per hit, grouped into each agent's transcript (newest mtime wins). */
function seedHits(
  hostId: number,
  hits: Array<{ identityKey: string; mtime: number; content: string; isArchived?: boolean }>,
): void {
  const byAgent = new Map<string, { lines: string[]; mtime: number; archived: boolean }>();
  for (const h of hits) {
    const e = byAgent.get(h.identityKey) ?? { lines: [], mtime: 0, archived: h.isArchived === true };
    e.lines.push(jsonlLine(h.content));
    e.mtime = Math.max(e.mtime, h.mtime);
    byAgent.set(h.identityKey, e);
  }
  for (const [name, e] of byAgent) seedAgent(hostId, name, e.lines, { archived: e.archived, mtime: e.mtime });
}

function hostRow(id: number, name: string, terminalConfig: string | null = null) {
  return { id, name, enableSsh: true, terminalConfig };
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

function httpPostJson(
  server: http.Server,
  urlPath: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: urlPath,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let parsed: unknown = text;
          const ct = res.headers["content-type"] || "";
          if (typeof ct === "string" && ct.includes("application/json")) {
            try {
              parsed = JSON.parse(text);
            } catch {
              /* leave as text */
            }
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

type Rows = { results: Array<Record<string, unknown>>; hasMore: boolean };

async function searchFor(query: string, extra: Record<string, unknown> = {}) {
  const res = await httpPostJson(server, "/conversation-search", { query, ...extra });
  return { status: res.status, body: res.body as Rows };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let server: http.Server;

beforeEach(() => {
  vi.clearAllMocks();
  mockUserId = "test-user";
  simpleDbSelectMock.mockResolvedValue([]);
  resolveHostByIdMock.mockImplementation(async (hostId: number) => ({
    id: hostId,
    ip: `10.0.0.${hostId}`,
    port: 22,
    username: "ubuntu",
  }));
  connectOneShotMock.mockImplementation(async (host: { id: number }) => ({
    hostId: host.id,
    home: homeFor(host.id),
    end: vi.fn(),
  }));
  execMock.mockImplementation(async (conn: FakeConn, cmd: string) => runOnHost(conn, cmd));
  execStdinMock.mockImplementation(async (conn: FakeConn, cmd: string, stdin: Buffer) =>
    runOnHost(conn, cmd, stdin),
  );
  readIdentityFileMock.mockResolvedValue({ markdown: "" });
  readRoleFileByNameMock.mockResolvedValue({ markdown: "" });
  installDelegatingBatchMocks();
  getUsernameForUserIdMock.mockResolvedValue("test-user");
  systemLoggerWarnMock.mockReset();
  systemLoggerDebugMock.mockReset();
  sshLoggerWarnMock.mockReset();

  const app = express();
  app.use("/conversation-search", conversationSearchRoutes);
  server = http.createServer(app);
  server.listen(0);
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const h of homes.values()) fs.rmSync(h, { recursive: true, force: true });
  homes.clear();
});

// ===========================================================================

describe("POST /conversation-search — auth gate", () => {
  it("T-01: returns 401 when caller is unauthenticated", async () => {
    mockUserId = null;
    const res = await httpPostJson(server, "/conversation-search", { query: "anything" });
    expect(res.status).toBe(401);
  });
});

describe("POST /conversation-search — empty query short-circuit", () => {
  it("T-02: empty query returns 200 { results: [], hasMore: false } and does NOT fan out", async () => {
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a")]);
    const res = await searchFor("");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [], hasMore: false });
    expect(resolveHostByIdMock).not.toHaveBeenCalled();
    expect(connectOneShotMock).not.toHaveBeenCalled();
    expect(execStdinMock).not.toHaveBeenCalled();
  });

  it("T-02b: whitespace-only query is treated as empty (trimmed)", async () => {
    const res = await searchFor("   \t  ");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [], hasMore: false });
    expect(execStdinMock).not.toHaveBeenCalled();
  });
});

describe("POST /conversation-search — aggregation, sort, isArchived, row shape", () => {
  it("T-03/T-04/T-08/T-11: aggregates rows across 2 hosts, sorts by mtime desc, flags isArchived, emits every field", async () => {
    simpleDbSelectMock.mockResolvedValue([
      hostRow(1, "host-a", JSON.stringify({ autoTmux: true })),
      hostRow(2, "host-b"),
      hostRow(3, "host-no-tmux", JSON.stringify({ autoTmux: false })),
    ]);
    seedHits(1, [
      { identityKey: "alice", mtime: 100, content: "apple pie is good" },
      { identityKey: "bob", mtime: 300, content: "apple pie tastes great", isArchived: true },
    ]);
    seedHits(2, [
      { identityKey: "alice", mtime: 200, content: "apple varieties" },
      { identityKey: "bob", mtime: 400, content: "apple orchard tour", isArchived: true },
    ]);
    seedHits(3, [{ identityKey: "carol", mtime: 500, content: "apple never searched" }]);

    const { status, body } = await searchFor("apple");
    expect(status).toBe(200);
    expect(body.hasMore).toBe(false);
    expect(body.results).toHaveLength(4);
    expect(body.results.map((r) => r.transcriptMtime)).toEqual([400_000, 300_000, 200_000, 100_000]);

    for (const row of body.results) {
      expect(row.isArchived).toBe(row.identityKey === "bob");
      for (const field of [
        "transcriptPath",
        "transcriptMtime",
        "identityKey",
        "hostId",
        "hostName",
        "aiTitle",
        "snippet",
        "hitStart",
        "hitLength",
        "isArchived",
        "tmuxSessionName",
      ]) {
        expect(row).toHaveProperty(field);
      }
      expect(row.tmuxSessionName).toBe(row.identityKey);
      expect(row.aiTitle).toBeNull();
      expect((row.snippet as string).toLowerCase()).toContain("apple");
    }
    expect(new Set(body.results.map((r) => r.hostName))).toEqual(new Set(["host-a", "host-b"]));
  });
});

describe("POST /conversation-search — one history file per identity", () => {
  it("T-12: identity with 3 /id files in its folder → only the newest is searched, one row", async () => {
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a")]);
    seedAgent(1, "george", [jsonlLine("forearm oldest")], { file: "a.jsonl", mtime: 1000 });
    seedAgent(1, "george", [jsonlLine("forearm middle")], { file: "b.jsonl", mtime: 2000 });
    const newest = seedAgent(1, "george", [jsonlLine("forearm newest")], { file: "c.jsonl", mtime: 3000 });
    const { body } = await searchFor("forearm");
    expect(body.results.map((r) => r.transcriptPath)).toEqual([newest]);
    expect(body.results[0]).toMatchObject({ identityKey: "george", snippet: "forearm newest" });
  });
});

describe("POST /conversation-search — offset/limit slicing", () => {
  beforeEach(() => {
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a")]);
    seedHits(1, [
      { identityKey: "a", mtime: 4, content: "row A apple" },
      { identityKey: "b", mtime: 3, content: "row B apple" },
      { identityKey: "c", mtime: 2, content: "row C apple" },
      { identityKey: "d", mtime: 1, content: "row D apple" },
    ]);
  });

  it("T-05: offset=1, limit=2 returns rows [1..3) and hasMore=true when more remain", async () => {
    const { body } = await searchFor("apple", { offset: 1, limit: 2 });
    expect(body.results.map((r) => r.transcriptMtime)).toEqual([3_000, 2_000]);
    expect(body.hasMore).toBe(true);
  });

  it("T-05b: offset beyond total returns [] with hasMore=false", async () => {
    const { body } = await searchFor("apple", { offset: 100, limit: 20 });
    expect(body).toEqual({ results: [], hasMore: false });
  });
});

describe("POST /conversation-search — per-host failure isolation", () => {
  beforeEach(() => {
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a"), hostRow(2, "host-b")]);
    seedHits(1, [{ identityKey: "a", mtime: 5, content: "apple lost" }]);
    seedHits(2, [{ identityKey: "a", mtime: 5, content: "apple survivor" }]);
  });

  it("T-06: one host's commands fail → other host's rows still returned, and the skip is logged", async () => {
    execStdinMock.mockImplementation(async (conn: FakeConn, cmd: string, stdin: Buffer) => {
      if (conn.hostId === 1) throw new Error("host-a exploded");
      return runOnHost(conn, cmd, stdin);
    });
    const { status, body } = await searchFor("apple");
    expect(status).toBe(200);
    expect(body.results.map((r) => r.snippet)).toEqual(["apple survivor"]);
    const skip = sshLoggerWarnMock.mock.calls.find(
      (c) => (c[1] as { operation?: string })?.operation === "conversation_search_host_skip",
    );
    expect(skip?.[1]).toMatchObject({ hostId: 1, error: "host-a exploded" });
  });

  it("T-07: one host stalls forever → that host times out and the endpoint still returns 200", async () => {
    // Its own host id: a catch-up that never ends holds its machine's queue.
    simpleDbSelectMock.mockResolvedValue([hostRow(7, "host-stuck"), hostRow(2, "host-b")]);
    execStdinMock.mockImplementation(async (conn: FakeConn, cmd: string, stdin: Buffer) => {
      if (conn.hostId === 7) return new Promise<string>(() => {});
      return runOnHost(conn, cmd, stdin);
    });
    process.env.CONVERSATION_SEARCH_PER_HOST_TIMEOUT_MS = "1500";
    try {
      const { status, body } = await searchFor("apple");
      expect(status).toBe(200);
      expect(body.results.map((r) => r.snippet)).toEqual(["apple survivor"]);
    } finally {
      delete process.env.CONVERSATION_SEARCH_PER_HOST_TIMEOUT_MS;
    }
  }, 10_000);
});

describe("POST /conversation-search — shell-injection safety", () => {
  it("T-09: a query with shell metacharacters creates nothing and never reaches a command line", async () => {
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a")]);
    seedHits(1, [{ identityKey: "a", mtime: 5, content: "nothing to see" }]);
    const canaryPath = `/tmp/OWNED-${Date.now().toString(16)}${Math.floor(Math.random() * 1e9).toString(16)}`;
    const evil = `foo'; touch ${canaryPath}; #"$(touch ${canaryPath})`;
    const { status } = await searchFor(evil);
    expect(status).toBe(200);
    expect(fs.existsSync(canaryPath)).toBe(false);
    for (const call of [...execStdinMock.mock.calls, ...execMock.mock.calls]) {
      expect(call[1] as string).not.toContain(canaryPath);
    }
  });
});

describe("POST /conversation-search — query length cap", () => {
  it("T-10: query > 500 chars returns 400 { error: 'query_too_long' }", async () => {
    const res = await httpPostJson(server, "/conversation-search", { query: "x".repeat(501) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: "query_too_long" });
    expect(execStdinMock).not.toHaveBeenCalled();
  });

  it("T-10b: query exactly 500 chars is accepted", async () => {
    const { status } = await searchFor("x".repeat(500));
    expect(status).toBe(200);
  });
});

describe("POST /conversation-search — always current", () => {
  it("T-13: a message said after the last search is found by the next one", async () => {
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a")]);
    const file = seedAgent(1, "alice", [jsonlLine("hello")]);
    expect((await searchFor("aetna")).body.results).toEqual([]);
    fs.appendFileSync(file, jsonlLine("call Aetna about the alternate ID") + "\n");
    const { body } = await searchFor("aetna");
    expect(body.results.map((r) => r.snippet)).toEqual(["call Aetna about the alternate ID"]);
  });
});

// ===========================================================================
// Visibility gate, row look, passages, hidden and cancelled messages
// ===========================================================================

describe("Phase 129: search-surface visibility gate", () => {
  const identityFrontmatterMap = new Map<string, string>();
  const roleFrontmatterMap = new Map<string, string>();

  function mockSearchWithIdentityUsers(
    identityKey: string,
    opts: { identityUsers?: string[]; roleName?: string; roleUsers?: string[] } = {},
  ): void {
    const { identityUsers, roleName, roleUsers } = opts;
    const identityLines: string[] = ["---"];
    if (roleName) identityLines.push(`roles: ${roleName}`);
    if (identityUsers && identityUsers.length > 0) {
      identityLines.push(`users: [${identityUsers.map((u) => JSON.stringify(u)).join(", ")}]`);
    }
    identityLines.push("---", "", `# ${identityKey}`, "");
    identityFrontmatterMap.set(identityKey, identityLines.join("\n"));
    if (roleName) {
      const roleLines: string[] = ["---"];
      if (roleUsers && roleUsers.length > 0) {
        roleLines.push(`users: [${roleUsers.map((u) => JSON.stringify(u)).join(", ")}]`);
      }
      roleLines.push("---", "", `# role: ${roleName}`, "");
      roleFrontmatterMap.set(roleName, roleLines.join("\n"));
    }
    readIdentityFileMock.mockImplementation(async (_conn: unknown, key: string) => ({
      markdown: identityFrontmatterMap.get(key) ?? "",
    }));
    readRoleFileByNameMock.mockImplementation(async (_conn: unknown, name: string) => ({
      markdown: roleFrontmatterMap.get(name) ?? "",
    }));
  }

  const as = (username: string) => {
    mockUserId = `uid-${username}`;
    getUsernameForUserIdMock.mockResolvedValue(username);
  };

  beforeEach(() => {
    identityFrontmatterMap.clear();
    roleFrontmatterMap.clear();
    simpleDbSelectMock.mockResolvedValue([hostRow(1, "host-a")]);
  });

  it("Test A: no users:[] on any identity — all hits surface (D-3 fallback preserved)", async () => {
    mockSearchWithIdentityUsers("muffin");
    mockSearchWithIdentityUsers("scone");
    seedHits(1, [
      { identityKey: "muffin", mtime: 200, content: "cheese platter" },
      { identityKey: "scone", mtime: 100, content: "cheese and crackers" },
    ]);
    as("user");
    const { body } = await searchFor("cheese");
    expect(body.results.map((r) => r.identityKey).sort()).toEqual(["muffin", "scone"]);
  });

  it("Test B: identity users:[user] — user sees muffin; riley sees nothing from muffin", async () => {
    mockSearchWithIdentityUsers("muffin", { identityUsers: ["user"] });
    mockSearchWithIdentityUsers("scone");
    seedHits(1, [
      { identityKey: "muffin", mtime: 200, content: "cheese platter" },
      { identityKey: "scone", mtime: 100, content: "cheese and crackers" },
    ]);
    as("user");
    expect((await searchFor("cheese")).body.results.map((r) => r.identityKey).sort()).toEqual(["muffin", "scone"]);
    as("riley");
    expect((await searchFor("cheese")).body.results.map((r) => r.identityKey)).toEqual(["scone"]);
  });

  it("Test C: role users:[user] (identity untagged) — riley sees nothing under that role", async () => {
    mockSearchWithIdentityUsers("muffin", { roleName: "coordinator", roleUsers: ["user"] });
    seedHits(1, [{ identityKey: "muffin", mtime: 200, content: "cheese platter" }]);
    as("user");
    expect((await searchFor("cheese")).body.results.map((r) => r.identityKey)).toEqual(["muffin"]);
    as("riley");
    expect((await searchFor("cheese")).body.results).toHaveLength(0);
  });

  it("Test D: archived identity with users:[user] — riley sees nothing from it", async () => {
    mockSearchWithIdentityUsers("stale-muffin", { identityUsers: ["user"] });
    seedHits(1, [{ identityKey: "stale-muffin", mtime: 500, content: "cheese archived", isArchived: true }]);
    as("user");
    const rows = (await searchFor("cheese")).body.results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ identityKey: "stale-muffin", isArchived: true });
    as("riley");
    expect((await searchFor("cheese")).body.results).toHaveLength(0);
  });

  it("Test E: many hits across 3 identities → ONE batched identity read naming each once", async () => {
    for (const k of ["alpha", "beta", "gamma"]) mockSearchWithIdentityUsers(k);
    const hits = [];
    for (let i = 0; i < 20; i++) {
      hits.push({ identityKey: ["alpha", "beta", "gamma"][i % 3], mtime: 1000 - i, content: `cheese ${i}` });
    }
    seedHits(1, hits);
    as("user");
    readIdentityBatchMock.mockClear();
    const { status } = await searchFor("cheese");
    expect(status).toBe(200);
    expect(readIdentityBatchMock).toHaveBeenCalledTimes(1);
    expect([...readIdentityBatchMock.mock.calls[0][1]].sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(readIdentityFileMock.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("Test F: batched frontmatter read throws → the host's hits are DROPPED + search_gate_read_error logged", async () => {
    mockSearchWithIdentityUsers("scone");
    seedHits(1, [
      { identityKey: "muffin", mtime: 200, content: "cheese platter" },
      { identityKey: "scone", mtime: 100, content: "cheese and crackers" },
    ]);
    readIdentityFileMock.mockImplementation(async (_conn: unknown, key: string) => {
      if (key === "muffin") throw new Error("permission denied on identity file read");
      return { markdown: identityFrontmatterMap.get(key) ?? "" };
    });
    as("user");
    const { status, body } = await searchFor("cheese");
    expect(status).toBe(200);
    expect(body.results).toHaveLength(0);
    const warn = systemLoggerWarnMock.mock.calls.find(
      (c) => (c[1] as { operation?: string })?.operation === "search_gate_read_error",
    );
    expect(warn).toBeTruthy();
  });

  it("Test H: rows carry the sidebar look — task, roles with display names, role hue, avatar", async () => {
    identityFrontmatterMap.set("muffin", "---\nroles: baker\ndisplayName: Muffin\ntask: Proof the dough\n---\n");
    identityFrontmatterMap.set("scone", "---\nroles: baker\ndisplayName: Scone\ntask: Old bake\n---\n");
    roleFrontmatterMap.set("baker", "---\ndisplayName: Bakery\ncolorHue: '324'\navatar: baker.webp\n---\n");
    readIdentityFileMock.mockImplementation(async (_c: unknown, key: string) => ({
      markdown: identityFrontmatterMap.get(key) ?? "",
    }));
    readRoleFileByNameMock.mockImplementation(async (_c: unknown, name: string) => ({
      markdown: roleFrontmatterMap.get(name) ?? "",
    }));
    seedHits(1, [
      { identityKey: "muffin", mtime: 200, content: "cheese platter" },
      { identityKey: "scone", mtime: 100, content: "cheese scone", isArchived: true },
    ]);
    as("user");
    const { body } = await searchFor("cheese");
    const byKey = Object.fromEntries(body.results.map((r) => [r.identityKey, r]));
    expect(byKey.muffin).toMatchObject({
      displayName: "Muffin",
      task: "Proof the dough",
      colorHue: 324,
      roles: [{ slug: "baker", displayName: "Bakery" }],
      avatarUrl: "/identities/muffin/avatar?hostId=1",
    });
    expect([...readIdentityBatchMock.mock.calls[0][2]]).toEqual(["scone"]);
    expect(byKey.scone).toMatchObject({
      displayName: "Scone",
      task: "Old bake",
      colorHue: 324,
      avatarUrl: "/roles/baker/avatar?hostId=1",
    });
  });

  it("Test I: rows carry passages — only bubbles the conversation shows, speaker-labelled, with a match count", async () => {
    mockSearchWithIdentityUsers("muffin");
    seedAgent(1, "muffin", [
      JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text: "Skill body mentions cheese" }] } }),
      jsonlLine("cheese platter"),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "cheese.txt" }] } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "I like cheese too" }] } }),
    ]);
    as("user");
    const row = (await searchFor("cheese")).body.results[0];
    expect(row.passages).toEqual([
      { speaker: "user", text: "cheese platter" },
      { speaker: "agent", text: "I like cheese too" },
    ]);
    expect(row.matchCount).toBe(2);
    expect(row.matchCountCapped).toBe(false);
  });

  it("Test I2: a conversation whose only matches are hidden text has no row; a real match behind hidden ones still does", async () => {
    const hidden = (text: string) =>
      JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text }] } });
    seedAgent(1, "muffin", [
      hidden("Skill body mentions cheese"),
      jsonlLine("<task-notification>Background job finished: cheese</task-notification>"),
    ], { mtime: 200 });
    seedAgent(1, "scone", [hidden("Skill body mentions cheese"), jsonlLine("cheese and crackers")], { mtime: 100 });
    as("user");
    const rows = (await searchFor("cheese")).body.results;
    expect(rows.map((r) => r.identityKey)).toEqual(["scone"]);
    expect(rows[0].snippet).toBe("cheese and crackers");
  });

  it("Test I4: a message the user cancelled is not a match — no row from it alone, no passage for it", async () => {
    const u = (uuid: string, parentUuid: string, text: string) =>
      JSON.stringify({ parentUuid, type: "user", message: { role: "user", content: text }, uuid });
    const a = (uuid: string, parentUuid: string | null, text: string) =>
      JSON.stringify({ parentUuid, type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, uuid });
    seedAgent(1, "muffin", [a("a0", null, "hello"), u("u1", "a0", "cheese please"), u("u2", "a0", "crackers please"), a("a1", "u2", "ok")], { mtime: 200 });
    seedAgent(1, "scone", [a("a0", null, "hello"), u("u1", "a0", "cheese one"), u("u2", "a0", "cheese two"), a("a1", "u2", "cheese ok")], { mtime: 100 });
    as("user");
    const rows = (await searchFor("cheese")).body.results;
    expect(rows.map((r) => r.identityKey)).toEqual(["scone"]);
    expect(rows[0].snippet).toBe("cheese two");
    expect(rows[0].passages).toEqual([
      { speaker: "user", text: "cheese two" },
      { speaker: "agent", text: "cheese ok" },
    ]);
    expect(rows[0].matchCount).toBe(2);
    const cancelPasses = execMock.mock.calls.filter((c) => (c[1] as string).includes('ENVIRON["T"]'));
    expect(cancelPasses).toHaveLength(1);
  });

  it("Test I3: quote marks in the query match the words as the bubble shows them", async () => {
    mockSearchWithIdentityUsers("muffin");
    seedHits(1, [{ identityKey: "muffin", mtime: 200, content: 'say "cheese" now' }]);
    as("user");
    const rows = (await searchFor('"cheese"')).body.results;
    expect(rows).toHaveLength(1);
    expect(rows[0].snippet).toBe('say "cheese" now');
  });

  it("Test J: a key with BOTH a live and an archive folder is live — not archived, gated on the LIVE file", async () => {
    mockSearchWithIdentityUsers("fig", { identityUsers: ["user"] });
    seedHits(1, [{ identityKey: "fig", mtime: 200, content: "cheese" }]);
    fs.mkdirSync(path.join(homeFor(1), "fleet", "identities-archive", "fig"), { recursive: true });
    as("riley");
    expect((await searchFor("cheese")).body.results).toHaveLength(0);
    expect([...readIdentityBatchMock.mock.calls[0][2]]).toEqual([]);
    as("user");
    const rows = (await searchFor("cheese")).body.results;
    expect(rows).toHaveLength(1);
    expect(rows[0].isArchived).toBe(false);
  });

  it("Test K: a key the batch could not attempt (absent from its map) is HIDDEN, not ungated", async () => {
    mockSearchWithIdentityUsers("scone");
    seedHits(1, [
      { identityKey: "muffin", mtime: 200, content: "cheese platter" },
      { identityKey: "scone", mtime: 100, content: "cheese and crackers" },
    ]);
    readIdentityBatchMock.mockImplementation(async () => new Map([["scone", "---\n---\n"]]));
    as("user");
    expect((await searchFor("cheese")).body.results.map((r) => r.identityKey)).toEqual(["scone"]);
  });

  it("Test G: getUsernameForUserId returns null → gate DISABLED + search_gate_username_missing logged", async () => {
    mockSearchWithIdentityUsers("muffin", { identityUsers: ["user"] });
    seedHits(1, [{ identityKey: "muffin", mtime: 200, content: "cheese platter" }]);
    mockUserId = "uid-orphan";
    getUsernameForUserIdMock.mockResolvedValue(null);
    const { status, body } = await searchFor("cheese");
    expect(status).toBe(200);
    expect(body.results.map((r) => r.identityKey)).toEqual(["muffin"]);
    const warn = systemLoggerWarnMock.mock.calls.find(
      (c) => (c[1] as { operation?: string })?.operation === "search_gate_username_missing",
    );
    expect(warn).toBeTruthy();
  });
});

describe("relay messages in search", () => {
  const viewer = "@sam:harbor.example";
  const sent = (relayTo: string | null) => ({ relayFrom: null, relayTo });

  it("finds the agent's messages to the viewer, by full address or bare name", () => {
    expect(relayHitShown(sent("@sam:harbor.example"), viewer)).toBe(true);
    expect(relayHitShown(sent("@SAM:harbor.example"), viewer)).toBe(true);
    expect(relayHitShown(sent("sam"), viewer)).toBe(true);
  });

  it("never finds what the conversation doesn't show", () => {
    expect(relayHitShown(sent("tina"), viewer)).toBe(false);
    expect(relayHitShown(sent("@sam:other.example"), viewer)).toBe(false);
    expect(relayHitShown(sent(null), viewer)).toBe(false);
    expect(relayHitShown({ relayFrom: "@tina:harbor.example", relayTo: null }, viewer)).toBe(false);
    expect(relayHitShown(sent("sam"), null)).toBe(false);
  });
});
