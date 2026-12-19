/**
 * host-bulk-routes.test.ts — only an admin may bulk-import host entries.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";

const isAdminRows = vi.fn<() => unknown[]>(() => []);

vi.mock("../db/index.js", () => {
  const usersChain = {
    from: () => usersChain,
    where: () => Promise.resolve(isAdminRows()),
  };
  return {
    db: { select: vi.fn(() => usersChain) },
    DatabaseSaveTrigger: { triggerSave: vi.fn() },
  };
});

vi.mock("../../utils/simple-db-ops.js", () => ({
  SimpleDBOps: { insert: vi.fn(async () => ({})), update: vi.fn(async () => ({})), select: vi.fn(async () => []) },
}));

vi.mock("../../utils/logger.js", () => ({
  sshLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

import { SimpleDBOps } from "../../utils/simple-db-ops.js";
import { registerHostBulkRoutes } from "./host-bulk-routes.js";

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
let bulkImport: Handler;

beforeAll(() => {
  const router = express.Router();
  registerHostBulkRoutes(router, (_req, _res, next) => next());
  const layer = (router as unknown as {
    stack: { route?: { path: string; stack: { handle: Handler }[] } }[];
  }).stack.find((l) => l.route?.path === "/bulk-import")!;
  bulkImport = layer.route!.stack[layer.route!.stack.length - 1].handle;
});

beforeEach(() => vi.clearAllMocks());

function makeRes() {
  return {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
}

const HOSTS = [{ ip: "10.0.0.9", port: 22, username: "agent", authType: "password", password: "x" }];

describe("POST /bulk-import", () => {
  it("refuses a non-admin with 403 and imports nothing", async () => {
    isAdminRows.mockReturnValue([{ isAdmin: false }]);
    const res = makeRes();
    await bulkImport({ userId: "u-1", body: { hosts: HOSTS } }, res);
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: "Only an admin can add a machine." });
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("lets an admin import", async () => {
    isAdminRows.mockReturnValue([{ isAdmin: true }]);
    const res = makeRes();
    await bulkImport({ userId: "admin", body: { hosts: HOSTS } }, res);
    expect(res.statusCode).toBe(200);
    expect(SimpleDBOps.insert).toHaveBeenCalledTimes(1);
  });
});
