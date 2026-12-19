/**
 * matrix-admin-client unit tests.
 *
 * Coverage: happy path + every documented failure mode for each of the five
 * Synapse admin primitives, plus the pure buildRelayJsonBody helper.
 *
 * Mocking strategy:
 *   - global `fetch` stubbed per test via `vi.stubGlobal("fetch", vi.fn())`
 *     (matches voice.test.ts precedent).
 *   - `getMatrixAdminCreds` mocked via `vi.mock("./matrix-admin-creds-store.js", ...)`
 *     — its return value is configured per test.
 *   - `databaseLogger` mocked so `.error()` calls don't spam stderr.
 *
 * NO real Synapse is hit here. Integration tests against the live boreal
 * Synapse are gated behind an env flag in Plan 75-05.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("./matrix-admin-creds-store.js", () => ({
  getMatrixAdminCreds: vi.fn(),
}));

vi.mock("../utils/logger.js", () => ({
  databaseLogger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    success: vi.fn(),
  },
}));

import {
  createOrUpdateUser,
  setUserDisplayName,
  loginAsUser,
  joinRoom,
  makeRoomAdmin,
  listRooms,
  buildRelayJsonBody,
  countUsersMatching,
  deactivateUser,
  createRoom,
  getUserJoinedRooms,
  getRoomLatestEventTs,
  getRoomJoinedMembers,
  getRoomName,
  getRoomMessages,
  sendMessageAsUser,
  __resetUserTokenCacheForTests,
  inviteToRoom,
  createRoomAsUser,
  ONE_CALL_TOKEN_TTL_MS,
} from "./matrix-admin-client.js";
import { getMatrixAdminCreds } from "./matrix-admin-creds-store.js";
import { databaseLogger } from "../utils/logger.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const HAPPY_CREDS = {
  homeserverBase: "http://100.70.0.4:8008",
  userId: "@skynet-admin:boreal.example-tailnet.ts.net",
  accessToken: "syt_admin_token_abcdefg",
  password: "admin-plaintext-password",
};

/** Build a fake Response-shaped object with `.ok`, `.status`, `.json()`. */
function mockFetchResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** Convenience: stub fetch to return a single canned response. */
function stubFetchOk(status: number, body: unknown): void {
  const mock = vi.fn(async () => mockFetchResponse(status, body));
  vi.stubGlobal("fetch", mock);
}

/** Convenience: stub fetch to throw an AbortError (simulated 30s timeout). */
function stubFetchAbort(): void {
  const mock = vi.fn(async () => {
    throw new DOMException("The user aborted a request.", "AbortError");
  });
  vi.stubGlobal("fetch", mock);
}

/** Convenience: stub fetch to throw a network TypeError. */
function stubFetchNetworkError(): void {
  const mock = vi.fn(async () => {
    throw new TypeError("network dropped");
  });
  vi.stubGlobal("fetch", mock);
}

beforeEach(() => {
  vi.mocked(getMatrixAdminCreds).mockReset();
  vi.mocked(getMatrixAdminCreds).mockResolvedValue(HAPPY_CREDS);
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// createOrUpdateUser
// ---------------------------------------------------------------------------

describe("setUserDisplayName", () => {
  it("sends only the display name to the account's admin endpoint", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await setUserDisplayName("@bob:boreal.example-tailnet.ts.net", "Bob");
    expect(result).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain(encodeURIComponent("@bob:boreal.example-tailnet.ts.net"));
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ displayname: "Bob" });
  });

  it("non-2xx → AdminErr carrying the status", async () => {
    stubFetchOk(500, {});
    const result = await setUserDisplayName("@bob:boreal.example-tailnet.ts.net", "Bob");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(500);
  });
});

describe("createOrUpdateUser", () => {
  it("happy path 201 → {ok:true, mxid, password, status:201}", async () => {
    stubFetchOk(201, {
      name: "@bob:boreal.example-tailnet.ts.net",
      admin: false,
    });
    const result = await createOrUpdateUser(
      "@bob:boreal.example-tailnet.ts.net",
      "bob-pw",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.mxid).toBe("@bob:boreal.example-tailnet.ts.net");
      expect(result.password).toBe("bob-pw");
      expect(result.status).toBe(201);
    }
  });

  it("happy path 200 (update-existing) → {ok:true, mxid, password, status:200} (Pitfall 5)", async () => {
    stubFetchOk(200, { name: "@bob:boreal.example-tailnet.ts.net" });
    const result = await createOrUpdateUser(
      "@bob:boreal.example-tailnet.ts.net",
      "bob-pw-2",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
      expect(result.password).toBe("bob-pw-2");
    }
  });

  it("non-2xx 403 → {ok:false, status:403, error:'admin_api_non_2xx'} — no upstream body leak", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN", error: "server-secret-detail" });
    const result = await createOrUpdateUser("@bob:host", "pw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
      // Explicit non-leak assertion: upstream body must NOT surface.
      expect(JSON.stringify(result)).not.toContain("server-secret-detail");
      expect(JSON.stringify(result)).not.toContain("M_FORBIDDEN");
    }
  });

  it("AbortError (timeout) → {ok:false, status:504, error:'admin_api_timeout'}", async () => {
    stubFetchAbort();
    const result = await createOrUpdateUser("@bob:host", "pw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });

  it("network error → {ok:false, status:502, error:'admin_api_proxy_error'}", async () => {
    stubFetchNetworkError();
    const result = await createOrUpdateUser("@bob:host", "pw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
  });

  it("no creds available → {ok:false, status:500, error:'matrix_admin_creds_missing'}", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValue(null);
    // fetch should NOT be called; stub throws if it is.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch must not be called when creds are missing");
      }),
    );
    const result = await createOrUpdateUser("@bob:host", "pw");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
  });

  it("sets displayname in a second PUT after the account is active (erased accounts have no profile row until reactivated)", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await createOrUpdateUser("@bob:host", "pw", "Bob The Human");
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(first).toEqual({ password: "pw", admin: false, deactivated: false });
    const second = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
    expect(second).toEqual({ displayname: "Bob The Human" });
  });

  it("reports failure when the display-name PUT fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockFetchResponse(200, {}))
      .mockResolvedValueOnce(mockFetchResponse(500, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await createOrUpdateUser("@bob:host", "pw", "Bob");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("does not send the display name when the account PUT fails", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(403, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await createOrUpdateUser("@bob:host", "pw", "Bob");
    expect(result.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does NOT include displayname in body when caller omits it", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);
    await createOrUpdateUser("@bob:host", "pw");
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(opts.body as string);
    expect(body).not.toHaveProperty("displayname");
  });

  it("mxid with special chars is encodeURIComponent'd in the URL", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);
    await createOrUpdateUser("@bob+test:host", "pw");
    const url = fetchMock.mock.calls[0][0] as string;
    // '@' → %40, '+' → %2B, ':' → %3A
    expect(url).toContain("%40bob%2Btest%3Ahost");
    expect(url).not.toContain("@bob+test:host");
  });

  it("sends Authorization: Bearer <accessToken> header", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(201, {}));
    vi.stubGlobal("fetch", fetchMock);
    await createOrUpdateUser("@bob:host", "pw");
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${HAPPY_CREDS.accessToken}`);
    expect(headers["Content-Type"]).toBe("application/json");
  });
});

// ---------------------------------------------------------------------------
// loginAsUser
// ---------------------------------------------------------------------------

describe("loginAsUser", () => {
  it("happy path returns {ok:true, accessToken:'syt_xxxx'}", async () => {
    stubFetchOk(200, {
      access_token: "syt_freshly_minted_xxxx",
      user_id: "@bob:host",
    });
    const result = await loginAsUser("@bob:host");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.accessToken).toBe("syt_freshly_minted_xxxx");
    }
  });

  it("response missing access_token → {ok:false, status:500, error:'admin_api_no_token'}", async () => {
    stubFetchOk(200, { user_id: "@bob:host" });
    const result = await loginAsUser("@bob:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_no_token");
    }
  });

  it("non-2xx 401 → {ok:false, status:401, error:'admin_api_non_2xx'}", async () => {
    stubFetchOk(401, { errcode: "M_UNAUTHORIZED" });
    const result = await loginAsUser("@bob:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("passes valid_until_ms in body when supplied", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { access_token: "syt_x" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await loginAsUser("@bob:host", 1_800_000);
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.valid_until_ms).toBe(1_800_000);
  });
});

// ---------------------------------------------------------------------------
// joinRoom
// ---------------------------------------------------------------------------

describe("joinRoom", () => {
  it("happy path returns {ok:true, roomId:'!abc:host'} and posts user_id defaulting to creds.userId", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { room_id: "!abc:host" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await joinRoom("!abc:host");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.roomId).toBe("!abc:host");
    }
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.user_id).toBe(HAPPY_CREDS.userId);
  });

  it("explicit userId override sends that value", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { room_id: "!abc:host" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await joinRoom("!abc:host", "@someone-else:host");
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.user_id).toBe("@someone-else:host");
  });

  it("non-2xx propagates status", async () => {
    stubFetchOk(404, { errcode: "M_NOT_FOUND" });
    const result = await joinRoom("!missing:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });
});

// ---------------------------------------------------------------------------
// makeRoomAdmin
// ---------------------------------------------------------------------------

describe("makeRoomAdmin", () => {
  it("happy path returns {ok:true}", async () => {
    stubFetchOk(200, {});
    const result = await makeRoomAdmin("!abc:host");
    expect(result.ok).toBe(true);
  });

  it("non-2xx propagates status", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN" });
    const result = await makeRoomAdmin("!abc:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("posts user_id defaulting to creds.userId", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    await makeRoomAdmin("!abc:host");
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.user_id).toBe(HAPPY_CREDS.userId);
  });
});

// ---------------------------------------------------------------------------
// listRooms
// ---------------------------------------------------------------------------

describe("listRooms", () => {
  it("happy path returns {ok:true, rooms:[...], nextBatch:<number>}", async () => {
    stubFetchOk(200, {
      rooms: [{ room_id: "!a:host" }, { room_id: "!b:host" }],
      next_batch: 42,
    });
    const result = await listRooms();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rooms).toHaveLength(2);
      expect(result.nextBatch).toBe(42);
    }
  });

  it("default limit=200 appears in URL query string", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { rooms: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await listRooms();
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("limit=200");
    expect(url).toContain("from=0");
  });

  it("caller-supplied limit + from appear in URL", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { rooms: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await listRooms(50, 100);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("limit=50");
    expect(url).toContain("from=100");
  });
});

// ---------------------------------------------------------------------------
// countUsersMatching (Phase 80-02) — GET /_synapse/admin/v2/users?user_id=<prefix>&deactivated=true&limit=1
// ---------------------------------------------------------------------------

describe("countUsersMatching", () => {
  it("happy path 200 with {total:5} → {ok:true, total:5}", async () => {
    stubFetchOk(200, { total: 5, users: [{ name: "@willow-x:host" }] });
    const result = await countUsersMatching("@Willow-");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.total).toBe(5);
    }
  });

  it("happy path 200 with body missing total → {ok:true, total:0} (safe default)", async () => {
    stubFetchOk(200, { users: [] });
    const result = await countUsersMatching("@Nobody-");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.total).toBe(0);
    }
  });

  it("no creds available → {ok:false, status:500, error:'matrix_admin_creds_missing'}", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValue(null);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch must not be called when creds are missing");
      }),
    );
    const result = await countUsersMatching("@Willow-");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
  });

  it("non-2xx 403 → {ok:false, status:403, error:'admin_api_non_2xx'} — no upstream body leak", async () => {
    stubFetchOk(403, {
      errcode: "M_FORBIDDEN",
      error: "server-secret-detail",
    });
    const result = await countUsersMatching("@Willow-");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
      expect(JSON.stringify(result)).not.toContain("server-secret-detail");
      expect(JSON.stringify(result)).not.toContain("M_FORBIDDEN");
    }
  });

  it("AbortError (timeout) → {ok:false, status:504, error:'admin_api_timeout'}", async () => {
    stubFetchAbort();
    const result = await countUsersMatching("@Willow-");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });

  it("network error → {ok:false, status:502, error:'admin_api_proxy_error'}", async () => {
    stubFetchNetworkError();
    const result = await countUsersMatching("@Willow-");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
  });

  it("URL contains user_id, deactivated=true, and limit=1 query params", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, { total: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    await countUsersMatching("@Willow-");
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("/_synapse/admin/v2/users");
    expect(url).toContain("user_id=");
    expect(url).toContain("deactivated=true");
    expect(url).toContain("limit=1");
  });

  it("prefix with special chars is encodeURIComponent'd in the URL", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, { total: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    await countUsersMatching("@Willow+test:host");
    const url = fetchMock.mock.calls[0][0] as string;
    // '@' → %40, '+' → %2B, ':' → %3A
    expect(url).toContain("%40Willow%2Btest%3Ahost");
    expect(url).not.toContain("@Willow+test:host");
  });

  it("sends GET method with Authorization: Bearer <accessToken> header", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, { total: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    await countUsersMatching("@Willow-");
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("GET");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${HAPPY_CREDS.accessToken}`);
    expect(headers["Content-Type"]).toBe("application/json");
  });
});

// ---------------------------------------------------------------------------
// buildRelayJsonBody (pure helper — no fetch, no creds)
// ---------------------------------------------------------------------------

describe("buildRelayJsonBody", () => {
  const BUILD_OPTS = {
    mxid: "@bob:boreal.example-tailnet.ts.net",
    password: "bob-pw",
    accessToken: "syt_bob_token",
    homeserverBase: "http://100.70.0.4:8008",
  };

  it("base ends in /_matrix/client/v3 (recv.sh strips this to derive MROOT)", async () => {
    const json = buildRelayJsonBody(BUILD_OPTS);
    const parsed = JSON.parse(json);
    expect(parsed.base.endsWith("/_matrix/client/v3")).toBe(true);
    expect(parsed.base).toBe("http://100.70.0.4:8008/_matrix/client/v3");
  });

  it("both token and access_token keys are present with the same value", async () => {
    const parsed = JSON.parse(buildRelayJsonBody(BUILD_OPTS));
    expect(parsed.token).toBe("syt_bob_token");
    expect(parsed.access_token).toBe("syt_bob_token");
    expect(parsed.token).toBe(parsed.access_token);
  });

  it("emits exactly five keys — base, user_id, password, token, access_token", async () => {
    const parsed = JSON.parse(buildRelayJsonBody(BUILD_OPTS));
    const keys = Object.keys(parsed).sort();
    expect(keys).toEqual([
      "access_token",
      "base",
      "password",
      "token",
      "user_id",
    ]);
  });

  it("user_id and password round-trip verbatim from opts", async () => {
    const parsed = JSON.parse(buildRelayJsonBody(BUILD_OPTS));
    expect(parsed.user_id).toBe(BUILD_OPTS.mxid);
    expect(parsed.password).toBe(BUILD_OPTS.password);
  });
});

// ---------------------------------------------------------------------------
// deactivateUser (Phase 88-02)
// ---------------------------------------------------------------------------

describe("deactivateUser", () => {
  it("happy path 200 returns {ok:true}", async () => {
    stubFetchOk(200, {});
    const result = await deactivateUser("@bob:boreal.example-tailnet.ts.net");
    expect(result.ok).toBe(true);
  });

  it("non-2xx 403 propagates status, upstream body NOT leaked", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN", error: "Cannot deactivate" });
    const result = await deactivateUser("@bob:boreal.example-tailnet.ts.net");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
    // Explicit non-leak assertion: upstream body must NOT surface in the result.
    expect(JSON.stringify(result)).not.toContain("M_FORBIDDEN");
    expect(JSON.stringify(result)).not.toContain("Cannot deactivate");
  });

  it("AbortError (timeout) → {ok:false, status:504, error:'admin_api_timeout'}", async () => {
    stubFetchAbort();
    const result = await deactivateUser("@bob:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });

  it("network error → {ok:false, status:502, error:'admin_api_proxy_error'}", async () => {
    stubFetchNetworkError();
    const result = await deactivateUser("@bob:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
  });

  it("no creds available → {ok:false, status:500, error:'matrix_admin_creds_missing'}, fetch never called", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValueOnce(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await deactivateUser("@bob:host");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("mxid is encodeURIComponent'd in URL (T-88-05 path-traversal defense)", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    await deactivateUser("@bob:host with space");
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    // '@' → %40, ':' → %3A, ' ' → %20
    expect(calledUrl).toContain("%40bob%3Ahost%20with%20space");
    expect(calledUrl).toContain("/_synapse/admin/v1/deactivate/");
  });

  it("request body contains {erase:false} (Assumption A3 — defensive default)", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    await deactivateUser("@bob:host");
    const requestInit = fetchMock.mock.calls[0][1] as RequestInit;
    const parsedBody = JSON.parse(requestInit.body as string);
    expect(parsedBody.erase).toBe(false);
    expect(requestInit.method).toBe("POST");
  });
});

// ---------------------------------------------------------------------------
// createRoom (Phase 89-02 Task 1) — POST /_matrix/client/v3/createRoom
// ---------------------------------------------------------------------------
//
// Client-server API (NOT the admin API — there is no admin createRoom); admin
// credential is a normal Matrix access_token that works on both APIs.

describe("createRoom", () => {
  it("Test 1: happy path 200 returns {ok:true, roomId}; POST to /_matrix/client/v3/createRoom with Bearer auth and body includes name+preset+visibility", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, {
        room_id: "!agentsRegistry:boreal.example-tailnet.ts.net",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await createRoom({
      name: "agents-registry",
      preset: "private_chat",
      visibility: "private",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.roomId).toBe(
        "!agentsRegistry:boreal.example-tailnet.ts.net",
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    const url = call[0] as string;
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_matrix/client/v3/createRoom`,
    );
    const opts = call[1] as RequestInit;
    expect(opts.method).toBe("POST");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
    expect(headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(opts.body as string);
    expect(body.name).toBe("agents-registry");
    expect(body.preset).toBe("private_chat");
    expect(body.visibility).toBe("private");
  });

  it("Test 2: non-2xx 400 (invalid room state) → {ok:false, status:400, error:'admin_api_non_2xx'}", async () => {
    stubFetchOk(400, {
      errcode: "M_INVALID_PARAM",
      error: "some-server-secret-detail",
    });
    const result = await createRoom({ name: "bad-room" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toBe("admin_api_non_2xx");
      expect(JSON.stringify(result)).not.toContain("some-server-secret-detail");
      expect(JSON.stringify(result)).not.toContain("M_INVALID_PARAM");
    }
  });

  it("Test 3: no creds available → {ok:false, status:500, error:'matrix_admin_creds_missing'}, fetch never called", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValueOnce(null);
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch must not be called when creds are missing");
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await createRoom({ name: "any-room" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Test 4: AbortError (timeout) → {ok:false, status:504, error:'admin_api_timeout'}", async () => {
    stubFetchAbort();
    const result = await createRoom({ name: "any-room" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });

  it("Test 5: network throw → {ok:false, status:502, error:'admin_api_proxy_error'}; admin token NEVER logged", async () => {
    stubFetchNetworkError();
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await createRoom({ name: "any-room" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    // Verify databaseLogger.error was called (proxy path), but the admin
    // access_token substring appears in NONE of its arguments.
    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(JSON.stringify(arg)).not.toContain(HAPPY_CREDS.accessToken);
      }
    }
  });

  it("Test 5b: response missing room_id → {ok:false, status:500, error:'admin_api_missing_field'} (fixup N-3: semantic clarifier renamed from admin_api_no_token)", async () => {
    stubFetchOk(200, { alt_field: "no room id here" });
    const result = await createRoom({ name: "any-room" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_missing_field");
    }
  });

  it("Test 5c: room_alias_name is passed through in body when supplied", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, {
        room_id: "!x:host",
        room_alias: "#myalias:host",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await createRoom({
      name: "aliased-room",
      roomAliasName: "myalias",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.roomId).toBe("!x:host");
      expect(result.roomAlias).toBe("#myalias:host");
    }
    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(body.room_alias_name).toBe("myalias");
  });
});

// ---------------------------------------------------------------------------
// getUserJoinedRooms (Phase 89-03 Task 1) — discriminated-union return so
// the observation loop can drive per-user backoff on failure reasons.
// ---------------------------------------------------------------------------

describe("getUserJoinedRooms", () => {
  it("Test 1: happy path 200 with joined_rooms → {ok:true, roomIds}; GET /_synapse/admin/v1/users/{mxid}/joined_rooms with Bearer auth", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, {
        joined_rooms: ["!r1:server", "!r2:server"],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await getUserJoinedRooms("@user:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.roomIds).toEqual(["!r1:server", "!r2:server"]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    const url = call[0] as string;
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_synapse/admin/v1/users/${encodeURIComponent("@user:server")}/joined_rooms`,
    );
    const opts = call[1] as RequestInit;
    expect(opts.method).toBe("GET");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
  });

  it("Test 2: 404 user not found → {ok:false, status:404, error:'admin_api_non_2xx'}", async () => {
    stubFetchOk(404, { errcode: "M_NOT_FOUND", error: "user not found" });
    const result = await getUserJoinedRooms("@ghost:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 3: creds missing → {ok:false, status:500, error:'matrix_admin_creds_missing'}, fetch never called", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValueOnce(null);
    const fetchMock = vi.fn(async () => {
      throw new Error("fetch must not be called when creds are missing");
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await getUserJoinedRooms("@user:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Test 4: AbortError (timeout) → {ok:false, status:504, error:'admin_api_timeout'}", async () => {
    stubFetchAbort();
    const result = await getUserJoinedRooms("@user:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });
});

// ---------------------------------------------------------------------------
// getRoomLatestEventTs (Phase 89-03 Task 1) — GET Synapse admin messages
// endpoint with dir=b&limit=1; returns the newest event's origin_server_ts.
// ---------------------------------------------------------------------------

describe("getRoomLatestEventTs", () => {
  it("Test 6: happy path 200 with chunk containing origin_server_ts → {ok:true, ts:number}", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, {
        chunk: [{ origin_server_ts: 1725840000000 }],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomLatestEventTs("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ts).toBe(1725840000000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    // Phase 97 UAT batch #8 (2026-09-10): URL must include an encoded
    // `filter={"types":["m.room.message"]}` query param so state-event churn
    // (member joins/leaves, name/topic changes) doesn't inflate
    // last_activity_at on otherwise-dead rooms. Regression pin: without the
    // filter param, the URL equals the pre-fix shape.
    const expectedFilter = encodeURIComponent(
      JSON.stringify({ types: ["m.room.message"] }),
    );
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_synapse/admin/v1/rooms/${encodeURIComponent("!r1:server")}/messages?dir=b&limit=1&filter=${expectedFilter}`,
    );
    expect(url).toContain("filter=");
    expect(url).toContain(expectedFilter);
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("GET");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
  });

  it("Test 7: empty chunk (no events yet) → {ok:true, ts:null} — D-05 tolerance for brand-new room", async () => {
    stubFetchOk(200, { chunk: [] });
    const result = await getRoomLatestEventTs("!newroom:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ts).toBeNull();
    }
  });

  it("Test 9a: getRoomLatestEventTs proxy-error path NEVER logs admin access_token", async () => {
    stubFetchNetworkError();
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await getRoomLatestEventTs("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(JSON.stringify(arg)).not.toContain(HAPPY_CREDS.accessToken);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// getRoomJoinedMembers (Phase 89-03 Task 1) — GET /_synapse/admin/v1/rooms/
// {roomId}/members.
// ---------------------------------------------------------------------------

describe("getRoomJoinedMembers", () => {
  it("Test 8: happy path 200 with members+total → {ok:true, memberMxids, total}", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, {
        members: ["@a:s", "@b:s"],
        total: 2,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomJoinedMembers("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.memberMxids).toEqual(["@a:s", "@b:s"]);
      expect(result.total).toBe(2);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_synapse/admin/v1/rooms/${encodeURIComponent("!r1:server")}/members`,
    );
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("GET");
  });

  it("Test 8b: members missing / wrong-type → fallback to empty array; total = memberMxids.length", async () => {
    stubFetchOk(200, {});
    const result = await getRoomJoinedMembers("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.memberMxids).toEqual([]);
      expect(result.total).toBe(0);
    }
  });

  it("Test 9b: getRoomJoinedMembers proxy-error path NEVER logs admin access_token", async () => {
    stubFetchNetworkError();
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await getRoomJoinedMembers("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(JSON.stringify(arg)).not.toContain(HAPPY_CREDS.accessToken);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// getRoomName (Phase 89 fixup M-1) — GET /_matrix/client/v3/rooms/{roomId}/
// state/m.room.name — reads the room's canonical display name via the
// client-server API (admin credential works on both APIs). Used by the
// observation loop to populate relay_room_sessions.room_title (D-02) so
// slice D can render a sensible sidebar label.
// ---------------------------------------------------------------------------

describe("getRoomName", () => {
  it("M-1 happy path: 200 with {name: 'Team Sync'} → {ok:true, name:'Team Sync'}", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { name: "Team Sync" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomName("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBe("Team Sync");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    // Synapse admin room-details endpoint — works for server-admins regardless
    // of room membership. Response carries `name` at top level.
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_synapse/admin/v1/rooms/${encodeURIComponent("!r1:server")}`,
    );
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("GET");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
  });

  it("M-1: 404 (no m.room.name state event set) → {ok:true, name:null} — graceful null for rooms without a name", async () => {
    // Matrix returns 404 when the state event doesn't exist. This is the
    // common case for DMs and freshly-created rooms — a null name is
    // valid data, not an error.
    stubFetchOk(404, { errcode: "M_NOT_FOUND" });
    const result = await getRoomName("!nameless:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBeNull();
    }
  });

  it("M-1: 200 with missing/wrong-type name field → {ok:true, name:null}", async () => {
    stubFetchOk(200, {});
    const result = await getRoomName("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBeNull();
    }
  });

  it("M-1: 200 with empty-string name → {ok:true, name:null} (treat empty as absent)", async () => {
    stubFetchOk(200, { name: "" });
    const result = await getRoomName("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.name).toBeNull();
    }
  });

  it("M-1: non-2xx (non-404) → {ok:false, status, error:'admin_api_non_2xx'}", async () => {
    stubFetchOk(500, { errcode: "M_UNKNOWN" });
    const result = await getRoomName("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("M-1: creds missing → {ok:false, status:500, error:'matrix_admin_creds_missing'} without fetch", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValueOnce(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomName("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("M-1: proxy-error path NEVER logs admin access_token", async () => {
    stubFetchNetworkError();
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await getRoomName("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(JSON.stringify(arg)).not.toContain(HAPPY_CREDS.accessToken);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// getRoomMessages (Phase 90 Plan 03 Task 1) — GET /_matrix/client/v3/rooms/
// {roomId}/messages?dir=b&from=<eventId>&limit=20 — event-id cursor pagination
// (Pitfall 5) for the relay-room pane's message-history + scroll-back load.
// Admin-mediated read; response contains parsed event array + cursors.
// ---------------------------------------------------------------------------

describe("getRoomMessages (Phase 90 Plan 03 Task 1)", () => {
  it("Test 1: happy path 200 with chunk+end+start → {ok:true, events, end, start}", async () => {
    const ev1 = {
      event_id: "$ev1:server",
      type: "m.room.message",
      sender: "@alex:server",
      origin_server_ts: 1725840000000,
      content: { msgtype: "m.text", body: "hello" },
    };
    const ev2 = {
      event_id: "$ev2:server",
      type: "m.room.message",
      sender: "@bob:server",
      origin_server_ts: 1725840001000,
      content: { msgtype: "m.text", body: "world" },
      unsigned: { transaction_id: "mqid-abc" },
    };
    stubFetchOk(200, {
      chunk: [ev1, ev2],
      end: "t1_cursor",
      start: "t2_cursor",
    });
    const result = await getRoomMessages("!abc:server", { dir: "b" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.events).toHaveLength(2);
      expect(result.events[0].event_id).toBe("$ev1:server");
      expect(result.events[1].event_id).toBe("$ev2:server");
      expect(result.events[1].unsigned?.transaction_id).toBe("mqid-abc");
      expect(result.end).toBe("t1_cursor");
      expect(result.start).toBe("t2_cursor");
    }
  });

  it("Test 2: URL construction — encodeURIComponent on roomId + dir/from/limit query params", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { chunk: [], end: "e", start: "s" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await getRoomMessages("!abc:server", {
      dir: "b",
      from: "t99_cursor",
      limit: 20,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    // encodeURIComponent("!abc:server") = "!abc%3Aserver" — `!` is in RFC
    // 3986 unreserved set so encodeURIComponent leaves it, but `:` becomes
    // %3A. The load-bearing defense is that `:` (path separator in Matrix
    // mxid/roomId grammar) is encoded — prevents path traversal per T-90-03-T1.
    // Also assert the string is not the raw ":" form (encoding actually happened).
    expect(url).toContain("!abc%3Aserver");
    expect(url).not.toContain("!abc:server");
    expect(url).toContain("dir=b");
    expect(url).toContain("from=t99_cursor");
    expect(url).toContain("limit=20");
    // Synapse admin API endpoint shape — bypasses room-membership requirement.
    expect(url).toContain("/_synapse/admin/v1/rooms/");
    expect(url).toContain("/messages?");
  });

  it("Test 3: dir='f' + no from + no limit → no from/limit query params", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { chunk: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await getRoomMessages("!r1:server", { dir: "f" });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("dir=f");
    expect(url).not.toContain("from=");
    expect(url).not.toContain("limit=");
  });

  it("Test 4: creds missing → {ok:false, status:500, error:'matrix_admin_creds_missing'}", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValueOnce(null);
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
  });

  it("Test 5a: 404 → {ok:false, status:404, error:'admin_api_non_2xx'}", async () => {
    stubFetchOk(404, { errcode: "M_NOT_FOUND" });
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 5b: 403 → {ok:false, status:403, error:'admin_api_non_2xx'}", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN" });
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 6: AbortError → {ok:false, status:504, error:'admin_api_timeout'}", async () => {
    stubFetchAbort();
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });

  it("Test 7: other fetch error → {ok:false, status:502, error:'admin_api_proxy_error'}; databaseLogger.error called with operation:'matrix_admin_get_room_messages'", async () => {
    stubFetchNetworkError();
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(errorSpy).toHaveBeenCalled();
    // Assert one of the calls contained the expected operation label.
    const anyCallHasOp = errorSpy.mock.calls.some((call) =>
      call.some(
        (arg) =>
          typeof arg === "object" &&
          arg !== null &&
          (arg as { operation?: string }).operation ===
            "matrix_admin_get_room_messages",
      ),
    );
    expect(anyCallHasOp).toBe(true);
    // T-90-BE-01 defense: proxy-error path NEVER logs admin access_token.
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(JSON.stringify(arg)).not.toContain(HAPPY_CREDS.accessToken);
      }
    }
  });

  it("Test 8: response missing chunk field → {ok:false, status:500, error:'admin_api_missing_field'}", async () => {
    stubFetchOk(200, { end: "e", start: "s" });
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_missing_field");
    }
  });

  it("Test 9: Authorization header uses admin creds.accessToken (reads are admin-mediated)", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { chunk: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await getRoomMessages("!r1:server", { dir: "b" });
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${HAPPY_CREDS.accessToken}`);
  });

  it("Test 10: clearTimeout called in BOTH success and error paths (no leaked timers)", async () => {
    const clearSpy = vi.spyOn(global, "clearTimeout");
    // Success path
    stubFetchOk(200, { chunk: [] });
    clearSpy.mockClear();
    await getRoomMessages("!r1:server", { dir: "b" });
    const clearedOnSuccess = clearSpy.mock.calls.length;
    expect(clearedOnSuccess).toBeGreaterThanOrEqual(1);
    // Error path — AbortError
    stubFetchAbort();
    clearSpy.mockClear();
    await getRoomMessages("!r1:server", { dir: "b" });
    const clearedOnError = clearSpy.mock.calls.length;
    expect(clearedOnError).toBeGreaterThanOrEqual(1);
    clearSpy.mockRestore();
  });

  it("Test 11: defensive parse — non-array chunk (e.g. object) → {ok:false, status:500, error:'admin_api_missing_field'}", async () => {
    stubFetchOk(200, { chunk: { not: "an array" } });
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_missing_field");
    }
  });

  it("Test 12: defensive parse — chunk entry missing event_id is skipped, valid entries returned", async () => {
    const goodEv = {
      event_id: "$ok:server",
      type: "m.room.message",
      sender: "@a:s",
      origin_server_ts: 1,
      content: { body: "hi" },
    };
    stubFetchOk(200, {
      chunk: [{ type: "m.room.message" /* no event_id */ }, goodEv],
    });
    const result = await getRoomMessages("!r1:server", { dir: "b" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.events).toHaveLength(1);
      expect(result.events[0].event_id).toBe("$ok:server");
    }
  });
});

// ---------------------------------------------------------------------------
// sendMessageAsUser (Phase 90 Plan 03 Task 2) — PUT /_matrix/client/v3/rooms/
// {roomId}/send/m.room.message/{txnId} using a per-user access token minted
// via loginAsUser(senderMxid) — NOT the admin token. This is the T-90-BE-03
// / Pitfall 3 mitigation: sending as admin would attribute every message to
// @skynet-admin instead of the human user. Test 2 is the regression gate.
//
// The primitive composes with loginAsUser (existing export). Since both live
// in the same module, we mock loginAsUser by controlling the fetch mock for
// its POST /login call THEN the PUT /send/... call in sequence — this
// exercises the real composition path end-to-end rather than mocking the
// module against itself.
// ---------------------------------------------------------------------------

describe("sendMessageAsUser (Phase 90 Plan 03 Task 2)", () => {
  // H2 fixup 2026-09-09: reset the per-user token cache before each test so
  // one test's cached token doesn't leak into the next.
  beforeEach(() => {
    __resetUserTokenCacheForTests();
  });

  /**
   * Helper: stub fetch to return the loginAsUser response FIRST, then the
   * send response SECOND. Mirrors the two-call sequence in the primitive:
   *   1. POST /_synapse/admin/v1/users/{mxid}/login → {access_token}
   *   2. PUT /_matrix/client/v3/rooms/{roomId}/send/... → {event_id}
   */
  function stubLoginThenSend(
    loginStatus: number,
    loginBody: unknown,
    sendStatus: number,
    sendBody: unknown,
  ): ReturnType<typeof vi.fn> {
    const mock = vi.fn();
    mock
      .mockImplementationOnce(async () =>
        mockFetchResponse(loginStatus, loginBody),
      )
      .mockImplementationOnce(async () =>
        mockFetchResponse(sendStatus, sendBody),
      );
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  it("Test 1: happy path — login mints 'user-tok-xyz'; send returns event_id; primitive returns {ok:true, eventId}", async () => {
    stubLoginThenSend(
      200,
      { access_token: "user-tok-xyz" },
      200,
      { event_id: "$evt-1:server" },
    );
    const result = await sendMessageAsUser(
      "@user_human:server",
      "!room1:server",
      "hello",
      "mqid-1",
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.eventId).toBe("$evt-1:server");
    }
  });

  it("relay isolation: a post refused because the room is frozen comes back as 'frozen'", async () => {
    stubLoginThenSend(200, { access_token: "t" }, 403, {
      errcode: "M_FORBIDDEN",
      error: "This room is frozen",
      takoyaki_reason: "frozen",
    });
    const result = await sendMessageAsUser("@u_human:server", "!r:server", "hi", "m-f");
    expect(result).toEqual({ ok: false, status: 403, error: "frozen" });
  });

  it("relay isolation: other 403s stay a plain failure", async () => {
    stubLoginThenSend(200, { access_token: "t" }, 403, { errcode: "M_FORBIDDEN", error: "not in room" });
    const result = await sendMessageAsUser("@u_human:server", "!r:server", "hi", "m-g");
    expect(result).toEqual({ ok: false, status: 403, error: "admin_api_non_2xx" });
  });

  it("Test 2 (T-90-BE-03 REGRESSION GATE): send fetch Authorization header uses loginAsUser-minted token, NOT admin token", async () => {
    const fetchMock = stubLoginThenSend(
      200,
      { access_token: "user-tok-xyz" },
      200,
      { event_id: "$evt-1:server" },
    );
    await sendMessageAsUser(
      "@user_human:server",
      "!room1:server",
      "hello",
      "mqid-1",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Call 0 = loginAsUser POST (uses admin token — expected)
    const loginOpts = fetchMock.mock.calls[0][1] as RequestInit;
    const loginHeaders = loginOpts.headers as Record<string, string>;
    expect(loginHeaders["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
    // Call 1 = send PUT (MUST use the loginAsUser-minted per-user token)
    const sendOpts = fetchMock.mock.calls[1][1] as RequestInit;
    const sendHeaders = sendOpts.headers as Record<string, string>;
    expect(sendHeaders["Authorization"]).toBe("Bearer user-tok-xyz");
    // The absolute-critical negative assertion: send MUST NOT reuse the admin token.
    expect(sendHeaders["Authorization"]).not.toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
    expect(sendOpts.method).toBe("PUT");
  });

  it("Test 3: URL construction — encodeURIComponent on BOTH roomId AND txnId", async () => {
    const fetchMock = stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      200,
      { event_id: "$e:s" },
    );
    // Pass a txnId with a URL-hostile character (`/`) to force encoding.
    await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid/with/slashes",
    );
    const sendUrl = fetchMock.mock.calls[1][0] as string;
    // roomId `:` encoded
    expect(sendUrl).toContain("!room1%3Aserver");
    expect(sendUrl).not.toContain("!room1:server");
    // txnId `/` encoded — path-traversal defense
    expect(sendUrl).toContain("mqid%2Fwith%2Fslashes");
    expect(sendUrl).not.toContain("mqid/with/slashes");
    // Endpoint shape
    expect(sendUrl).toContain(
      "/_matrix/client/v3/rooms/",
    );
    expect(sendUrl).toContain("/send/m.room.message/");
  });

  it("Test 4: request body — {msgtype:'m.text', body:<verbatim>}", async () => {
    const fetchMock = stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      200,
      { event_id: "$e:s" },
    );
    await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hello world <script>",
      "mqid-1",
    );
    const sendOpts = fetchMock.mock.calls[1][1] as RequestInit;
    const parsed = JSON.parse(sendOpts.body as string);
    expect(parsed).toEqual({
      msgtype: "m.text",
      body: "hello world <script>",
    });
  });

  it("Test 5: loginAsUser failure → primitive returns the loginAsUser error verbatim (no wrapping)", async () => {
    // Only the login fetch is called — send never fires when login fails.
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(401, { errcode: "M_UNAUTHORIZED" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Exactly the shape loginAsUser returns for a 401 (see loginAsUser tests):
      expect(result.status).toBe(401);
      expect(result.error).toBe("admin_api_non_2xx");
    }
    // Send fetch was NOT called — verified by call count.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("Test 6: creds missing after successful login (edge case where creds vanish mid-call) → ERR_CREDS_MISSING (500)", async () => {
    // Mock getMatrixAdminCreds to return creds for the login call (call 1)
    // then return null on the second call (used inside sendMessageAsUser to
    // build the homeserverBase URL for the send PUT).
    vi.mocked(getMatrixAdminCreds)
      .mockResolvedValueOnce(HAPPY_CREDS)
      .mockResolvedValueOnce(null);
    // The login call happens with the first creds; then the send-URL creds
    // fetch returns null and we should short-circuit before the PUT.
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { access_token: "user-tok" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
    // Only login fetch happened; send never fired.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("Test 7a: Matrix 403 on send → {ok:false, status:403, error:'admin_api_non_2xx'}", async () => {
    stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      403,
      { errcode: "M_FORBIDDEN" },
    );
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 7b: Matrix 404 on send → {ok:false, status:404, error:'admin_api_non_2xx'}", async () => {
    stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      404,
      { errcode: "M_NOT_FOUND" },
    );
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 8a: AbortError on send → ERR_TIMEOUT (504)", async () => {
    // First call (login) succeeds; second call (send) aborts.
    const fetchMock = vi.fn();
    fetchMock
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "user-tok" }),
      )
      .mockImplementationOnce(async () => {
        throw new DOMException("aborted", "AbortError");
      });
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });

  it("Test 8b: other fetch error on send → ERR_PROXY (502) with operation:'matrix_admin_send_message_as_user'; NEVER logs login token or body", async () => {
    const fetchMock = vi.fn();
    fetchMock
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "user-tok-secret" }),
      )
      .mockImplementationOnce(async () => {
        throw new TypeError("network dropped");
      });
    vi.stubGlobal("fetch", fetchMock);
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "SECRET_BODY_TEXT",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(errorSpy).toHaveBeenCalled();
    const anyCallHasOp = errorSpy.mock.calls.some((call) =>
      call.some(
        (arg) =>
          typeof arg === "object" &&
          arg !== null &&
          (arg as { operation?: string }).operation ===
            "matrix_admin_send_message_as_user",
      ),
    );
    expect(anyCallHasOp).toBe(true);
    // Security V7: never log the minted user token, admin token, or body content.
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        const serialized = JSON.stringify(arg);
        expect(serialized).not.toContain(HAPPY_CREDS.accessToken);
        expect(serialized).not.toContain("user-tok-secret");
        expect(serialized).not.toContain("SECRET_BODY_TEXT");
      }
    }
  });

  it("Test 9: response missing event_id → {ok:false, status:500, error:'admin_api_missing_field'}", async () => {
    stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      200,
      { /* no event_id */ notes: "malformed" },
    );
    const result = await sendMessageAsUser(
      "@ash:server",
      "!room1:server",
      "hi",
      "mqid-1",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("admin_api_missing_field");
    }
  });

  it("Test 10: clearTimeout called in BOTH success and error paths of the send fetch", async () => {
    const clearSpy = vi.spyOn(global, "clearTimeout");
    // Success path
    stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      200,
      { event_id: "$e:s" },
    );
    clearSpy.mockClear();
    await sendMessageAsUser("@a:s", "!r:s", "hi", "mqid-1");
    // At least 2 clearTimeouts on success (one for loginAsUser, one for send).
    expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    // Error path — send AbortError. H2 fixup: reset the per-user token cache
    // so the second sendMessageAsUser also runs loginAsUser (mints a fresh
    // token) rather than reusing the cached one — keeps the test's intent
    // that BOTH login-fetch AND send-fetch clearTimeouts are exercised.
    __resetUserTokenCacheForTests();
    const fetchMock = vi.fn();
    fetchMock
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "user-tok" }),
      )
      .mockImplementationOnce(async () => {
        throw new DOMException("aborted", "AbortError");
      });
    vi.stubGlobal("fetch", fetchMock);
    clearSpy.mockClear();
    await sendMessageAsUser("@a:s", "!r:s", "hi", "mqid-2");
    expect(clearSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    clearSpy.mockRestore();
  });

  it("Test 11 (Pitfall 4 infrastructure): txnId passed to fetch URL is exactly encodeURIComponent(txnId) — not otherwise modified", async () => {
    const fetchMock = stubLoginThenSend(
      200,
      { access_token: "user-tok" },
      200,
      { event_id: "$e:s" },
    );
    const rawTxnId = "pv-optim-1234567890-abcdef";
    await sendMessageAsUser("@a:s", "!r:s", "hi", rawTxnId);
    const sendUrl = fetchMock.mock.calls[1][0] as string;
    // rawTxnId happens to contain only unreserved characters, so
    // encodeURIComponent leaves it verbatim — assert it appears exactly.
    expect(sendUrl.endsWith(`/send/m.room.message/${rawTxnId}`)).toBe(true);
  });

  // ==========================================================================
  // H2 FIXUP TESTS (2026-09-09) — per-user access-token LRU cache
  // ==========================================================================

  it("Test H2a: second send for the same mxid reuses the cached token — no extra loginAsUser round-trip", async () => {
    // First send: login + send (2 fetches). Second send: send-only (1 fetch,
    // reuses cached token). Total across two sends: 3 fetches.
    const fetchMock = vi.fn();
    fetchMock
      // Call 0: loginAsUser
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "user-tok-cached" }),
      )
      // Call 1: first send PUT
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { event_id: "$e-1:s" }),
      )
      // Call 2: second send PUT (no login PUT precedes it — cache hit)
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { event_id: "$e-2:s" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await sendMessageAsUser("@alex:s", "!r:s", "hi 1", "mqid-1");
    await sendMessageAsUser("@alex:s", "!r:s", "hi 2", "mqid-2");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // Call 0 is POST /_synapse/admin/v1/users/.../login
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("POST");
    // Calls 1 + 2 are both send PUTs
    expect((fetchMock.mock.calls[1][1] as RequestInit).method).toBe("PUT");
    expect((fetchMock.mock.calls[2][1] as RequestInit).method).toBe("PUT");
    // Both PUTs carry the SAME user token from the single login mint.
    expect(
      (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<
        string,
        string
      >,
    ).toEqual(
      expect.objectContaining({
        Authorization: "Bearer user-tok-cached",
      }),
    );
    expect(
      (fetchMock.mock.calls[2][1] as RequestInit).headers as Record<
        string,
        string
      >,
    ).toEqual(
      expect.objectContaining({
        Authorization: "Bearer user-tok-cached",
      }),
    );
  });

  it("Test H2b: per-user isolation — a different mxid mints its own token", async () => {
    const fetchMock = vi.fn();
    fetchMock
      // Call 0: login for @a
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-a" }),
      )
      // Call 1: @a send
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { event_id: "$e-a:s" }),
      )
      // Call 2: login for @b (different mxid — no cache hit)
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-b" }),
      )
      // Call 3: @b send
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { event_id: "$e-b:s" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await sendMessageAsUser("@a:s", "!r:s", "hi", "m-a");
    await sendMessageAsUser("@b:s", "!r:s", "hi", "m-b");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // Login URLs point at the respective mxids.
    expect(fetchMock.mock.calls[0][0] as string).toContain(
      encodeURIComponent("@a:s"),
    );
    expect(fetchMock.mock.calls[2][0] as string).toContain(
      encodeURIComponent("@b:s"),
    );
  });

  it("Test H2c: send 401 evicts the cached token and retries ONCE with a freshly-minted token", async () => {
    const fetchMock = vi.fn();
    fetchMock
      // Call 0: initial login
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-stale" }),
      )
      // Call 1: send with cached token → 401 (token no longer valid)
      .mockImplementationOnce(async () =>
        mockFetchResponse(401, { errcode: "M_UNKNOWN_TOKEN" }),
      )
      // Call 2: post-eviction re-login
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-fresh" }),
      )
      // Call 3: retry send with fresh token → success
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { event_id: "$e-retry:s" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendMessageAsUser("@ash:s", "!r:s", "hi", "m-1");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.eventId).toBe("$e-retry:s");
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
    // First send used the stale token; retry PUT used the fresh one.
    expect(
      (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<
        string,
        string
      >,
    ).toEqual(
      expect.objectContaining({
        Authorization: "Bearer tok-stale",
      }),
    );
    expect(
      (fetchMock.mock.calls[3][1] as RequestInit).headers as Record<
        string,
        string
      >,
    ).toEqual(
      expect.objectContaining({
        Authorization: "Bearer tok-fresh",
      }),
    );
  });

  it("Test H2d: second 401 (fresh-mint also rejected) returns to caller — no infinite retry loop", async () => {
    const fetchMock = vi.fn();
    fetchMock
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-1" }),
      )
      .mockImplementationOnce(async () =>
        mockFetchResponse(401, { errcode: "M_UNKNOWN_TOKEN" }),
      )
      // Retry-mint
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-2" }),
      )
      // Retry send → also 401
      .mockImplementationOnce(async () =>
        mockFetchResponse(401, { errcode: "M_UNKNOWN_TOKEN" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendMessageAsUser("@ash:s", "!r:s", "hi", "m-1");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
    }
    // Exactly 4 fetches — no third retry attempt.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("Test H2e: non-401 send failure does NOT trigger retry (403 goes straight back to caller)", async () => {
    const fetchMock = vi.fn();
    fetchMock
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok-1" }),
      )
      .mockImplementationOnce(async () =>
        mockFetchResponse(403, { errcode: "M_FORBIDDEN" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const result = await sendMessageAsUser("@ash:s", "!r:s", "hi", "m-1");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
    }
    // Only 2 fetches — login + one send, no retry mint.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("Test H2f: loginAsUser call carries a validUntilMs bound (Synapse-side ceiling matches cache TTL)", async () => {
    const fetchMock = vi.fn();
    fetchMock
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { access_token: "tok" }),
      )
      .mockImplementationOnce(async () =>
        mockFetchResponse(200, { event_id: "$e:s" }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await sendMessageAsUser("@ash:s", "!r:s", "hi", "m-1");
    // Login body carries valid_until_ms.
    const loginBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(typeof loginBody.valid_until_ms).toBe("number");
    // Ceiling is roughly Date.now() + 1h; sanity-check it lands in the
    // near future (allow a broad window for CI clock drift).
    const now = Date.now();
    expect(loginBody.valid_until_ms).toBeGreaterThan(now);
    expect(loginBody.valid_until_ms).toBeLessThan(now + 2 * 60 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// inviteToRoom — POST /_matrix/client/v3/rooms/{roomId}/invite
// ---------------------------------------------------------------------------

describe("inviteToRoom", () => {
  it("Test 1: happy path admin — fetch 200 returns { ok: true }; URL contains encoded roomId; body is { user_id }; auth header is admin Bearer", async () => {
    stubFetchOk(200, {});
    const result = await inviteToRoom("!room:s", "@bob:s");
    expect(result.ok).toBe(true);
    const fetchCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
    expect(fetchCalls).toHaveLength(1);
    const [url, init] = fetchCalls[0] as [string, RequestInit];
    expect(url).toContain("/_matrix/client/v3/rooms/" + encodeURIComponent("!room:s") + "/invite");
    expect(JSON.parse(init.body as string)).toEqual({ user_id: "@bob:s" });
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${HAPPY_CREDS.accessToken}`);
  });

  it("Test 2: happy path user — loginAsUser returns userTok; fetch 200 returns { ok: true }; auth header is Bearer userTok", async () => {
    const fetchMock = vi.fn();
    // First call: loginAsUser endpoint
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { access_token: "userTok" }),
    );
    // Second call: invite endpoint
    fetchMock.mockImplementationOnce(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    const result = await inviteToRoom("!room:s", "@bob:s", "@alex:s");
    expect(result.ok).toBe(true);

    // The invite call (second) should carry userTok, not admin token
    const inviteInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect((inviteInit.headers as Record<string, string>)["Authorization"]).toBe("Bearer userTok");

    // loginAsUser was called with '@alex:s'
    const loginUrl = fetchMock.mock.calls[0][0] as string;
    expect(loginUrl).toContain(encodeURIComponent("@alex:s"));
    // The one-call token expires (deactivating the user can't revoke admin-owned tokens).
    const loginBody = JSON.parse(fetchMock.mock.calls[0][1].body as string) as { valid_until_ms?: number };
    expect(loginBody.valid_until_ms).toBeGreaterThan(Date.now());
    expect(loginBody.valid_until_ms).toBeLessThanOrEqual(Date.now() + ONE_CALL_TOKEN_TTL_MS);
  });

  it("Test 3: non-2xx 403 → { ok: false, status: 403, error: 'admin_api_non_2xx' }", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN" });
    const result = await inviteToRoom("!room:s", "@bob:s");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 4: timeout (AbortError) → { ok: false, status: 504, error: 'admin_api_timeout' }; clearTimeout called in error path", async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    stubFetchAbort();
    const result = await inviteToRoom("!room:s", "@bob:s");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
    expect(clearTimeoutSpy).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("Test 5: loginAsUser failure short-circuits — { ok: false, status: 401, error: 'ERR_LOGIN_FAILED' } returned without calling fetch for invite", async () => {
    const fetchMock = vi.fn();
    // loginAsUser call returns non-2xx → will be mapped to AdminErr by loginAsUser
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(401, { error: "bad creds" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await inviteToRoom("!room:s", "@bob:s", "@alex:s");
    expect(result.ok).toBe(false);
    // Only the loginAsUser fetch should fire — no invite fetch
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (!result.ok) {
      expect(result.status).toBe(401);
    }
  });

  it("Test 6: getMatrixAdminCreds returns null → { ok: false, status: 500, error: 'matrix_admin_creds_missing' }", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValue(null);
    const result = await inviteToRoom("!room:s", "@bob:s");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toBe("matrix_admin_creds_missing");
    }
  });

  it("Test 7: encodeURIComponent applied to roomId with special chars (+, /)", async () => {
    stubFetchOk(200, {});
    await inviteToRoom("!room+with/special:s", "@bob:s");
    const fetchCalls = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
    const [url] = fetchCalls[0] as [string, RequestInit];
    // The raw '+' and '/' must NOT appear in the path segment
    expect(url).not.toContain("!room+with/special");
    // The encoded forms must appear
    expect(url).toContain("%2B");
    expect(url).toContain("%2F");
  });
});

// ---------------------------------------------------------------------------
// createRoomAsUser — POST /_matrix/client/v3/createRoom (user-scoped)
// ---------------------------------------------------------------------------

describe("createRoomAsUser", () => {
  it("Test 1: happy path — loginAsUser → userTok; fetch 200 with room_id; returns { ok: true, roomId, roomAlias: undefined }; URL is /createRoom; auth header is Bearer userTok", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { access_token: "userTok" }),
    );
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { room_id: "!room:s" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRoomAsUser("@alex:s", {
      name: "Chat",
      preset: "private_chat",
      visibility: "private",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.roomId).toBe("!room:s");
      expect(result.roomAlias).toBeUndefined();
    }

    const createInit = fetchMock.mock.calls[1][1] as RequestInit;
    expect((createInit.headers as Record<string, string>)["Authorization"]).toBe("Bearer userTok");

    const createUrl = fetchMock.mock.calls[1][0] as string;
    expect(createUrl).toContain("/_matrix/client/v3/createRoom");

    const body = JSON.parse(createInit.body as string) as Record<string, unknown>;
    expect(body.name).toBe("Chat");
    expect(body.preset).toBe("private_chat");
    expect(body.visibility).toBe("private");
    const loginBody = JSON.parse(fetchMock.mock.calls[0][1].body as string) as { valid_until_ms?: number };
    expect(loginBody.valid_until_ms).toBeGreaterThan(Date.now());
    expect(loginBody.valid_until_ms).toBeLessThanOrEqual(Date.now() + ONE_CALL_TOKEN_TTL_MS);
  });

  it("Test 2: loginAsUser failure → AdminErr returned without calling fetch for createRoom", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(401, { error: "bad creds" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRoomAsUser("@alex:s", { name: "Chat" });
    expect(result.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (!result.ok) {
      expect(result.status).toBe(401);
    }
  });

  it("relay isolation: invites go in the create call, and a refusal for reach comes back as 'unreachable'", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () => mockFetchResponse(200, { access_token: "userTok" }));
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(403, { errcode: "M_FORBIDDEN", takoyaki_reason: "unreachable" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRoomAsUser("@alex:s", { name: "Chat", invite: ["@bo:s", "@ag:s"] });
    expect(result).toEqual({ ok: false, status: 403, error: "unreachable" });
    const body = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string) as { invite?: string[] };
    expect(body.invite).toEqual(["@bo:s", "@ag:s"]);
  });

  it("Test 3: non-2xx 400 → { ok: false, status: 400, error: 'admin_api_non_2xx' }", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { access_token: "userTok" }),
    );
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(400, { errcode: "M_BAD_JSON" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRoomAsUser("@alex:s", { name: "Chat" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("Test 4: timeout (AbortError) → { ok: false, status: 504, error: 'admin_api_timeout' }; clearTimeout called", async () => {
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");

    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { access_token: "userTok" }),
    );
    fetchMock.mockImplementationOnce(async () => {
      throw new DOMException("The user aborted a request.", "AbortError");
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRoomAsUser("@alex:s", { name: "Chat" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
    expect(clearTimeoutSpy).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("Test 5: response body missing room_id → { ok: false, status: 502, error: ERR_PROXY }", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { access_token: "userTok" }),
    );
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, {}),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRoomAsUser("@alex:s", { name: "Chat" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
  });

  it("Test 6: optional roomAliasName forwarded in body as room_alias_name", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { access_token: "userTok" }),
    );
    fetchMock.mockImplementationOnce(async () =>
      mockFetchResponse(200, { room_id: "!room:s" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await createRoomAsUser("@a:s", { name: "X", roomAliasName: "test-room" });

    const createInit = fetchMock.mock.calls[1][1] as RequestInit;
    const body = JSON.parse(createInit.body as string) as Record<string, unknown>;
    expect(body.room_alias_name).toBe("test-room");
  });
});

// ---------------------------------------------------------------------------
// getRoomPowerLevels + putRoomPowerLevels (Quick 260911-n8a — registry-room
// auto-lockdown). Two new primitives on top of the client-server API's
// m.room.power_levels state event. Consumed by registry-rooms.ts's
// assertRegistryRoomLockdown to detect & repair drift on every boot.
// ---------------------------------------------------------------------------

import {
  getRoomPowerLevels,
  putRoomPowerLevels,
} from "./matrix-admin-client.js";

describe("getRoomPowerLevels (260911-n8a)", () => {
  it("G1: happy path 200 with a valid content JSON → { ok:true, content: {...} }", async () => {
    const content = {
      events_default: 0,
      state_default: 50,
      users_default: 0,
      invite: 0,
      kick: 50,
      ban: 50,
      redact: 50,
      historical: 100,
      users: { "@skynet-admin:host": 100 },
    };
    const fetchMock = vi.fn(async () => mockFetchResponse(200, content));
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.content).toEqual(content);
    }
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_matrix/client/v3/rooms/${encodeURIComponent("!r1:server")}/state/m.room.power_levels`,
    );
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("GET");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
  });

  it("G2: 404 (state event unset) → { ok:false, status:404, error:'admin_api_non_2xx' }; caller can treat as 'assume defaults'", async () => {
    stubFetchOk(404, { errcode: "M_NOT_FOUND" });
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("G3: 403 → { ok:false, status:403, error:'admin_api_non_2xx' }", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN" });
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("G4: network exception → { ok:false, status:502, error:'admin_api_proxy_error' }; access token NEVER appears in a log call payload", async () => {
    stubFetchNetworkError();
    const errorSpy = vi.mocked(databaseLogger.error);
    errorSpy.mockClear();
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(errorSpy).toHaveBeenCalled();
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(JSON.stringify(arg)).not.toContain(HAPPY_CREDS.accessToken);
      }
    }
  });

  it("G5: path-traversal-shaped roomId is encodeURIComponent-passed (URL contains %2F for '/' and %3A for ':'; '!' passes through literal per encodeURIComponent semantics)", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    await getRoomPowerLevels("!weird/room:server");
    const url = fetchMock.mock.calls[0][0] as string;
    // encodeURIComponent DOES NOT encode `!` (it is not a reserved char under
    // RFC 3986 unreserved set exceptions in encodeURIComponent). It DOES
    // encode `/` → %2F and `:` → %3A — those are the real path-traversal
    // vectors we care about.
    expect(url).toContain("%2F");
    expect(url).toContain("%3A");
    expect(url).not.toContain("!weird/room:server");
    // Regression pin: the encoded segment matches encodeURIComponent's output.
    expect(url).toContain(encodeURIComponent("!weird/room:server"));
  });

  it("G6 (L5 post-ship): response body is a JSON array → { ok:false, status:502, error:'admin_api_proxy_error' }; type-lie rejected", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, [1, 2, 3] as unknown as Record<string, unknown>),
    );
    vi.stubGlobal("fetch", fetchMock);
    const warnSpy = vi.mocked(databaseLogger.warn);
    warnSpy.mockClear();
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
    expect(warnSpy).toHaveBeenCalled();
  });

  it("G7 (L5 post-ship): response body is a JSON primitive (number) → { ok:false, status:502, error:'admin_api_proxy_error' }", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, 42 as unknown as Record<string, unknown>),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.error).toBe("admin_api_proxy_error");
    }
  });

  it("G8 (L5 post-ship): response body is JSON null → normalized to { ok:true, content:{} } (caller's assume-defaults branch handles empty content safely)", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, null as unknown as Record<string, unknown>),
    );
    vi.stubGlobal("fetch", fetchMock);
    const result = await getRoomPowerLevels("!r1:server");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.content).toEqual({});
    }
  });
});

describe("putRoomPowerLevels (260911-n8a)", () => {
  it("P1: 200 → { ok:true }; method=PUT; body JSON.parse matches content byte-for-byte", async () => {
    const content = {
      events_default: 100,
      state_default: 100,
      redact: 100,
      invite: 100,
      kick: 100,
      ban: 100,
      historical: 100,
      users: { "@skynet-admin:host": 100 },
    };
    const fetchMock = vi.fn(async () => mockFetchResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await putRoomPowerLevels("!r1:server", content);
    expect(result.ok).toBe(true);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_matrix/client/v3/rooms/${encodeURIComponent("!r1:server")}/state/m.room.power_levels`,
    );
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("PUT");
    const headers = opts.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${HAPPY_CREDS.accessToken}`);
    expect(headers["Content-Type"]).toBe("application/json");
    const parsedBody = JSON.parse(opts.body as string);
    expect(parsedBody).toEqual(content);
  });

  it("P2: 403 (permission denied) → { ok:false, status:403, error:'admin_api_non_2xx' }", async () => {
    stubFetchOk(403, { errcode: "M_FORBIDDEN" });
    const result = await putRoomPowerLevels("!r1:server", {
      events_default: 100,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error).toBe("admin_api_non_2xx");
    }
  });

  it("P3: timeout via AbortController → { ok:false, status:504, error:'admin_api_timeout' }", async () => {
    stubFetchAbort();
    const result = await putRoomPowerLevels("!r1:server", { events_default: 100 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(504);
      expect(result.error).toBe("admin_api_timeout");
    }
  });
});

describe("createRoom initial_state (260911-n8a)", () => {
  it("C1: no initialState arg → request body has NO `initial_state` key (regression guard on registry-rooms fast path)", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { room_id: "!x:s" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createRoom({ name: "no-initial-state" });
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(opts.body as string);
    expect(body).not.toHaveProperty("initial_state");
    // Existing fields still shape-preserving.
    expect(body.name).toBe("no-initial-state");
    expect(body.preset).toBe("private_chat");
    expect(body.visibility).toBe("private");
  });

  it("C2: initialState=[{type:'m.room.power_levels',content:{...}}] → request body has initial_state array present with the passed content", async () => {
    const pl = {
      events_default: 100,
      state_default: 100,
      redact: 100,
      invite: 100,
      kick: 100,
      ban: 100,
      historical: 100,
      users: { "@skynet-admin:host": 100 },
    };
    const initialState = [{ type: "m.room.power_levels", content: pl }];
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { room_id: "!x:s" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await createRoom({
      name: "birth-locked",
      initialState,
    });
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(opts.body as string);
    expect(Array.isArray(body.initial_state)).toBe(true);
    expect(body.initial_state).toEqual(initialState);
  });
});

// ---------------------------------------------------------------------------
// getUserAccountStatus + getRoomMembershipOf (identity-reactivate agent
// service). Read-only checks the service runs before reactivating an
// archived agent's chat account.
// ---------------------------------------------------------------------------

import {
  getUserAccountStatus,
  getRoomMembershipOf,
} from "./matrix-admin-client.js";

describe("getUserAccountStatus", () => {
  it("GETs the v2 users endpoint with the encoded mxid and admin bearer", async () => {
    const fetchMock = vi.fn(async () =>
      mockFetchResponse(200, { deactivated: true, admin: false }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await getUserAccountStatus("@ace:server");
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe(
      `${HAPPY_CREDS.homeserverBase}/_synapse/admin/v2/users/${encodeURIComponent("@ace:server")}`,
    );
    const opts = fetchMock.mock.calls[0][1] as RequestInit;
    expect(opts.method).toBe("GET");
    expect((opts.headers as Record<string, string>)["Authorization"]).toBe(
      `Bearer ${HAPPY_CREDS.accessToken}`,
    );
  });

  it("404 → ok:true, exists:false (not an error)", async () => {
    stubFetchOk(404, { errcode: "M_NOT_FOUND" });
    expect(await getUserAccountStatus("@ghost:server")).toEqual({
      ok: true,
      exists: false,
      deactivated: false,
      admin: false,
    });
  });

  it("deactivated:true, admin:false → exists, deactivated, not admin", async () => {
    stubFetchOk(200, { name: "@ace:server", deactivated: true, admin: false });
    expect(await getUserAccountStatus("@ace:server")).toEqual({
      ok: true,
      exists: true,
      deactivated: true,
      admin: false,
    });
  });

  it("active account (deactivated:false) → deactivated:false", async () => {
    stubFetchOk(200, { deactivated: false, admin: false });
    const r = await getUserAccountStatus("@ace:server");
    expect(r).toMatchObject({ ok: true, exists: true, deactivated: false });
  });

  it("admin:true → admin:true", async () => {
    stubFetchOk(200, { deactivated: true, admin: true });
    expect(await getUserAccountStatus("@root:server")).toMatchObject({ ok: true, admin: true });
  });

  it("admin:1 (older Synapse integer form) → admin:true", async () => {
    stubFetchOk(200, { deactivated: true, admin: 1 });
    expect(await getUserAccountStatus("@root:server")).toMatchObject({ ok: true, admin: true });
  });

  it("admin:0 / missing fields → admin:false, deactivated:false", async () => {
    stubFetchOk(200, { admin: 0 });
    expect(await getUserAccountStatus("@ace:server")).toEqual({
      ok: true,
      exists: true,
      deactivated: false,
      admin: false,
    });
  });

  it("non-2xx (500) → ok:false, status 500, admin_api_non_2xx", async () => {
    stubFetchOk(500, { error: "boom" });
    expect(await getUserAccountStatus("@ace:server")).toEqual({
      ok: false,
      status: 500,
      error: "admin_api_non_2xx",
    });
  });

  it("AbortError (timeout) → ok:false, status 504, admin_api_timeout", async () => {
    stubFetchAbort();
    expect(await getUserAccountStatus("@ace:server")).toEqual({
      ok: false,
      status: 504,
      error: "admin_api_timeout",
    });
  });

  it("network error → ok:false, status 502, admin_api_proxy_error", async () => {
    stubFetchNetworkError();
    expect(await getUserAccountStatus("@ace:server")).toMatchObject({
      ok: false,
      status: 502,
      error: "admin_api_proxy_error",
    });
  });

  it("no admin creds → ok:false, status 500; fetch not called", async () => {
    vi.mocked(getMatrixAdminCreds).mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const r = await getUserAccountStatus("@ace:server");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("getRoomMembershipOf", () => {
  const member = (stateKey: string, membership: unknown) => ({
    type: "m.room.member",
    state_key: stateKey,
    content: { membership },
  });

  it("GETs the v1 room state endpoint with the encoded room id", async () => {
    const fetchMock = vi.fn(async () => mockFetchResponse(200, { state: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await getRoomMembershipOf("!agents:server", "@ace:server");
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${HAPPY_CREDS.homeserverBase}/_synapse/admin/v1/rooms/${encodeURIComponent("!agents:server")}/state`,
    );
    expect((fetchMock.mock.calls[0][1] as RequestInit).method).toBe("GET");
  });

  it("member event found → its membership ('leave' after deactivation)", async () => {
    stubFetchOk(200, {
      state: [
        { type: "m.room.name", state_key: "", content: { name: "agents" } },
        member("@other:server", "join"),
        member("@ace:server", "leave"),
      ],
    });
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: true,
      membership: "leave",
    });
  });

  it("member event found with 'join'", async () => {
    stubFetchOk(200, { state: [member("@ace:server", "join")] });
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: true,
      membership: "join",
    });
  });

  it("no member event for the account → membership:null", async () => {
    stubFetchOk(200, { state: [member("@other:server", "join")] });
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: true,
      membership: null,
    });
  });

  it("non-member event with matching state_key is ignored", async () => {
    stubFetchOk(200, {
      state: [{ type: "m.room.custom", state_key: "@ace:server", content: { membership: "join" } }],
    });
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: true,
      membership: null,
    });
  });

  it("missing/garbage state array → membership:null", async () => {
    stubFetchOk(200, { state: "nope" });
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: true,
      membership: null,
    });
  });

  it("non-2xx (404 unknown room) → ok:false, status 404, admin_api_non_2xx", async () => {
    stubFetchOk(404, { errcode: "M_NOT_FOUND" });
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: false,
      status: 404,
      error: "admin_api_non_2xx",
    });
  });

  it("AbortError (timeout) → ok:false, status 504, admin_api_timeout", async () => {
    stubFetchAbort();
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toEqual({
      ok: false,
      status: 504,
      error: "admin_api_timeout",
    });
  });

  it("network error → ok:false, status 502, admin_api_proxy_error", async () => {
    stubFetchNetworkError();
    expect(await getRoomMembershipOf("!r:server", "@ace:server")).toMatchObject({
      ok: false,
      status: 502,
      error: "admin_api_proxy_error",
    });
  });
});
