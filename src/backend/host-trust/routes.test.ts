/**
 * The host-trust admin routes over a bare Express app and a real in-memory
 * database: admin only, machines listed changed-first with their owners,
 * accepting or keeping a changed key, and cutting a machine off.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

let isAdmin = true;
const reach = vi.hoisted(() => ({ requestReachHandoff: vi.fn() }));
const doors = vi.hoisted(() => ({ closeDoorNow: vi.fn(), doorsSoon: vi.fn(), doorOf: vi.fn(() => null) }));
vi.mock("../doors/index.js", () => doors);

vi.mock("../utils/auth-manager.js", () => ({
  AuthManager: {
    getInstance: () => ({
      createAdminMiddleware: () => (req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (!isAdmin) return res.status(403).json({ error: "Admin access required" });
        (req as express.Request & { userId: string }).userId = "u-ann";
        next();
      },
    }),
  },
}));
vi.mock("../utils/logger.js", () => ({ authLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
let recentlyConfirmed = true;
vi.mock("../utils/recent-auth.js", () => ({
  requireRecentAuth: (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!recentlyConfirmed) return res.status(403).json({ code: "REAUTH_REQUIRED" });
    next();
  },
}));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn(() => Promise.resolve()) },
}));
vi.mock("../relay-isolation/index.js", () => ({ requestReachHandoff: reach.requestReachHandoff }));
vi.mock("../database/db/index.js", () => ({
  getSqlite: () => sqlite,
  db: {
    select: () => ({
      from: () => ({
        where: async () => [
          { id: "u-ana", username: "ana" },
          { id: "u-bob", username: "bob" },
        ],
      }),
    }),
  },
}));

import Database from "better-sqlite3";
import { applyMachineIdSchema } from "../database/db/machine-id-migration.js";
import { applyHostTrustSchema, checkEntryKey, cutOffMachineIds } from "./machines.js";
import router from "./routes.js";

let sqlite: Database.Database;
let server: http.Server;
let base: string;

const K1 = { keyType: "ssh-ed25519", keyHex: "aa11" };
const K2 = { keyType: "ssh-ed25519", keyHex: "bb22" };

function entry(userId: string, name: string, ip: string): number {
  return Number(
    sqlite.prepare("INSERT INTO ssh_data (user_id, name, ip, port) VALUES (?, ?, ?, 22)").run(userId, name, ip).lastInsertRowid,
  );
}

async function call(
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  isAdmin = true;
  recentlyConfirmed = true;
  reach.requestReachHandoff.mockReset();
  doors.closeDoorNow.mockReset();
  doors.doorsSoon.mockReset();
  sqlite = new Database(":memory:");
  sqlite.exec(
    "CREATE TABLE ssh_data (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, ip TEXT NOT NULL, port INTEGER NOT NULL, host_key_fingerprint TEXT, host_key_type TEXT)",
  );
  applyMachineIdSchema(sqlite);
  applyHostTrustSchema(sqlite);
  const app = express();
  app.use(express.json());
  app.use("/host-trust", router);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  sqlite.close();
});

describe("host-trust admin routes", () => {
  it("are for admins only", async () => {
    isAdmin = false;
    expect((await call("GET", "/host-trust/machines")).status).toBe(403);
    expect((await call("POST", "/host-trust/machines/1/accept")).status).toBe(403);
    expect((await call("POST", "/host-trust/machines/1/keep")).status).toBe(403);
    expect((await call("POST", "/host-trust/machines/1/cut-off")).status).toBe(403);
    expect((await call("POST", "/host-trust/machines/1/reconnect")).status).toBe(403);
  });

  it("list machines with a changed key first, with owners and both fingerprints", async () => {
    const quiet = entry("u-bob", "alpha", "10.0.0.2");
    const loud = entry("u-ana", "zulu", "10.0.0.1");
    checkEntryKey(sqlite, quiet, { keyType: "ssh-ed25519", keyHex: "cc33" });
    checkEntryKey(sqlite, loud, K1);
    checkEntryKey(sqlite, loud, K2);
    const { status, body } = await call("GET", "/host-trust/machines");
    expect(status).toBe(200);
    const machines = body.machines as Array<Record<string, unknown>>;
    expect(machines.map((m) => m.name)).toEqual(["zulu", "alpha"]);
    expect(machines[0].entries).toEqual([{ id: loud, name: "zulu", address: "10.0.0.1", owner: "ana" }]);
    expect((machines[0].pending as Record<string, unknown>).entryIds).toEqual([loud]);
    expect(machines[1].pending).toBeNull();
  });

  it("accept the new key and tell the relay", async () => {
    const e = entry("u-ana", "zulu", "10.0.0.1");
    checkEntryKey(sqlite, e, K1);
    checkEntryKey(sqlite, e, K2);
    // Only the key that was shown.
    expect((await call("POST", `/host-trust/machines/${e}/accept`, { keyHex: "cc33" })).status).toBe(409);
    expect((await call("POST", `/host-trust/machines/${e}/accept`)).status).toBe(400);
    const { status, body } = await call("POST", `/host-trust/machines/${e}/accept`, { keyHex: "bb22" });
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true, machineId: String(e), mergedFrom: null });
    expect(checkEntryKey(sqlite, e, K2).verdict).toBe("ok");
    expect(reach.requestReachHandoff).toHaveBeenCalled();
    expect((await call("POST", `/host-trust/machines/${e}/accept`, { keyHex: "bb22" })).status).toBe(404);
  });

  it("accepting or keeping needs a recent 'confirm it's you'", async () => {
    const e = entry("u-ana", "zulu", "10.0.0.1");
    checkEntryKey(sqlite, e, K1);
    checkEntryKey(sqlite, e, K2);
    recentlyConfirmed = false;
    expect((await call("POST", `/host-trust/machines/${e}/accept`, { keyHex: "bb22" })).status).toBe(403);
    expect((await call("POST", `/host-trust/machines/${e}/keep`, { keyHex: "bb22" })).status).toBe(403);
    expect(checkEntryKey(sqlite, e, K2).verdict).toBe("changed");
  });

  it("keep the old key: the new one stays refused", async () => {
    const e = entry("u-ana", "zulu", "10.0.0.1");
    checkEntryKey(sqlite, e, K1);
    checkEntryKey(sqlite, e, K2);
    expect((await call("POST", `/host-trust/machines/${e}/keep`, { keyHex: "bb22" })).status).toBe(200);
    expect(checkEntryKey(sqlite, e, K1).verdict).toBe("ok");
    expect(checkEntryKey(sqlite, e, K2).verdict).toBe("changed");
    expect((await call("POST", "/host-trust/machines/abc/keep", { keyHex: "bb22" })).status).toBe(400);
  });

  it("cut a machine off (its door closes) and reconnect it", async () => {
    const e = entry("u-ana", "zulu", "10.0.0.1");
    checkEntryKey(sqlite, e, K1);
    recentlyConfirmed = false;
    expect((await call("POST", `/host-trust/machines/${e}/cut-off`)).status).toBe(403);
    expect(cutOffMachineIds(sqlite).size).toBe(0);
    recentlyConfirmed = true;
    expect((await call("POST", `/host-trust/machines/${e}/cut-off`)).status).toBe(200);
    expect(cutOffMachineIds(sqlite)).toEqual(new Set([String(e)]));
    expect(doors.closeDoorNow).toHaveBeenCalledWith(String(e));
    const listed = (await call("GET", "/host-trust/machines")).body.machines as Array<Record<string, unknown>>;
    expect(listed[0].cutOff).toMatchObject({ by: "ana" });
    expect((await call("POST", `/host-trust/machines/${e}/reconnect`)).status).toBe(200);
    expect(cutOffMachineIds(sqlite).size).toBe(0);
    expect(doors.doorsSoon).toHaveBeenCalled();
    expect((await call("POST", "/host-trust/machines/999/cut-off")).status).toBe(404);
  });
});
