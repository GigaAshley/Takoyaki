/**
 * Person name: the helpers (utils/person-name.ts) and the routes that set a
 * name, against a real in-memory database.
 *
 * Flows: a person names themselves and the relay display name follows; an
 * admin names someone else; a non-admin can't; an empty name is refused so
 * a name can't be cleared; a relay that's down never fails the save, and the
 * startup check brings it into line; same-name people get their usernames
 * added so they stay distinguishable.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

let sqlite: Database.Database;
let drizzleDb: ReturnType<typeof drizzle>;

vi.mock("../db/index.js", () => ({
  get db() {
    return drizzleDb;
  },
}));
const { forceSave, setUserDisplayName } = vi.hoisted(() => ({
  forceSave: vi.fn(async () => {}),
  setUserDisplayName: vi.fn(async () => ({ ok: true }) as { ok: true } | { ok: false; status: number; error: string }),
}));
vi.mock("../../utils/database-save-trigger.js", () => ({ DatabaseSaveTrigger: { forceSave } }));
vi.mock("../../matrix/matrix-admin-client.js", () => ({ setUserDisplayName }));
vi.mock("../../utils/logger.js", () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { authLogger: l };
});

import { registerUserNameRoutes } from "./user-name-routes.js";
import {
  normalizePersonName,
  personLabel,
  personLabels,
  reconcileRelayDisplayNames,
} from "../../utils/person-name.js";

function bootstrap(): void {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, password_hash TEXT NOT NULL DEFAULT '',
      is_admin INTEGER NOT NULL DEFAULT 0, mxid TEXT, display_name TEXT);
    INSERT INTO users (id, username, is_admin, mxid) VALUES
      ('alice', 'alice', 1, '@alice_human:example.org'),
      ('robin', 'robin', 0, '@robin_human:example.org'),
      ('nomx', 'nomx', 0, NULL);
  `);
  drizzleDb = drizzle(sqlite);
}

let server: http.Server;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerUserNameRoutes(router, (req, res, next) => {
    const id = req.header("x-test-user-id");
    if (!id) return res.status(401).json({ error: "Unauthorized" });
    (req as express.Request & { userId: string }).userId = id;
    next();
  });
  app.use("/users", router);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

beforeEach(() => {
  bootstrap();
  forceSave.mockClear();
  setUserDisplayName.mockReset();
  setUserDisplayName.mockResolvedValue({ ok: true });
});

function call(method: string, path: string, body?: unknown, userId = "alice"): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    const data = body === undefined ? "" : JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method,
        path: `/users${path}`,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), "x-test-user-id": userId },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const nameOf = (id: string) =>
  (sqlite.prepare("SELECT display_name FROM users WHERE id = ?").get(id) as { display_name: string | null }).display_name;

/** The relay sync runs in the background after the answer; let it finish. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("normalizePersonName", () => {
  it("keeps one plain trimmed line", () => {
    expect(normalizePersonName("  Sam   Lee \n")).toBe("Sam Lee");
    expect(normalizePersonName("Sam Lee\u0007")).toBe("Sam Lee");
  });
  it("refuses empty, blank, non-strings and over-long names", () => {
    expect(normalizePersonName("")).toBeNull();
    expect(normalizePersonName("   \n ")).toBeNull();
    expect(normalizePersonName(undefined)).toBeNull();
    expect(normalizePersonName(42)).toBeNull();
    expect(normalizePersonName("x".repeat(101))).toBeNull();
    expect(normalizePersonName("x".repeat(100))).toBe("x".repeat(100));
  });
});

describe("personLabel / personLabels", () => {
  it("shows the name, else the username", () => {
    expect(personLabel("slee", "Sam Lee")).toBe("Sam Lee");
    expect(personLabel("slee", null)).toBe("slee");
    expect(personLabel("slee", "  ")).toBe("slee");
  });
  it("adds the username when two people share a name, and leaves out people without one", () => {
    expect(
      personLabels([
        { username: "slee", displayName: "Sam Lee" },
        { username: "sam2", displayName: "sam lee" },
        { username: "ana", displayName: "Ana" },
        { username: "bo", displayName: null },
      ]),
    ).toEqual({ slee: "Sam Lee (slee)", sam2: "sam lee (sam2)", ana: "Ana" });
  });
  it("adds the username when a name matches someone else's username", () => {
    expect(
      personLabels([
        { username: "ana", displayName: null },
        { username: "x1", displayName: "ana" },
      ]),
    ).toEqual({ x1: "ana (x1)" });
  });
});

describe("PUT /users/me/name", () => {
  it("sets the caller's name, saves it, and the relay display name follows", async () => {
    const r = await call("PUT", "/me/name", { name: "  Robin   Hart " }, "robin");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ displayName: "Robin Hart" });
    expect(nameOf("robin")).toBe("Robin Hart");
    expect(forceSave).toHaveBeenCalledTimes(1);
    await settle();
    expect(setUserDisplayName).toHaveBeenCalledWith("@robin_human:example.org", "Robin Hart");
  });

  it("can change a name but never clear it", async () => {
    await call("PUT", "/me/name", { name: "Robin" }, "robin");
    const r = await call("PUT", "/me/name", { name: "   " }, "robin");
    expect(r.status).toBe(400);
    expect(nameOf("robin")).toBe("Robin");
    expect((await call("PUT", "/me/name", {}, "robin")).status).toBe(400);
    expect((await call("PUT", "/me/name", { name: "R. Hart" }, "robin")).body).toEqual({ displayName: "R. Hart" });
  });

  it("saves the name even when the relay can't be reached", async () => {
    setUserDisplayName.mockResolvedValue({ ok: false, status: 502, error: "proxy" });
    const r = await call("PUT", "/me/name", { name: "Robin" }, "robin");
    expect(r.status).toBe(200);
    expect(nameOf("robin")).toBe("Robin");
  });

  it("saving the same name again saves nothing but gives the relay another go", async () => {
    setUserDisplayName.mockResolvedValue({ ok: false, status: 502, error: "proxy" });
    await call("PUT", "/me/name", { name: "Robin" }, "robin");
    await settle();
    forceSave.mockClear();
    setUserDisplayName.mockReset();
    setUserDisplayName.mockResolvedValue({ ok: true });
    expect((await call("PUT", "/me/name", { name: "Robin" }, "robin")).status).toBe(200);
    await settle();
    expect(forceSave).not.toHaveBeenCalled();
    expect(setUserDisplayName).toHaveBeenCalledWith("@robin_human:example.org", "Robin");
  });

  it("two quick saves reach the relay in order, ending on the newer name", async () => {
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setUserDisplayName.mockImplementation(async (_mxid: string, name: string) => {
      if (sent.length === 0) await gate; // the first update is slow
      sent.push(name);
      return { ok: true };
    });
    await call("PUT", "/me/name", { name: "A" }, "robin");
    await call("PUT", "/me/name", { name: "B" }, "robin");
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(sent[sent.length - 1]).toBe("B");
  });

  it("works for a person without a relay account", async () => {
    expect((await call("PUT", "/me/name", { name: "No Relay" }, "nomx")).status).toBe(200);
    await settle();
    expect(setUserDisplayName).not.toHaveBeenCalled();
  });
});

describe("PUT /users/:id/name", () => {
  it("lets an admin name someone else", async () => {
    const r = await call("PUT", "/robin/name", { name: "Robin Hart" }, "alice");
    expect(r.status).toBe(200);
    expect(nameOf("robin")).toBe("Robin Hart");
  });

  it("refuses anyone who isn't an admin", async () => {
    const r = await call("PUT", "/alice/name", { name: "Not Alice" }, "robin");
    expect(r.status).toBe(403);
    expect(nameOf("alice")).toBeNull();
  });

  it("answers 404 for a person who doesn't exist and 400 for an empty name", async () => {
    expect((await call("PUT", "/ghost/name", { name: "Ghost" }, "alice")).status).toBe(404);
    expect((await call("PUT", "/robin/name", { name: "" }, "alice")).status).toBe(400);
  });
});

describe("reconcileRelayDisplayNames", () => {
  it("sends every named person with a relay account to the relay", async () => {
    sqlite.exec(`UPDATE users SET display_name = 'Robin' WHERE id = 'robin'; UPDATE users SET display_name = 'N' WHERE id = 'nomx';`);
    await reconcileRelayDisplayNames();
    expect(setUserDisplayName).toHaveBeenCalledTimes(1);
    expect(setUserDisplayName).toHaveBeenCalledWith("@robin_human:example.org", "Robin");
  });
});
