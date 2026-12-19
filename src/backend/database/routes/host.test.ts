/**
 * host.test.ts — Unit tests for the credentialId-required guard for substrate hosts.
 *
 * Plan 75-04 Task 1 (D-08 guard):
 *   POST /host/db/host with runsFleetSubstrate:true AND credentialId absent/null → 400
 *   PUT /host/db/host/:id with runsFleetSubstrate:true AND credentialId absent/null → 400
 *
 * Testing approach:
 *   Direct handler invocation with mock req/res (no supertest / no HTTP server startup).
 *   Mocks: SimpleDBOps.insert/update (prevent DB writes), auth middleware bypassed.
 *   The handler function is extracted from the router and called with a constructed
 *   AuthenticatedRequest-shaped object plus a mock res.
 *
 * Test groups:
 *   P1-P6: POST /host/db/host guard and happy-path
 *   U1-U5: PUT /host/db/host/:id guard and happy-path
 *   A1-A6: Admin cross-user read + write + non-admin regression + sensitive-field-block guard (260910-439)
 *   M1-M5: Only an admin adds machines or changes where an entry points
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ---------------------------------------------------------------------------
// Module-level mocks — must be hoisted before imports
// ---------------------------------------------------------------------------

vi.mock("../../database/db/index.js", () => {
  const selectChain = {
    from: vi.fn(() => selectChain),
    where: vi.fn(() => selectChain),
    limit: vi.fn(() => Promise.resolve([])),
  };
  return {
    db: {
      select: vi.fn(() => selectChain),
      delete: vi.fn(() => ({
        where: vi.fn(() => Promise.resolve()),
      })),
    },
    DatabaseSaveTrigger: { forceSave: vi.fn(async () => {}) },
    getDb: vi.fn(() => ({
      select: vi.fn(() => selectChain),
    })),
  };
});

vi.mock("../../utils/simple-db-ops.js", () => ({
  SimpleDBOps: {
    insert: vi.fn(async () => ({ id: 999, userId: "user-1", ip: "1.1.1.1", port: 22 })),
    update: vi.fn(async () => {}),
    select: vi.fn(async () => [{ id: 999, userId: "user-1", ip: "1.1.1.1", port: 22, credentialId: null, authType: "password", connectionType: "ssh", name: "test-host", runsFleetSubstrate: false }]),
    updateNonSensitive: vi.fn(async () => [{ id: 999, userId: "other-user", ip: "1.1.1.1", port: 22, credentialId: 42, authType: "credential", connectionType: "ssh", name: "test-host", runsFleetSubstrate: true }]),
    insertNonSensitive: vi.fn(async () => [{ id: 999, userId: "other-user", ip: "1.1.1.1", port: 22, credentialId: 42, authType: "credential", connectionType: "ssh", name: "test-host", runsFleetSubstrate: false }]),
  },
}));

vi.mock("../../utils/logger.js", () => ({
  sshLogger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
  databaseLogger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
  systemLogger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const passthroughMiddleware = (_req: unknown, _res: unknown, next: () => void) => next();

vi.mock("../../utils/auth-manager.js", () => ({
  AuthManager: {
    getInstance: vi.fn(() => ({
      verifyToken: vi.fn(async () => ({ userId: "user-1", valid: true })),
      createAuthMiddleware: vi.fn(() => passthroughMiddleware),
      createDataAccessMiddleware: vi.fn(() => passthroughMiddleware),
    })),
  },
}));

vi.mock("../../utils/permission-manager.js", () => ({
  PermissionManager: {
    getInstance: vi.fn(() => ({
      canAccessHost: vi.fn(async () => ({
        hasAccess: true,
        isOwner: true,
      })),
    })),
  },
}));

vi.mock("../../utils/data-crypto.js", () => ({
  DataCrypto: {
    getUserDataKey: vi.fn(async () => Buffer.from("a".repeat(32))),
  },
}));

vi.mock("../../ssh/host-resolver.js", () => ({
  resolveHostById: vi.fn(async () => null),
  resolveHostCredentials: vi.fn(async (host: unknown) => host),
}));

vi.mock("../../utils/ssh-key-utils.js", () => ({
  parseSSHKey: vi.fn(() => ({ success: true })),
}));

vi.mock("./host-normalizers.js", () => ({
  isNonEmptyString: (v: unknown) => typeof v === "string" && v.length > 0,
  isValidPort: (v: unknown) => typeof v === "number" && v > 0 && v <= 65535,
  stripSensitiveFields: (h: unknown) => h,
  transformHostResponse: (h: unknown) => h,
}));

vi.mock("./host-opkssh-routes.js", () => ({ registerHostOpksshRoutes: vi.fn() }));
vi.mock("./host-folder-routes.js", () => ({ registerHostFolderRoutes: vi.fn() }));
vi.mock("./host-file-manager-bookmark-routes.js", () => ({ registerHostFileManagerBookmarkRoutes: vi.fn() }));
vi.mock("./host-command-history-routes.js", () => ({ registerHostCommandHistoryRoutes: vi.fn() }));
vi.mock("./host-autostart-routes.js", () => ({ registerHostAutostartRoutes: vi.fn() }));
vi.mock("./host-internal-routes.js", () => ({ registerHostInternalRoutes: vi.fn() }));
vi.mock("./host-network-routes.js", () => ({ registerHostNetworkRoutes: vi.fn() }));
vi.mock("./host-bulk-routes.js", () => ({ registerHostBulkRoutes: vi.fn() }));

vi.mock("../../ssh/ssh-one-shot.js", () => ({
  connectOneShot: vi.fn(async () => null),
}));
vi.mock("../../ssh/tmux-helper.js", () => ({
  execCommand: vi.fn(async () => ({ stdout: "", stderr: "", exitCode: 0 })),
}));
vi.mock("axios", () => ({
  default: { post: vi.fn(async () => ({ data: {} })), get: vi.fn(async () => ({ data: {} })) },
}));
vi.mock("multer", () => {
  const multerFn = () => ({
    single: () => (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
    array: () => (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
    fields: () => (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
    none: () => (_req: unknown, _res: unknown, next: (err?: unknown) => void) => next(),
  });
  (multerFn as unknown as { memoryStorage: () => unknown }).memoryStorage = () => ({});
  return { default: multerFn };
});

// Stats server notify — no-op
vi.mock("../../utils/stats-monitor.js", () => ({
  notifyStatsHostUpdated: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Phase 75-06: Mock substrate orchestrator singleton
// ---------------------------------------------------------------------------

vi.mock("../../distributor/substrate-orchestrator-singleton.js", () => ({
  getSubstrateOrchestrator: vi.fn(() => ({ sweepOneHost: vi.fn() })),
}));

// ---------------------------------------------------------------------------
// Import under test
// ---------------------------------------------------------------------------

import { SimpleDBOps } from "../../utils/simple-db-ops.js";
import { getSubstrateOrchestrator } from "../../distributor/substrate-orchestrator-singleton.js";
import { systemLogger } from "../../utils/logger.js";
import { beforeAll } from "vitest";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeMockRes() {
  const res = {
    _status: 200 as number,
    _body: null as unknown,
    status(code: number) {
      this._status = code;
      return this;
    },
    json(body: unknown) {
      this._body = body;
      return this;
    },
  };
  return res;
}

/**
 * Build a minimal POST-handler-compatible mock request.
 * The host.ts POST handler reads `(req as AuthenticatedRequest).userId` and `req.body`.
 * It also checks `req.file` (for multer key upload), `req.headers`.
 */
function makePostReq(body: Record<string, unknown>, userId = "user-1") {
  return {
    userId,
    body,
    file: undefined,
    headers: {},
    params: {},
    query: {},
  };
}

/**
 * Build a PUT-handler-compatible mock request.
 */
function makePutReq(
  hostId: string,
  body: Record<string, unknown>,
  userId = "user-1",
) {
  return {
    userId,
    body,
    file: undefined,
    headers: {},
    params: { id: hostId },
    query: {},
  };
}

// ---------------------------------------------------------------------------
// Extract route handlers from the Express router
//
// host.ts uses express.Router() and registers handlers on specific paths.
// We import the router and walk its stack to find the POST and PUT handlers
// for the '/db/host' and '/db/host/:id' paths.
// ---------------------------------------------------------------------------

let postHandler: ((req: unknown, res: unknown) => Promise<void>) | null = null;
let putHandler: ((req: unknown, res: unknown) => Promise<void>) | null = null;

// We need to extract the actual handlers. The approach: import the router
// (which is the default export) and find the route handlers.
// Note: host.ts registers routes in the pattern:
//   router.post("/db/host", ..., handler)
//   router.put("/db/host/:id", ..., handler)

// Import dynamically to avoid issues with the module-level side effects.
// We capture handlers by inspecting the router stack after import.

async function loadHandlers() {
  // Dynamic import ensures mocks are in place before module code runs
  const mod = await import("./host.js");
  const router = mod.default;

  // Walk the router.stack to find the handlers
  for (const layer of (router as unknown as { stack: { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: unknown }> } }[] }).stack) {
    if (!layer.route) continue;
    const route = layer.route;

    if (route.path === "/db/host" && route.methods["post"]) {
      // Find the actual endpoint handler (last in the middleware stack, after multer)
      const handlers = route.stack.map((h) => h.handle);
      // The real handler is the last one (after multer middleware)
      const last = handlers[handlers.length - 1];
      postHandler = last as typeof postHandler;
    }

    if (route.path === "/db/host/:id" && route.methods["put"]) {
      const handlers = route.stack.map((h) => h.handle);
      const last = handlers[handlers.length - 1];
      putHandler = last as typeof putHandler;
    }
  }
}

// ---------------------------------------------------------------------------
// Load handlers once before all tests
// ---------------------------------------------------------------------------

beforeAll(async () => {
  await loadHandlers();
}, 60_000);

// ---------------------------------------------------------------------------
// Reset mocks before each test
// ---------------------------------------------------------------------------

beforeEach(async () => {
  vi.clearAllMocks();

  // Restore defaults
  (SimpleDBOps.insert as ReturnType<typeof vi.fn>).mockResolvedValue({
    id: 999,
    userId: "user-1",
    ip: "1.1.1.1",
    port: 22,
    name: "test-host",
    connectionType: "ssh",
    runsFleetSubstrate: false,
    credentialId: null,
    authType: "password",
  });
  (SimpleDBOps.update as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
  (SimpleDBOps.updateNonSensitive as ReturnType<typeof vi.fn>).mockResolvedValue([{
    id: 999,
    userId: "other-user",
    ip: "1.1.1.1",
    port: 22,
    name: "test-host",
    connectionType: "ssh",
    runsFleetSubstrate: true,
    credentialId: 42,
    authType: "credential",
  }]);
  (SimpleDBOps.insertNonSensitive as ReturnType<typeof vi.fn>).mockResolvedValue([{
    id: 999,
    userId: "other-user",
    ip: "1.1.1.1",
    port: 22,
    name: "test-host",
    connectionType: "ssh",
    runsFleetSubstrate: false,
    credentialId: 42,
    authType: "credential",
  }]);
  (SimpleDBOps.select as ReturnType<typeof vi.fn>).mockResolvedValue([
    {
      id: 999,
      userId: "user-1",
      ip: "1.1.1.1",
      port: 22,
      name: "test-host",
      connectionType: "ssh",
      runsFleetSubstrate: false,
      credentialId: null,
      authType: "password",
    },
  ]);

  // Set up db.select chain to return owner record for PUT handler auth checks.
  // Awaited without .limit() it is the callerIsAdmin users lookup — the
  // default caller is an admin (only admins add machines).
  const { db } = await import("../../database/db/index.js");
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn(() => Promise.resolve([{ userId: "user-1", credentialId: null, authType: "password", runsFleetSubstrate: false, ip: "1.1.1.1", port: 22 }])),
    then: (onFulfilled: (rows: unknown[]) => unknown) =>
      Promise.resolve([{ isAdmin: true }]).then(onFulfilled),
  };
  (db.select as ReturnType<typeof vi.fn>).mockReturnValue(selectChain);

  // Phase 75-06: restore default orchestrator mock (returns orchestrator with sweepOneHost)
  const mockOrch = { sweepOneHost: vi.fn(async () => undefined) };
  (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue(mockOrch);
});

// ---------------------------------------------------------------------------
// POST /host/db/host tests — P1-P6
// ---------------------------------------------------------------------------

describe("POST /db/host — credentialId guard (P1-P6)", () => {
  it("P1: runsFleetSubstrate:true + credentialId:null → 400 with required error message", async () => {
    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: null,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain("runsFleetSubstrate=true must use a named credential");
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("P2: runsFleetSubstrate:true + credentialId omitted → 400 with required error message", async () => {
    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain("runsFleetSubstrate=true must use a named credential");
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("P3: SSH host with runsFleetSubstrate omitted (defaults true for SSH) + no credentialId → 400", async () => {
    // host.ts:244-247: effectiveRunsFleetSubstrate defaults true for SSH when runsFleetSubstrate is undefined
    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      connectionType: "ssh",
      password: "x",
      // runsFleetSubstrate intentionally omitted
      // credentialId intentionally omitted
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain("runsFleetSubstrate=true must use a named credential");
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("P4: runsFleetSubstrate:false + inline creds → NOT 400 (guard does not trigger)", async () => {
    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).not.toBe(400);
  });

  it("P5: RDP host (non-SSH, defaults runsFleetSubstrate:false) + inline creds → NOT 400", async () => {
    const req = makePostReq({
      ip: "1.1.1.1",
      port: 3389,
      connectionType: "rdp",
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).not.toBe(400);
  });

  it("P6: runsFleetSubstrate:true + credentialId:42 → NOT 400 (guard passes)", async () => {
    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).not.toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Phase 103-02 D-12 (revised): host name must be a single DNS label
//
// POST /db/host must reject any hostname containing a dot. Serve-URL dispatch
// reads only the LEFTMOST label of the subdomain, so a dotted name like
// "foo.bar" is structurally unreachable over a serve URL.
//
// This supersedes the original D-12 check (reject names ending in -<digits>),
// which was redundant — the port is all-digits so it contains no dash, making
// D-11's last-dash split unambiguous by construction — and aimed wrong: it
// rejected AWS-default names like `ip-172-31-209-239` that work fine, while
// admitting `foo.bar`, which does not. Hence the accept cases below assert
// specifically that a `-<digits>` suffix is now ALLOWED.
//
// Negative assertions on the accept cases use "does NOT contain the D-12
// error substring" rather than a full 200 assertion — those cases may still
// fail for other reasons unrelated to name (e.g. credentialId guard). What
// matters here is the D-12 check specifically does not fire.
// ---------------------------------------------------------------------------

describe("POST /db/host — D-12 host-name-not-a-single-dns-label", () => {
  const D12_ERR = "single DNS label";

  it("rejects dotted hostname with 400 (foo.bar)", async () => {
    const req = makePostReq({
      name: "foo.bar",
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain(D12_ERR);
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("rejects fully-qualified hostname with 400 (host.example.com)", async () => {
    const req = makePostReq({
      name: "host.example.com",
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain(D12_ERR);
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("accepts AWS-default name ending -<digits> (ip-172-31-209-239)", async () => {
    // The case the old D-12 wrongly rejected — some instances' exec VMs get this shape.
    const req = makePostReq({
      name: "ip-172-31-209-239",
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    const body = res._body as { error?: string } | null;
    expect(body?.error ?? "").not.toContain(D12_ERR);
  });

  it("accepts short name ending -<digits> (foo-42)", async () => {
    const req = makePostReq({
      name: "foo-42",
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    const body = res._body as { error?: string } | null;
    expect(body?.error ?? "").not.toContain(D12_ERR);
  });

  it("accepts hostname with non-terminal digit (acme-cloud2)", async () => {
    const req = makePostReq({
      name: "acme-cloud2",
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    // May still be 200 or fail for unrelated reasons — assert D-12 did NOT fire
    const body = res._body as { error?: string } | null;
    expect(body?.error ?? "").not.toContain(D12_ERR);
  });

  it("accepts hostname without dash (cobalt)", async () => {
    const req = makePostReq({
      name: "cobalt",
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      password: "x",
    });
    const res = makeMockRes();

    await postHandler!(req, res);

    const body = res._body as { error?: string } | null;
    expect(body?.error ?? "").not.toContain(D12_ERR);
  });
});

// ---------------------------------------------------------------------------
// PUT /host/db/host/:id tests — U1-U5
// ---------------------------------------------------------------------------

describe("PUT /db/host/:id — credentialId guard (U1-U5)", () => {
  it("U1: flag flip-on (false→true) + no credentialId → 400", async () => {
    // Existing host has runsFleetSubstrate:false, no credentialId
    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: null,
    });
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain("runsFleetSubstrate=true must use a named credential");
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("U2: flag stays true + credentialId:null → 400", async () => {
    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: null,
    });
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain("runsFleetSubstrate=true must use a named credential");
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("U3: flag stays false, no credentialId → NOT 400", async () => {
    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: null,
    });
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).not.toBe(400);
  });

  it("U4: flag flip-off (substrate→non-substrate), credentialId:null → NOT 400", async () => {
    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: null,
    });
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).not.toBe(400);
  });

  it("U5: flag stays true with credentialId:42 → NOT 400 (guard passes)", async () => {
    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).not.toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Phase 75-06: POST on-add fire-and-forget trigger tests (T1-T5)
// ---------------------------------------------------------------------------

describe("POST /db/host — on-add fire-and-forget sweep trigger (T1-T5)", () => {
  it("T1 (D-02): substrate host → sweepOneHost called once, response returned before sweep completes", async () => {
    // Set up a slow sweepOneHost (500ms) to confirm response resolves before sweep completes
    let sweepStarted = false;
    let sweepCompleted = false;
    const slowSweep = vi.fn(async () => {
      sweepStarted = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      sweepCompleted = true;
    });
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: slowSweep,
    });

    // Insert returns a substrate host
    (SimpleDBOps.insert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 123,
      userId: "user-1",
      ip: "1.1.1.1",
      port: 22,
      name: "substrate-host",
      connectionType: "ssh",
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "password",
    });

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    const handlerStart = Date.now();
    await postHandler!(req, res);
    const handlerDone = Date.now();

    // Response resolves quickly (well under 500ms sweep delay)
    expect(handlerDone - handlerStart).toBeLessThan(200);
    // The response is the resolved host
    expect(res._status).toBe(200);
    // Sweep has NOT completed yet (it started async)
    expect(sweepCompleted).toBe(false);

    // Drain microtasks so sweepOneHost was at least called
    await Promise.resolve();
    await Promise.resolve();
    expect(sweepStarted).toBe(true);
    expect(slowSweep).toHaveBeenCalledTimes(1);
    expect(slowSweep).toHaveBeenCalledWith({
      id: "123",
      name: expect.any(String),
    });
  });

  it("T2 (D-02 no-trigger): runsFleetSubstrate:false → sweepOneHost NOT called", async () => {
    const sweepFn = vi.fn();
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: sweepFn,
    });

    (SimpleDBOps.insert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 124,
      userId: "user-1",
      ip: "1.1.1.1",
      port: 22,
      name: "non-substrate-host",
      connectionType: "ssh",
      runsFleetSubstrate: false,
      credentialId: 42,
      authType: "password",
    });

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
    });
    const res = makeMockRes();

    await postHandler!(req, res);
    // Drain microtasks
    await Promise.resolve();
    await Promise.resolve();

    expect(res._status).toBe(200);
    expect(sweepFn).toHaveBeenCalledTimes(0);
  });

  it("T3: null singleton → response 200, systemLogger.warn with fleet_substrate_on_add_no_orchestrator, no exception", async () => {
    // Mock orchestrator returns null
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue(null);

    (SimpleDBOps.insert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 125,
      userId: "user-1",
      ip: "1.1.1.1",
      port: 22,
      name: "substrate-host",
      connectionType: "ssh",
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "password",
    });

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    await postHandler!(req, res);
    // Drain microtasks so the queueMicrotask body runs
    await Promise.resolve();
    await Promise.resolve();

    expect(res._status).toBe(200);
    expect(res._body).toBeTruthy();

    const warnCalls = (systemLogger.warn as ReturnType<typeof vi.fn>).mock.calls;
    const onAddNullCall = warnCalls.find(
      (args: unknown[]) =>
        args[1] &&
        typeof args[1] === "object" &&
        (args[1] as Record<string, unknown>).operation === "fleet_substrate_on_add_no_orchestrator",
    );
    expect(onAddNullCall).toBeDefined();
  });

  it("T4 (defense-in-depth sync throw): sweepOneHost throws synchronously → response 200, error swallowed", async () => {
    const throwingSweep = vi.fn(() => {
      throw new Error("Sync sweep error");
    });
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: throwingSweep,
    });

    (SimpleDBOps.insert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 126,
      userId: "user-1",
      ip: "1.1.1.1",
      port: 22,
      name: "substrate-host",
      connectionType: "ssh",
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "password",
    });

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    await postHandler!(req, res);
    // Drain microtasks so the queueMicrotask body runs
    await Promise.resolve();
    await Promise.resolve();

    // Response is unaffected by the sweep throw
    expect(res._status).toBe(200);
    expect(res._body).toBeTruthy();
  });

  it("T5 (defense-in-depth async rejection): sweepOneHost returns rejected promise → response 200, no unhandledRejection", async () => {
    const unhandledRejections: unknown[] = [];
    const unhandledHandler = (err: unknown) => unhandledRejections.push(err);
    process.on("unhandledRejection", unhandledHandler);

    const rejectingSweep = vi.fn(() => Promise.reject(new Error("Async sweep rejection")));
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: rejectingSweep,
    });

    (SimpleDBOps.insert as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 127,
      userId: "user-1",
      ip: "1.1.1.1",
      port: 22,
      name: "substrate-host",
      connectionType: "ssh",
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "password",
    });

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    await postHandler!(req, res);
    // Drain microtasks so queueMicrotask body runs and the catch handles rejection
    await Promise.resolve();
    await Promise.resolve();
    // Give event loop a beat for unhandledRejection to fire if it were going to
    await new Promise<void>((resolve) => setImmediate(resolve));

    process.off("unhandledRejection", unhandledHandler);

    expect(res._status).toBe(200);
    expect(unhandledRejections).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Phase 75-06: PUT flag-flip + credentialId-change trigger tests (T6-T10)
// ---------------------------------------------------------------------------

/**
 * Helper: set up db.select to return a "before" host state that the PUT handler reads.
 * The chain returns a single row with the given before-state fields.
 */
async function mockDbSelectForPut(beforeState: {
  runsFleetSubstrate: boolean;
  credentialId: number | null;
}) {
  const { db } = await import("../../database/db/index.js");
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn(() =>
      Promise.resolve([
        {
          userId: "user-1",
          credentialId: beforeState.credentialId,
          authType: "password",
          runsFleetSubstrate: beforeState.runsFleetSubstrate,
          ip: "1.1.1.1",
          port: 22,
        },
      ]),
    ),
  };
  (db.select as ReturnType<typeof vi.fn>).mockReturnValue(selectChain);
}

describe("PUT /db/host/:id — on-update flag-flip + credentialId-change sweep trigger (T6-T10)", () => {
  it("T6: flag-flip-on (false→true) → sweepOneHost called once, response resolves before sweep", async () => {
    // Before: not substrate. After: substrate with credentialId 42.
    await mockDbSelectForPut({ runsFleetSubstrate: false, credentialId: null });

    let sweepStarted = false;
    const slowSweep = vi.fn(async () => {
      sweepStarted = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    });
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: slowSweep,
    });

    const req = makePutReq("999", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    const start = Date.now();
    await putHandler!(req, res);
    const elapsed = Date.now() - start;

    expect(res._status).toBe(200);
    // Response resolves well before the 500ms sweep
    expect(elapsed).toBeLessThan(200);

    // Drain microtasks so sweepOneHost is at least called
    await Promise.resolve();
    await Promise.resolve();
    expect(sweepStarted).toBe(true);
    expect(slowSweep).toHaveBeenCalledTimes(1);
    expect(slowSweep).toHaveBeenCalledWith({
      id: "999",
      name: expect.any(String),
    });
  });

  it("T7: flag stays true + credentialId changes → sweepOneHost called (credential rotation)", async () => {
    // Before: substrate with credentialId 42. After: substrate with credentialId 99.
    await mockDbSelectForPut({ runsFleetSubstrate: true, credentialId: 42 });

    const sweepFn = vi.fn(async () => undefined);
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: sweepFn,
    });

    const req = makePutReq("999", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 99,
    });
    const res = makeMockRes();

    await putHandler!(req, res);
    await Promise.resolve();
    await Promise.resolve();

    expect(res._status).toBe(200);
    expect(sweepFn).toHaveBeenCalledTimes(1);
  });

  it("T8: flag stays true + credentialId unchanged → sweepOneHost NOT called (metadata-only edit)", async () => {
    // Before: substrate with credentialId 42. After: substrate with credentialId 42 (name changed).
    await mockDbSelectForPut({ runsFleetSubstrate: true, credentialId: 42 });

    const sweepFn = vi.fn();
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: sweepFn,
    });

    const req = makePutReq("999", {
      ip: "1.1.1.1",
      port: 22,
      name: "new-name",
      runsFleetSubstrate: true,
      credentialId: 42,
    });
    const res = makeMockRes();

    await putHandler!(req, res);
    await Promise.resolve();
    await Promise.resolve();

    expect(res._status).toBe(200);
    expect(sweepFn).not.toHaveBeenCalled();
  });

  it("T9: flag flip-off (true→false) → sweepOneHost NOT called (leaving substrate)", async () => {
    // Before: substrate. After: not substrate.
    await mockDbSelectForPut({ runsFleetSubstrate: true, credentialId: 42 });

    const sweepFn = vi.fn();
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: sweepFn,
    });

    const req = makePutReq("999", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: null,
    });
    const res = makeMockRes();

    await putHandler!(req, res);
    await Promise.resolve();
    await Promise.resolve();

    expect(res._status).toBe(200);
    expect(sweepFn).not.toHaveBeenCalled();
  });

  it("T10: never-substrate stays never-substrate → sweepOneHost NOT called", async () => {
    // Before: not substrate. After: still not substrate but credentialId changed.
    await mockDbSelectForPut({ runsFleetSubstrate: false, credentialId: 42 });

    const sweepFn = vi.fn();
    (getSubstrateOrchestrator as ReturnType<typeof vi.fn>).mockReturnValue({
      sweepOneHost: sweepFn,
    });

    const req = makePutReq("999", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 99,
    });
    const res = makeMockRes();

    await putHandler!(req, res);
    await Promise.resolve();
    await Promise.resolve();

    expect(res._status).toBe(200);
    expect(sweepFn).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Admin cross-user extensions (A1-A6) — Quick 260910-439
// ---------------------------------------------------------------------------

const ADMIN_ID = "admin-user-1";
const NON_ADMIN_ID = "user-1";

/**
 * Set up db.select so the first call (callerIsAdmin users lookup) returns an isAdmin row
 * for the given userId, and the second call (PUT host record lookup) returns the normal host row.
 *
 * callerIsAdmin: db.select().from(users).where(...) — no .limit() — awaited directly.
 * PUT host lookup: db.select().from(hosts).where(...).limit(1) — uses .limit().
 *
 * Strategy: use mockReturnValueOnce for the first db.select() call to return a chain
 * where .from().where() resolves to the users array (thenable), then fall back to the
 * default chain (which has .limit() returning the host row) for subsequent calls.
 */
async function mockDbSelectForAdmin(isAdmin: boolean, hostOwnerUserId = "other-user") {
  const { db } = await import("../../database/db/index.js");

  // Chain for the isAdmin lookup: .from().where() must be awaitable as an array.
  const usersChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn(() => Promise.resolve([{ isAdmin }])),
    limit: vi.fn(() => Promise.resolve([{ isAdmin }])),
  };

  // Chain for the host record lookup (PUT handler reads runsFleetSubstrate etc.).
  const hostsChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn(() =>
      Promise.resolve([
        {
          userId: hostOwnerUserId,
          credentialId: 42,
          authType: "credential",
          runsFleetSubstrate: true,
        },
      ]),
    ),
  };

  // First call → users lookup (callerIsAdmin); second call → host record (PUT handler).
  (db.select as ReturnType<typeof vi.fn>)
    .mockReturnValueOnce(usersChain)
    .mockReturnValue(hostsChain);
}

describe("Admin cross-user extensions (A1-A6)", () => {
  it("A2: Non-admin POST with body.targetUserId → 403, SimpleDBOps.insert NOT called", async () => {
    const { db } = await import("../../database/db/index.js");
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: false }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: false }])),
    };
    (db.select as ReturnType<typeof vi.fn>).mockReturnValueOnce(usersChain);

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      targetUserId: "other-user",
    }, NON_ADMIN_ID);
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toBe("Only an admin can add a machine.");
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("A3: Admin POST with body.targetUserId + body.password (inline sensitive cred) → 400, insert NOT called", async () => {
    const { db } = await import("../../database/db/index.js");
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
    };
    (db.select as ReturnType<typeof vi.fn>).mockReturnValueOnce(usersChain);

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      targetUserId: "other-user",
      password: "super-secret",
    }, ADMIN_ID);
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(400);
    expect((res._body as { error: string }).error).toContain(
      "Cross-user writes cannot include inline sensitive credentials",
    );
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("A4: Admin POST with targetUserId + credentialId, no inline creds → 200, insertNonSensitive called (updated by 260910-67z: cross-user now routes through insertNonSensitive)", async () => {
    // NOTE: 260910-67z changed the admin cross-user POST path to use insertNonSensitive
    // instead of insert, so target-user data key is no longer required. This test
    // was updated to match the new contract while preserving the intent (admin cross-user
    // create succeeds and owns the row under the target user).
    const { db } = await import("../../database/db/index.js");
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
    };
    (db.select as ReturnType<typeof vi.fn>).mockReturnValueOnce(usersChain);

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      targetUserId: "other-user",
      // no inline sensitive creds
    }, ADMIN_ID);
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(200);
    // Admin cross-user POST now routes through insertNonSensitive (260910-67z)
    expect(SimpleDBOps.insertNonSensitive).toHaveBeenCalled();
    const insertArgs = (SimpleDBOps.insertNonSensitive as ReturnType<typeof vi.fn>).mock.calls[0];
    // 3rd arg is the data object passed to insertNonSensitive — must have userId="other-user"
    expect((insertArgs[2] as Record<string, unknown>).userId).toBe("other-user");
    // Same-user insert path must NOT be called
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("A5: Non-admin PUT with body.targetUserId → 403, SimpleDBOps.update NOT called", async () => {
    const { db } = await import("../../database/db/index.js");
    // First call: isAdmin lookup → false for non-admin.
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: false }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: false }])),
    };
    // Second call: canAccessHost host record (this won't be reached because the gate fires first).
    const hostsChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn(() => Promise.resolve([{ userId: "user-1", credentialId: 42, authType: "credential", runsFleetSubstrate: false }])),
    };
    (db.select as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(usersChain)
      .mockReturnValue(hostsChain);

    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      targetUserId: "other-user",
    }, NON_ADMIN_ID);
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).toBe(403);
    expect((res._body as { error: string }).error).toContain("Only admin users can set targetUserId");
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("A6: Admin PUT on a row where host owner != admin, no targetUserId, no inline creds → 200, update called, isOwner:false bypassed", async () => {
    // The permissionManager returns isOwner:false (admin doesn't own the row).
    // The handler should bypass the 403 and proceed.
    const { PermissionManager } = await import("../../utils/permission-manager.js");
    (PermissionManager.getInstance as ReturnType<typeof vi.fn>).mockReturnValue({
      canAccessHost: vi.fn(async () => ({ hasAccess: true, isOwner: false })),
    });

    const { db } = await import("../../database/db/index.js");
    // First call: callerIsAdmin → true for admin.
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
    };
    // Second call: host record lookup (returns row owned by "other-user").
    const hostsChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn(() =>
        Promise.resolve([
          {
            userId: "other-user",
            credentialId: 42,
            authType: "credential",
            runsFleetSubstrate: false,
          },
        ]),
      ),
    };
    (db.select as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(usersChain)
      .mockReturnValue(hostsChain);

    (SimpleDBOps.select as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 1,
        userId: "other-user",
        ip: "1.1.1.1",
        port: 22,
        name: "other-host",
        connectionType: "ssh",
        runsFleetSubstrate: false,
        credentialId: 42,
        authType: "credential",
      },
    ]);

    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      // No targetUserId — admin is just updating a row they don't own
    }, ADMIN_ID);
    const res = makeMockRes();

    await putHandler!(req, res);

    // Should succeed (admin bypasses the isOwner:false 403)
    expect(res._status).toBe(200);
    expect(SimpleDBOps.update).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Admin cross-user WRITE extensions (A7-A10) — quick 260910-67z
// ---------------------------------------------------------------------------

describe("Admin cross-user WRITE extensions (A7-A10) — quick 260910-67z", () => {
  it("A7: admin cross-user PUT with only non-sensitive fields → 200, updateNonSensitive called once, update NOT called", async () => {
    await mockDbSelectForAdmin(true, "other-user");

    // Select for the updated host after PUT
    (SimpleDBOps.select as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 1,
        userId: "other-user",
        ip: "1.1.1.1",
        port: 22,
        name: "fleet-host",
        connectionType: "ssh",
        runsFleetSubstrate: true,
        credentialId: 42,
        authType: "credential",
      },
    ]);

    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "credential",
      targetUserId: "other-user",
      // no password, key, keyPassword, rdpPassword, vncPassword, telnetPassword, sudoPassword
    }, ADMIN_ID);
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).toBe(200);
    expect(SimpleDBOps.updateNonSensitive).toHaveBeenCalledTimes(1);
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("A8: admin cross-user POST with only non-sensitive fields → 200, insertNonSensitive called once with userId=other-user, insert NOT called", async () => {
    const { db } = await import("../../database/db/index.js");
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
    };
    (db.select as ReturnType<typeof vi.fn>).mockReturnValueOnce(usersChain);

    const req = makePostReq({
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      targetUserId: "other-user",
      // no inline sensitive creds
    }, ADMIN_ID);
    const res = makeMockRes();

    await postHandler!(req, res);

    expect(res._status).toBe(200);
    expect(SimpleDBOps.insertNonSensitive).toHaveBeenCalledTimes(1);
    // Verify the 3rd arg (data object) has userId="other-user"
    const insertArgs = (SimpleDBOps.insertNonSensitive as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(insertArgs[1]).toBe("ssh_data");
    expect((insertArgs[2] as Record<string, unknown>).userId).toBe("other-user");
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
  });

  it("A9: admin same-user PUT (isAdmin:true, no targetUserId, isOwner:true) still routes through SimpleDBOps.update, updateNonSensitive NOT called", async () => {
    const { db } = await import("../../database/db/index.js");
    // isAdmin lookup → true
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
      limit: vi.fn(() => Promise.resolve([{ isAdmin: true }])),
    };
    // host record lookup — owned by ADMIN_ID (same-user scenario)
    const hostsChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn(() =>
        Promise.resolve([
          {
            userId: ADMIN_ID,
            credentialId: 42,
            authType: "credential",
            runsFleetSubstrate: false,
          },
        ]),
      ),
    };
    (db.select as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(usersChain)
      .mockReturnValue(hostsChain);

    (SimpleDBOps.select as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 1,
        userId: ADMIN_ID,
        ip: "1.1.1.1",
        port: 22,
        name: "admin-host",
        connectionType: "ssh",
        runsFleetSubstrate: false,
        credentialId: 42,
        authType: "credential",
      },
    ]);

    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: false,
      credentialId: 42,
      // No targetUserId — admin updating their own row
    }, ADMIN_ID);
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).toBe(200);
    expect(SimpleDBOps.update).toHaveBeenCalledTimes(1);
    expect(SimpleDBOps.updateNonSensitive).not.toHaveBeenCalled();
  });

  it("A10: admin cross-user PUT succeeds even when target user data key not cached (DataCrypto.getUserDataKey returns null) → 200, updateNonSensitive called", async () => {
    await mockDbSelectForAdmin(true, "other-user");

    // Simulate target user not logged in — getUserDataKey returns null
    const { DataCrypto } = await import("../../utils/data-crypto.js");
    (DataCrypto.getUserDataKey as ReturnType<typeof vi.fn>).mockReturnValue(null);

    (SimpleDBOps.select as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 1,
        userId: "other-user",
        ip: "1.1.1.1",
        port: 22,
        name: "fleet-host",
        connectionType: "ssh",
        runsFleetSubstrate: true,
        credentialId: 42,
        authType: "credential",
      },
    ]);

    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "credential",
      targetUserId: "other-user",
    }, ADMIN_ID);
    const res = makeMockRes();

    await putHandler!(req, res);

    // updateNonSensitive skips validateUserAccess so target not logged in doesn't matter
    expect(res._status).toBe(200);
    expect(SimpleDBOps.updateNonSensitive).toHaveBeenCalled();
    expect(res._status).not.toBe(400);
    expect(res._status).not.toBe(403);
  });

  it("A11: admin cross-user PUT response-select uses admin's own userId (not target owner) as decrypt key", async () => {
    // Cosmetic-404 regression: previously the response-side SimpleDBOps.select
    // used ownerId (=target user) as the decrypt key. Target user data key is
    // not in memory on cross-user paths, so getUserDataKey returned null and
    // select returned [] → 404 "Host not found after update" despite the write
    // persisting. Fix routes admin cross-user response-decrypt through the
    // admin's own userId; foreign sensitive fields fall through to empty via
    // LazyFieldEncryption (same pattern as admin GET endpoints).
    await mockDbSelectForAdmin(true, "other-user");

    (SimpleDBOps.select as ReturnType<typeof vi.fn>).mockResolvedValue([
      {
        id: 1,
        userId: "other-user",
        ip: "1.1.1.1",
        port: 22,
        name: "fleet-host",
        connectionType: "ssh",
        runsFleetSubstrate: true,
        credentialId: 42,
        authType: "credential",
      },
    ]);

    const req = makePutReq("1", {
      ip: "1.1.1.1",
      port: 22,
      runsFleetSubstrate: true,
      credentialId: 42,
      authType: "credential",
      targetUserId: "other-user",
    }, ADMIN_ID);
    const res = makeMockRes();

    await putHandler!(req, res);

    expect(res._status).toBe(200);
    // The response-side select is for tableName "ssh_data" (the host row).
    // A separate SimpleDBOps.select call happens inside resolveHostCredentials
    // for "ssh_credentials" and correctly uses ownerId for that lookup — filter
    // to the ssh_data call only.
    const ssh_dataSelects = (
      SimpleDBOps.select as ReturnType<typeof vi.fn>
    ).mock.calls.filter((c) => c[1] === "ssh_data");
    expect(ssh_dataSelects.length).toBeGreaterThan(0);
    for (const call of ssh_dataSelects) {
      expect(call[2]).toBe(ADMIN_ID);
      expect(call[2]).not.toBe("other-user");
    }
  });
});

// ---------------------------------------------------------------------------
// M1-M5: only an admin adds machines or changes where an entry points
// ---------------------------------------------------------------------------

describe("Only an admin adds machines or re-points entries (M1-M5)", () => {
  async function asNonAdminOwningHost(stored: { ip: string; port: number }) {
    const { db } = await import("../../database/db/index.js");
    const usersChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: false }])),
    };
    const hostsChain = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      limit: vi.fn(() =>
        Promise.resolve([
          {
            userId: NON_ADMIN_ID,
            credentialId: null,
            authType: "password",
            runsFleetSubstrate: false,
            sshPort: stored.port,
            rdpPort: 3389,
            vncPort: 5900,
            telnetPort: 23,
            ...stored,
          },
        ]),
      ),
    };
    (db.select as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(usersChain)
      .mockReturnValue(hostsChain);
  }

  it("M1: non-admin POST → 403 'Only an admin can add a machine.', nothing inserted", async () => {
    const { db } = await import("../../database/db/index.js");
    (db.select as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      from: vi.fn().mockReturnThis(),
      where: vi.fn(() => Promise.resolve([{ isAdmin: false }])),
    });

    const res = makeMockRes();
    await postHandler!(
      makePostReq({ ip: "1.1.1.1", port: 22, runsFleetSubstrate: false, credentialId: 42 }, NON_ADMIN_ID),
      res,
    );

    expect(res._status).toBe(403);
    expect(res._body).toEqual({ error: "Only an admin can add a machine." });
    expect(SimpleDBOps.insert).not.toHaveBeenCalled();
    expect(SimpleDBOps.insertNonSensitive).not.toHaveBeenCalled();
  });

  it("M2: admin POST → 200, inserted", async () => {
    const res = makeMockRes();
    await postHandler!(
      makePostReq({ ip: "1.1.1.1", port: 22, runsFleetSubstrate: false, credentialId: 42 }, ADMIN_ID),
      res,
    );

    expect(res._status).toBe(200);
    expect(SimpleDBOps.insert).toHaveBeenCalled();
  });

  it("M3: non-admin PUT changing ip → 403, nothing updated", async () => {
    await asNonAdminOwningHost({ ip: "10.0.0.5", port: 22 });

    const res = makeMockRes();
    await putHandler!(
      makePutReq("1", { ip: "10.0.0.6", port: 22, runsFleetSubstrate: false }, NON_ADMIN_ID),
      res,
    );

    expect(res._status).toBe(403);
    expect(res._body).toEqual({ error: "Only an admin can change which machine an entry points to." });
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("M4: non-admin PUT changing port → 403, nothing updated", async () => {
    await asNonAdminOwningHost({ ip: "10.0.0.5", port: 22 });

    const res = makeMockRes();
    await putHandler!(
      makePutReq("1", { ip: "10.0.0.5", port: 2222, runsFleetSubstrate: false }, NON_ADMIN_ID),
      res,
    );

    expect(res._status).toBe(403);
    expect(SimpleDBOps.update).not.toHaveBeenCalled();
  });

  it("M5: non-admin PUT sending the stored ip back (other case/whitespace) with other edits → 200, per-protocol ports kept", async () => {
    await asNonAdminOwningHost({ ip: "Box.Example", port: 22 });

    const res = makeMockRes();
    await putHandler!(
      makePutReq(
        "1",
        {
          ip: "  box.example ",
          port: 22,
          name: "renamed",
          password: "new-pass",
          authType: "password",
          runsFleetSubstrate: false,
          sshPort: 2200,
          rdpPort: 4000,
        },
        NON_ADMIN_ID,
      ),
      res,
    );

    expect(res._status).toBe(200);
    expect(SimpleDBOps.update).toHaveBeenCalled();
    const written = (SimpleDBOps.update as ReturnType<typeof vi.fn>).mock.calls[0][3] as Record<string, unknown>;
    expect(written.name).toBe("renamed");
    expect(written.password).toBe("new-pass");
    expect(written.sshPort).toBe(22);
    expect(written.rdpPort).toBe(3389);
  });

  it("M6: non-admin PUT can't route its entry through other jump hosts or a proxy: those fields aren't written", async () => {
    await asNonAdminOwningHost({ ip: "10.0.0.5", port: 22 });

    const res = makeMockRes();
    await putHandler!(
      makePutReq(
        "1",
        {
          ip: "10.0.0.5",
          port: 22,
          name: "renamed",
          runsFleetSubstrate: false,
          jumpHosts: [{ hostId: 99 }],
          useSocks5: true,
          socks5Host: "proxy.example",
          socks5Port: 1080,
          socks5ProxyChain: [{ host: "p", port: 1 }],
        },
        NON_ADMIN_ID,
      ),
      res,
    );

    expect(res._status).toBe(200);
    const written = (SimpleDBOps.update as ReturnType<typeof vi.fn>).mock.calls[0][3] as Record<string, unknown>;
    expect(written.name).toBe("renamed");
    for (const field of ["jumpHosts", "useSocks5", "socks5Host", "socks5Port", "socks5ProxyChain"]) {
      expect(field in written, field).toBe(false);
    }
  });
});
