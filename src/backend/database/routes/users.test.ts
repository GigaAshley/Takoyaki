/**
 * Phase 85 Plan 03: Tests for POST /users/create (multipart with mandatory avatar).
 *
 * These tests exercise the extended create endpoint against a real in-memory
 * better-sqlite3 instance so db.$client.prepare().run() and transaction()
 * semantics work correctly. All external side-effects (AuthManager,
 * DatabaseSaveTrigger, writeUserAvatar, unlinkUserAvatar) are mocked.
 *
 * Test cases (7 total):
 *  1: Happy path — multipart with valid PNG → 200, users row + file on disk
 *  2: Missing avatar field → 400 "avatar is required", no row, no file
 *  3: 6 MB avatar → 413 "file too large (max 5 MB)", no row, no file
 *  4: image/gif → 400 "PNG, JPEG, or WebP", no row, no file
 *  5: authManager.registerUser throws → 500, row rolled back, file unlinked
 *  6: Happy path invokes DatabaseSaveTrigger.forceSave("phase-85-user-avatar-create")
 *  7: once an account exists, only a confirmed admin can create one; the
 *     refusals fire BEFORE file-write (no orphan file)
 *
 * Test infrastructure:
 *  - Real better-sqlite3 in-memory DB for $client (prepare/transaction semantics)
 *  - Drizzle ORM chains mocked to delegate to the in-memory $client where possible
 *  - Multer (via user-avatar-storage.ts) runs for real — tests hit it via HTTP
 *  - writeUserAvatar and unlinkUserAvatar mocked so no disk I/O in most tests
 *  - DatabaseSaveTrigger.forceSave mocked as vi.fn()
 *  - HTTP server spun up on port 0 for each test via multipartRequestMixed helper
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";

// ---------------------------------------------------------------------------
// In-memory SQLite DB — shared across tests, re-bootstrapped in beforeEach
// ---------------------------------------------------------------------------

// We create one at module level and recreate it in beforeEach by dropping and
// re-creating the tables. This avoids the cost of importing a new Database
// instance each test while still giving a clean slate.
let sqliteDb: InstanceType<typeof Database>;

// The mock db object exposes $client pointing at the real sqlite instance
// plus Drizzle-shaped select/insert/delete chains.
// These chains are rebuilt in beforeEach to reset any captured state.

// ---------------------------------------------------------------------------
// Mock: user-avatar-storage — we control writeUserAvatar / unlinkUserAvatar
// so tests don't touch the real filesystem.
// ---------------------------------------------------------------------------

// These are hoisted at the top; we set their implementations in beforeEach.
const mockWriteUserAvatar = vi.fn<[string, string, Buffer], Promise<string>>();
const mockUnlinkUserAvatar = vi.fn<[string | null | undefined], Promise<void>>();
const mockReadUserAvatar = vi.fn<[string], Promise<{ bytes: Buffer; mime: string }>>();
const mockForceSave = vi.fn<[string], Promise<void>>();

vi.mock("./user-avatar-storage.js", async (importOriginal) => {
  // Import the REAL module so multer (userAvatarUpload) runs for real —
  // we only stub the file-I/O functions that would hit the real disk.
  const real = await importOriginal<typeof import("./user-avatar-storage.js")>();
  return {
    ...real,
    writeUserAvatar: (...args: [string, string, Buffer]) => mockWriteUserAvatar(...args),
    unlinkUserAvatar: (...args: [string | null | undefined]) => mockUnlinkUserAvatar(...args),
    readUserAvatar: (...args: [string]) => mockReadUserAvatar(...args),
  };
});

// ---------------------------------------------------------------------------
// Mock: db/index.js — expose the real $client and stub Drizzle chains
// ---------------------------------------------------------------------------

// Drizzle chain helpers: these delegate to the real in-memory sqlite for
// tables that the POST /create handler touches.
function buildSelectChain(db: () => InstanceType<typeof Database>) {
  let fromTable: string | null = null;
  let whereVal: unknown = null;

  const chain = {
    from(table: unknown) {
      // Infer table name from Drizzle schema object's Symbol.iterator/tableName
      const t = table as { [key: string]: unknown };
      if (typeof t?._ === "object" && t._ && typeof (t._ as Record<string, unknown>).name === "string") {
        fromTable = (t._ as Record<string, unknown>).name as string;
      } else {
        fromTable = String(table);
      }
      return chain;
    },
    where(predicate: unknown) {
      // The eq() mock stashes the value; we grab it from pendingWhereValue
      whereVal = pendingWhereValue;
      pendingWhereValue = null;
      void predicate;
      return chain;
    },
    limit(_n: number) {
      return chain;
    },
    then(resolve: (v: unknown[]) => unknown, reject: (e: unknown) => unknown) {
      try {
        if (fromTable === "users") {
          const rows = whereVal != null
            ? db().prepare("SELECT * FROM users WHERE username = ? OR id = ?").all(whereVal, whereVal)
            : db().prepare("SELECT * FROM users").all();
          resolve(rows.map(camelizeUser));
        } else if (fromTable === "roles") {
          const rows = whereVal != null
            ? db().prepare("SELECT * FROM roles WHERE name = ?").all(whereVal)
            : db().prepare("SELECT * FROM roles").all();
          resolve(rows);
        } else {
          resolve([]);
        }
      } catch (e) {
        reject(e);
      }
      return { catch: () => Promise.resolve([]) };
    },
  };
  // Make it awaitable by returning a thenable
  return {
    ...chain,
    // Override to make Promise-compatible
    [Symbol.thenableOf ?? "notused"]: undefined,
  };
}

// Pending where value — captured by eq() mock
let pendingWhereValue: unknown = null;

function camelizeUser(row: Record<string, unknown>) {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    isAdmin: row.is_admin === 1,
    isOidc: row.is_oidc === 1,
    avatarPath: row.avatar_path ?? null,
    mxid: row.mxid ?? null,
  };
}

// vi.mock is hoisted — we reference module-level vars via getters.
vi.mock("../db/index.js", () => {
  // Build a proxy db object that uses sqliteDb at call time (not capture time).
  const dbProxy = {
    get $client() {
      return sqliteDb;
    },
    select() {
      return buildSelectChainDynamic();
    },
    insert(table: unknown) {
      return {
        values(vals: Record<string, unknown>) {
          return {
            run() {
              const t = table as { [key: string]: unknown };
              const tableName = (t?._ as Record<string, unknown>)?.name ?? "unknown";
              if (tableName === "user_roles") {
                try {
                  sqliteDb.prepare(
                    "INSERT OR IGNORE INTO user_roles (user_id, role_id, granted_by) VALUES (?, ?, ?)"
                  ).run(vals.userId, vals.roleId, vals.grantedBy);
                } catch {
                  // Non-fatal — roles table may not have the role
                }
              }
            },
          };
        },
      };
    },
    delete(table: unknown) {
      void table;
      return {
        where(predicate: unknown) {
          void predicate;
          const userId = pendingWhereValue as string | null;
          pendingWhereValue = null;
          return Promise.resolve().then(() => {
            if (userId) {
              sqliteDb.prepare("DELETE FROM users WHERE id = ?").run(userId);
            }
          });
        },
      };
    },
  };

  function buildSelectChainDynamic() {
    let fromTable: string | null = null;

    const chain: Record<string, unknown> = {
      from(table: unknown) {
        // Drizzle v0.30+ stores table name via Symbol.for("drizzle:Name") —
        // t?._.name is undefined in current Drizzle versions. Fall back to
        // legacy property path for forward compatibility.
        const tSym = (table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")];
        if (typeof tSym === "string") {
          fromTable = tSym;
        } else {
          const t = table as { [key: string]: unknown };
          const tName = (t?._ as Record<string, unknown>)?.name;
          fromTable = typeof tName === "string" ? tName : String(table);
        }
        return chain;
      },
      where(predicate: unknown) {
        void predicate;
        return chain;
      },
      limit(_n: number) {
        return chain;
      },
      then(resolve: (v: unknown[]) => unknown, reject: (e: unknown) => unknown) {
        try {
          const val = pendingWhereValue;
          pendingWhereValue = null;
          if (fromTable === "users") {
            const rows = val != null
              ? sqliteDb.prepare("SELECT * FROM users WHERE username = ? OR id = ?").all(val as string, val as string)
              : sqliteDb.prepare("SELECT * FROM users").all() as Record<string, unknown>[];
            resolve((rows as Record<string, unknown>[]).map(camelizeUser));
          } else if (fromTable === "roles") {
            const rows = val != null
              ? sqliteDb.prepare("SELECT * FROM roles WHERE name = ?").all(val as string)
              : sqliteDb.prepare("SELECT * FROM roles").all();
            resolve(rows as unknown[]);
          } else {
            resolve([]);
          }
        } catch (e) {
          reject(e);
        }
      },
      catch(handler: (e: unknown) => unknown) {
        void handler;
        return chain;
      },
    };
    return chain;
  }

  return {
    get db() {
      return dbProxy;
    },
    DatabaseSaveTrigger: {
      get forceSave() {
        return mockForceSave;
      },
    },
  };
});

// eq() mock — stashes the comparison value for the $client chains
vi.mock("drizzle-orm", async () => {
  const actual = await vi.importActual<typeof import("drizzle-orm")>("drizzle-orm");
  return {
    ...actual,
    eq: (_col: unknown, val: unknown) => {
      pendingWhereValue = val;
      return { _col, val };
    },
  };
});

vi.mock("../../utils/recent-auth.js", () => ({
  requireRecentAuth: (_req: unknown, res: unknown, next: () => void) => {
    if (!authControl.recentPass) {
      (res as import("express").Response).status(403).json({ code: "REAUTH_REQUIRED" });
      return;
    }
    next();
  },
}));

// ---------------------------------------------------------------------------
// Mock: auth-manager — registerUser is stubbed; createAuthMiddleware configurable
//
// authControl is an object (not primitives) so the vi.mock factory can close
// over the reference and read current values at middleware-call time.
// Tests mutate authControl.userId and authControl.pass to control auth behavior.
// ---------------------------------------------------------------------------

// authControl must be declared before vi.mock (hoisted) but as an object so
// the factory closes over the stable reference, not a snapshot value.
const authControl = {
  userId: "caller-id",
  pass: true,
  adminPass: true,
  recentPass: true,
};

const mockRegisterUser = vi.fn<[string, string], Promise<void>>();

vi.mock("../../utils/auth-manager.js", () => ({
  AuthManager: {
    getInstance: () => ({
      createAuthMiddleware: () => (req: unknown, res: unknown, next: () => void) => {
        if (!authControl.pass) {
          (res as import("express").Response).status(401).json({ error: "Unauthorized" });
          return;
        }
        (req as Record<string, unknown>).userId = authControl.userId;
        next();
      },
      createAdminMiddleware: () => (req: unknown, res: unknown, next: () => void) => {
        if (!authControl.adminPass) {
          (res as import("express").Response).status(403).json({ error: "Admin access required" });
          return;
        }
        (req as Record<string, unknown>).userId = authControl.userId;
        next();
      },
      registerUser: (...args: [string, string]) => mockRegisterUser(...args),
    }),
  },
}));

// ---------------------------------------------------------------------------
// Mock: logger — suppress console noise
// ---------------------------------------------------------------------------

vi.mock("../../utils/logger.js", () => ({
  authLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
  databaseLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Mock: misc modules imported by users.ts that are not exercised by /create tests
// ---------------------------------------------------------------------------

vi.mock("../../utils/data-crypto.js", () => ({
  DataCrypto: { getUserDataKey: vi.fn(), encryptRecord: vi.fn(), decryptRecord: vi.fn() },
}));
vi.mock("../../utils/user-agent-parser.js", () => ({
  parseUserAgent: vi.fn(() => ({ type: "desktop", browser: "chrome", os: "linux" })),
  generateDeviceFingerprint: vi.fn(() => "fp-test"),
}));
vi.mock("../../utils/login-rate-limiter.js", () => ({
  loginRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../utils/request-origin.js", () => ({
  getRequestOriginWithForceHTTPS: vi.fn(() => "http://localhost:3000"),
}));
vi.mock("./delete-user-data.js", () => ({
  deleteUserAndRelatedData: vi.fn(async () => {}),
}));

// ---------------------------------------------------------------------------
// Mock: matrix-admin-client — createOrUpdateUser + deactivateUser
// Declared at module scope (hoisting-safe pattern from existing mocks at lines 56-59).
// The vi.fn() references are lazy-evaluated via getter wrappers inside the factory.
// ---------------------------------------------------------------------------
const mockCreateOrUpdateUser = vi.fn<
  [string, string, string?],
  Promise<{ ok: true; mxid: string; password: string; status: number } | { ok: false; status: number; error: string }>
>();
const mockDeactivateUser = vi.fn<
  [string],
  Promise<{ ok: true } | { ok: false; status: number; error: string }>
>();

vi.mock("../../matrix/matrix-admin-client.js", () => ({
  createOrUpdateUser: (...args: [string, string, string?]) => mockCreateOrUpdateUser(...args),
  deactivateUser: (...args: [string]) => mockDeactivateUser(...args),
  // Read at import time by the identity-reactivate agent service (pulled in
  // via the agent-services registry); unused by these tests.
  getUserAccountStatus: vi.fn(),
  getRoomMembershipOf: vi.fn(),
  // Imported by the identity un-archive path; unused by these tests.
  setUserDisplayName: vi.fn(async () => ({ ok: true })),
}));

// Phase 89-02 Task 3: mock registry-rooms — POST /users/create post-mint hook.
const mockJoinHumanToHumansRegistry = vi.fn<
  [string],
  Promise<{ ok: true; roomId: string } | { ok: false; status: number; error: string }>
>();

vi.mock("../../relay-sessions/registry-rooms.js", () => ({
  joinHumanToHumansRegistry: (...args: [string]) => mockJoinHumanToHumansRegistry(...args),
  // Read at import time by the identity-reactivate agent service; unused here.
  getAgentsRegistryRoomId: vi.fn(),
  getHumansRegistryRoomId: vi.fn(),
  joinAgentToAgentsRegistry: vi.fn(),
}));

// Mock: username-to-mxid — fixed happy-path stubs so tests don't reason about sanitizer output
vi.mock("../../matrix/username-to-mxid.js", () => ({
  buildHumanMxid: vi.fn((_username: string, _serverName: string) => "@user_human:boreal.example-tailnet.ts.net"),
  generateHumanRelayPassword: vi.fn(() => "deadbeef00112233445566778899aabbccddeeff00112233"),
  extractServerName: vi.fn(() => "boreal.example-tailnet.ts.net"),
  sanitizeUsernameToLocalpart: vi.fn((s: string) => s.toLowerCase()),
}));

// Mock: matrix-admin-creds-store — happy-path: admin creds resolve non-null
vi.mock("../../matrix/matrix-admin-creds-store.js", () => ({
  getMatrixAdminCreds: vi.fn(async () => ({
    homeserverBase: "http://100.70.0.4:8008",
    userId: "@skynet-admin:boreal.example-tailnet.ts.net",
    accessToken: "syt_admin_token",
    password: "admin-pw",
    serverName: null,
  })),
}));

vi.mock("./user-oidc-utils.js", () => ({
  getOIDCConfigFromEnv: vi.fn(() => null),
  isOIDCUserAllowed: vi.fn(() => true),
  verifyOIDCToken: vi.fn(async () => ({})),
}));
vi.mock("./user-api-key-routes.js", () => ({
  registerUserApiKeyRoutes: vi.fn(),
}));
vi.mock("./user-settings-routes.js", () => ({
  registerUserSettingsRoutes: vi.fn(),
}));
vi.mock("./user-totp-routes.js", () => ({
  registerUserTotpRoutes: vi.fn(),
}));
vi.mock("./user-session-routes.js", () => ({
  registerUserSessionRoutes: vi.fn(),
}));
vi.mock("./user-oidc-account-routes.js", () => ({
  registerUserOidcAccountRoutes: vi.fn(),
}));
vi.mock("./user-admin-password-routes.js", () => ({
  registerUserAdminPasswordRoutes: vi.fn(),
  MIN_PASSWORD_LENGTH: 6,
}));
vi.mock("./user-admin-routes.js", () => ({
  registerUserAdminRoutes: vi.fn(),
}));
vi.mock("./user-admin-host-routes.js", () => ({
  registerUserAdminHostRoutes: vi.fn(),
}));
vi.mock("./user-data-access-routes.js", () => ({
  registerUserDataAccessRoutes: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Multipart request helpers (adapted from identity-avatar-batch.test.ts:184-254)
// ---------------------------------------------------------------------------

/**
 * buildMultipartBody — single file part (from identity-avatar-batch.test.ts VERBATIM).
 */
function buildMultipartBody(
  fieldName: string,
  filename: string,
  contentType: string,
  fileBytes: Buffer,
  boundary: string,
): Buffer {
  const parts: Buffer[] = [
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    ),
    fileBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ];
  return Buffer.concat(parts);
}

/**
 * buildMultipartBodyMixed — text fields + one file part.
 * Per RESEARCH.md § 7 sketch: one non-filename part per text field, then the file part.
 */
function buildMultipartBodyMixed(
  textFields: Record<string, string>,
  file: { fieldName: string; filename: string; contentType: string; bytes: Buffer },
  boundary: string,
): Buffer {
  const parts: Buffer[] = [];

  for (const [name, value] of Object.entries(textFields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n`,
      ),
      Buffer.from(value),
      Buffer.from("\r\n"),
    );
  }

  // File part
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\n` +
        `Content-Type: ${file.contentType}\r\n\r\n`,
    ),
    file.bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );

  return Buffer.concat(parts);
}

/**
 * multipartRequest — single file part (from identity-avatar-batch.test.ts VERBATIM).
 */
function multipartRequest(
  server: http.Server,
  opts: {
    path: string;
    fieldName: string;
    filename: string;
    fileContentType: string;
    fileBytes: Buffer;
  },
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const boundary = "test-boundary-42";
    const body = buildMultipartBody(
      opts.fieldName,
      opts.filename,
      opts.fileContentType,
      opts.fileBytes,
      boundary,
    );

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: opts.path,
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(body.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString());
          } catch {
            parsed = raw.toString();
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * multipartRequestMixed — text fields + file part.
 */
function multipartRequestMixed(
  server: http.Server,
  opts: {
    path: string;
    textFields: Record<string, string>;
    file: { fieldName: string; filename: string; contentType: string; bytes: Buffer };
  },
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const boundary = "test-boundary-mixed-85";
    const body = buildMultipartBodyMixed(opts.textFields, opts.file, boundary);

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: opts.path,
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(body.length),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString());
          } catch {
            parsed = raw.toString();
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

// Minimal valid PNG header — multer's fileFilter only checks client-declared
// Content-Type, so even a 16-byte stub is fine as the "file" bytes.
const MINIMAL_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

// ---------------------------------------------------------------------------
// DB bootstrap helpers
// ---------------------------------------------------------------------------

function bootstrapDb(): void {
  // Create the users table with all columns the POST /create INSERT uses.
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      is_oidc INTEGER NOT NULL DEFAULT 0,
      oidc_identifier TEXT,
      client_id TEXT NOT NULL DEFAULT '',
      client_secret TEXT NOT NULL DEFAULT '',
      issuer_url TEXT NOT NULL DEFAULT '',
      authorization_url TEXT NOT NULL DEFAULT '',
      token_url TEXT NOT NULL DEFAULT '',
      identifier_path TEXT NOT NULL DEFAULT '',
      name_path TEXT NOT NULL DEFAULT '',
      scopes TEXT NOT NULL DEFAULT 'openid email profile',
      totp_secret TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      totp_backup_codes TEXT,
      mxid TEXT,
      avatar_path TEXT,
      display_name TEXT,
      queue_slots INTEGER NOT NULL DEFAULT 5
    )
  `);

  // settings table (read by sign-in setting routes)
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);

  // roles + user_roles tables (needed for default-role assignment)
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT
    )
  `);
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      granted_by TEXT,
      PRIMARY KEY (user_id, role_id)
    );
    CREATE TABLE IF NOT EXISTS user_preferences (
      user_id TEXT PRIMARY KEY,
      whats_new_seen TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Seed roles
  sqliteDb.prepare("INSERT OR IGNORE INTO roles (id, name) VALUES ('role-admin', 'admin')").run();
  sqliteDb.prepare("INSERT OR IGNORE INTO roles (id, name) VALUES ('role-user', 'user')").run();
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

let server: http.Server;
let tmpDir: string;
let originalDataDir: string | undefined;

// Start the server once for all tests — vi.mock is hoisted so mocks are
// already in place before this runs. We share one server across tests and
// reset DB + mock state in beforeEach.
async function startServer(): Promise<http.Server> {
  const mod = await import("./users.js");
  const router = mod.default;
  const app = express();
  // Attach the router at /users so the path is /users/create
  app.use("/users", router);
  return new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
}

// Global server — started before the describe block.
let globalServer: http.Server;

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("POST /users/create (Phase 85 — multipart with mandatory avatar)", () => {
  // Start the server once for all tests in this describe block.
  // Timeout 60s: users.ts imports many sub-routers and can take >10s on fleet load.
  beforeAll(async () => {
    originalDataDir = process.env.DATA_DIR;
    // Use a persistent tmpDir for the server lifetime
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "phase-85-users-global-"));
    process.env.DATA_DIR = tmpDir;

    // Bootstrap the first DB before starting the server (server uses db via getter)
    sqliteDb = new Database(":memory:");
    bootstrapDb();

    globalServer = await startServer();
  }, 60_000);

  afterAll(async () => {
    if (globalServer) {
      await new Promise<void>((resolve) => globalServer.close(() => resolve()));
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
    if (originalDataDir !== undefined) {
      process.env.DATA_DIR = originalDataDir;
    } else {
      delete process.env.DATA_DIR;
    }
    sqliteDb?.close();
  });

  beforeEach(async () => {
    // Fresh SQLite in-memory DB for each test — the mock db getter returns sqliteDb
    // via the module-level variable, so re-assigning here gives each test a clean slate.
    sqliteDb?.close();
    sqliteDb = new Database(":memory:");
    bootstrapDb();

    // Reset auth control to default (passthrough, "caller-id" as userId)
    authControl.pass = true;
    authControl.adminPass = true;
    authControl.recentPass = true;
    authControl.userId = "caller-id";

    // Reset mock call state (not implementations)
    mockWriteUserAvatar.mockClear();
    mockUnlinkUserAvatar.mockClear();
    mockReadUserAvatar.mockClear();
    mockForceSave.mockClear();
    mockRegisterUser.mockClear();
    mockCreateOrUpdateUser.mockClear();
    mockDeactivateUser.mockClear();
    mockJoinHumanToHumansRegistry.mockClear();

    // Default happy-path implementations for matrix-admin-client mocks
    mockCreateOrUpdateUser.mockResolvedValue({
      ok: true,
      mxid: "@user_human:boreal.example-tailnet.ts.net",
      password: "test-pw",
      status: 201,
    });
    mockDeactivateUser.mockResolvedValue({ ok: true });
    // Phase 89-02 Task 3: default happy-path — registry join succeeds.
    mockJoinHumanToHumansRegistry.mockResolvedValue({
      ok: true,
      roomId: "!humans-registry:boreal.example-tailnet.ts.net",
    });

    // Default implementations
    mockWriteUserAvatar.mockImplementation(async (userId, mime) => {
      const extMap: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
      const ext = extMap[mime] ?? "png";
      const filename = `${userId}.${ext}`;
      // Actually write to tmpDir so fs.access checks work in Test 1
      const dir = path.join(tmpDir, "user-avatars");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, filename), Buffer.from("fake-avatar-bytes"));
      return filename;
    });

    mockUnlinkUserAvatar.mockResolvedValue(undefined);
    mockReadUserAvatar.mockResolvedValue({ bytes: Buffer.from("fake-avatar-bytes"), mime: "image/png" });
    mockForceSave.mockResolvedValue(undefined);
    mockRegisterUser.mockResolvedValue(undefined);

    // Reset pending where value
    pendingWhereValue = null;

    server = globalServer;
  });

  afterEach(async () => {
    // Clean the user-avatars dir between tests so Test 1's file check is reliable
    const avatarDir = path.join(tmpDir, "user-avatars");
    try {
      const files = await fs.readdir(avatarDir);
      for (const f of files) {
        await fs.unlink(path.join(avatarDir, f));
      }
    } catch {
      // Dir may not exist — that's fine
    }
  });

  // -------------------------------------------------------------------------
  // Test 1: Happy path
  // -------------------------------------------------------------------------

  it("POST /users/create — happy path (multipart with valid avatar) creates user + file", async () => {
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(200);
    const body = res.body as { message: string; is_admin: boolean };
    expect(body.message).toBe("User created");

    // users row must exist with avatar_path set
    const row = sqliteDb.prepare("SELECT username, avatar_path FROM users WHERE username = ?").get("user") as
      | { username: string; avatar_path: string | null }
      | undefined;
    expect(row).toBeDefined();
    expect(row!.username).toBe("user");
    expect(row!.avatar_path).toBeTruthy();
    expect(row!.avatar_path).toMatch(/\.(png|jpg|webp)$/);

    // What's new: the new account is counted at creation (no history shown).
    const prefs = sqliteDb
      .prepare("SELECT p.whats_new_seen AS s FROM user_preferences p JOIN users u ON u.id = p.user_id WHERE u.username = ?")
      .get("user") as { s: string | null } | undefined;
    expect(prefs?.s).not.toBeNull();
    expect(Array.isArray(JSON.parse(prefs!.s!))).toBe(true);

    // File must exist on disk (mockWriteUserAvatar actually writes to tmpDir)
    const avatarDir = path.join(tmpDir, "user-avatars");
    const files = await fs.readdir(avatarDir);
    expect(files.length).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // Test 2: Missing avatar field → 400, no side effects
  // -------------------------------------------------------------------------

  it("POST /users/create — missing avatar field returns 400 without side effects", async () => {
    // Send multipart with only text fields (no file part)
    const boundary = "test-boundary-text-only";
    const textBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="username"\r\n\r\nuser\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\ns3cret123\r\n`),
      Buffer.from(`--${boundary}--\r\n`),
    ]);

    const res = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: "/users/create",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": String(textBody.length),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            let parsed: unknown;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString()); } catch { parsed = null; }
            resolve({ status: response.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on("error", reject);
      req.write(textBody);
      req.end();
    });

    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toBe("avatar is required");

    // No user row
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(0);

    // writeUserAvatar must NOT have been called
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Test 3: 6 MB avatar → 413
  // -------------------------------------------------------------------------

  it("POST /users/create — 6 MB avatar returns 413", async () => {
    const oversizeBytes = Buffer.alloc(6 * 1024 * 1024, 0xab);

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "big.png",
        contentType: "image/png",
        bytes: oversizeBytes,
      },
    });

    expect(res.status).toBe(413);
    expect((res.body as { error: string }).error).toBe("file too large (max 5 MB)");

    // No user row
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(0);

    // No file written
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Test 4: image/gif → 400 with mime error
  // -------------------------------------------------------------------------

  it("POST /users/create — image/gif returns 400 with mime error", async () => {
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "anim.gif",
        contentType: "image/gif",
        bytes: Buffer.from([0x47, 0x49, 0x46, 0x38]),
      },
    });

    expect(res.status).toBe(400);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/PNG, JPEG, or WebP/);

    // No user row
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(0);

    // No file written
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Test 5: authManager.registerUser throws → rollback row and file
  // -------------------------------------------------------------------------

  it("POST /users/create — encryption failure rolls back both row and file", async () => {
    mockRegisterUser.mockRejectedValueOnce(new Error("encryption init failed"));

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(500);

    // Row must not exist (rollback ran db.delete)
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(0);

    // unlinkUserAvatar must have been called (T-85-06b rollback)
    expect(mockUnlinkUserAvatar).toHaveBeenCalledOnce();
  });

  // -------------------------------------------------------------------------
  // Test 6: forceSave called with the correct label
  // -------------------------------------------------------------------------

  it("POST /users/create — happy path invokes DatabaseSaveTrigger.forceSave with correct label", async () => {
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(200);
    expect(mockForceSave).toHaveBeenCalledWith("phase-85-user-avatar-create");
  });

  // -------------------------------------------------------------------------
  // M4: create-with-mime-mismatch → 400 (declared PNG, bytes are HTML)
  // -------------------------------------------------------------------------

  it("POST /users/create — M4: mime mismatch (declared PNG, bytes are HTML) returns 400", async () => {
    // Stub writeUserAvatar to throw the mime-mismatch error that the real
    // writeUserAvatar (with M4 sniffing) would throw.
    mockWriteUserAvatar.mockRejectedValueOnce(
      new Error("avatar mime mismatch: declared image/png, sniffed unknown"),
    );

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        // Client declares PNG but the stub simulates bytes being HTML
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES, // multer accepts it; real sniff would fail
      },
    });

    expect(res.status).toBe(400);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/avatar mime mismatch/);

    // No user row created
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Test 7: no open sign-up — once an account exists, only a confirmed admin
  // can create one, and the refusals fire BEFORE file-write
  // -------------------------------------------------------------------------

  function seedExistingUser(): void {
    sqliteDb
      .prepare("INSERT INTO users (id, username, password_hash, is_admin) VALUES ('admin-1', 'owner', 'x', 1)")
      .run();
  }

  async function createAs(username: string) {
    return multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username, password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });
  }

  it("POST /users/create — the first account on a brand-new instance needs no sign-in and becomes admin", async () => {
    authControl.adminPass = false;
    authControl.recentPass = false;

    const res = await createAs("first");

    expect(res.status).toBe(200);
    expect((res.body as { is_admin: boolean }).is_admin).toBe(true);
  });

  it("POST /users/create — once an account exists, a non-admin is refused BEFORE file-write", async () => {
    seedExistingUser();
    authControl.adminPass = false;

    const res = await createAs("stranger");

    expect(res.status).toBe(403);
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(1);
  });

  it("POST /users/create — an admin who hasn't confirmed it's them is refused BEFORE file-write", async () => {
    seedExistingUser();
    authControl.userId = "admin-1";
    authControl.recentPass = false;

    const res = await createAs("newbie");

    expect(res.status).toBe(403);
    expect((res.body as { code: string }).code).toBe("REAUTH_REQUIRED");
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(1);
  });

  it("POST /users/create — refuses a password shorter than 6 characters", async () => {
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "first", password: "short", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });
    expect(res.status).toBe(400);
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
  });

  it("POST /users/create — a confirmed admin creates an ordinary (non-admin) user", async () => {
    seedExistingUser();
    authControl.userId = "admin-1";

    const res = await createAs("newbie");

    expect(res.status).toBe(200);
    expect((res.body as { is_admin: boolean }).is_admin).toBe(false);
    const row = sqliteDb
      .prepare("SELECT is_admin FROM users WHERE username = 'newbie'")
      .get() as { is_admin: number };
    expect(row.is_admin).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Test B (88-03): mint-success populates users.mxid
  // -------------------------------------------------------------------------

  it("POST /users/create — (88-03-B) mint-success: createOrUpdateUser called once and mxid stored in users row", async () => {
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(200);

    // createOrUpdateUser must have been called exactly once
    expect(mockCreateOrUpdateUser).toHaveBeenCalledTimes(1);
    // First argument is the mxid (what buildHumanMxid returns per the vi.mock stub)
    expect(mockCreateOrUpdateUser.mock.calls[0][0]).toBe("@user_human:boreal.example-tailnet.ts.net");

    // users row must have mxid populated with the minted mxid
    const row = sqliteDb
      .prepare("SELECT mxid FROM users WHERE username = ?")
      .get("user") as { mxid: string | null } | undefined;
    expect(row).toBeDefined();
    expect(row!.mxid).toBe("@user_human:boreal.example-tailnet.ts.net");

    // deactivateUser must NOT have been called (happy path — no rollback)
    expect(mockDeactivateUser).not.toHaveBeenCalled();
  });

  it("POST /users/create — the person's name is stored and becomes their relay display name", async () => {
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "  Sam   Lee " },
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
    });
    expect(res.status).toBe(200);
    expect(mockCreateOrUpdateUser.mock.calls[0][2]).toBe("Sam Lee");
    const row = sqliteDb.prepare("SELECT display_name FROM users WHERE username = 'user'").get() as {
      display_name: string | null;
    };
    expect(row.display_name).toBe("Sam Lee");
  });

  it("POST /users/create — refuses an account without a name, with no side effects", async () => {
    for (const textFields of [
      { username: "user", password: "s3cret123" },
      { username: "user", password: "s3cret123", name: "   " },
    ]) {
      const res = await multipartRequestMixed(server, {
        path: "/users/create",
        textFields,
        file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      });
      expect(res.status).toBe(400);
      expect((res.body as { error: string }).error).toBe("A name is required (up to 100 characters)");
    }
    expect(mockCreateOrUpdateUser).not.toHaveBeenCalled();
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    expect(count.c).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Test C (88-03): mint-failure refuses create with zero side effects (D-04)
  // -------------------------------------------------------------------------

  it("POST /users/create — (88-03-C) mint-failure: 500 with zero side effects (D-04)", async () => {
    // Override happy-path default: Synapse returns a proxy error
    mockCreateOrUpdateUser.mockResolvedValueOnce({
      ok: false,
      status: 502,
      error: "admin_api_proxy_error",
    });

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(500);
    expect((res.body as { error: string }).error).toBe("relay identity provisioning failed");

    // createOrUpdateUser was called exactly once (the failing attempt)
    expect(mockCreateOrUpdateUser).toHaveBeenCalledTimes(1);

    // deactivateUser must NOT have been called — mint didn't succeed, no account to deactivate
    expect(mockDeactivateUser).not.toHaveBeenCalled();

    // No users row inserted — zero side effects
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users WHERE username = ?").get("user") as { c: number };
    expect(count.c).toBe(0);

    // writeUserAvatar must NOT have been called — mint fail aborts before avatar write
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Test D (88-03): post-mint avatar-write failure calls deactivateUser (D-05 rollback)
  // -------------------------------------------------------------------------

  it("POST /users/create — (88-03-D) post-mint avatar-write failure calls deactivateUser once (D-05)", async () => {
    // Leave createOrUpdateUser at happy-path default (ok, mxid populated)
    // Stub writeUserAvatar to throw — simulates disk-full or I/O error
    mockWriteUserAvatar.mockRejectedValueOnce(new Error("disk full"));

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(500);

    // deactivateUser must have been called exactly once with the minted mxid (D-05 rollback)
    expect(mockDeactivateUser).toHaveBeenCalledTimes(1);
    expect(mockDeactivateUser.mock.calls[0][0]).toBe("@user_human:boreal.example-tailnet.ts.net");

    // No users row inserted — avatar write failed before INSERT
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users WHERE username = ?").get("user") as { c: number };
    expect(count.c).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Phase 89-02 Task 3 — registry-room join hook (D-11)
  // -------------------------------------------------------------------------

  it("POST /users/create — (89-02-T4) happy path fires joinHumanToHumansRegistry once with the minted mxid; failed join logs warning and does NOT return 500 (best-effort per D-12)", async () => {
    // Override the happy-path registry-join default to simulate a failure —
    // proves best-effort semantics: create still returns 200 despite the join
    // failing. Backfill is the safety net (D-12).
    mockJoinHumanToHumansRegistry.mockResolvedValueOnce({
      ok: false,
      status: 500,
      error: "registry_room_not_configured",
    });

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    // The 500 must NOT propagate — create still succeeds.
    expect(res.status).toBe(200);
    // Users row must still be inserted despite the join failure.
    const row = sqliteDb
      .prepare("SELECT mxid FROM users WHERE username = ?")
      .get("user") as { mxid: string | null } | undefined;
    expect(row?.mxid).toBe("@user_human:boreal.example-tailnet.ts.net");
    // Join hook fired exactly once with the minted mxid.
    expect(mockJoinHumanToHumansRegistry).toHaveBeenCalledTimes(1);
    expect(mockJoinHumanToHumansRegistry.mock.calls[0][0]).toBe(
      "@user_human:boreal.example-tailnet.ts.net",
    );
  });

  it("POST /users/create — (89-02-T4b) happy path with successful join: joinHumanToHumansRegistry called once", async () => {
    // Leave default happy-path mocks in place.
    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(200);
    expect(mockJoinHumanToHumansRegistry).toHaveBeenCalledTimes(1);
    expect(mockJoinHumanToHumansRegistry.mock.calls[0][0]).toBe(
      "@user_human:boreal.example-tailnet.ts.net",
    );
  });

  it("POST /users/create — (89-02-T4c) unexpected throw from joinHumanToHumansRegistry is caught; create still returns 200", async () => {
    // Simulate a genuine unhandled throw from the registry-rooms module —
    // defense-in-depth per D-12 rationale.
    mockJoinHumanToHumansRegistry.mockRejectedValueOnce(
      new Error("unexpected registry-rooms failure"),
    );

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(200);
    // Users row still inserted.
    const row = sqliteDb
      .prepare("SELECT mxid FROM users WHERE username = ?")
      .get("user") as { mxid: string | null } | undefined;
    expect(row?.mxid).toBe("@user_human:boreal.example-tailnet.ts.net");
  });

  it("POST /users/create — (89-02-T5) mint failure: joinHumanToHumansRegistry NEVER called (hook lives after mint-success path)", async () => {
    mockCreateOrUpdateUser.mockResolvedValueOnce({
      ok: false,
      status: 502,
      error: "admin_api_proxy_error",
    });

    const res = await multipartRequestMixed(server, {
      path: "/users/create",
      textFields: { username: "user", password: "s3cret123", name: "Sam Lee" },
      file: {
        fieldName: "avatar",
        filename: "avatar.png",
        contentType: "image/png",
        bytes: MINIMAL_PNG_BYTES,
      },
    });

    expect(res.status).toBe(500);
    // Hook is NOT fired on the mint-failure path — mintResult.ok === false
    // returns 500 BEFORE the hook site.
    expect(mockJoinHumanToHumansRegistry).not.toHaveBeenCalled();
  });
});

// =============================================================================
// HTTP helpers for the change/serve endpoint tests
// =============================================================================

/**
 * putMultipartWithAuth — PUT multipart request with a Bearer token.
 * The mock auth middleware ignores the actual token value and reads from
 * authControl.userId instead, so `jwt` just needs to be present (non-empty).
 */
function putMultipartWithAuth(
  server: http.Server,
  opts: {
    path: string;
    file: { fieldName: string; filename: string; contentType: string; bytes: Buffer };
    jwt: string;
  },
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const boundary = "test-boundary-put-85";
    const body = buildMultipartBody(
      opts.file.fieldName,
      opts.file.filename,
      opts.file.contentType,
      opts.file.bytes,
      boundary,
    );

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "PUT",
        path: opts.path,
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(body.length),
          "Authorization": `Bearer ${opts.jwt}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try { parsed = JSON.parse(raw.toString()); } catch { parsed = raw.toString(); }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

/**
 * putNoBodyWithAuth — PUT request with no multipart body (for missing-avatar test).
 */
function putNoBodyWithAuth(
  server: http.Server,
  opts: { path: string; jwt: string },
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "PUT",
        path: opts.path,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "0",
          "Authorization": `Bearer ${opts.jwt}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try { parsed = JSON.parse(raw.toString()); } catch { parsed = raw.toString(); }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * putOversizeWithAuth — PUT request with a 6 MB multipart body (oversize test).
 */
function putOversizeWithAuth(
  server: http.Server,
  opts: { path: string; jwt: string },
): Promise<{ status: number; body: unknown }> {
  return putMultipartWithAuth(server, {
    path: opts.path,
    file: {
      fieldName: "avatar",
      filename: "big.png",
      contentType: "image/png",
      bytes: Buffer.alloc(6 * 1024 * 1024, 0xab),
    },
    jwt: opts.jwt,
  });
}

/**
 * getWithAuth — GET request with a Bearer token. Returns raw Buffer body for
 * binary responses (200 image), or parsed JSON for error responses.
 */
function getWithAuth(
  server: http.Server,
  opts: { path: string; jwt: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer | unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: opts.path,
        headers: {
          "Authorization": `Bearer ${opts.jwt}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          // Attempt JSON parse; if it fails, return raw Buffer (binary image).
          let body: Buffer | unknown;
          try {
            body = JSON.parse(raw.toString());
          } catch {
            body = raw;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * getNoAuth — GET request WITHOUT an Authorization header (unauthenticated test).
 */
function getNoAuth(
  server: http.Server,
  opts: { path: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "GET",
        path: opts.path,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try { parsed = JSON.parse(raw.toString()); } catch { parsed = raw.toString(); }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// =============================================================================
// DB helpers for change/serve tests
// =============================================================================

/**
 * insertUser — directly inserts a users row into the in-memory SQLite DB for
 * use as test seed data. Returns the inserted id.
 * isAdmin: 0 = non-admin, 1 = admin (first user convention).
 */
function insertUser(opts: {
  id: string;
  username: string;
  isAdmin?: 0 | 1;
  avatarPath?: string | null;
}): void {
  sqliteDb
    .prepare(
      "INSERT OR IGNORE INTO users (id, username, password_hash, is_admin, is_oidc, avatar_path) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      opts.id,
      opts.username,
      "hash-placeholder",
      opts.isAdmin ?? 0,
      0,
      opts.avatarPath ?? null,
    );
}

// =============================================================================
// PUT /users/:id/avatar — change endpoint (Phase 85, D-10)
// =============================================================================

describe("PUT /users/:id/avatar (Phase 85 — change endpoint)", () => {
  // Reuse the global server spun up by the /create suite.
  // Since vi.mock is hoisted and the server is shared, we just reset state in beforeEach.

  let changeServer: http.Server;

  // Start a dedicated server for this suite if globalServer is not available.
  // (In practice, both describe blocks share the same module import via vi.mock,
  //  so we start a new server here to avoid coupling to the /create suite's lifecycle.)
  beforeAll(async () => {
    const mod = await import("./users.js");
    const router = mod.default;
    const app = express();
    app.use("/users", router);
    changeServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
  }, 60_000);

  afterAll(async () => {
    if (changeServer) {
      await new Promise<void>((resolve) => changeServer.close(() => resolve()));
    }
  });

  beforeEach(async () => {
    // Fresh DB slate
    sqliteDb?.close();
    sqliteDb = new Database(":memory:");
    bootstrapDb();

    // Reset auth control
    authControl.pass = true;
    authControl.adminPass = true;
    authControl.recentPass = true;
    authControl.userId = "user-id";

    // Reset mock calls
    mockWriteUserAvatar.mockClear();
    mockUnlinkUserAvatar.mockClear();
    mockReadUserAvatar.mockClear();
    mockForceSave.mockClear();
    mockRegisterUser.mockClear();

    // Default implementations
    mockWriteUserAvatar.mockImplementation(async (userId: string, mime: string) => {
      const extMap: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
      return `${userId}.${extMap[mime] ?? "png"}`;
    });
    mockUnlinkUserAvatar.mockResolvedValue(undefined);
    mockReadUserAvatar.mockResolvedValue({ bytes: MINIMAL_PNG_BYTES, mime: "image/png" });
    mockForceSave.mockResolvedValue(undefined);
    mockRegisterUser.mockResolvedValue(undefined);

    pendingWhereValue = null;

    // Seed: user (user, has existing avatar)
    insertUser({ id: "user-id", username: "user", isAdmin: 0, avatarPath: "user-id.png" });
    // Seed: Bob (admin)
    insertUser({ id: "bob-id", username: "bob", isAdmin: 1, avatarPath: "bob-id.png" });
    // Seed: Charlie (non-admin, non-user)
    insertUser({ id: "charlie-id", username: "charlie", isAdmin: 0, avatarPath: "charlie-id.png" });
  });

  // ---------------------------------------------------------------------------
  // Test 1: Own user happy path → 200, row updated, forceSave called
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — own user happy path returns 200 with updated avatarPath", async () => {
    authControl.userId = "user-id";
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.png");

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(200);
    const body = res.body as { id: string; avatarPath: string };
    expect(body.id).toBe("user-id");
    expect(body.avatarPath).toBe("user-id.png");
    expect(mockWriteUserAvatar).toHaveBeenCalledWith("user-id", "image/png", expect.any(Buffer));
  });

  // ---------------------------------------------------------------------------
  // Test 2: Admin changes another user → 200
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — admin can change another user's avatar → 200", async () => {
    authControl.userId = "bob-id"; // Bob is admin
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.png");

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(200);
    expect(mockWriteUserAvatar).toHaveBeenCalledWith("user-id", "image/png", expect.any(Buffer));
  });

  // ---------------------------------------------------------------------------
  // Test 3: Non-admin changes another user → 403
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — non-admin changing another user returns 403", async () => {
    authControl.userId = "charlie-id"; // Charlie is non-admin

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(403);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/Not authorized to change this user/);

    // No file written
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();

    // user's row unchanged
    const row = sqliteDb.prepare("SELECT avatar_path FROM users WHERE id = ?").get("user-id") as
      | { avatar_path: string | null }
      | undefined;
    expect(row?.avatar_path).toBe("user-id.png");
  });

  // ---------------------------------------------------------------------------
  // Test 4: Ext-swap (PNG → JPEG) — old file unlinked, new file has .jpg ext
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — ext-swap: old .png file unlinked, new .jpg file created", async () => {
    authControl.userId = "user-id";
    // user currently has user-id.png; new upload is JPEG → user-id.jpg
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.jpg");

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.jpg", contentType: "image/jpeg", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(200);
    const body = res.body as { avatarPath: string };
    expect(body.avatarPath).toBe("user-id.jpg");

    // Old file unlinked (user-id.png !== user-id.jpg → unlink called with old name)
    expect(mockUnlinkUserAvatar).toHaveBeenCalledWith("user-id.png");

    // DB row updated
    const row = sqliteDb.prepare("SELECT avatar_path FROM users WHERE id = ?").get("user-id") as
      | { avatar_path: string | null }
      | undefined;
    expect(row?.avatar_path).toBe("user-id.jpg");
  });

  // ---------------------------------------------------------------------------
  // Test 5: Same-ext (PNG → PNG) — no old-file unlink (file overwritten in place)
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — same-ext: no old-file unlink (file overwritten in place)", async () => {
    authControl.userId = "user-id";
    // New upload is also PNG → user-id.png (same name)
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.png");

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(200);

    // unlinkUserAvatar must NOT have been called (same filename → overwrite in place)
    expect(mockUnlinkUserAvatar).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Test 6: UPDATE rollback — new file unlinked if SQL fails
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — SQL UPDATE failure: new file unlinked (rollback)", async () => {
    authControl.userId = "user-id";
    // New upload is JPEG (ext-swap) → new filename differs from old
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.jpg");

    // Make the SQLite prepare().run() throw for UPDATE
    const realPrepare = sqliteDb.prepare.bind(sqliteDb);
    const originalPrepare = sqliteDb.prepare;
    // Patch prepare to throw on the UPDATE statement
    let patchInstalled = false;
    sqliteDb.prepare = (sql: string) => {
      if (!patchInstalled && sql.includes("UPDATE users SET avatar_path")) {
        patchInstalled = true;
        const stmt = realPrepare(sql);
        // Return a fake statement whose run throws
        return {
          ...stmt,
          run: (..._args: unknown[]) => { throw new Error("Simulated SQL UPDATE failure"); },
        } as ReturnType<typeof originalPrepare>;
      }
      return realPrepare(sql);
    };

    try {
      const res = await putMultipartWithAuth(changeServer, {
        path: "/users/user-id/avatar",
        file: { fieldName: "avatar", filename: "avatar.jpg", contentType: "image/jpeg", bytes: MINIMAL_PNG_BYTES },
        jwt: "valid-jwt",
      });

      expect(res.status).toBe(500);

      // New file (different name) must be unlinked on rollback
      expect(mockUnlinkUserAvatar).toHaveBeenCalledWith("user-id.jpg");

      // DB row unchanged
      const row = sqliteDb.prepare("SELECT avatar_path FROM users WHERE id = ?").get("user-id") as
        | { avatar_path: string | null }
        | undefined;
      expect(row?.avatar_path).toBe("user-id.png");
    } finally {
      // Restore prepare
      sqliteDb.prepare = originalPrepare;
    }
  });

  // ---------------------------------------------------------------------------
  // Test 7: Target user doesn't exist → 404 BEFORE any file-write
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — target user not found → 404 without file write", async () => {
    authControl.userId = "bob-id"; // Admin trying to update nonexistent user

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/nonexistent-user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(404);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/User not found/);

    // No file written
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Test 8: Missing avatar field → 400 "missing avatar field"
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — missing avatar field returns 400", async () => {
    authControl.userId = "user-id";

    const res = await putNoBodyWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      jwt: "valid-jwt",
    });

    // multer receives no file → req.file is undefined → 400
    expect(res.status).toBe(400);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/missing avatar field/);

    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Test 9: Oversize upload → 413 via multer error handler
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — 6 MB upload returns 413 via multer error handler", async () => {
    authControl.userId = "user-id";

    const res = await putOversizeWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(413);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/file too large/);

    expect(mockWriteUserAvatar).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // M7: own-or-admin authz fires BEFORE multer — non-admin non-owner gets 403
  // without writeUserAvatar (i.e., without any file processing in the handler)
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — M7: non-admin non-owner returns 403 without invoking writeUserAvatar", async () => {
    // Charlie is non-admin and is NOT user — authz must fire before body parse.
    authControl.userId = "charlie-id";

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    // Must be 403 from the middleware (before multer buffers the file)
    expect(res.status).toBe(403);
    const body = res.body as { error: string };
    expect(body.error).toMatch(/Not authorized to change this user/);

    // writeUserAvatar MUST NOT have been called — proves the handler body was never reached
    expect(mockWriteUserAvatar).not.toHaveBeenCalled();

    // user's row must be unchanged
    const row = sqliteDb.prepare("SELECT avatar_path FROM users WHERE id = ?").get("user-id") as
      | { avatar_path: string | null }
      | undefined;
    expect(row?.avatar_path).toBe("user-id.png");
  });

  // ---------------------------------------------------------------------------
  // M3: EPERM on old-file unlink after successful UPDATE → 200, not 500
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — M3: EPERM on old-file unlink returns 200 (not 500) after successful UPDATE", async () => {
    authControl.userId = "user-id";
    // New upload is JPEG → user-id.jpg (ext-swap, so old user-id.png will be unlinked)
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.jpg");
    // unlinkUserAvatar throws EPERM on the old-file call (second overall call to unlinkUserAvatar)
    const epermErr = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    mockUnlinkUserAvatar.mockRejectedValueOnce(epermErr);

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.jpg", contentType: "image/jpeg", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    // Must be 200 — the row was updated successfully despite unlink EPERM
    expect(res.status).toBe(200);
    const body = res.body as { id: string; avatarPath: string };
    expect(body.avatarPath).toBe("user-id.jpg");

    // Row must reflect the new filename
    const row = sqliteDb.prepare("SELECT avatar_path FROM users WHERE id = ?").get("user-id") as
      | { avatar_path: string | null }
      | undefined;
    expect(row?.avatar_path).toBe("user-id.jpg");

    // unlinkUserAvatar was called (with the old filename — may have thrown)
    expect(mockUnlinkUserAvatar).toHaveBeenCalledWith("user-id.png");
  });

  // ---------------------------------------------------------------------------
  // M2: old-filename is the value AT UPDATE time (atomic SELECT+UPDATE tx)
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — M2: old filename unlinked is the atomic tx-read value, not a stale pre-read", async () => {
    // Set up user with old avatar "user-id.png"
    authControl.userId = "user-id";
    // New upload produces "user-id.jpg"
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.jpg");

    // Patch db.$client.transaction to spy that it is called (proving the
    // SELECT+UPDATE runs in a single tx, not two separate calls).
    const realTransaction = sqliteDb.transaction.bind(sqliteDb);
    let transactionCalled = false;
    sqliteDb.transaction = (fn: (...args: unknown[]) => unknown) => {
      transactionCalled = true;
      return realTransaction(fn);
    };

    try {
      const res = await putMultipartWithAuth(changeServer, {
        path: "/users/user-id/avatar",
        file: { fieldName: "avatar", filename: "avatar.jpg", contentType: "image/jpeg", bytes: MINIMAL_PNG_BYTES },
        jwt: "valid-jwt",
      });

      expect(res.status).toBe(200);

      // The atomic transaction must have been used
      expect(transactionCalled).toBe(true);

      // Old filename (user-id.png) must have been unlinked
      expect(mockUnlinkUserAvatar).toHaveBeenCalledWith("user-id.png");

      // Row updated to new filename
      const row = sqliteDb.prepare("SELECT avatar_path FROM users WHERE id = ?").get("user-id") as
        | { avatar_path: string | null }
        | undefined;
      expect(row?.avatar_path).toBe("user-id.jpg");
    } finally {
      // Restore transaction
      sqliteDb.transaction = realTransaction;
    }
  });

  // ---------------------------------------------------------------------------
  // Test 10: Save trigger label verified
  // ---------------------------------------------------------------------------
  it("PUT /:id/avatar — happy path invokes forceSave with 'phase-85-user-avatar-change'", async () => {
    authControl.userId = "user-id";
    mockWriteUserAvatar.mockResolvedValueOnce("user-id.png");

    const res = await putMultipartWithAuth(changeServer, {
      path: "/users/user-id/avatar",
      file: { fieldName: "avatar", filename: "avatar.png", contentType: "image/png", bytes: MINIMAL_PNG_BYTES },
      jwt: "valid-jwt",
    });

    expect(res.status).toBe(200);
    expect(mockForceSave).toHaveBeenCalledWith("phase-85-user-avatar-change");
  });
});

// =============================================================================
// GET /users/:id/avatar — serve endpoint (Phase 85, D-11)
// =============================================================================

describe("GET /users/:id/avatar (Phase 85 — serve endpoint)", () => {
  let serveServer: http.Server;

  beforeAll(async () => {
    const mod = await import("./users.js");
    const router = mod.default;
    const app = express();
    app.use("/users", router);
    serveServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
  }, 60_000);

  afterAll(async () => {
    if (serveServer) {
      await new Promise<void>((resolve) => serveServer.close(() => resolve()));
    }
  });

  beforeEach(async () => {
    sqliteDb?.close();
    sqliteDb = new Database(":memory:");
    bootstrapDb();

    authControl.pass = true;
    authControl.adminPass = true;
    authControl.recentPass = true;
    authControl.userId = "any-user-id";

    mockWriteUserAvatar.mockClear();
    mockUnlinkUserAvatar.mockClear();
    mockReadUserAvatar.mockClear();
    mockForceSave.mockClear();
    mockRegisterUser.mockClear();

    mockWriteUserAvatar.mockImplementation(async (userId: string, mime: string) => {
      const extMap: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
      return `${userId}.${extMap[mime] ?? "png"}`;
    });
    mockUnlinkUserAvatar.mockResolvedValue(undefined);
    mockReadUserAvatar.mockResolvedValue({ bytes: MINIMAL_PNG_BYTES, mime: "image/png" });
    mockForceSave.mockResolvedValue(undefined);
    mockRegisterUser.mockResolvedValue(undefined);

    pendingWhereValue = null;

    // Seed user with a PNG avatar
    insertUser({ id: "user-id", username: "user", isAdmin: 0, avatarPath: "user-id.png" });
    // Seed Bob with a webp avatar
    insertUser({ id: "bob-id", username: "bob", isAdmin: 0, avatarPath: "bob-id.webp" });
    // Seed Charlie with NO avatar (null pointer)
    insertUser({ id: "charlie-id", username: "charlie", isAdmin: 0, avatarPath: null });
  });

  // ---------------------------------------------------------------------------
  // Test 1: Happy path PNG → 200 with Content-Type: image/png and bytes
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — serves PNG bytes with Content-Type: image/png", async () => {
    mockReadUserAvatar.mockResolvedValueOnce({ bytes: MINIMAL_PNG_BYTES, mime: "image/png" });

    const res = await getWithAuth(serveServer, { path: "/users/user-id/avatar", jwt: "valid-jwt" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/image\/png/);
    expect(mockReadUserAvatar).toHaveBeenCalledWith("user-id.png");
  });

  // ---------------------------------------------------------------------------
  // Test 2: Happy path WebP → 200 with Content-Type: image/webp
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — serves WebP bytes with Content-Type: image/webp", async () => {
    const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46]); // RIFF header stub
    mockReadUserAvatar.mockResolvedValueOnce({ bytes: webpBytes, mime: "image/webp" });

    const res = await getWithAuth(serveServer, { path: "/users/bob-id/avatar", jwt: "valid-jwt" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/image\/webp/);
    expect(mockReadUserAvatar).toHaveBeenCalledWith("bob-id.webp");
  });

  // ---------------------------------------------------------------------------
  // Test 3: Null avatar_path (pre-Phase-85 user) → 404 "no avatar for this user"
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — null avatar_path returns 404 with 'no avatar for this user'", async () => {
    const res = await getWithAuth(serveServer, { path: "/users/charlie-id/avatar", jwt: "valid-jwt" });

    expect(res.status).toBe(404);
    const body = res.body as { error: string };
    expect(body.error).toBe("no avatar for this user");

    // readUserAvatar must NOT have been called (null pointer detected first)
    expect(mockReadUserAvatar).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Test 4: Row doesn't exist → 404 "no avatar for this user"
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — nonexistent user returns 404", async () => {
    const res = await getWithAuth(serveServer, { path: "/users/nonexistent-id/avatar", jwt: "valid-jwt" });

    expect(res.status).toBe(404);
    const body = res.body as { error: string };
    expect(body.error).toBe("no avatar for this user");

    expect(mockReadUserAvatar).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Test 5: Row exists with pointer, but file missing on disk → 404 (not 500)
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — file missing on disk (ENOENT) returns 404 not 500", async () => {
    const enoentErr = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    mockReadUserAvatar.mockRejectedValueOnce(enoentErr);

    const res = await getWithAuth(serveServer, { path: "/users/user-id/avatar", jwt: "valid-jwt" });

    expect(res.status).toBe(404);
    const body = res.body as { error: string };
    expect(body.error).toBe("no avatar file on disk");
  });

  // ---------------------------------------------------------------------------
  // Test 6: Unauthenticated caller → 401
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — unauthenticated (no JWT) returns 401", async () => {
    // authControl.pass = false simulates the authenticateJWT middleware returning 401
    authControl.pass = false;

    const res = await getNoAuth(serveServer, { path: "/users/user-id/avatar" });

    // Note: getNoAuth sends no Authorization header; the mock middleware checks authControl.pass
    // Since the request has no header, we need to make the middleware reject based on that.
    // BUT: the mock middleware currently checks authControl.pass, not the header.
    // For this test, set authControl.pass = false to simulate an unauthed request.
    expect(res.status).toBe(401);
  });

  // ---------------------------------------------------------------------------
  // Test 7: Any logged-in user can fetch any other user's avatar (auth model check)
  // ---------------------------------------------------------------------------
  it("GET /:id/avatar — any authenticated user can fetch any other user's avatar", async () => {
    // Dave (non-admin, non-user) fetches user's avatar
    authControl.userId = "dave-id"; // Not in DB, but GET only checks auth, not row-ownership
    // Insert Dave so the auth middleware doesn't fail user lookup (GET doesn't check DB for caller)
    // Note: the GET handler does NOT do caller-DB-lookup — it only runs authenticateJWT then
    // reads the target's row. So Dave doesn't need to exist in DB for this to work.
    mockReadUserAvatar.mockResolvedValueOnce({ bytes: MINIMAL_PNG_BYTES, mime: "image/png" });

    const res = await getWithAuth(serveServer, { path: "/users/user-id/avatar", jwt: "valid-jwt" });

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/image\/png/);
  });
});

// =============================================================================
// DELETE /users/delete-account — M5: forceSave after row deletion
// =============================================================================

/**
 * deleteAccountWithAuth — DELETE /users/delete-account with JSON body.
 */
function deleteAccountWithAuth(
  server: http.Server,
  opts: { password: string; jwt: string },
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const bodyStr = JSON.stringify({ password: opts.password });
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: "DELETE",
        path: "/users/delete-account",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(bodyStr)),
          "Authorization": `Bearer ${opts.jwt}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try { parsed = JSON.parse(raw.toString()); } catch { parsed = raw.toString(); }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

describe("DELETE /users/delete-account (M5 — forceSave after row deletion)", () => {
  let deleteServer: http.Server;

  beforeAll(async () => {
    const mod = await import("./users.js");
    const router = mod.default;
    const app = express();
    app.use(express.json());
    app.use("/users", router);
    deleteServer = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
  }, 60_000);

  afterAll(async () => {
    if (deleteServer) {
      await new Promise<void>((resolve) => deleteServer.close(() => resolve()));
    }
  });

  beforeEach(async () => {
    sqliteDb?.close();
    sqliteDb = new Database(":memory:");
    bootstrapDb();

    authControl.pass = true;
    authControl.adminPass = true;
    authControl.recentPass = true;
    authControl.userId = "user-id";

    mockWriteUserAvatar.mockClear();
    mockUnlinkUserAvatar.mockClear();
    mockReadUserAvatar.mockClear();
    mockForceSave.mockClear();
    mockRegisterUser.mockClear();
    mockDeactivateUser.mockClear();

    mockWriteUserAvatar.mockImplementation(async (userId: string, mime: string) => {
      const extMap: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
      return `${userId}.${extMap[mime] ?? "png"}`;
    });
    mockUnlinkUserAvatar.mockResolvedValue(undefined);
    mockReadUserAvatar.mockResolvedValue({ bytes: MINIMAL_PNG_BYTES, mime: "image/png" });
    mockForceSave.mockResolvedValue(undefined);
    mockRegisterUser.mockResolvedValue(undefined);
    mockDeactivateUser.mockResolvedValue({ ok: true });

    pendingWhereValue = null;
  });

  // M5: forceSave called with correct label on delete-account happy path
  it("DELETE /users/delete-account — M5: forceSave called with 'phase-85-user-delete-account' after row deletion", async () => {
    const password = "s3cret123";
    const passwordHash = await bcrypt.hash(password, 4); // low rounds for test speed

    // Insert user (non-admin, non-OIDC) with a real bcrypt hash so the
    // password check in the handler succeeds.
    sqliteDb
      .prepare(
        "INSERT OR REPLACE INTO users (id, username, password_hash, is_admin, is_oidc, avatar_path) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("user-id", "user", passwordHash, 0, 0, "user-id.png");

    authControl.userId = "user-id";

    const res = await deleteAccountWithAuth(deleteServer, { password, jwt: "valid-jwt" });

    expect(res.status).toBe(200);
    const body = res.body as { message: string };
    expect(body.message).toBe("Account deleted successfully");

    // M5: forceSave must have been called with the exact label
    expect(mockForceSave).toHaveBeenCalledWith("phase-85-user-delete-account");

    // Row deleted
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users WHERE id = ?").get("user-id") as { c: number };
    expect(count.c).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Test B (D-09): deactivateUser called with userRecord.mxid before row DELETE
  // -------------------------------------------------------------------------

  it("DELETE /users/delete-account — deactivateUser called with userRecord.mxid before row DELETE (D-09)", async () => {
    const password = "s3cret123";
    const passwordHash = await bcrypt.hash(password, 4);

    sqliteDb
      .prepare(
        "INSERT OR REPLACE INTO users (id, username, password_hash, is_admin, is_oidc, avatar_path, mxid) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("user-id", "user", passwordHash, 0, 0, null, "@user_human:boreal.example-tailnet.ts.net");

    authControl.userId = "user-id";

    const res = await deleteAccountWithAuth(deleteServer, { password, jwt: "valid-jwt" });

    expect(res.status).toBe(200);
    expect(mockDeactivateUser).toHaveBeenCalledTimes(1);
    expect(mockDeactivateUser).toHaveBeenCalledWith("@user_human:boreal.example-tailnet.ts.net");

    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users WHERE id = ?").get("user-id") as { c: number };
    expect(count.c).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Test C: mxid=null skips deactivateUser (legacy/OIDC user)
  // -------------------------------------------------------------------------

  it("DELETE /users/delete-account — mxid=null skips deactivateUser (legacy/OIDC user)", async () => {
    const password = "s3cret123";
    const passwordHash = await bcrypt.hash(password, 4);

    sqliteDb
      .prepare(
        "INSERT OR REPLACE INTO users (id, username, password_hash, is_admin, is_oidc, avatar_path, mxid) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("bob-id", "bob", passwordHash, 0, 0, null, null);

    authControl.userId = "bob-id";

    const res = await deleteAccountWithAuth(deleteServer, { password, jwt: "valid-jwt" });

    expect(res.status).toBe(200);
    expect(mockDeactivateUser).not.toHaveBeenCalled();

    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users WHERE id = ?").get("bob-id") as { c: number };
    expect(count.c).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Test D (D-10): Synapse fail on deactivate logs warning and proceeds with DELETE
  // -------------------------------------------------------------------------

  it("DELETE /users/delete-account — Synapse fail on deactivate logs warning and proceeds with DELETE (D-10)", async () => {
    const password = "s3cret123";
    const passwordHash = await bcrypt.hash(password, 4);

    sqliteDb
      .prepare(
        "INSERT OR REPLACE INTO users (id, username, password_hash, is_admin, is_oidc, avatar_path, mxid) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("user-id", "user", passwordHash, 0, 0, null, "@user_human:boreal.example-tailnet.ts.net");

    authControl.userId = "user-id";

    mockDeactivateUser.mockResolvedValueOnce({ ok: false, status: 504, error: "admin_api_timeout" });

    const res = await deleteAccountWithAuth(deleteServer, { password, jwt: "valid-jwt" });

    // Key assertion: delete not blocked by Synapse failure
    expect(res.status).toBe(200);
    expect(mockDeactivateUser).toHaveBeenCalledTimes(1);
    expect(mockDeactivateUser).toHaveBeenCalledWith("@user_human:boreal.example-tailnet.ts.net");

    // Row is gone — proves delete PROCEEDED despite Synapse failure
    const count = sqliteDb.prepare("SELECT COUNT(*) as c FROM users WHERE id = ?").get("user-id") as { c: number };
    expect(count.c).toBe(0);
  });
});
