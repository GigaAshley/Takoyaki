/**
 * rbac.test.ts — host sharing is switched off.
 *
 * Creating a share or setting a share's credential is refused, and the
 * "hosts shared with me" list is always empty. Handlers are pulled off the
 * router and called directly with mock req/res; the db is a stub that fails
 * the test if a handler touches it.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

const dbTouched = vi.fn();

vi.mock("../db/index.js", () => ({
  db: new Proxy(
    {},
    {
      get(_target, prop) {
        dbTouched(prop);
        throw new Error(`db.${String(prop)} should not be reached`);
      },
    },
  ),
}));

const passthrough = (_req: unknown, _res: unknown, next: () => void) => next();

vi.mock("../../utils/auth-manager.js", () => ({
  AuthManager: {
    getInstance: () => ({ createAuthMiddleware: () => passthrough }),
  },
}));

vi.mock("../../utils/permission-manager.js", () => ({
  PermissionManager: {
    getInstance: () => ({
      requireAdmin: () => passthrough,
      invalidateUserPermissionCache: vi.fn(),
    }),
  },
}));

vi.mock("../../utils/logger.js", () => ({
  databaseLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

type Handler = (req: unknown, res: unknown, next?: () => void) => unknown;

const handlers = new Map<string, Handler>();

beforeAll(async () => {
  const router = (await import("./rbac.js")).default as unknown as {
    stack: { route?: { path: string; methods: Record<string, boolean>; stack: { handle: Handler }[] } }[];
  };
  for (const layer of router.stack) {
    if (!layer.route) continue;
    const method = Object.keys(layer.route.methods)[0];
    const stack = layer.route.stack;
    handlers.set(`${method} ${layer.route.path}`, stack[stack.length - 1].handle);
  }
});

beforeEach(() => dbTouched.mockClear());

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

function req(params: Record<string, string>, body: Record<string, unknown> = {}) {
  return { userId: "u-owner", params, body };
}

describe("host sharing is switched off", () => {
  it("refuses to share a host with a user", async () => {
    const res = makeRes();
    await handlers.get("post /host/:id/share")!(
      req({ id: "1" }, { targetType: "user", targetUserId: "u-guest" }),
      res,
    );
    expect(res.statusCode).toBe(410);
    expect(res.body).toEqual({ error: "Host sharing is switched off." });
    expect(dbTouched).not.toHaveBeenCalled();
  });

  it("refuses to share a host with a role", async () => {
    const res = makeRes();
    await handlers.get("post /host/:id/share")!(
      req({ id: "1" }, { targetType: "role", targetRoleId: 3 }),
      res,
    );
    expect(res.statusCode).toBe(410);
    expect(dbTouched).not.toHaveBeenCalled();
  });

  it("refuses to set a credential on a share", async () => {
    const res = makeRes();
    await handlers.get("put /host-access/:hostId/credential")!(
      req({ hostId: "1" }, { credentialId: 5 }),
      res,
    );
    expect(res.statusCode).toBe(410);
    expect(res.body).toEqual({ error: "Host sharing is switched off." });
    expect(dbTouched).not.toHaveBeenCalled();
  });

  it("lists no hosts as shared with the caller", async () => {
    const res = makeRes();
    await handlers.get("get /shared-hosts")!(req({}), res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ sharedHosts: [] });
    expect(dbTouched).not.toHaveBeenCalled();
  });
});
