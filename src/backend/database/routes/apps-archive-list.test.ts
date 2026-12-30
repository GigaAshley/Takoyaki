/**
 * Phase 143 Plan 143-03 (D-05/D-07): Tests for GET /apps-archive.
 *
 * Tests exercise the route via a bare Express app + Node's built-in http
 * module (mirrors identities-archive-list.test.ts pattern).
 *
 * Test coverage (Tests 1-5 + parser unit tests):
 *   1: Unauthenticated → 401.
 *   2: Happy fleet-wide — host 1 returns ["notes-app"], host 2 returns ["timer"] →
 *      200 with [{hostId:1,slug:"notes-app"},{hostId:2,slug:"timer"}].
 *   3: Partial fleet failure — one host's SSH connect throws → 200 with entries
 *      from the healthy host only; the failing host is silently dropped.
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock,
} from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

// ---------------------------------------------------------------------------
// Auth manager mock
// ---------------------------------------------------------------------------

let mockUserId: string | null = "1";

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

// Mute logger during tests.
vi.mock("../../utils/logger.js", () => ({
  databaseLogger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
  sshLogger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Mock DB (drizzle select)
// ---------------------------------------------------------------------------

const mockDbSelectResult: Array<{ id: number }> = [];

vi.mock("../db/index.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve(mockDbSelectResult),
      }),
    }),
  },
}));

vi.mock("../db/schema.js", () => ({
  hosts: {},
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock SSH primitives
// ---------------------------------------------------------------------------

vi.mock("../../ssh/ssh-one-shot.js", () => ({
  connectOneShot: vi.fn(),
}));

vi.mock("../../ssh/host-resolver.js", () => ({
  resolveHostById: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock isLocalHostId — all test hosts are REMOTE by default
// ---------------------------------------------------------------------------

vi.mock("../../claude-session/identity-artifact-reader.js", () => ({
  isLocalHostId: vi.fn().mockReturnValue(false),
  APP_SLUG_RE: /^[a-z0-9-]{1,64}$/,
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
  readArchivedAppIconFile: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Mock the primitive under test
// ---------------------------------------------------------------------------

vi.mock("../../claude-session/list-archived-apps.js", () => ({
  listArchivedAppsOnHost: vi.fn(),
}));

// REMOTE branch lists slugs + app.json titles in ONE execCommand.
vi.mock("../../ssh/tmux-helper.js", () => ({
  execCommand: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import mocked modules AFTER vi.mock() declarations
// ---------------------------------------------------------------------------

import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { resolveHostById } from "../../ssh/host-resolver.js";
import { listArchivedAppsOnHost } from "../../claude-session/list-archived-apps.js";
import { execCommand } from "../../ssh/tmux-helper.js";
import {
  isLocalHostId,
  readArchivedAppIconFile,
} from "../../claude-session/identity-artifact-reader.js";

/** One remote record line: `<slug>\t<base64(app.json)>\t<1 = has icon>` (empty b64 = no manifest). */
function rec(slug: string, manifest?: string, icon = false): string {
  return `${slug}\t${manifest === undefined ? "" : Buffer.from(manifest).toString("base64")}\t${icon ? "1" : ""}`;
}

// ---------------------------------------------------------------------------
// HTTP request helper
// ---------------------------------------------------------------------------

function httpRequest(
  server: http.Server,
  opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; body: unknown; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers ?? {},
      },
      (res) => {
        let data = "";
        res.on("data", (chunk: Buffer) => { data += chunk.toString(); });
        res.on("end", () => {
          let body: unknown;
          try {
            body = JSON.parse(data);
          } catch {
            body = data;
          }
          resolve({ status: res.statusCode ?? 0, body, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Stub SSH conn
// ---------------------------------------------------------------------------

const stubConn = { end: vi.fn(), exec: vi.fn() };

// ---------------------------------------------------------------------------
// Import router under test
// ---------------------------------------------------------------------------

import router, {
  parseRemoteArchivedAppsWithTitles,
  REMOTE_ARCHIVED_APPS_WITH_TITLES_CMD,
} from "./apps-archive-list.js";

let server: http.Server;

beforeEach(() => {
  vi.clearAllMocks();
  mockUserId = "1";

  // Default: two hosts (1 and 2), both REMOTE
  mockDbSelectResult.length = 0;
  mockDbSelectResult.push({ id: 1 }, { id: 2 });

  // Both hosts resolve to a stub host record
  (resolveHostById as Mock).mockImplementation((hostId: number) => {
    return Promise.resolve({ id: hostId, ip: `10.0.0.${hostId}`, port: 22 });
  });
  (connectOneShot as Mock).mockResolvedValue(stubConn);
  (listArchivedAppsOnHost as Mock).mockResolvedValue([]);
  (execCommand as Mock).mockResolvedValue("");
  (isLocalHostId as Mock).mockReturnValue(false);

  const app = express();
  app.use("/apps-archive", router);
  server = http.createServer(app);
  server.listen(0);
});

afterEach(() => {
  mockUserId = "1";
  return new Promise<void>((resolve) => server.close(() => resolve()));
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("GET /apps-archive", () => {
  it("Test 1: unauthenticated → 401", async () => {
    mockUserId = null;
    const res = await httpRequest(server, {
      method: "GET",
      path: "/apps-archive",
    });
    expect(res.status).toBe(401);
  });

  it("Test 2: happy fleet-wide — returns sorted {hostId, slug} entries", async () => {
    // host 1 → ["notes-app"], host 2 → ["timer"] (no manifests → no titles)
    (execCommand as Mock).mockImplementation((conn: { host: number }) =>
      Promise.resolve(conn.host === 1 ? rec("notes-app") : rec("timer")),
    );
    (connectOneShot as Mock).mockImplementation((host: { id: number }) =>
      Promise.resolve({ ...stubConn, host: host.id }),
    );

    const res = await httpRequest(server, {
      method: "GET",
      path: "/apps-archive",
    });

    expect(res.status).toBe(200);
    const body = res.body as Array<{ hostId: number; slug: string }>;
    expect(body).toHaveLength(2);
    // Sorted by hostId: host 1 first
    expect(body[0]).toEqual({ hostId: 1, slug: "notes-app" });
    expect(body[1]).toEqual({ hostId: 2, slug: "timer" });
  });

  it("Test 3: partial fleet failure — SSH connect throws for one host, returns subset from healthy host", async () => {
    // host 1 connect fails; host 2 succeeds with ["timer"]
    (connectOneShot as Mock).mockImplementation(
      (host: { id: number }) => {
        if (host.id === 1) {
          return Promise.reject(new Error("SSH connect timeout"));
        }
        return Promise.resolve(stubConn);
      },
    );
    (execCommand as Mock).mockResolvedValue(rec("timer"));

    const res = await httpRequest(server, {
      method: "GET",
      path: "/apps-archive",
    });

    // Still 200; only the healthy host's entries returned
    expect(res.status).toBe(200);
    const body = res.body as Array<{ hostId: number; slug: string }>;
    // Only host 2's entry (the failing host is silently dropped)
    expect(body.some((e) => e.hostId === 2 && e.slug === "timer")).toBe(true);
    // Failing host's entries not present
    expect(body.some((e) => e.hostId === 1)).toBe(false);
  });

  it("Test 4: REMOTE titles come from app.json in the SAME single exec (one channel per host)", async () => {
    mockDbSelectResult.length = 0;
    mockDbSelectResult.push({ id: 2 });
    (execCommand as Mock).mockResolvedValue(
      [
        rec("timer", JSON.stringify({ title: "Kitchen\tTimer\n\"v2\"" })),
        rec("notes-app", JSON.stringify({ title: "Notes" })),
        rec("broken", "{not json"),
        rec("untitled", JSON.stringify({ name: "x" })),
        rec("empty-title", JSON.stringify({ title: "" })),
        rec("no-manifest"),
      ].join("\n"),
    );

    const res = await httpRequest(server, { method: "GET", path: "/apps-archive" });

    expect(res.status).toBe(200);
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect((execCommand as Mock).mock.calls[0][1]).toBe(REMOTE_ARCHIVED_APPS_WITH_TITLES_CMD);
    expect(listArchivedAppsOnHost).not.toHaveBeenCalled();
    expect(res.body).toEqual([
      { hostId: 2, slug: "broken" },
      { hostId: 2, slug: "empty-title" },
      { hostId: 2, slug: "no-manifest" },
      { hostId: 2, slug: "notes-app", title: "Notes" },
      { hostId: 2, slug: "timer", title: 'Kitchen\tTimer\n"v2"' },
      { hostId: 2, slug: "untitled" },
    ]);
  });

  it("Test 5: REMOTE exec failure → host contributes [] and conn still ended", async () => {
    mockDbSelectResult.length = 0;
    mockDbSelectResult.push({ id: 2 });
    (execCommand as Mock).mockRejectedValue(new Error("channel open failure"));
    const res = await httpRequest(server, { method: "GET", path: "/apps-archive" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(stubConn.end).toHaveBeenCalledTimes(1);
  });

  it("Test 6: an archived folder holding icon.webp gets an iconUrl; others don't", async () => {
    mockDbSelectResult.length = 0;
    mockDbSelectResult.push({ id: 2 });
    (execCommand as Mock).mockResolvedValue(
      [rec("timer", JSON.stringify({ title: "Timer" }), true), rec("notes-app")].join("\n"),
    );
    const res = await httpRequest(server, { method: "GET", path: "/apps-archive" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { hostId: 2, slug: "notes-app" },
      { hostId: 2, slug: "timer", title: "Timer", iconUrl: "/apps-archive/2/timer/icon" },
    ]);
  });
});

describe("GET /apps-archive/:hostId/:slug/icon", () => {
  const bytes = Buffer.from("RIFF0000WEBP");

  it("unauthenticated → 401", async () => {
    mockUserId = null;
    const res = await httpRequest(server, { method: "GET", path: "/apps-archive/2/timer/icon" });
    expect(res.status).toBe(401);
  });

  it("bad slug or hostId → 400, no host work", async () => {
    for (const p of ["/apps-archive/2/Bad_Slug/icon", "/apps-archive/0/timer/icon", "/apps-archive/x/timer/icon"]) {
      const res = await httpRequest(server, { method: "GET", path: p });
      expect(res.status).toBe(400);
    }
    expect(resolveHostById).not.toHaveBeenCalled();
  });

  it("REMOTE: serves the icon bytes and ends the connection", async () => {
    (readArchivedAppIconFile as Mock).mockResolvedValue({ bytes, mime: "image/webp" });
    const res = await httpRequest(server, { method: "GET", path: "/apps-archive/2/timer/icon" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/webp");
    expect(res.body).toBe(bytes.toString());
    expect(resolveHostById).toHaveBeenCalledWith(2, "1");
    expect((readArchivedAppIconFile as Mock).mock.calls[0][1]).toBe("timer");
    expect(stubConn.end).toHaveBeenCalledTimes(1);
  });

  it("LOCAL: reads without SSH", async () => {
    (isLocalHostId as Mock).mockReturnValue(true);
    (readArchivedAppIconFile as Mock).mockResolvedValue({ bytes, mime: "image/webp" });
    const res = await httpRequest(server, { method: "GET", path: "/apps-archive/1/timer/icon" });
    expect(res.status).toBe(200);
    expect(readArchivedAppIconFile).toHaveBeenCalledWith(null, "timer");
    expect(connectOneShot).not.toHaveBeenCalled();
  });

  it("no icon on disk → 404", async () => {
    (readArchivedAppIconFile as Mock).mockResolvedValue(null);
    const res = await httpRequest(server, { method: "GET", path: "/apps-archive/2/timer/icon" });
    expect(res.status).toBe(404);
  });

  it("host not the caller's, or read failure → 502", async () => {
    (resolveHostById as Mock).mockResolvedValue(null);
    expect((await httpRequest(server, { method: "GET", path: "/apps-archive/2/timer/icon" })).status).toBe(502);
    (resolveHostById as Mock).mockResolvedValue({ id: 2 });
    (readArchivedAppIconFile as Mock).mockRejectedValue(new Error("sftp"));
    expect((await httpRequest(server, { method: "GET", path: "/apps-archive/2/timer/icon" })).status).toBe(502);
    expect(stubConn.end).toHaveBeenCalledTimes(1);
  });
});

describe("parseRemoteArchivedAppsWithTitles", () => {
  it("drops invalid slugs, duplicates, blank lines, CRs; tolerates missing tab", () => {
    const out = parseRemoteArchivedAppsWithTitles(
      [
        "",
        rec("Bad_Slug", JSON.stringify({ title: "x" })),
        rec("../evil"),
        "bare-slug",
        rec("ok", JSON.stringify({ title: "OK" })) + "\r",
        rec("ok", JSON.stringify({ title: "dup" })),
        "garbage\t!!!not-base64!!!",
        "",
      ].join("\n"),
    );
    expect(out).toEqual([
      { slug: "bare-slug", hasIcon: false },
      { slug: "garbage", hasIcon: false },
      { slug: "ok", title: "OK", hasIcon: false },
    ]);
  });

  it("reads the icon flag; an old two-field line means no icon", () => {
    expect(
      parseRemoteArchivedAppsWithTitles([rec("a", undefined, true), "b\t"].join("\n")),
    ).toEqual([
      { slug: "a", hasIcon: true },
      { slug: "b", hasIcon: false },
    ]);
  });

  it("the remote command's real output parses (titles + icon flag)", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const home = mkdtempSync(join(tmpdir(), "apps-archive-cmd-"));
    try {
      const root = join(home, "fleet", "apps-archive");
      mkdirSync(join(root, "with-icon"), { recursive: true });
      mkdirSync(join(root, "plain"), { recursive: true });
      writeFileSync(join(root, "with-icon", "app.json"), JSON.stringify({ title: "With Icon" }));
      writeFileSync(join(root, "with-icon", "icon.webp"), "x");
      mkdirSync(join(root, "plain", "icon.webp")); // a directory, not an icon
      const stdout = execFileSync("bash", ["-c", REMOTE_ARCHIVED_APPS_WITH_TITLES_CMD], {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
      });
      expect(parseRemoteArchivedAppsWithTitles(stdout)).toEqual([
        { slug: "plain", hasIcon: false },
        { slug: "with-icon", title: "With Icon", hasIcon: true },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("empty stdout (missing archive root) → []", () => {
    expect(parseRemoteArchivedAppsWithTitles("")).toEqual([]);
  });
});
