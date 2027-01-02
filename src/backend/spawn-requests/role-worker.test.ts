/**
 * Tests for role requests: the `kind: "role"` parser, the scan-batch
 * dispatch, and processRoleRequest (avatar-first ordering, response files,
 * who a new role is shared with on a machine several people share).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PendingBirth, RoleRequestBody } from "./types.js";

vi.mock("../claude-session/identity-artifact-reader.js", async (importActual) => {
  const actual = await importActual<typeof import("../claude-session/identity-artifact-reader.js")>();
  return {
    ...actual,
    // worker.ts's writeResponseFile branches on this; LOCAL keeps the
    // response write on deps.writeMarkdownFileAtomic(null, ...).
    isLocalHostId: vi.fn().mockReturnValue(true),
  };
});

vi.mock("../utils/logger.js", () => {
  const mockLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), debug: vi.fn() };
  return { systemLogger: mockLogger, sshLogger: mockLogger, databaseLogger: mockLogger, logger: mockLogger };
});

vi.mock("../database/db/index.js", () => ({ getDb: vi.fn() }));

import { parseRoleRequestBody, isRoleRequestBody } from "./parse-request-body.js";
import { processRoleRequest, DEFAULT_ROLE_VOICE, type RoleWorkerDeps } from "./role-worker.js";

const UUID = "11111111-2222-3333-4444-555555555555";

function roleBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: "role",
    name: "Garden Keeper",
    description: "Tends the garden.",
    requested_at: "2026-10-11T00:00:00Z",
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

describe("parseRoleRequestBody", () => {
  it("accepts a well-formed role request", () => {
    const r = parseRoleRequestBody(roleBody({ requested_by: "anchor" }));
    expect(r).toEqual({
      ok: true,
      body: {
        kind: "role",
        name: "Garden Keeper",
        description: "Tends the garden.",
        requested_at: "2026-10-11T00:00:00Z",
        requested_by: "anchor",
      },
    });
  });

  it("carries the person who asked", () => {
    const r = parseRoleRequestBody(roleBody({ asker: "bo" }));
    expect(r.ok && r.body.asker).toBe("bo");
    expect(parseRoleRequestBody(roleBody({ asker: "" })).ok).toBe(false);
    expect(parseRoleRequestBody(roleBody({ asker: 7 })).ok).toBe(false);
  });

  it("rejects unknown fields, naming them", () => {
    const r = parseRoleRequestBody(roleBody({ roles: ["x"], prompt: "hi" }));
    expect(r.ok).toBe(false);
    if (r.ok === false) expect(r.message).toMatch(/unknown field\(s\).*roles, prompt/);
  });

  it("rejects a missing name with the drop's field name", () => {
    const r = parseRoleRequestBody(roleBody({ name: undefined }));
    expect(r.ok).toBe(false);
    if (r.ok === false) expect(r.message).toBe("name is required");
  });

  it("rejects a name with no letters", () => {
    const r = parseRoleRequestBody(roleBody({ name: "!!!" }));
    expect(r.ok).toBe(false);
  });

  it("rejects an empty or oversized description", () => {
    expect(parseRoleRequestBody(roleBody({ description: "" })).ok).toBe(false);
    expect(parseRoleRequestBody(roleBody({ description: "x".repeat(4097) })).ok).toBe(false);
  });

  it("rejects a missing requested_at", () => {
    expect(parseRoleRequestBody(roleBody({ requested_at: undefined })).ok).toBe(false);
  });

  it("isRoleRequestBody only matches kind: role objects", () => {
    expect(isRoleRequestBody(roleBody())).toBe(true);
    expect(isRoleRequestBody(JSON.stringify({ roles: ["a"] }))).toBe(false);
    expect(isRoleRequestBody(JSON.stringify({ kind: "identity" }))).toBe(false);
    expect(isRoleRequestBody("not json")).toBe(false);
    expect(isRoleRequestBody("[]")).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// processRoleRequest
// ---------------------------------------------------------------------------

function makeItem(request?: Partial<RoleRequestBody>): PendingBirth {
  return {
    hostId: "6",
    hostIdNum: 6,
    uuid: UUID,
    roles: [],
    prompt: "",
    task: null,
    requested_at: "2026-10-11T00:00:00Z",
    roleRequest: {
      kind: "role",
      name: "Garden Keeper",
      description: "Tends the garden.",
      requested_at: "2026-10-11T00:00:00Z",
      ...request,
    },
  };
}

function makeDeps(overrides: Partial<RoleWorkerDeps> = {}): RoleWorkerDeps & {
  writes: Array<{ path: string; body: string }>;
} {
  const writes: Array<{ path: string; body: string }> = [];
  const deps: RoleWorkerDeps = {
    connectOneShot: vi.fn() as unknown as RoleWorkerDeps["connectOneShot"],
    writeMarkdownFileAtomic: vi.fn(async (_conn, path: string, body: string) => {
      writes.push({ path, body });
    }) as unknown as RoleWorkerDeps["writeMarkdownFileAtomic"],
    generateAvatarImages: vi.fn(async () => ({
      ok: true as const,
      images: [{ bytes: Buffer.from("img"), mime: "image/webp" }],
    })),
    createRoleOnHost: vi.fn(async () => ({
      ok: true as const,
      name: "garden-keeper",
      cosmetics: {},
    })),
    getHostOwnerUserId: vi.fn(async () => "owner-id"),
    machinePeople: vi.fn(async () => ["ana"]),
    requesterAudience: vi.fn(async () => ["ana", "bo"]),
    isLocalHostId: vi.fn(() => true),
    randomHue: () => 123,
    now: () => new Date("2026-10-11T01:02:03Z"),
    timeoutMs: 60_000,
    ...overrides,
  };
  return Object.assign(deps, { writes });
}

describe("processRoleRequest", () => {
  beforeEach(() => vi.clearAllMocks());

  it("generates one avatar, creates the role locally, and drops a success file", async () => {
    const deps = makeDeps();
    await processRoleRequest(makeItem(), deps);

    expect(deps.generateAvatarImages).toHaveBeenCalledWith(
      { name: "Garden Keeper", title: "Garden Keeper", brief: "Tends the garden.", colorHue: 123 },
      1,
    );
    expect(deps.createRoleOnHost).toHaveBeenCalledWith(
      null,
      {
        baseSlug: "garden-keeper",
        displayName: "Garden Keeper",
        description: "Tends the garden.",
        colorHue: 123,
        voice: DEFAULT_ROLE_VOICE,
        users: undefined,
        avatar: { ext: "webp", bytes: Buffer.from("img") },
      },
      { hostId: 6, source: "role-request" },
    );
    expect(deps.writes).toHaveLength(1);
    expect(deps.writes[0].path).toBe(`$HOME/fleet/spawn-requests/${UUID}.success.json`);
    expect(JSON.parse(deps.writes[0].body)).toEqual({
      name: "garden-keeper",
      created_at: "2026-10-11T01:02:03.000Z",
    });
  });

  it("writes avatar_failed and creates nothing when generation fails", async () => {
    const deps = makeDeps({
      generateAvatarImages: vi.fn(async () => ({
        ok: false as const,
        status: 503 as const,
        error: "OpenAI not configured",
      })),
    });
    await processRoleRequest(makeItem(), deps);

    expect(deps.createRoleOnHost).not.toHaveBeenCalled();
    expect(deps.writes[0].path).toBe(`$HOME/fleet/spawn-requests/${UUID}.failure.json`);
    expect(JSON.parse(deps.writes[0].body)).toEqual({
      reason: "avatar_failed",
      message: "OpenAI not configured",
    });
  });

  it("writes avatar_failed when generation throws", async () => {
    const deps = makeDeps({
      generateAvatarImages: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await processRoleRequest(makeItem(), deps);
    expect(deps.createRoleOnHost).not.toHaveBeenCalled();
    expect(JSON.parse(deps.writes[0].body).reason).toBe("avatar_failed");
  });

  it("writes role_create_failed when provisioning fails", async () => {
    const deps = makeDeps({
      createRoleOnHost: vi.fn(async () => ({ ok: false as const, error: "write_failed" as const })),
    });
    await processRoleRequest(makeItem(), deps);
    expect(JSON.parse(deps.writes[0].body)).toEqual({ reason: "role_create_failed" });
  });

  it("writes role_create_failed when the host has no owner", async () => {
    const deps = makeDeps({ getHostOwnerUserId: vi.fn(async () => null) });
    await processRoleRequest(makeItem(), deps);
    expect(deps.generateAvatarImages).not.toHaveBeenCalled();
    expect(JSON.parse(deps.writes[0].body).reason).toBe("role_create_failed");
  });

  describe("on a machine several people share", () => {
    const shared = (o: Partial<RoleWorkerDeps> = {}) =>
      makeDeps({ machinePeople: vi.fn(async () => ["ana", "bo", "cy"]), ...o });
    const failure = (deps: ReturnType<typeof makeDeps>) => JSON.parse(deps.writes[0].body);

    it("shares the role with just the person who asked", async () => {
      const deps = shared();
      await processRoleRequest(makeItem({ asker: "bo", requested_by: "scout" }), deps);
      expect(vi.mocked(deps.createRoleOnHost).mock.calls[0][1].users).toEqual(["bo"]);
      expect(deps.requesterAudience).not.toHaveBeenCalled();
    });

    it("refuses an asker who isn't on the machine, before any avatar", async () => {
      const deps = shared();
      await processRoleRequest(makeItem({ asker: "zed" }), deps);
      expect(deps.generateAvatarImages).not.toHaveBeenCalled();
      expect(deps.createRoleOnHost).not.toHaveBeenCalled();
      expect(failure(deps).reason).toBe("unknown_person");
    });

    it("with no asker, shares it with whoever can see the asking agent", async () => {
      const deps = shared();
      await processRoleRequest(makeItem({ requested_by: "scout" }), deps);
      expect(deps.requesterAudience).toHaveBeenCalledWith(expect.objectContaining({ uuid: UUID }), "scout");
      expect(vi.mocked(deps.createRoleOnHost).mock.calls[0][1].users).toEqual(["ana", "bo"]);
    });

    it("leaves it open when everyone can see the asking agent", async () => {
      const deps = shared({ requesterAudience: vi.fn(async () => undefined) });
      await processRoleRequest(makeItem({ requested_by: "scout" }), deps);
      expect(vi.mocked(deps.createRoleOnHost).mock.calls[0][1].users).toBeUndefined();
    });

    it("makes nothing when who can see the asking agent can't be read", async () => {
      const deps = shared({ requesterAudience: vi.fn(async () => { throw new Error("gone"); }) });
      await processRoleRequest(makeItem({ requested_by: "scout" }), deps);
      expect(deps.generateAvatarImages).not.toHaveBeenCalled();
      expect(failure(deps).reason).toBe("visibility_unresolved");
    });

    it("makes nothing when no one is named", async () => {
      const deps = shared();
      await processRoleRequest(makeItem(), deps);
      expect(deps.createRoleOnHost).not.toHaveBeenCalled();
      expect(failure(deps).reason).toBe("visibility_unresolved");
    });

    it("makes nothing when who uses the machine can't be read", async () => {
      const deps = makeDeps({ machinePeople: vi.fn(async () => null) });
      await processRoleRequest(makeItem({ asker: "ana" }), deps);
      expect(deps.createRoleOnHost).not.toHaveBeenCalled();
      expect(failure(deps).reason).toBe("visibility_unresolved");
    });

    it("never tags the role on a one-person machine", async () => {
      const deps = makeDeps();
      await processRoleRequest(makeItem({ asker: "ana", requested_by: "scout" }), deps);
      expect(vi.mocked(deps.createRoleOnHost).mock.calls[0][1].users).toBeUndefined();
    });
  });

  it("returns the auto-suffixed slug when the base name was taken", async () => {
    const deps = makeDeps({
      createRoleOnHost: vi.fn(async () => ({ ok: true as const, name: "garden-keeper-2", cosmetics: {} })),
    });
    await processRoleRequest(makeItem(), deps);
    expect(JSON.parse(deps.writes[0].body).name).toBe("garden-keeper-2");
  });

  it("answers with a failure on timeout and suppresses the late success", async () => {
    let finishCreate: () => void = () => {};
    const deps = makeDeps({
      timeoutMs: 20,
      createRoleOnHost: vi.fn(
        () =>
          new Promise((resolve) => {
            finishCreate = () => resolve({ ok: true as const, name: "garden-keeper", cosmetics: {} });
          }),
      ),
    });
    await processRoleRequest(makeItem(), deps);
    expect(deps.writes).toHaveLength(1);
    expect(JSON.parse(deps.writes[0].body)).toMatchObject({
      reason: "role_create_failed",
      message: expect.stringMatching(/timed out/),
    });

    finishCreate();
    await new Promise((r) => setTimeout(r, 10));
    expect(deps.writes).toHaveLength(1);
  });
});
