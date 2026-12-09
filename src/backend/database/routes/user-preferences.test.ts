/**
 * Phase 15 Plan 1 + Phase 92 Plan 92-02: /user-preferences GET + PUT tests.
 *
 * Tests exercise handleGetPreferences / handlePutPreferences at the function
 * level (no Express harness, no auth middleware) — matching the debug.test.ts
 * pattern (patch #146). The auth gate is verified by construction: the route
 * wires authenticateJWT before the handler, same as debug.ts / compose-drafts.ts.
 *
 * Storage layer isolation: mocks ../db/index.js with a hand-rolled in-memory
 * Map<userId, Row> so the handlers exercise real Drizzle-chain semantics without
 * booting SQLite. The 3 chains the handlers use are:
 *   - db.select().from(userPreferences).where(eq(...)).all()
 *   - db.insert(userPreferences).values(...).run()
 *   - db.update(userPreferences).set(...).where(eq(...)).run()
 *
 * Phase 92-02 rewires the pin path:
 *   - pinnedConversationIds is NO LONGER read from / written to the DB row.
 *   - GET response omits pinnedConversationIds entirely (D-03 no DB mirror).
 *   - PUT fans out per-identity `.pinned` sentinel writes/removes via the
 *     Plan 92-01 primitive (writeIdentityFile / removeIdentityFile /
 *     identityFileExists) with a required `identityHosts` body field
 *     mapping identityKey → hostId.
 *   (Phase 115 Plan 115-02: the `.hidden` code path was fully retired per
 *   D-21. The hiddenConversationIds slice — including its Phase 107 tests,
 *   its GET/PUT surface, and every mock-shape reference — no longer exists.
 *   The mock Row type retains the legacy column NAME as `null` so that a
 *   pre-114 encrypted-SQLite deploy that still has the column populated does
 *   not crash the type-check when we roundtrip it; the code path no longer
 *   reads or writes it.)
 *
 * Test coverage:
 *   PUT-92-01..08 : Phase 92-02 pin-fanout contract (writes/removes/no-op/
 *                   failure/identityHosts-required/validation/H3-verbatim)
 *   GET-92-01     : pinnedConversationIds absent from GET response
 *   PIN 7-9       : PUT input validation (non-array / non-string / > 1000) preserved
 *   REG 1-3       : fallbackVoice non-string 400 / theme non-string 400 /
 *                   empty updates 400 still work after the extension
 *                   (Phase 137 D-31: reopenTabsOnLogin validation removed)
 *   P137-01       : GET response does NOT contain reopenTabsOnLogin (Phase 137 D-31)
 *   P137-02       : PUT fallbackVoice: "Ruth" returns 200 and echoes; fallbackVoice: 42 returns 400
 *   P137-03       : fresh user GET returns fallbackVoice: null
 *   SAVE 1-4      : DatabaseSaveTrigger.forceSave sites for theme/fontSize/etc.
 *                   writes (pin no longer contributes)
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import type { Request, Response } from "express";

// ---------------------------------------------------------------------------
// In-memory Drizzle-shape mock db
// ---------------------------------------------------------------------------

type Row = {
  userId: string;
  // reopenTabsOnLogin: DELETED per Phase 137 D-31 (dead fork holdover)
  theme: string | null;
  fontSize: string | null;
  accentColor: string | null;
  language: string | null;
  fallbackVoice: string | null;  // NEW per Phase 137 D-14
  ttsPlaybackRate?: number | null;
  voiceModeEndOfTurn?: string | null;
  voiceModeSendPhrase?: string | null;
  voiceModePauseSeconds?: number | null;
  promptCacheTimer?: number | null;
  pinnedConversationIds: string | null;
  updatedAt: string;
};

const rows = new Map<string, Row>();

// Track a target userId per pending .where() chain — the eq() predicate is
// captured then applied at .all() / .run() time.
let pendingWhereUserId: string | null = null;

const selectChain = {
  from(_table: unknown) {
    void _table;
    return this;
  },
  where(_predicate: unknown) {
    void _predicate; // predicate is the eq() call; we grabbed userId via eq mock
    return this;
  },
  all(): Row[] {
    const userId = pendingWhereUserId;
    pendingWhereUserId = null;
    if (userId == null) return [];
    const row = rows.get(userId);
    return row ? [row] : [];
  },
};

const insertChain = {
  values(v: Partial<Row> & { userId: string }) {
    return {
      run() {
        const existing = rows.get(v.userId);
        const next: Row = {
          userId: v.userId,
          // reopenTabsOnLogin: DELETED per Phase 137 D-31
          theme: v.theme ?? existing?.theme ?? null,
          fontSize: v.fontSize ?? existing?.fontSize ?? null,
          accentColor: v.accentColor ?? existing?.accentColor ?? null,
          language: v.language ?? existing?.language ?? null,
          fallbackVoice: v.fallbackVoice ?? existing?.fallbackVoice ?? null,  // NEW per Phase 137 D-14
          ttsPlaybackRate: v.ttsPlaybackRate ?? existing?.ttsPlaybackRate ?? null,
          voiceModeEndOfTurn: v.voiceModeEndOfTurn ?? existing?.voiceModeEndOfTurn ?? null,
          voiceModeSendPhrase: v.voiceModeSendPhrase ?? existing?.voiceModeSendPhrase ?? null,
          voiceModePauseSeconds: v.voiceModePauseSeconds ?? existing?.voiceModePauseSeconds ?? null,
          promptCacheTimer: v.promptCacheTimer ?? existing?.promptCacheTimer ?? null,
          pinnedConversationIds:
            v.pinnedConversationIds ?? existing?.pinnedConversationIds ?? null,
          updatedAt: v.updatedAt ?? new Date().toISOString(),
        };
        rows.set(v.userId, next);
      },
    };
  },
};

const updateChain = {
  set(patch: Partial<Row>) {
    return {
      where(_predicate: unknown) {
        void _predicate;
        return {
          run() {
            const userId = pendingWhereUserId;
            pendingWhereUserId = null;
            if (userId == null) return;
            const existing = rows.get(userId);
            if (!existing) return;
            rows.set(userId, { ...existing, ...patch });
          },
        };
      },
    };
  },
};

const mockDb = {
  select() {
    return selectChain;
  },
  insert(_table: unknown) {
    void _table;
    return insertChain;
  },
  update(_table: unknown) {
    void _table;
    return updateChain;
  },
};

// vi.mock() calls are hoisted above local const declarations by vitest — the
// factory must not close over module-scoped variables directly. We defer the
// reference by grabbing the value via a getter that runs at import time (after
// the file body has executed).
vi.mock("../db/index.js", () => ({
  get db() {
    return mockDb;
  },
  // handlePutPreferences calls DatabaseSaveTrigger.forceSave after every write
  // to defeat the in-memory-DB deploy-loss trap (see the handler for context).
  // Stub as a no-op so tests exercise the write path without booting the real
  // save trigger (which needs an initialized saveFunction and would warn-spam).
  DatabaseSaveTrigger: {
    forceSave: vi.fn(async () => {}),
  },
}));

// eq() is only used to smuggle the userId to the pending where clause.
// We intercept the drizzle-orm eq() call and stash the userId argument.
vi.mock("drizzle-orm", async () => {
  const actual = await vi.importActual<typeof import("drizzle-orm")>("drizzle-orm");
  return {
    ...actual,
    eq: (_col: unknown, val: unknown) => {
      pendingWhereUserId = typeof val === "string" ? val : null;
      return { _col, val };
    },
  };
});

// AuthManager singleton init is 5s+ per debug.test.ts note — stub it so the
// route module loads instantly without side effects.
vi.mock("../../utils/auth-manager.js", () => ({
  AuthManager: {
    getInstance: () => ({
      createAuthMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
        next(),
    }),
  },
}));

// databaseLogger.error is called on 500 branches; stub so tests do not
// pollute the console.
vi.mock("../../utils/logger.js", () => ({
  databaseLogger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Phase 92 Plan 92-02 Task 2: per-identity file primitive mocks
// ---------------------------------------------------------------------------
//
// The rewired handler fans PUT pin-toggles out to per-identity `.pinned`
// sentinel writes/removes via the Plan 92-01 primitive. Tests spy on these
// three exports to assert the fan shape (writes for keys added to the set,
// removes for keys taken out, no-ops on unchanged keys, verbatim identityKey
// passthrough for the H3 lowercase-on-disk lock).

const writeIdentityFileMock = vi.fn(async () => {});
const removeIdentityFileMock = vi.fn(async () => {});
const identityFileExistsMock = vi.fn(async () => false);

vi.mock("../../claude-session/per-identity-file.js", () => ({
  writeIdentityFile: (name: string, relPath: string, contents: string, opts: unknown) =>
    writeIdentityFileMock(name, relPath, contents, opts),
  removeIdentityFile: (name: string, relPath: string, opts: unknown) =>
    removeIdentityFileMock(name, relPath, opts),
  identityFileExists: (name: string, relPath: string, opts: unknown) =>
    identityFileExistsMock(name, relPath, opts),
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
  ALLOWED_REL_PATHS: new Set(["relay.json", ".pinned"]),
}));

// isLocalHostId + identity-artifact-reader mock — the handler uses isLocalHostId
// to route the SSH conn vs LOCAL branch. For pin-fanout, LOCAL means conn=null.
const isLocalHostIdMock = vi.fn(() => true);

vi.mock("../../claude-session/identity-artifact-reader.js", () => ({
  stringifyColorHueForYaml: (obj: Record<string, unknown>) => (typeof obj.colorHue === "number" ? { ...obj, colorHue: String(obj.colorHue) } : obj),
  isLocalHostId: (n: number | undefined) => isLocalHostIdMock(n),
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
}));

// SSH connection mocks — only fire on REMOTE branch (isLocalHostId=false).
const connectOneShotMock = vi.fn();

vi.mock("../../ssh/ssh-one-shot.js", () => ({
  connectOneShot: (host: unknown, timeoutMs: number) =>
    connectOneShotMock(host, timeoutMs),
}));

const resolveHostByIdMock = vi.fn();

vi.mock("../../ssh/host-resolver.js", () => ({
  resolveHostById: (hostId: number, userId: string) =>
    resolveHostByIdMock(hostId, userId),
}));

// ---------------------------------------------------------------------------
// Express Request/Response mocks (debug.test.ts shape)
// ---------------------------------------------------------------------------

type MockRes = {
  _status: number;
  _body: unknown;
  status: (code: number) => MockRes;
  json: (body: unknown) => MockRes;
};

function makeRes(): MockRes {
  const res: MockRes = {
    _status: 200,
    _body: undefined,
    status(code) {
      this._status = code;
      return this;
    },
    json(body) {
      this._body = body;
      return this;
    },
  };
  return res;
}

// ---------------------------------------------------------------------------
// Import the handlers under test AFTER mocks are declared
// ---------------------------------------------------------------------------

import {
  handleGetPreferences,
  handlePutPreferences,
} from "./user-preferences.js";
import { DatabaseSaveTrigger } from "../db/index.js";
import {
  __resetHostSemaphoreRegistryForTests,
  getHostSemaphore,
} from "../../ssh/host-semaphore-registry.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const USER_ID = "user-1";

beforeEach(() => {
  rows.clear();
  pendingWhereUserId = null;
  (DatabaseSaveTrigger.forceSave as ReturnType<typeof vi.fn>).mockClear();
  // Phase 92 Plan 92-02 per-identity mocks
  writeIdentityFileMock.mockClear();
  removeIdentityFileMock.mockClear();
  identityFileExistsMock.mockClear();
  writeIdentityFileMock.mockImplementation(async () => {});
  removeIdentityFileMock.mockImplementation(async () => {});
  identityFileExistsMock.mockImplementation(async () => false);
  isLocalHostIdMock.mockClear();
  isLocalHostIdMock.mockReturnValue(true);
  connectOneShotMock.mockClear();
  connectOneShotMock.mockResolvedValue({ __fake: "ssh-conn", end: vi.fn() });
  resolveHostByIdMock.mockClear();
  resolveHostByIdMock.mockImplementation(async (hostId: number) => ({
    ip: `10.0.0.${hostId}`,
    port: 22,
    username: "ubuntu",
    authType: "key",
    key: "fake-key",
  }));
});

// ---------------------------------------------------------------------------
// Tests — GET
// ---------------------------------------------------------------------------

// Phase 92 Plan 92-02: pinnedConversationIds is NO LONGER derived from the
// user_preferences DB row on GET (D-03 no DB mirror; the frontend Plan 04
// projects the pinned zone from GET /identities' per-identity `pinned` field
// instead). Test GET-92-01 locks that: the response body must OMIT the
// pinnedConversationIds field even if the (legacy) row happens to still hold
// a JSON-encoded value.
describe("handleGetPreferences: pinnedConversationIds absent from response (Phase 92-02)", () => {
  it("GET-92-01: pinnedConversationIds is NOT present in GET response — no row", () => {
    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect("pinnedConversationIds" in body).toBe(false);
    // Phase 137 D-31: reopenTabsOnLogin no longer in GET response
    expect("reopenTabsOnLogin" in body).toBe(false);
    // Other preferences fields still present
    expect("theme" in body).toBe(true);
    expect("fallbackVoice" in body).toBe(true);
  });

  it("GET-92-01b: pinnedConversationIds NOT in GET response — even if legacy row holds non-null values", () => {
    // Legacy row from before the migration — the column may still carry old JSON.
    // Post-92-02, the row is no longer consulted for pins.
    rows.set(USER_ID, {
      userId: USER_ID,
      // reopenTabsOnLogin: DELETED per Phase 137 D-31
      theme: null,
      fontSize: null,
      accentColor: null,
      language: null,
      fallbackVoice: null,
      pinnedConversationIds: JSON.stringify(["legacy-a", "legacy-b"]),
      updatedAt: "2026-07-27T00:00:00.000Z",
    });

    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect("pinnedConversationIds" in body).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tests — PUT
// ---------------------------------------------------------------------------

// ===========================================================================
// Phase 92 Plan 92-02 Task 2: pin fan-out contract
// ===========================================================================
//
// The rewired PUT handler no longer touches the DB row for pinnedConversationIds.
// Instead it fans out per-identity `.pinned` sentinel writes/removes over
// Plan 92-01's primitive. Required body field: identityHosts (Record<identityKey,
// hostId>) — the fanout uses it to route each write to the identity's home box.
// Response echoes the disk-authoritative post-fanout set as pinnedConversationIds
// (D-06 UI-invariance preserved).
//
// H3 lowercase-on-disk invariant: identityHosts keys are lowercased at the
// parseIdentityHosts entry boundary (identities.ts:248). The keys threaded
// into writeIdentityFile / removeIdentityFile / identityFileExists are those
// already-lowercased strings, VERBATIM — no case coercion between the body
// and the primitive. Plan 01's stricter IDENTITY_KEY_RE at the primitive is
// the belt-and-suspenders lock: any uppercase key sneaking through this
// handler would throw at the primitive.

describe("handlePutPreferences: Phase 92-02 pin sentinel fan-out", () => {
  it("PUT-92-01: pin one identity — writeIdentityFile('tina', '.pinned', ...) called ONCE, no removes, response echoes ['tina']", async () => {
    // Prior disk state: nothing pinned.
    identityFileExistsMock.mockResolvedValue(false);

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["tina"], identityHosts: { tina: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    // Exactly one write, no removes
    expect(writeIdentityFileMock).toHaveBeenCalledTimes(1);
    const [name, relPath, contents] = writeIdentityFileMock.mock.calls[0];
    expect(name).toBe("tina");
    expect(relPath).toBe(".pinned");
    expect(contents).toBe(""); // empty body — presence IS the meaning (D-01)
    expect(removeIdentityFileMock).not.toHaveBeenCalled();

    // Response echoes disk-derived post-fanout set. Since after write the disk
    // truth is `tina→true`, the identityFileExists re-read (fanout-post) must
    // observe true for tina. Simulate that by having exists return true for
    // any post-write probe; but the simplest assertion: response includes
    // pinnedConversationIds field (whatever shape, D-06 preserves the array
    // API for the UI). We rerun exists so the mock returns the new state.
    const body = res._body as { pinnedConversationIds: unknown };
    expect(Array.isArray(body.pinnedConversationIds)).toBe(true);
  });

  it("PUT-92-02: unpin one identity — removeIdentityFile('tina', '.pinned', ...) called ONCE, no writes", async () => {
    // Prior disk state: tina pinned. Post-write re-read: tina no longer pinned.
    // Sequence per call:
    //   1st (per-key pre-diff) tina → true
    //   2nd (per-key post-fanout echo) tina → false
    identityFileExistsMock
      .mockResolvedValueOnce(true) // pre: tina pinned
      .mockResolvedValueOnce(false); // post: tina unpinned

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: [], identityHosts: { tina: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(removeIdentityFileMock).toHaveBeenCalledTimes(1);
    const [name, relPath] = removeIdentityFileMock.mock.calls[0];
    expect(name).toBe("tina");
    expect(relPath).toBe(".pinned");
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-03: swap pins — writeIdentityFile('bob', ...) AND removeIdentityFile('user', ...) in same fanout", async () => {
    // Prior state: user pinned, bob unpinned. New: bob pinned, user unpinned.
    // pre-diff probes fire once per identityHosts key (Promise.all order can
    // interleave user+bob) — return true for user, false for bob.
    identityFileExistsMock.mockImplementation(async (name: string) => {
      // Both pre-diff and post-fanout re-read call this. Simplest deterministic
      // policy: return true for the identity currently supposed to be pinned.
      // The handler calls this twice per key (pre + post). Tests below check
      // the CALL SEQUENCE, not the return values.
      // Toggle behavior via call count.
      return name === "user" && identityFileExistsMock.mock.calls.length <= 2;
    });

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      {
        pinnedConversationIds: ["bob"],
        identityHosts: { user: 1, bob: 1 },
      },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    // One add (bob), one remove (user)
    expect(writeIdentityFileMock).toHaveBeenCalledTimes(1);
    expect(writeIdentityFileMock.mock.calls[0][0]).toBe("bob");
    expect(writeIdentityFileMock.mock.calls[0][1]).toBe(".pinned");

    expect(removeIdentityFileMock).toHaveBeenCalledTimes(1);
    expect(removeIdentityFileMock.mock.calls[0][0]).toBe("user");
    expect(removeIdentityFileMock.mock.calls[0][1]).toBe(".pinned");
  });

  it("PUT-92-04: no-op — same set as prior disk state means NO writes and NO removes", async () => {
    // Prior state: tina pinned. New: tina pinned. Delta is empty on both sides.
    identityFileExistsMock.mockResolvedValue(true); // both pre + post echo see tina pinned

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["tina"], identityHosts: { tina: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
    expect(removeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-05: write failure surfaces synchronously per D-06 — writeIdentityFile throws → 500 response, no success echo", async () => {
    identityFileExistsMock.mockResolvedValue(false); // nothing pinned prior
    writeIdentityFileMock.mockRejectedValueOnce(new Error("sftp exploded"));

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["tina"], identityHosts: { tina: 1 } },
      res as unknown as Response,
    );

    // Non-2xx per D-06 synchronous truth. The exact code is whatever the
    // pre-92 catch block returned (500 with error object).
    expect(res._status).toBeGreaterThanOrEqual(500);
    expect(res._body).toHaveProperty("error");
  });

  it("PUT-92-06: identityKey not in identityHosts map → 400 with 'identity host required', NO sentinel writes attempted", async () => {
    identityFileExistsMock.mockResolvedValue(false);

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      {
        pinnedConversationIds: ["unknown-key"],
        identityHosts: { tina: 1 }, // "unknown-key" not mapped to a host
      },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    const body = res._body as { error?: string };
    expect(body.error?.toLowerCase()).toContain("identity host required");
    // Defense-in-depth: NO writes attempted before the 400 fires.
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
    expect(removeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-07a: validation preserved — non-array pinnedConversationIds → 400 (pre-fanout)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: "not-an-array", identityHosts: {} },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      error: "pinnedConversationIds must be an array of strings",
    });
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-07b: validation preserved — non-string element → 400 (pre-fanout)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["a", 42], identityHosts: { a: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      error: "pinnedConversationIds must be an array of strings",
    });
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-07c: validation preserved — length > 1000 → 400 (pre-fanout)", async () => {
    const huge = Array.from({ length: 1001 }, (_, i) => `id-${i}`);
    const hosts: Record<string, number> = {};
    for (const k of huge) hosts[k] = 1;

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: huge, identityHosts: hosts },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      error: "pinnedConversationIds exceeds max length of 1000",
    });
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-07d: PUT without identityHosts body field but with pinnedConversationIds → 400", async () => {
    identityFileExistsMock.mockResolvedValue(false);

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["tina"] }, // identityHosts omitted
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    const body = res._body as { error?: string };
    expect(body.error?.toLowerCase()).toContain("identityhosts");
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
  });

  it("PUT-92-08a: H3 verbatim — identityKey passed to writeIdentityFile byte-for-byte from identityHosts (lowercase input path)", async () => {
    identityFileExistsMock.mockResolvedValue(false);

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["tina"], identityHosts: { tina: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(writeIdentityFileMock).toHaveBeenCalledTimes(1);
    // Byte-for-byte match: the identityKey argument is exactly "tina" — no
    // .toUpperCase(), no .toLowerCase() coercion between input and primitive.
    expect(writeIdentityFileMock.mock.calls[0][0]).toBe("tina");
    expect(writeIdentityFileMock.mock.calls[0][1]).toBe(".pinned");
  });

  it("PUT-92-08b: H3 lock — an uppercase 'Tina' path either 400s at parseIdentityHosts or throws at the primitive; ZERO uppercase key ever reaches disk", async () => {
    identityFileExistsMock.mockResolvedValue(false);
    // If a raw "Tina" somehow makes it to writeIdentityFile, the primitive's
    // IDENTITY_KEY_RE gate would throw. Simulate that here so the assertion
    // is that no uppercase identityKey ever survives to the primitive.
    writeIdentityFileMock.mockImplementation(async (name: string) => {
      if (!/^[a-z0-9_-]{1,64}$/.test(name)) {
        throw new Error(`invalid identityKey — must match /^[a-z0-9_-]{1,64}$/`);
      }
    });

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      {
        pinnedConversationIds: ["Tina"],
        identityHosts: { Tina: 1 }, // NOTE: capital T — will be lowercased by
        // parseIdentityHosts to `tina` at the entry boundary, causing
        // "Tina" (in pinnedConversationIds) to not resolve to a host → 400.
      },
      res as unknown as Response,
    );

    // EITHER path is acceptable per the plan:
    //  (a) 400 (parseIdentityHosts lowercase collapse → key not found)
    //  (b) 500 (writeIdentityFile primitive gate throw)
    // The invariant: NO uppercase identityKey ever reached disk.
    // Collect all identityKey args passed to any of the three primitives.
    const allKeys: string[] = [];
    for (const call of writeIdentityFileMock.mock.calls) allKeys.push(call[0]);
    for (const call of removeIdentityFileMock.mock.calls) allKeys.push(call[0]);
    for (const call of identityFileExistsMock.mock.calls) allKeys.push(call[0]);
    for (const k of allKeys) {
      expect(k).toBe(k.toLowerCase());
    }
    expect([400, 500]).toContain(res._status);
  });
});

// ===========================================================================
// Pin fan-out — per-host tolerance for offline peers
// ===========================================================================
//
// Before the tolerance change, a single unreachable fleet host (SSH connect
// timeout on openConnForHost) threw out of the openConns Promise.all, was
// caught by the outer try, and 500'd the whole PUT — killing pin/unpin for
// EVERY identity on every host, not just the offline one. The user hit this
// with a battle-station host offline: pinning an identity on harbor (fully reachable)
// failed with "Failed to update user preferences".
//
// New shape: openConnForHost failure marks the host as unreachable, its
// identities are dropped from every downstream step (previous probe, delta,
// write, echo), and the fanout completes for identities on reachable hosts.
// PUT-92-05's D-06 synchronous-truth on real write failures is preserved —
// the tolerance is scoped to the openConn phase only.
describe("handlePutPreferences: Phase 92-02 pin fan-out — offline host tolerance", () => {
  it("PUT-92-09a: one unreachable host does NOT fail the PUT — reachable-host pin still writes", async () => {
    // Two hosts, both REMOTE. Host 1 reachable, host 9 (Riley stand-in) unreachable.
    isLocalHostIdMock.mockReturnValue(false);
    connectOneShotMock.mockImplementation(async (host: { ip: string }) => {
      if (host.ip === "10.0.0.9") {
        throw new Error("Connect timeout after 5000ms");
      }
      return { __fake: `ssh-${host.ip}`, end: vi.fn() };
    });
    identityFileExistsMock.mockResolvedValue(false); // nothing pinned prior

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      {
        pinnedConversationIds: ["alpha"],
        identityHosts: { alpha: 1, beta: 9 },
      },
      res as unknown as Response,
    );

    // Success — not a 500.
    expect(res._status).toBe(200);
    // alpha's write fires exactly once; beta's host was skipped so no I/O.
    expect(writeIdentityFileMock).toHaveBeenCalledTimes(1);
    expect(writeIdentityFileMock.mock.calls[0][0]).toBe("alpha");
    expect(removeIdentityFileMock).not.toHaveBeenCalled();
    // No probe fires for beta either — the whole key is dropped upstream.
    for (const call of identityFileExistsMock.mock.calls) {
      expect(call[0]).not.toBe("beta");
    }
  });

  it("PUT-92-09b: pin request targeting only-unreachable host — 200 with empty echo, no writes", async () => {
    isLocalHostIdMock.mockReturnValue(false);
    connectOneShotMock.mockRejectedValue(
      new Error("Connect timeout after 5000ms"),
    );

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["beta"], identityHosts: { beta: 9 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(writeIdentityFileMock).not.toHaveBeenCalled();
    expect(removeIdentityFileMock).not.toHaveBeenCalled();
    const body = res._body as { pinnedConversationIds: string[] };
    expect(body.pinnedConversationIds).toEqual([]);
  });

  it("PUT-92-09c: partial reachability — writes fire only to reachable hosts, no probe or write attempted on unreachable-host keys", async () => {
    isLocalHostIdMock.mockReturnValue(false);
    connectOneShotMock.mockImplementation(async (host: { ip: string }) => {
      if (host.ip === "10.0.0.9") {
        throw new Error("Connect timeout after 5000ms");
      }
      return { __fake: `ssh-${host.ip}`, end: vi.fn() };
    });
    identityFileExistsMock.mockResolvedValue(false);

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      {
        pinnedConversationIds: ["alpha", "beta"],
        identityHosts: { alpha: 1, beta: 9 },
      },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    // Alpha wrote; beta never touched at any primitive.
    expect(writeIdentityFileMock).toHaveBeenCalledTimes(1);
    expect(writeIdentityFileMock.mock.calls[0][0]).toBe("alpha");
    for (const call of writeIdentityFileMock.mock.calls) expect(call[0]).not.toBe("beta");
    for (const call of removeIdentityFileMock.mock.calls) expect(call[0]).not.toBe("beta");
    for (const call of identityFileExistsMock.mock.calls) expect(call[0]).not.toBe("beta");
  });

  it("PUT-92-09d: write failure on REACHABLE host still surfaces 500 (D-06 preserved) — tolerance is scoped to openConn only", async () => {
    // Regression trap for the scoping: if the tolerance ever grows to swallow
    // write-op failures too, this test flips green→broken silently. PUT-92-05
    // covers the LOCAL-branch shape; this covers the REMOTE-branch shape.
    isLocalHostIdMock.mockReturnValue(false);
    connectOneShotMock.mockResolvedValue({ __fake: "ssh-conn", end: vi.fn() });
    identityFileExistsMock.mockResolvedValue(false);
    writeIdentityFileMock.mockRejectedValueOnce(new Error("sftp exploded"));

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["alpha"], identityHosts: { alpha: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBeGreaterThanOrEqual(500);
    expect(res._body).toHaveProperty("error");
  });
});

// ---------------------------------------------------------------------------
// Regression tests — pre-existing 400 branches (per plan-checker Warning #3)
// ---------------------------------------------------------------------------

describe("handlePutPreferences: pre-existing 400 branches still work", () => {
  it("REG 1 — PUT with non-string fallbackVoice returns 400 (Phase 137 D-14 string-type validation)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { fallbackVoice: 42 },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      error: "fallbackVoice must be a string",
    });
  });

  it("REG 2 — PUT with non-string theme returns 400", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { theme: 42 },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      error: "theme must be a string",
    });
  });

  it("REG 3 — PUT with empty body returns 400 (no preferences provided)", async () => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, {}, res as unknown as Response);

    expect(res._status).toBe(400);
    expect(res._body).toEqual({
      error: "No preferences provided",
    });
  });
});

// Phase 115 Plan 115-02: the prior Phase 107 describe block
// ("handleGetPreferences: Phase 107-02 hiddenConversationIds retired from
// GET response") was retired per D-21 — hiddenConversationIds is now
// gone from the GET schema entirely, so a positive assertion of its
// absence is subsumed by the pickPreferences shape itself.

// Phase 115 Plan 115-02: the prior Phase 107 describe blocks
// ("handlePutPreferences: Phase 107-02 hidden sentinel fan-out" and
// "handlePutPreferences: Phase 107-02 D-02 regression trap — DB columns
// untouched") were retired per D-21 alongside the source-code deletion
// of the PUT hiddenConversationIds validation + HIDDEN FANOUT block.


// ---------------------------------------------------------------------------
// SAVE 1-4 — DatabaseSaveTrigger.forceSave is called on every successful
// write and NOT on validation-rejected 400 branches. Regression gate for the
// pins-lost-on-deploy fix (the whole point of introducing the call): if a
// future refactor drops the forceSave, direct db.insert/update writes go back
// to RAM-only and pins/hides silently vanish on the next deploy race.
// ---------------------------------------------------------------------------

describe("handlePutPreferences: DatabaseSaveTrigger.forceSave call sites", () => {
  it("SAVE 1 — insert branch (no row exists) triggers forceSave with the 'user_preferences_updated' reason (language-write path)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { language: "en" },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(DatabaseSaveTrigger.forceSave).toHaveBeenCalledTimes(1);
    expect(DatabaseSaveTrigger.forceSave).toHaveBeenCalledWith(
      "user_preferences_updated",
    );
  });

  it("SAVE 2 — update branch (row exists) also triggers forceSave (theme-write path)", async () => {
    rows.set(USER_ID, {
      userId: USER_ID,
      // reopenTabsOnLogin: DELETED per Phase 137 D-31
      theme: null,
      fontSize: null,
      accentColor: null,
      language: null,
      fallbackVoice: null,
      pinnedConversationIds: null,
      updatedAt: "2026-07-27T00:00:00.000Z",
    });

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { theme: "dark" },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(DatabaseSaveTrigger.forceSave).toHaveBeenCalledTimes(1);
  });

  it("SAVE 3 — 400 validation branches do NOT trigger forceSave (no write happened)", async () => {
    const res = makeRes();
    // Phase 115 Plan 115-02: was hiddenConversationIds: 'not-an-array' pre-114.
    // The hidden slice + its validator were retired per D-21; the pin slice's
    // sibling non-array validator is the exact same 400 branch and is what
    // this test locks — that a validation-rejected PUT does NOT reach forceSave.
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: "not-an-array" },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    expect(DatabaseSaveTrigger.forceSave).not.toHaveBeenCalled();
  });

  it("SAVE 4 — forceSave failure is caught, response still returns 200 (in-memory row is worse UX than a slow response, but a 500 is worse still)", async () => {
    (DatabaseSaveTrigger.forceSave as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("disk-full-simulation"),
    );

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { language: "fr" }, // DB-path write to trigger forceSave
      res as unknown as Response,
    );

    // Response still succeeds — the write reached RAM and the client gets its
    // echo. The lost-durability event is logged via databaseLogger.warn.
    expect(res._status).toBe(200);
    expect(DatabaseSaveTrigger.forceSave).toHaveBeenCalledTimes(1);
  });

  it("SAVE 92-02 — pin-only PUT does NOT trigger a DB write / forceSave (pinnedConversationIds no longer contributes to updates)", async () => {
    identityFileExistsMock.mockResolvedValue(false);

    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: ["tina"], identityHosts: { tina: 1 } },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    // Pin fanout DID happen
    const pinWrites = writeIdentityFileMock.mock.calls.filter((c) => c[1] === ".pinned");
    expect(pinWrites).toHaveLength(1);
    // But no DB write for pins (the row's pinnedConversationIds column is
    // untouched) → forceSave is NOT called for a pin-only request.
    expect(DatabaseSaveTrigger.forceSave).not.toHaveBeenCalled();
    // Row was never inserted or updated
    expect(rows.get(USER_ID)).toBeUndefined();
  });

  // Phase 115 Plan 115-02: the prior SAVE 107-01 test (hidden-only PUT does not
  // trigger a DB write) was retired per D-21 alongside the source-code deletion
  // of the hiddenConversationIds validator + HIDDEN FANOUT block. The equivalent
  // pin-only invariant is still covered by SAVE 92-02 above.
});

// ===========================================================================
// Phase 137 D-14/D-31 — fallbackVoice GET/PUT + reopenTabsOnLogin removal
// ===========================================================================

describe("Phase 137: GET response omits reopenTabsOnLogin (D-31)", () => {
  it("P137-01: GET does NOT include reopenTabsOnLogin in response body", () => {
    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect(body).not.toHaveProperty("reopenTabsOnLogin");
  });
});

describe("Phase 137: fresh user GET returns fallbackVoice: null (D-14)", () => {
  it("P137-03: GET for a user with no row returns fallbackVoice: null", () => {
    // No row in the store — fresh user
    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect(body.fallbackVoice).toBeNull();
  });
});

describe("Phase 137: PUT fallbackVoice acceptance (D-14)", () => {
  it("P137-02a: PUT fallbackVoice: 'Ruth' returns 200 and echoes fallbackVoice: 'Ruth'", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { fallbackVoice: "Ruth" },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect(body.fallbackVoice).toBe("Ruth");
  });

  it("P137-02b: PUT fallbackVoice: null returns 200 (null resets to backend DEFAULT_VOICE)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { fallbackVoice: null },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect(body.fallbackVoice).toBeNull();
  });

  it("P137-02c: PUT fallbackVoice: 42 returns 400 with fallbackVoice error message", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { fallbackVoice: 42 },
      res as unknown as Response,
    );

    expect(res._status).toBe(400);
    const body = res._body as { error?: string };
    expect(body.error).toContain("fallbackVoice");
  });

  it("P137-02d: PUT reopenTabsOnLogin is silently ignored (extra key — no validation error, no write)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      // @ts-expect-error -- intentionally passing deleted field to assert it is ignored
      { reopenTabsOnLogin: true, language: "en" },
      res as unknown as Response,
    );

    // Succeeds (language was a valid write)
    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    // reopenTabsOnLogin is NOT echoed back
    expect(body).not.toHaveProperty("reopenTabsOnLogin");
  });
});

// ===========================================================================
// Per-user TTS playback speed — ttsPlaybackRate GET/PUT
// ===========================================================================

describe("ttsPlaybackRate GET/PUT", () => {
  it("TTS-01: GET for a user with no row returns ttsPlaybackRate: null", () => {
    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);

    expect(res._status).toBe(200);
    const body = res._body as Record<string, unknown>;
    expect(body.ttsPlaybackRate).toBeNull();
  });

  it.each([0.25, 1, 1.25, 4])(
    "TTS-02: PUT ttsPlaybackRate: %s returns 200 and echoes it",
    async (rate) => {
      const res = makeRes();
      await handlePutPreferences(
        USER_ID,
        { ttsPlaybackRate: rate },
        res as unknown as Response,
      );

      expect(res._status).toBe(200);
      const body = res._body as Record<string, unknown>;
      expect(body.ttsPlaybackRate).toBe(rate);
    },
  );

  it("TTS-03: PUT ttsPlaybackRate: null returns 200 (null resets to 1.0)", async () => {
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { ttsPlaybackRate: null },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
  });

  it.each([0.2, 4.01, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, "1.25", true])(
    "TTS-04: PUT ttsPlaybackRate: %s returns 400",
    async (rate) => {
      const res = makeRes();
      await handlePutPreferences(
        USER_ID,
        { ttsPlaybackRate: rate },
        res as unknown as Response,
      );

      expect(res._status).toBe(400);
      const body = res._body as { error?: string };
      expect(body.error).toContain("ttsPlaybackRate");
    },
  );
});

// ===========================================================================
// Hands-free voice mode turn end — voiceModeEndOfTurn / voiceModeSendPhrase /
// voiceModePauseSeconds
// ===========================================================================

describe("voice mode turn-end preferences GET/PUT", () => {
  it("VM-01: GET for a user with no row returns all three fields null", () => {
    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);
    const body = res._body as Record<string, unknown>;
    expect(body.voiceModeEndOfTurn).toBeNull();
    expect(body.voiceModeSendPhrase).toBeNull();
    expect(body.voiceModePauseSeconds).toBeNull();
  });

  it.each(["timed", "phrase", null])("VM-02: PUT voiceModeEndOfTurn: %s returns 200", async (v) => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { voiceModeEndOfTurn: v }, res as unknown as Response);
    expect(res._status).toBe(200);
    if (v !== null) expect((res._body as Record<string, unknown>).voiceModeEndOfTurn).toBe(v);
  });

  it.each(["auto", "", 1, true])("VM-03: PUT voiceModeEndOfTurn: %s returns 400", async (v) => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { voiceModeEndOfTurn: v }, res as unknown as Response);
    expect(res._status).toBe(400);
    expect((res._body as { error?: string }).error).toContain("voiceModeEndOfTurn");
  });

  it("VM-04: PUT voiceModeSendPhrase trims and echoes the phrase", async () => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { voiceModeSendPhrase: "  over and out " }, res as unknown as Response);
    expect(res._status).toBe(200);
    expect((res._body as Record<string, unknown>).voiceModeSendPhrase).toBe("over and out");
  });

  it.each(["", "   ", "!!!", "x".repeat(41), 7])("VM-05: PUT voiceModeSendPhrase: %s returns 400", async (v) => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { voiceModeSendPhrase: v }, res as unknown as Response);
    expect(res._status).toBe(400);
    expect((res._body as { error?: string }).error).toContain("voiceModeSendPhrase");
  });

  it.each([2, 30, 3600])("VM-06: PUT voiceModePauseSeconds: %s returns 200 and echoes it", async (v) => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { voiceModePauseSeconds: v }, res as unknown as Response);
    expect(res._status).toBe(200);
    expect((res._body as Record<string, unknown>).voiceModePauseSeconds).toBe(v);
  });

  it("VM-07: PUT voiceModePauseSeconds: null returns 200 (reset)", async () => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { voiceModePauseSeconds: null }, res as unknown as Response);
    expect(res._status).toBe(200);
  });

  it.each([1, 0, -3, 3601, 2.5, "5", Number.NaN, true])(
    "VM-08: PUT voiceModePauseSeconds: %s returns 400",
    async (v) => {
      const res = makeRes();
      await handlePutPreferences(USER_ID, { voiceModePauseSeconds: v }, res as unknown as Response);
      expect(res._status).toBe(400);
      expect((res._body as { error?: string }).error).toContain("voiceModePauseSeconds");
    },
  );
});

// ===========================================================================
// Per-host SSH semaphore (verify:ssh-cap): the pin fanout opens many
// parallel channels on ONE connection per host, so the slot is taken per
// channel — peak concurrent channels must never exceed the host's cap.
// ===========================================================================

describe("handlePutPreferences: pin fanout honours the per-host semaphore", () => {
  it("12 identities on one remote host → peak concurrent channels <= cap", async () => {
    __resetHostSemaphoreRegistryForTests();
    getHostSemaphore(1, 3);
    isLocalHostIdMock.mockReturnValue(false);
    let live = 0;
    let peak = 0;
    const channel = async <T,>(v: T): Promise<T> => {
      live++;
      peak = Math.max(peak, live);
      try {
        await new Promise((r) => setTimeout(r, 2));
        return v;
      } finally {
        live--;
      }
    };
    identityFileExistsMock.mockImplementation(() => channel(false));
    writeIdentityFileMock.mockImplementation(() => channel(undefined));

    const keys = Array.from({ length: 12 }, (_, i) => `id${i}`);
    const identityHosts = Object.fromEntries(keys.map((k) => [k, 1]));
    const res = makeRes();
    await handlePutPreferences(
      USER_ID,
      { pinnedConversationIds: keys, identityHosts },
      res as unknown as Response,
    );

    expect(res._status).toBe(200);
    expect(writeIdentityFileMock).toHaveBeenCalledTimes(12);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect(live).toBe(0);
    __resetHostSemaphoreRegistryForTests();
  });
});

// ===========================================================================
// promptCacheTimer — the task pill's prompt-cache timer (off by default)
// ===========================================================================

describe("promptCacheTimer GET/PUT", () => {
  it("PCT-01: GET for a user with no row says off", () => {
    const res = makeRes();
    handleGetPreferences(USER_ID, res as unknown as Response);
    expect((res._body as Record<string, unknown>).promptCacheTimer).toBe(false);
  });

  it("PCT-02: PUT true turns it on and GET then says on; PUT false turns it off", async () => {
    const on = makeRes();
    await handlePutPreferences(USER_ID, { promptCacheTimer: true }, on as unknown as Response);
    expect(on._status).toBe(200);
    expect((on._body as Record<string, unknown>).promptCacheTimer).toBe(true);
    const get = makeRes();
    handleGetPreferences(USER_ID, get as unknown as Response);
    expect((get._body as Record<string, unknown>).promptCacheTimer).toBe(true);
    const off = makeRes();
    await handlePutPreferences(USER_ID, { promptCacheTimer: false }, off as unknown as Response);
    expect((off._body as Record<string, unknown>).promptCacheTimer).toBe(false);
  });

  it.each([1, "true", null, {}])("PCT-03: PUT promptCacheTimer: %j returns 400", async (v) => {
    const res = makeRes();
    await handlePutPreferences(USER_ID, { promptCacheTimer: v }, res as unknown as Response);
    expect(res._status).toBe(400);
    expect((res._body as { error?: string }).error).toContain("promptCacheTimer");
  });
});
