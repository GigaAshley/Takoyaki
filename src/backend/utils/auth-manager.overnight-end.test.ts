/**
 * Overnight sign-in ends, driven through the real sign-in check against an
 * in-memory database: a long sign-in runs past its normal end to 3 AM in the
 * person's zone and no further; short sign-ins and people with no known zone
 * end on time; a sign-in from before this change gets its cookie renewed once
 * so the browser doesn't drop it at the old time; the sweep and a fresh
 * sign-in's token agree with the check.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";

const SECRET = "test-secret";
let sqlite: Database.Database;
let drizzleDb: ReturnType<typeof drizzle>;

vi.mock("../database/db/index.js", () => ({
  get db() {
    return drizzleDb;
  },
  saveMemoryDatabaseToFile: async () => {},
}));
vi.mock("./logger.js", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn() };
  return { authLogger: l, databaseLogger: l };
});
vi.mock("./system-crypto.js", () => ({
  SystemCrypto: { getInstance: () => ({ getJWTSecret: async () => SECRET }) },
}));
vi.mock("./user-crypto.js", () => ({
  UserCrypto: {
    getInstance: () => ({
      setSessionExpiredCallback: () => {},
      getUserDataKey: () => null,
      restoreUserDataKey: () => {},
      logoutUser: () => {},
    }),
  },
}));
vi.mock("./data-crypto.js", () => ({ DataCrypto: {} }));

import { AuthManager } from "./auth-manager.js";

const H = 60 * 60 * 1000;

function bootstrap(): void {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, password_hash TEXT NOT NULL DEFAULT '',
      is_admin INTEGER NOT NULL DEFAULT 0, time_zone TEXT, time_zone_pinned INTEGER NOT NULL DEFAULT 0);
    INSERT INTO users (id, username, time_zone) VALUES ('east', 'east', 'America/New_York'), ('nozone', 'nozone', NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, jwt_token TEXT NOT NULL,
      device_type TEXT NOT NULL, device_info TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL, confirmed_at TEXT, is_revoked INTEGER DEFAULT 0);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  drizzleDb = drizzle(sqlite);
}

/** A sign-in made the old way: token ends exactly at the normal end. */
function oldSignIn(id: string, userId: string, start: string, hours: number): string {
  const created = new Date(start).getTime();
  const end = created + hours * H;
  const token = jwt.sign({ userId, sessionId: id, iat: Math.floor(created / 1000), exp: Math.floor(end / 1000) }, SECRET);
  sqlite
    .prepare("INSERT INTO sessions (id, user_id, jwt_token, device_type, device_info, created_at, expires_at, last_active_at) VALUES (?, ?, ?, 'web', 'test', ?, ?, ?)")
    .run(id, userId, token, new Date(created).toISOString(), new Date(end).toISOString(), new Date(created).toISOString());
  return token;
}

async function check(token: string, via: "cookie" | "bearer" = "cookie") {
  const req = {
    cookies: via === "cookie" ? { jwt: token } : {},
    headers: via === "bearer" ? { authorization: `Bearer ${token}` } : {},
    secure: true,
  } as unknown as Request;
  const out: { status: number; body?: any; passed: boolean; cookie?: { token: string; maxAge: number } } = {
    status: 200,
    passed: false,
  };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return res;
    },
    clearCookie() {
      return res;
    },
    cookie(_name: string, value: string, opts: { maxAge: number }) {
      out.cookie = { token: value, maxAge: opts.maxAge };
      return res;
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    out.passed = true;
  };
  await AuthManager.getInstance().createAuthMiddleware()(req, res, next);
  return out;
}

function at(t: string) {
  vi.setSystemTime(new Date(t));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  bootstrap();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the sign-in check", () => {
  // Signed in 2:00 PM Eastern Dec 1 for 30 days: normal end 2 PM Eastern Dec 31,
  // real end 3 AM Eastern Jan 1 (08:00Z).
  const START = "2026-12-01T19:00:00Z";

  it("lets a long sign-in run past its normal end until 3 AM in the person's zone", async () => {
    at("2026-12-20T15:00:00Z");
    const token = oldSignIn("s1", "east", START, 720);
    const renewed = await check(token);
    expect(renewed.passed).toBe(true);
    // Mid-afternoon Dec 31, after the normal end: still signed in.
    at("2026-12-31T21:00:00Z");
    expect((await check(renewed.cookie!.token)).passed).toBe(true);
    at("2027-01-01T07:59:00Z");
    expect((await check(renewed.cookie!.token)).passed).toBe(true);
  });

  it("ends it at that 3 AM", async () => {
    oldSignIn("s1", "east", START, 720);
    const token = sqlite.prepare("SELECT jwt_token FROM sessions").pluck().get() as string;
    at("2026-12-20T15:00:00Z");
    const renewed = await check(token);
    at("2027-01-01T08:01:00Z");
    const out = await check(renewed.cookie!.token);
    expect(out.passed).toBe(false);
    expect(out.status).toBe(401);
  });

  it("renews an old sign-in's cookie once, out to the real end", async () => {
    const token = oldSignIn("s1", "east", START, 720);
    at("2026-12-20T15:00:00Z");
    const first = await check(token);
    expect(first.cookie).toBeDefined();
    const exp = (jwt.decode(first.cookie!.token) as { exp: number }).exp * 1000;
    expect(exp).toBe(new Date("2027-01-01T08:00:00Z").getTime());
    expect(first.cookie!.maxAge).toBe(new Date("2027-01-01T08:00:00Z").getTime() - Date.now());
    const second = await check(first.cookie!.token);
    expect(second.passed).toBe(true);
    expect(second.cookie).toBeUndefined();
  });

  it("doesn't renew a token sent by hand rather than as a cookie", async () => {
    const token = oldSignIn("s1", "east", START, 720);
    at("2026-12-20T15:00:00Z");
    const out = await check(token, "bearer");
    expect(out.passed).toBe(true);
    expect(out.cookie).toBeUndefined();
  });

  it("ends a sign-in shorter than a day exactly on time", async () => {
    const token = oldSignIn("s1", "east", "2026-12-10T14:00:00Z", 8);
    at("2026-12-10T21:59:00Z");
    const before = await check(token);
    expect(before.passed).toBe(true);
    expect(before.cookie).toBeUndefined();
    at("2026-12-10T22:01:00Z");
    expect((await check(token)).passed).toBe(false);
  });

  it("ends on time when the person's zone isn't known", async () => {
    const token = oldSignIn("s1", "nozone", START, 720);
    at("2026-12-20T15:00:00Z");
    expect((await check(token)).cookie).toBeUndefined();
    at("2026-12-31T19:01:00Z");
    expect((await check(token)).passed).toBe(false);
  });
});

describe("a fresh sign-in", () => {
  it("of a day or longer gets a token with room to reach 3 AM; the stored end stays normal", async () => {
    at("2026-12-01T19:00:00Z");
    const token = await AuthManager.getInstance().generateJWTToken("east", {
      expiresIn: "720h",
      deviceType: "web",
      deviceInfo: "test",
    });
    const exp = (jwt.decode(token) as { exp: number }).exp * 1000;
    const row = sqlite.prepare("SELECT expires_at FROM sessions").get() as { expires_at: string };
    const normal = new Date("2026-12-31T19:00:00Z").getTime();
    expect(new Date(row.expires_at).getTime()).toBe(normal);
    expect(exp).toBeGreaterThanOrEqual(new Date("2027-01-01T08:00:00Z").getTime());
    // Usable mid-afternoon after its normal end, without any renewal.
    at("2026-12-31T21:00:00Z");
    expect((await check(token)).passed).toBe(true);
  });

  it("shorter than a day gets a token that ends on time", async () => {
    at("2026-12-01T19:00:00Z");
    const token = await AuthManager.getInstance().generateJWTToken("east", {
      expiresIn: "8h",
      deviceType: "web",
      deviceInfo: "test",
    });
    const exp = (jwt.decode(token) as { exp: number }).exp * 1000;
    expect(exp).toBe(new Date("2026-12-02T03:00:00Z").getTime());
  });
});

describe("the periodic sweep", () => {
  it("keeps a long sign-in past its normal end until its 3 AM, then clears it", async () => {
    oldSignIn("long", "east", "2026-12-01T19:00:00Z", 720);
    oldSignIn("short", "east", "2026-12-31T10:00:00Z", 8);
    at("2026-12-31T21:00:00Z");
    await AuthManager.getInstance().cleanupExpiredSessions();
    expect(sqlite.prepare("SELECT id FROM sessions ORDER BY id").pluck().all()).toEqual(["long"]);
    at("2027-01-01T08:01:00Z");
    await AuthManager.getInstance().cleanupExpiredSessions();
    expect(sqlite.prepare("SELECT id FROM sessions").pluck().all()).toEqual([]);
  });
});

describe("other paths that check a sign-in (admin check, live connections)", () => {
  it("refuse a long sign-in once its real end has passed, even though its token is still good", async () => {
    at("2026-12-01T19:00:00Z");
    const token = await AuthManager.getInstance().generateJWTToken("nozone", {
      expiresIn: "720h",
      deviceType: "web",
      deviceInfo: "test",
    });
    at("2026-12-31T19:03:00Z"); // 3 minutes past the end; no zone, so no run-on
    expect(await AuthManager.getInstance().verifyJWTToken(token)).toBeNull();
  });

  it("accept it until its 3 AM when the zone is known", async () => {
    at("2026-12-01T19:00:00Z");
    const token = await AuthManager.getInstance().generateJWTToken("east", {
      expiresIn: "720h",
      deviceType: "web",
      deviceInfo: "test",
    });
    at("2027-01-01T07:59:00Z");
    expect(await AuthManager.getInstance().verifyJWTToken(token)).not.toBeNull();
    at("2027-01-01T08:01:00Z");
    expect(await AuthManager.getInstance().verifyJWTToken(token)).toBeNull();
  });
});

describe("renewal under a burst of requests", () => {
  it("renews once when a page sends many requests with the old cookie at once", async () => {
    const token = oldSignIn("s1", "east", "2026-12-01T19:00:00Z", 720);
    at("2026-12-20T15:00:00Z");
    const results = await Promise.all(Array.from({ length: 8 }, () => check(token)));
    expect(results.every((r) => r.passed)).toBe(true);
    expect(results.filter((r) => r.cookie).length).toBe(1);
  });
});
