/**
 * Phase 92 Plan 92-02 Task 1: Tests for the pinned:boolean field on publicIdentity
 * + the disk-fanout pin read in GET /identities (`.pinned` for everyone,
 * `.pinned-by` per person — the caller sees their own pin).
 *
 * ─── publicIdentity() shape extension (Phase 92) ────────────────────────────
 * Signature grows a SIXTH argument `pinned: boolean` (default false → fail-closed
 * per D-01). Returned object gains `pinned` alongside the existing 12 fields
 * (identityKey, displayName, title, colorHue, voice, task, avatarMime, avatarUrl,
 * avatarEtag, coordinator, role, roleDefaults).
 *
 * ─── GET /identities disk-fanout extension (Phase 92) ───────────────────────
 * The per-host inner Promise.all that reads role frontmatter for each identityKey
 * ALSO probes identityFileExists(identityKey, ".pinned", { hostId, conn }) in
 * the SAME wave (not a second serial round-trip). The resolved boolean threads
 * into the publicIdentity call as the sixth argument. Any exists-failure →
 * pinned:false (fail-closed, D-01 "presence is meaning" — a stat failure MUST
 * NOT paint an identity as pinned).
 *
 * ─── H3 lowercase-on-disk invariant (Phase 92) ──────────────────────────────
 * identityKey passed to identityFileExists MUST be the raw folder name returned
 * by listIdentityKeysOnHost — VERBATIM, no case coercion. The reader regex
 * (identity-artifact-reader.ts:174 IDENTITY_KEY_RE `/^[a-z0-9_-]{1,64}$/`)
 * guarantees this string is already lowercase, so the primitive's on-disk
 * folder segment MATCHES byte-for-byte. PUB-92-06 asserts this positively:
 * the identityFileExists spy receives the same string listIdentityKeysOnHost
 * returned.
 *
 * Test surface: 6 tests
 *   PUB-92-01  pinned:false when identityFileExists returns false
 *   PUB-92-02  pinned:true when identityFileExists returns true
 *   PUB-92-03  pinned:false when identityFileExists throws (fail-closed)
 *   PUB-92-04  disk-fanout probes .pinned in the SAME Promise.all wave as role frontmatter
 *   PUB-92-05  no per-identity memo — each identity gets its own identityFileExists call
 *   PUB-92-06  H3 lock: identityKey passed VERBATIM to identityFileExists byte-for-byte
 *
 * Scaffold mirrors identities.get-disk.test.ts: bare Express + node http.request,
 * vi.mock on identity-artifact-reader, ssh-one-shot, host-resolver, tmux-helper,
 * PLUS per-identity-file.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import yaml from "js-yaml";

// ---------------------------------------------------------------------------
// Auth manager mock — always authenticates as "test-user"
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

vi.mock("nanoid", () => ({ nanoid: () => "nano-generated-id" }));

// ---------------------------------------------------------------------------
// In-memory identities table shim (kept minimal — GET / uses no DB)
// ---------------------------------------------------------------------------

vi.mock("drizzle-orm", () => ({
  eq: () => ({ __type: "eq" }),
  and: (...conds: unknown[]) => ({ __type: "and", conds }),
}));

// Phase 129 Plan 129-02: identities.ts now imports getUsernameForUserId from
// host-user-counter.js (which transitively imports drizzle-orm's `inArray`
// and `isNotNull`, not mocked in this file). Stub both new modules so the
// .pinned probe suite stays scoped to Phase 92 disk-read behavior — the D-7
// visibility gate has its own coverage in identities.get-disk.test.ts's
// "Phase 129: per-user visibility gate" describe block.
vi.mock("../../utils/host-user-counter.js", () => ({
  isHostMultiUser: vi.fn().mockResolvedValue(false),
  getUsernameForUserId: vi.fn().mockResolvedValue("test-user"),
}));

vi.mock("../../fleet-status/identity-visibility-gate.js", () => ({
  isIdentityVisibleToUser: () => true,
  resolveGateRoleSide: async () => null,
}));

vi.mock("../db/schema.js", () => ({
  identities: {
    id: { _colName: "id" },
    userId: { _colName: "userId" },
    identityKey: { _colName: "identityKey" },
    createdAt: { _colName: "createdAt" },
    updatedAt: { _colName: "updatedAt" },
  },
}));

vi.mock("../db/index.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    all: () => [],
    insert: () => chain,
    values: () => chain,
    update: () => chain,
    set: () => chain,
    delete: () => chain,
    run: () => {},
  };
  return { db: chain };
});

vi.mock("../../utils/logger.js", () => ({
  databaseLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  sshLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { forceSave: vi.fn().mockResolvedValue(undefined) },
}));

// ---------------------------------------------------------------------------
// Artifact-reader mock
// ---------------------------------------------------------------------------

const readIdentityFileMock = vi.fn();
const readAvatarSiblingFileMock = vi.fn();
const isLocalHostIdMock = vi.fn();
const listIdentityKeysOnHostMock = vi.fn();
const readRoleFileByNameMock = vi.fn();
const readAvatarSiblingFileByRoleMock = vi.fn();
const readPinStateMock = vi.fn();

vi.mock("../../claude-session/identity-artifact-reader.js", () => ({
  readPinState: (conn: unknown, key: string) => readPinStateMock(conn, key),
  stringifyColorHueForYaml: (obj: Record<string, unknown>) => (typeof obj.colorHue === "number" ? { ...obj, colorHue: String(obj.colorHue) } : obj),
  readIdentityFile: (conn: unknown, key: string) => readIdentityFileMock(conn, key),
  listIdentityKeysOnHost: (conn: unknown) => listIdentityKeysOnHostMock(conn),
  writeIdentityFile: vi.fn(),
  writeAvatarSiblingFile: vi.fn(),
  readAvatarSiblingFile: (conn: unknown, key: string) =>
    readAvatarSiblingFileMock(conn, key),
  readRoleFileByName: (conn: unknown, roleName: string) =>
    readRoleFileByNameMock(conn, roleName),
  readAvatarSiblingFileByRole: (
    conn: unknown,
    roleName: string,
    avatarFilename: string,
  ) => readAvatarSiblingFileByRoleMock(conn, roleName, avatarFilename),
  isLocalHostId: (n: number | undefined) => isLocalHostIdMock(n),
  getLocalIdentitiesRoot: () => "/tmp/test-identities",
  MIME_TO_AVATAR_EXT: {
    "image/webp": "webp",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/svg+xml": "svg",
  },
  AVATAR_MIME_FROM_EXT: {
    webp: "image/webp",
    png: "image/png",
    jpg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
  },
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
  flowRolesInYamlDump: (yamlBody: string) => yamlBody,
  extractRolesFromMarkdown: (md: string): string[] => {
    const m = md.match(/^roles:\s*([a-z0-9-]+)\s*$/m);
    return m ? [m[1]] : [];
  },
  extractRoleFromMarkdown: (markdown: string): string | null => {
    const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return null;
    try {
      const parsed = yaml.load(match[1]) as Record<string, unknown> | null;
      if (parsed === null || typeof parsed !== "object") return null;
      // Mirrors the real reader: `roles:` only; exactly one role → it.
      const raw = parsed.roles;
      const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [];
      const names = list.map((r) => String(r).trim()).filter(Boolean);
      return names.length === 1 ? names[0] : null;
    } catch {
      return null;
    }
  },
  extractCosmeticsFromFrontmatter: (markdown: string) => {
    const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return {};
    let parsed: unknown;
    try { parsed = yaml.load(match[1]); } catch { return {}; }
    if (parsed === null || typeof parsed !== "object") return {};
    const src = parsed as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if (typeof src.displayName === "string" && src.displayName.length > 0) out.displayName = src.displayName;
    if (typeof src.title === "string" && src.title.length > 0) out.title = src.title;
    // Mirror the real extractCosmeticsFromFrontmatter tolerance — accept
    // number OR numeric string (MDXEditor + Skynet writers now emit `'324'`).
    const rawHue = src.colorHue;
    const parsedHue =
      typeof rawHue === "number"
        ? rawHue
        : typeof rawHue === "string" && rawHue.trim() !== ""
          ? Number(rawHue)
          : Number.NaN;
    if (Number.isFinite(parsedHue) && parsedHue >= 0 && parsedHue <= 359) out.colorHue = parsedHue;
    if (typeof src.voice === "string" && src.voice.length > 0) out.voice = src.voice;
    if (typeof src.avatar === "string" && src.avatar.length > 0) out.avatar = src.avatar;
    if (typeof src.coordinator === "boolean") out.coordinator = src.coordinator;
    if (typeof src.task === "string" && src.task.length > 0) out.task = src.task;
    return out;
  },
}));

// ---------------------------------------------------------------------------
// per-identity-file mock — Phase 92 Plan 92-02 wires identityFileExists
// ---------------------------------------------------------------------------

const identityFileExistsMock = vi.fn();

vi.mock("../../claude-session/per-identity-file.js", () => ({
  assertNotBeingArchived: vi.fn(async () => undefined),
  IdentityBeingArchivedError: class IdentityBeingArchivedError extends Error {},
  identityFileExists: (name: string, relPath: string, opts: unknown) =>
    identityFileExistsMock(name, relPath, opts),
  writeIdentityFile: vi.fn(),
  removeIdentityFile: vi.fn(),
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
  ALLOWED_REL_PATHS: new Set(["relay.json", ".pinned"]),
}));

// ---------------------------------------------------------------------------
// SSH mocks
// ---------------------------------------------------------------------------

const connectOneShotMock = vi.fn();

vi.mock("../../ssh/ssh-one-shot.js", () => ({
  connectOneShot: (host: unknown, timeoutMs: number) => connectOneShotMock(host, timeoutMs),
}));

vi.mock("../../ssh/tmux-helper.js", () => ({
  execCommand: vi.fn().mockResolvedValue(""),
}));

vi.mock("../../ssh/host-resolver.js", () => ({
  resolveHostById: vi.fn().mockResolvedValue({
    ip: "10.0.0.5", port: 22, username: "ubuntu", authType: "key", key: "fake-key",
  }),
}));

function makeFakeConnWithEnd() {
  return { __fake: "ssh-conn", end: vi.fn() };
}

// ---------------------------------------------------------------------------
// Import router AFTER mocks
// ---------------------------------------------------------------------------

import identitiesRouter, { publicIdentity } from "./identities.js";

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function httpGet(
  server: http.Server,
  path: string,
): Promise<{ status: number; body: unknown; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const req = http.request(
      { hostname: "127.0.0.1", port, method: "GET", path },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let parsed: unknown = text;
          const ct = res.headers["content-type"] || "";
          if (typeof ct === "string" && ct.includes("application/json")) {
            try { parsed = JSON.parse(text); } catch { /* leave as text */ }
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

let server: http.Server;

beforeEach(() => {
  vi.clearAllMocks();
  mockUserId = "test-user";

  // Default mocks
  listIdentityKeysOnHostMock.mockResolvedValue([]);
  readIdentityFileMock.mockResolvedValue({ markdown: "" });
  readAvatarSiblingFileMock.mockResolvedValue(null);
  isLocalHostIdMock.mockReturnValue(false);
  connectOneShotMock.mockResolvedValue(makeFakeConnWithEnd());
  readRoleFileByNameMock.mockResolvedValue({ markdown: "" });
  readAvatarSiblingFileByRoleMock.mockResolvedValue(null);
  // Default pin read → not pinned
  identityFileExistsMock.mockResolvedValue(false);
  readPinStateMock.mockResolvedValue({ everyone: false, people: [] });

  const app = express();
  app.use("/identities", identitiesRouter);
  server = http.createServer(app);
  server.listen(0);
});

afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

// ===========================================================================
// publicIdentity direct unit tests — the sixth `pinned` argument
// ===========================================================================

describe("publicIdentity — Phase 92 pinned:boolean field", () => {
  it("PUB-92-signature-1: publicIdentity accepts a sixth `pinned` arg + emits it verbatim in the returned object", () => {
    const out = publicIdentity(
      "tina",
      1,
      { displayName: "Tina" },
      "box-maintainer",
      null,
      true,
    );
    expect(out).toHaveProperty("pinned", true);
  });

  it("PUB-92-signature-2: pinned arg defaults to false when omitted (fail-closed per D-01)", () => {
    const out = publicIdentity("poppy", 5, {}, null);
    expect(out).toHaveProperty("pinned", false);
  });

  it("PUB-92-signature-3: pinned=false → pinned:false emitted (round-trip)", () => {
    const out = publicIdentity(
      "moxie",
      3,
      { displayName: "Moxie" },
      "role-x",
      null,
      false,
    );
    expect(out.pinned).toBe(false);
  });
});

// ===========================================================================
// GET /identities disk-fanout — per-person pin read
// ===========================================================================

describe("GET /identities — disk-fanout pin read (per-person pins)", () => {
  async function getTina(pin: unknown): Promise<Record<string, unknown>> {
    isLocalHostIdMock.mockImplementation((n: number) => n === 1);
    listIdentityKeysOnHostMock.mockResolvedValue(["tina"]);
    readIdentityFileMock.mockResolvedValue({
      markdown: "---\nroles: box-maintainer\ndisplayName: Tina\n---\n",
    });
    if (pin instanceof Error) readPinStateMock.mockRejectedValue(pin);
    else readPinStateMock.mockResolvedValue(pin);
    const hostsJson = encodeURIComponent(JSON.stringify({ tina: 1 }));
    const res = await httpGet(server, `/identities?identityHosts=${hostsJson}`);
    expect(res.status).toBe(200);
    const rows = res.body as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    return rows[0];
  }

  it("PUB-92-01: nobody has it pinned → pinned:false", async () => {
    expect(await getTina({ everyone: false, people: [] })).toHaveProperty("pinned", false);
  });

  it("PUB-92-02: pinned for everyone → pinned:true", async () => {
    expect(await getTina({ everyone: true, people: [] })).toHaveProperty("pinned", true);
  });

  it("the caller has it pinned for themselves → pinned:true", async () => {
    expect(await getTina({ everyone: false, people: ["riley", "test-user"] })).toHaveProperty("pinned", true);
  });

  it("only someone else has it pinned → pinned:false for the caller", async () => {
    expect(await getTina({ everyone: false, people: ["riley"] })).toHaveProperty("pinned", false);
  });

  it("PUB-92-03: the pin read throws → pinned:false (fail-closed per D-01), fanout still 200", async () => {
    expect(await getTina(new Error("read failed"))).toHaveProperty("pinned", false);
  });

  it("PUB-92-04: pin read runs in parallel with the per-identity disk read (same Promise.all wave)", async () => {
    isLocalHostIdMock.mockImplementation((n: number) => n === 1);
    listIdentityKeysOnHostMock.mockResolvedValue(["tina", "poppy"]);
    const readIdentityResolvers: Array<() => void> = [];
    readIdentityFileMock.mockImplementation(() => {
      return new Promise((resolve) => {
        readIdentityResolvers.push(() =>
          resolve({ markdown: "---\nroles: box-maintainer\ndisplayName: X\n---\n" }),
        );
      });
    });
    const hostsJson = encodeURIComponent(JSON.stringify({ tina: 1, poppy: 1 }));
    const inFlight = httpGet(server, `/identities?identityHosts=${hostsJson}`);
    await new Promise((r) => setTimeout(r, 30));
    // With readIdentityFile still pending, the pin read has already run for each.
    expect(readPinStateMock.mock.calls.length).toBe(2);
    expect(readIdentityFileMock.mock.calls.length).toBe(2);
    for (const r of readIdentityResolvers) r();
    expect((await inFlight).status).toBe(200);
  });

  it("PUB-92-05/06: one pin read per identity, identityKey passed verbatim", async () => {
    isLocalHostIdMock.mockImplementation((n: number) => n === 1);
    const folderNames = ["tina", "user-01", "role_underscore"];
    listIdentityKeysOnHostMock.mockResolvedValue(folderNames);
    readIdentityFileMock.mockResolvedValue({
      markdown: "---\nroles: box-maintainer\ndisplayName: X\n---\n",
    });
    const hostsJson = encodeURIComponent(
      JSON.stringify({ tina: 1, "user-01": 1, role_underscore: 1 }),
    );
    const res = await httpGet(server, `/identities?identityHosts=${hostsJson}`);
    expect(res.status).toBe(200);
    expect(readPinStateMock).toHaveBeenCalledTimes(3);
    expect(readPinStateMock.mock.calls.map((c) => c[1]).sort()).toEqual([...folderNames].sort());
  });
});

// Phase 115 Plan 115-02: the prior Phase 107 describe blocks
// ("publicIdentity — Phase 107 Plan 107-02: hidden:boolean field (seventh arg)"
// and "GET /identities — Phase 107 Plan 107-02 disk-fanout .hidden probe")
// were retired per D-21 alongside the source-code removal of publicIdentity's
// 7th `hidden` arg and the parallel `.hidden` identityFileExists probe.
