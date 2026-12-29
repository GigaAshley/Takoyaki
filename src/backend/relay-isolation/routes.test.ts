/**
 * The relay-isolation admin routes over a bare Express app (project
 * convention: node's http, no supertest): admin-only, answers mapped from
 * the admin functions, and the relay told about every change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

let isAdmin = true;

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
vi.mock("../utils/recent-auth.js", () => ({
  requireRecentAuth: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}));
vi.mock("../utils/logger.js", () => ({
  authLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const m = vi.hoisted(() => ({
  noteOpeningsChanged: vi.fn(),
  runInitialPlacement: vi.fn(),
  relayOverview: vi.fn(),
  addRequestedOpening: vi.fn(),
  removeRequestedOpening: vi.fn(),
  placeFlaggedAgent: vi.fn(),
  getReachLimit: vi.fn(),
  setReachLimit: vi.fn(),
}));
vi.mock("./index.js", () => ({
  adminDeps: { marker: "deps" },
  noteOpeningsChanged: m.noteOpeningsChanged,
  runInitialPlacement: m.runInitialPlacement,
}));
vi.mock("./admin.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./admin.js")>();
  return {
    parseOpeningRequest: real.parseOpeningRequest,
    relayOverview: m.relayOverview,
    addRequestedOpening: m.addRequestedOpening,
    removeRequestedOpening: m.removeRequestedOpening,
    placeFlaggedAgent: m.placeFlaggedAgent,
  };
});

vi.mock("./store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./store.js")>();
  return { ...real, getReachLimit: m.getReachLimit, setReachLimit: m.setReachLimit };
});

import router from "./routes.js";

let server: http.Server;
let base: string;

beforeEach(async () => {
  isAdmin = true;
  for (const fn of Object.values(m)) fn.mockReset();
  const app = express();
  app.use(express.json());
  app.use("/relay-isolation", router);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/relay-isolation`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("relay-isolation admin routes", () => {
  it("refuses everyone but admins on every route", async () => {
    isAdmin = false;
    for (const [method, path] of [
      ["GET", "/overview"],
      ["POST", "/openings"],
      ["DELETE", "/openings/1"],
      ["POST", "/place-flagged-agent"],
      ["POST", "/place-existing-agents"],
      ["PUT", "/reach-limit"],
    ] as const) {
      expect((await call(method, path, method === "GET" || method === "DELETE" ? undefined : {})).status).toBe(403);
    }
    expect(m.relayOverview).not.toHaveBeenCalled();
    expect(m.addRequestedOpening).not.toHaveBeenCalled();
    expect(m.removeRequestedOpening).not.toHaveBeenCalled();
    expect(m.placeFlaggedAgent).not.toHaveBeenCalled();
    expect(m.runInitialPlacement).not.toHaveBeenCalled();
    expect(m.setReachLimit).not.toHaveBeenCalled();
  });

  it("reach limit: only a whole number from 1 to 100 is stored, and the relay is told", async () => {
    for (const bad of [0, 101, 2.5, "10", null, true]) {
      const r = await call("PUT", "/reach-limit", { limit: bad });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("The limit must be a whole number from 1 to 100.");
    }
    expect((await call("PUT", "/reach-limit", {})).status).toBe(400);
    expect(m.setReachLimit).not.toHaveBeenCalled();
    expect(m.noteOpeningsChanged).not.toHaveBeenCalled();
    m.getReachLimit.mockResolvedValue(10);
    for (const ok of [1, 25, 100]) {
      expect(await call("PUT", "/reach-limit", { limit: ok })).toEqual({ status: 200, body: { ok: true, limit: ok } });
      expect(m.setReachLimit).toHaveBeenLastCalledWith(ok);
    }
    expect(m.noteOpeningsChanged).toHaveBeenCalledTimes(3);
  });

  it("reach limit: a failed save is a 500 and the relay isn't told", async () => {
    m.getReachLimit.mockResolvedValue(10);
    m.setReachLimit.mockRejectedValue(new Error("disk"));
    expect((await call("PUT", "/reach-limit", { limit: 20 })).status).toBe(500);
    expect(m.noteOpeningsChanged).not.toHaveBeenCalled();
  });

  it("overview returns what the admin functions work out", async () => {
    m.relayOverview.mockResolvedValue({ openings: [], allMachines: null });
    const r = await call("GET", "/overview");
    expect(r).toEqual({ status: 200, body: { openings: [], allMachines: null } });
    expect(m.relayOverview).toHaveBeenCalledWith({ marker: "deps" });
  });

  it("adding: a malformed opening is a 400 and never reaches the store", async () => {
    const r = await call("POST", "/openings", { kind: "everything" });
    expect(r.status).toBe(400);
    expect(m.addRequestedOpening).not.toHaveBeenCalled();
    expect(m.noteOpeningsChanged).not.toHaveBeenCalled();
  });

  it("adding: a refusal keeps its status and reason, and the relay isn't told", async () => {
    m.addRequestedOpening.mockResolvedValue({ ok: false, status: 409, error: "that opening is already there" });
    const r = await call("POST", "/openings", { kind: "machine-machine", a: "1", b: "2" });
    expect(r).toEqual({ status: 409, body: { error: "that opening is already there" } });
    expect(m.noteOpeningsChanged).not.toHaveBeenCalled();
  });

  it("adding: success records who added it and tells the relay", async () => {
    m.addRequestedOpening.mockResolvedValue({ ok: true, id: 5 });
    const r = await call("POST", "/openings", { kind: "agent-machine", agent: "@a:s", machine: "2" });
    expect(r).toEqual({ status: 200, body: { ok: true, id: 5 } });
    expect(m.addRequestedOpening).toHaveBeenCalledWith(
      { marker: "deps" },
      { kind: "agent-machine", agent: "@a:s", machine: "2" },
      "u-ann",
    );
    expect(m.noteOpeningsChanged).toHaveBeenCalledTimes(1);
  });

  it("removing: a bad id is a 400, an unknown one a 404, and only a real removal tells the relay", async () => {
    expect((await call("DELETE", "/openings/abc")).status).toBe(400);
    m.removeRequestedOpening.mockResolvedValue(null);
    expect((await call("DELETE", "/openings/9")).status).toBe(404);
    expect(m.noteOpeningsChanged).not.toHaveBeenCalled();
    m.removeRequestedOpening.mockResolvedValue({ id: 9, opening: { kind: "all" }, createdBy: "u-ann", createdAt: "x" });
    expect(await call("DELETE", "/openings/9")).toEqual({ status: 200, body: { ok: true } });
    expect(m.removeRequestedOpening).toHaveBeenLastCalledWith(9);
    expect(m.noteOpeningsChanged).toHaveBeenCalledTimes(1);
  });

  it("settling a flagged name: needs both fields, keeps refusals, tells the relay on success", async () => {
    expect((await call("POST", "/place-flagged-agent", { mxid: "@t:s" })).status).toBe(400);
    m.placeFlaggedAgent.mockResolvedValue({ ok: false, status: 404, error: "that agent isn't flagged" });
    expect(await call("POST", "/place-flagged-agent", { mxid: "@t:s", machineId: "2" })).toEqual({
      status: 404,
      body: { error: "that agent isn't flagged" },
    });
    expect(m.noteOpeningsChanged).not.toHaveBeenCalled();
    m.placeFlaggedAgent.mockResolvedValue({ ok: true });
    expect(await call("POST", "/place-flagged-agent", { mxid: "@t:s", machineId: "2" })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(m.placeFlaggedAgent).toHaveBeenLastCalledWith("@t:s", "2");
    expect(m.noteOpeningsChanged).toHaveBeenCalledTimes(1);
  });
});
