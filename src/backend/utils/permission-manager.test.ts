import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

// permission-manager imports the side-effectful DB barrel and the logger at the
// top level. Stub both so importing the module does not spin up the real
// database / encryption stack. We then drive hasPermission via a spied
// getUserPermissions so we test the wildcard-matching logic in isolation.
// canAccessHost runs against a real in-memory SQLite swapped in per test.
const dbHolder = vi.hoisted(() => ({ db: {} as unknown }));
vi.mock("../database/db/index.js", () => ({
  get db() {
    return dbHolder.db;
  },
}));
vi.mock("./logger.js", () => ({
  databaseLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const { PermissionManager } = await import("./permission-manager.js");

type PermissionManagerInstance = ReturnType<
  typeof PermissionManager.getInstance
>;

describe("PermissionManager.hasPermission wildcard matching", () => {
  let manager: PermissionManagerInstance;

  function withPermissions(permissions: string[]) {
    vi.spyOn(manager, "getUserPermissions").mockResolvedValue(permissions);
  }

  beforeEach(() => {
    manager = PermissionManager.getInstance();
    vi.restoreAllMocks();
  });

  it("grants everything for the global wildcard '*'", async () => {
    withPermissions(["*"]);
    expect(await manager.hasPermission("u1", "hosts.read")).toBe(true);
    expect(await manager.hasPermission("u1", "anything.at.all")).toBe(true);
  });

  it("grants an exact permission match", async () => {
    withPermissions(["hosts.read", "hosts.write"]);
    expect(await manager.hasPermission("u1", "hosts.read")).toBe(true);
  });

  it("grants via a prefix wildcard", async () => {
    withPermissions(["hosts.*"]);
    expect(await manager.hasPermission("u1", "hosts.read")).toBe(true);
    expect(await manager.hasPermission("u1", "hosts.write")).toBe(true);
  });

  it("grants via a deep prefix wildcard", async () => {
    withPermissions(["admin.users.*"]);
    expect(await manager.hasPermission("u1", "admin.users.delete")).toBe(true);
  });

  it("denies when no exact or wildcard permission matches", async () => {
    withPermissions(["hosts.read"]);
    expect(await manager.hasPermission("u1", "hosts.write")).toBe(false);
    expect(await manager.hasPermission("u1", "credentials.read")).toBe(false);
  });

  it("denies when the user has no permissions", async () => {
    withPermissions([]);
    expect(await manager.hasPermission("u1", "hosts.read")).toBe(false);
  });

  it("does not let a narrower wildcard grant a sibling branch", async () => {
    withPermissions(["hosts.read.*"]);
    expect(await manager.hasPermission("u1", "hosts.write")).toBe(false);
  });
});

describe("PermissionManager.canAccessHost", () => {
  let sqlite: InstanceType<typeof Database>;
  let manager: PermissionManagerInstance;

  beforeEach(async () => {
    const schema = await import("../database/db/schema.js");
    sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL);
      CREATE TABLE host_access (id INTEGER PRIMARY KEY, host_id INTEGER NOT NULL, user_id TEXT, role_id INTEGER, granted_by TEXT NOT NULL, permission_level TEXT NOT NULL DEFAULT 'view', expires_at TEXT);
      CREATE TABLE user_roles (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, role_id INTEGER NOT NULL);
    `);
    sqlite.prepare("INSERT INTO ssh_data (id, user_id) VALUES (?, ?)").run(1, "u-owner");
    // A stored share of host 1 to u-guest, directly and through a role.
    sqlite
      .prepare("INSERT INTO host_access (host_id, user_id, role_id, granted_by) VALUES (?, ?, ?, ?)")
      .run(1, "u-guest", null, "u-owner");
    sqlite
      .prepare("INSERT INTO host_access (host_id, user_id, role_id, granted_by) VALUES (?, ?, ?, ?)")
      .run(1, null, 7, "u-owner");
    sqlite.prepare("INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)").run("u-guest", 7);
    dbHolder.db = drizzle(sqlite, { schema });
    manager = PermissionManager.getInstance();
  });

  afterEach(() => sqlite.close());

  it("lets the owner in", async () => {
    expect(await manager.canAccessHost("u-owner", 1, "write")).toEqual({
      hasAccess: true,
      isOwner: true,
    });
  });

  it("a stored share (direct or through a role) grants nothing — host sharing is switched off", async () => {
    for (const action of ["read", "execute", "write"] as const) {
      expect(await manager.canAccessHost("u-guest", 1, action)).toEqual({
        hasAccess: false,
        isOwner: false,
      });
    }
  });

  it("denies an unknown host", async () => {
    expect((await manager.canAccessHost("u-owner", 99)).hasAccess).toBe(false);
  });
});
