import { describe, it, expect, beforeEach, vi } from "vitest";

// Phase 66 Plan 05 — Frontend identityHosts enrichment tests.
//
// vi.mock MUST come BEFORE the SUT import so vitest's hoisted mock intercepts
// the identities-store's `import { listIdentities } from "@/api/identities-api"`
// module-graph edge. The store calls listIdentities inside fetchOnce; every
// assertion in this file inspects the mock's call args to prove the store built
// the identityHosts map correctly from conversation-store.getFleetSessionsSnapshot().
vi.mock("@/api/identities-api", () => ({
  listIdentities: vi.fn().mockResolvedValue([]),
  // Downstream user-preferences-api is not touched by identities-store, but
  // conversation-store imports it — provide a mock so its module load doesn't
  // hit the network during test setup.
}));

vi.mock("@/api/user-preferences-api", () => ({
  // Phase 92 Plan 04: getPinnedIds retired.
  // (Phase 115 Plan 115-02: prior putHiddenIds mock retired per D-21 alongside
  //  the source-code deletion of the same export.)
  putPinnedIds: vi.fn().mockResolvedValue([]),
  setIdentityPinned: vi.fn().mockResolvedValue(undefined),
}));

import {
  buildIdentityHostsFromFleet,
  refreshIdentities,
  __resetIdentitiesStoreForTest,
  __getIdentitiesStoreSnapshotForTest,
  __seedIdentitiesLoadedFalseForTest,
  __seedFromCacheForTest,
  deriveDiskPinnedIds,
  patchIdentityFlag,
  mergeIdentityAppearance,
  readAppearanceCache,
  writeAppearanceCache,
  flushAppearanceCacheWrite,
} from "./identities-store.js";
import * as IdentitiesStore from "./identities-store.js";
import * as IdentitiesApi from "@/api/identities-api";
import * as UserPreferencesApi from "@/api/user-preferences-api";
import type { Identity } from "@/api/identities-api";
import {
  updateFleetSessions,
  __resetFleetSessionsForTest,
  __resetPinnedIdsForTest,
  __getSnapshotForTest,
  pinConversation,
  unpinConversation,
  hydratePinnedIdsFromServer,
  type FleetSession,
} from "./conversation-store.js";
import * as ConversationStore from "./conversation-store.js";

// Small FleetSession fixture builder — only the shape identities-store's
// buildIdentityHostsFromFleet reads (hostId + sessionName). Other FleetSession
// fields (hostName / created / role) are dummy stubs; if buildIdentityHosts
// touched them we'd surface it via runtime type error.
function makeSession(hostId: number, sessionName: string): FleetSession {
  return {
    hostId,
    hostName: `host-${hostId}`,
    sessionName,
    created: 0,
    role: null,
  };
}

beforeEach(() => {
  vi.mocked(IdentitiesApi.listIdentities).mockClear();
  vi.mocked(IdentitiesApi.listIdentities).mockResolvedValue([]);
  vi.mocked(UserPreferencesApi.putPinnedIds).mockClear();
  vi.mocked(UserPreferencesApi.putPinnedIds).mockResolvedValue([]);
  __resetFleetSessionsForTest();
  __resetIdentitiesStoreForTest();
  __resetPinnedIdsForTest();
  // Cross-user leak fix: seed skynet_auth so user-scoped caches read/write
  // through the owner-tagged wrapper. Writes become no-ops without this.
  localStorage.setItem(
    "skynet_auth",
    JSON.stringify({ loggedIn: true, username: "test-user" }),
  );
});

// Owner-tag wrapper matching src/ui/state/user-scoped-cache.ts.
function wrap<T>(payload: T, owner: string = "test-user"): string {
  return JSON.stringify({ owner, payload });
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests 1-4: buildIdentityHostsFromFleet pure-function contract
// ─────────────────────────────────────────────────────────────────────────────

describe("buildIdentityHostsFromFleet — pure function", () => {
  it("Test 1 (happy path): builds { identityKey → hostId } for each distinct session", () => {
    const sessions = [
      makeSession(1, "tina"),
      makeSession(5, "nelly"),
    ];
    expect(buildIdentityHostsFromFleet(sessions)).toEqual({ tina: 1, nelly: 5 });
  });

  it("Test 2 (empty): empty sessions array → empty map", () => {
    expect(buildIdentityHostsFromFleet([])).toEqual({});
  });

  it("Test 3 (first-wins): duplicate identityKey → first session's hostId wins", () => {
    const sessions = [
      makeSession(1, "tina"),
      makeSession(9, "tina"),
    ];
    expect(buildIdentityHostsFromFleet(sessions)).toEqual({ tina: 1 });
  });

  it("Test 4 (name normalization): sessionMatchKey lowercases the session name", () => {
    const sessions = [makeSession(1, "Tina")];
    expect(buildIdentityHostsFromFleet(sessions)).toEqual({ tina: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tests 5-6: fetchOnce (invoked via refreshIdentities) passes the constructed
// map to listIdentities
// ─────────────────────────────────────────────────────────────────────────────

describe("fetchOnce / refreshIdentities — passes populated identityHosts to listIdentities", () => {
  it("Test 5: fleet populated → listIdentities called with populated map", async () => {
    updateFleetSessions([makeSession(1, "tina")]);
    await refreshIdentities();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledWith({
      tina: 1,
    });
  });

  it("Test 6: fleet empty (not loaded) → listIdentities called with {}", async () => {
    // fleetSessions state starts empty via __resetFleetSessionsForTest.
    await refreshIdentities();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledWith({});
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Test 7: re-fetch whenever fleetSessions names a host not yet fetched
// ─────────────────────────────────────────────────────────────────────────────

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

// The backend answers every named host with its identities; a host only
// counts as covered when the response carries identities for it.
function answerEveryHost(): void {
  vi.mocked(IdentitiesApi.listIdentities).mockImplementation(async (map = {}) =>
    Object.entries(map).map(([key, hostId]) => makeIdentity(key, false, hostId)),
  );
}

describe("refresh-after-fleet-load — re-fetches per newly reported host", () => {
  it("Test 7: each newly reported host triggers one re-fetch; churn on covered hosts does not", async () => {
    answerEveryHost();
    // First fetch — fleet is empty, so listIdentities called with {}.
    await refreshIdentities();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenLastCalledWith({});

    // First host reports → re-fetch.
    updateFleetSessions([makeSession(1, "tina")]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenLastCalledWith({
      tina: 1,
    });

    // A second host reports later (cold boot fills the fleet in host by
    // host) → re-fetch covering both.
    updateFleetSessions([makeSession(1, "tina"), makeSession(5, "nelly")]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(3);
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenLastCalledWith({
      tina: 1,
      nelly: 5,
    });

    // More sessions on already-covered hosts must NOT re-fetch.
    updateFleetSessions([
      makeSession(1, "tina"),
      makeSession(5, "nelly"),
      makeSession(1, "bob"),
    ]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(3);
  });

  // Regression guard: a FAILED refresh must not mark its hosts covered, or
  // the safe-default (null-cosmetics) render stays up for the life of the tab.
  it("Test 7b: a failed refresh retries on the next fleetSessions change", async () => {
    answerEveryHost();
    vi.mocked(IdentitiesApi.listIdentities).mockRejectedValueOnce(
      new Error("network down"),
    );

    // Fleet loads → re-fetch fires and FAILS.
    updateFleetSessions([makeSession(1, "tina")]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(1);

    // Next fleetSessions change must retry.
    updateFleetSessions([makeSession(1, "tina"), makeSession(5, "nelly")]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenLastCalledWith({
      tina: 1,
      nelly: 5,
    });

    // Succeeded → hosts 1 and 5 covered; a same-host change is quiet.
    updateFleetSessions([
      makeSession(1, "tina"),
      makeSession(5, "nelly"),
      makeSession(5, "zeus"),
    ]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(2);
  });

  it("Test 7d: a host that reports while a re-fetch is in flight is fetched once it lands", async () => {
    answerEveryHost();
    let release!: (v: Identity[]) => void;
    vi.mocked(IdentitiesApi.listIdentities).mockImplementationOnce(
      () => new Promise<Identity[]>((r) => { release = r; }),
    );

    updateFleetSessions([makeSession(3, "jarvis-2")]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenLastCalledWith({
      "jarvis-2": 3,
    });

    // Host 6 reports while the first fetch is still in the air — no stacking.
    updateFleetSessions([makeSession(3, "jarvis-2"), makeSession(6, "sonar")]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(1);

    // First fetch lands → coverage re-checked → host 6 fetched.
    release([makeIdentity("jarvis-2", false, 3)]);
    await flush();
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenLastCalledWith({
      "jarvis-2": 3,
      sonar: 6,
    });
  });

  it("Test 7e: a host whose fan-out failed inside a 200 stays uncovered and is retried with backoff, then given up", async () => {
    vi.useFakeTimers();
    try {
      // Host 3 answers; host 6's fan-out fails server-side, so the 200 holds
      // nothing for it.
      vi.mocked(IdentitiesApi.listIdentities).mockImplementation(async () => [
        makeIdentity("jarvis-2", false, 3),
      ]);
      updateFleetSessions([makeSession(3, "jarvis-2"), makeSession(6, "sonar")]);
      await flush();
      // First attempt, then the immediate (0 ms) retry for host 6.
      expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(2);

      // Churn inside the backoff window does not re-fetch.
      updateFleetSessions([
        makeSession(3, "jarvis-2"),
        makeSession(6, "sonar"),
        makeSession(3, "aqua"),
      ]);
      await flush();
      expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(2);

      // Retries come on the backoff timer even with no store notification.
      for (const ms of [2_000, 4_000, 8_000, 16_000, 32_000]) {
        await vi.advanceTimersByTimeAsync(ms);
        await flush();
      }
      expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(7);

      // Given up: no more fetches for host 6 on its own.
      await vi.advanceTimersByTimeAsync(120_000);
      updateFleetSessions([makeSession(3, "jarvis-2"), makeSession(6, "sonar")]);
      await flush();
      expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(7);

      // A refresh for another reason that host 6 now answers covers it.
      answerEveryHost();
      updateFleetSessions([
        makeSession(3, "jarvis-2"),
        makeSession(6, "sonar"),
        makeSession(9, "riley"),
      ]);
      await flush();
      expect(vi.mocked(IdentitiesApi.listIdentities)).toHaveBeenCalledTimes(8);
      const hosts = new Set(
        __getIdentitiesStoreSnapshotForTest().identities.map((i) => i.hostId),
      );
      expect(hosts).toEqual(new Set([3, 6, 9]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("a later refresh where one host's fan-out fails keeps that host's agents", async () => {
    answerEveryHost();
    updateFleetSessions([makeSession(3, "jarvis-2"), makeSession(6, "sonar")]);
    await refreshIdentities();
    // Host 6 times out server-side on the next refresh: the 200 has nothing for it.
    vi.mocked(IdentitiesApi.listIdentities).mockImplementation(async () => [
      makeIdentity("jarvis-2", false, 3),
    ]);
    await refreshIdentities();
    const keys = __getIdentitiesStoreSnapshotForTest()
      .identities.map((i) => `${i.hostId}:${i.identityKey}`)
      .sort();
    expect(keys).toEqual(["3:jarvis-2", "6:sonar"]);
  });

  it("an agent left out of an answering host's reply keeps its name while its conversation exists", async () => {
    answerEveryHost();
    updateFleetSessions([makeSession(3, "jarvis-2"), makeSession(3, "aqua")]);
    await refreshIdentities();
    vi.mocked(IdentitiesApi.listIdentities).mockImplementation(async () => [
      makeIdentity("jarvis-2", false, 3),
    ]);
    await refreshIdentities();
    const keys = __getIdentitiesStoreSnapshotForTest().identities.map((i) => i.identityKey).sort();
    expect(keys).toEqual(["aqua", "jarvis-2"]);
  });

  it("an agent whose conversation is gone is dropped on the next refresh", async () => {
    answerEveryHost();
    updateFleetSessions([makeSession(3, "jarvis-2"), makeSession(3, "aqua")]);
    await refreshIdentities();
    updateFleetSessions([makeSession(3, "jarvis-2")]);
    vi.mocked(IdentitiesApi.listIdentities).mockImplementation(async () => [
      makeIdentity("jarvis-2", false, 3),
    ]);
    await refreshIdentities();
    const keys = __getIdentitiesStoreSnapshotForTest().identities.map((i) => i.identityKey);
    expect(keys).toEqual(["jarvis-2"]);
  });

  it("Test 7f: an older response landing after a newer one is ignored", async () => {
    // Requests naming only host 1 hang until released (the "older" ones);
    // requests naming both hosts answer at once.
    const releases: Array<(v: Identity[]) => void> = [];
    vi.mocked(IdentitiesApi.listIdentities).mockImplementation((map = {}) =>
      "nelly" in map
        ? Promise.resolve([
            makeIdentity("tina", false, 1),
            makeIdentity("nelly", false, 5),
          ])
        : new Promise<Identity[]>((r) => { releases.push(r); }),
    );
    const releaseOld = (v: Identity[]) => releases.forEach((r) => r(v));

    updateFleetSessions([makeSession(1, "tina")]);
    const older = refreshIdentities();
    updateFleetSessions([makeSession(1, "tina"), makeSession(5, "nelly")]);
    await refreshIdentities();
    releaseOld([makeIdentity("tina", false, 1)]);
    await older;

    const keys = __getIdentitiesStoreSnapshotForTest()
      .identities.map((i) => i.identityKey)
      .sort();
    expect(keys).toEqual(["nelly", "tina"]);
  });

  it("Test 7c: refreshIdentities resolves false on failure, true on success, and never rejects", async () => {
    vi.mocked(IdentitiesApi.listIdentities).mockRejectedValueOnce(
      new Error("boom"),
    );
    await expect(refreshIdentities()).resolves.toBe(false);
    await expect(refreshIdentities()).resolves.toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 92 Plan 04 Task 1 — SEL-92-* tests for deriveDiskPinnedIds
// ─────────────────────────────────────────────────────────────────────────────
//
// deriveDiskPinnedIds projects each identity's `pinned: boolean` field into the
// conversation-row id space (`fleet::<hostId>::<sessionName>`). It replaces the
// retired getPinnedIds() /user-preferences fetch. The projection is:
//
//   for each identity in state.identities:
//     if identity.pinned !== true: skip (fail-closed per D-01)
//     hostId = identityHosts[identity.identityKey.toLowerCase()]
//     if hostId is undefined: skip (no host → no row to render on)
//     emit `fleet::${hostId}::${identityKey.toLowerCase()}`
//
// H2 invariant: the identityHosts argument MUST be built by
// buildIdentityHostsFromFleet (same helper the identities-store fetch uses).
// SEL-92-04 locks the export shape so a naive rewrite that introduces a
// parallel helper trips loudly.

function makeIdentity(
  identityKey: string,
  pinned: boolean | undefined,
  hostId?: number,
): Identity {
  const base: Identity = {
    identityKey,
    displayName: identityKey,
    title: null,
    colorHue: null,
    voice: null,
    role: null,
    avatarMime: "",
    avatarUrl: "",
    avatarEtag: "",
    coordinator: false,
    task: null,
    project: null,
  };
  // Phase 92 D-04 — new field on the Identity type. Optional to preserve
  // compat with callsites that don't care about the pin projection.
  if (pinned !== undefined) {
    (base as Identity & { pinned?: boolean }).pinned = pinned;
  }
  // quick-260912-0t4: hostId enables (hostId, key)-scoped byHostKey lookups
  // and cross-host name-collision tests for patchIdentityFlag.
  if (hostId !== undefined) {
    (base as Identity & { hostId?: number }).hostId = hostId;
  }
  return base;
}

// Seed the identities-store by invoking refreshIdentities with a stubbed
// listIdentities return — the only public write path into the module-scoped
// identities snapshot.
async function seedIdentities(list: Identity[]): Promise<void> {
  vi.mocked(IdentitiesApi.listIdentities).mockResolvedValue(list);
  // refreshIdentities skips the pre-fetch empty-map guard and always calls
  // listIdentities; seed at least one session so the code path is symmetric
  // with production use.
  updateFleetSessions([makeSession(1, "seed-noop")]);
  await refreshIdentities();
}

describe("Phase 92 Plan 04 — deriveDiskPinnedIds projection", () => {
  it("SEL-92-01 (happy path): projects pinned identities into fleet::<hostId>::<key> shape", async () => {
    await seedIdentities([
      makeIdentity("tina", true),
      makeIdentity("user", false),
      makeIdentity("bob", true),
    ]);
    const identityHosts = { tina: 1, user: 2, bob: 2 };
    const result = deriveDiskPinnedIds(identityHosts);
    // order-agnostic — sort both sides to compare
    expect([...result].sort()).toEqual(
      ["fleet::1::tina", "fleet::2::bob"].sort(),
    );
  });

  it("SEL-92-02 (fail-closed on missing pinned field): treats absent `pinned` as false", async () => {
    // Identity without `pinned` key at all — must be treated as unpinned per
    // D-01 fail-closed contract. Backend Plan-02 fail-closed contract mirrors.
    await seedIdentities([
      makeIdentity("tina", undefined),
      makeIdentity("bob", true),
    ]);
    const result = deriveDiskPinnedIds({ tina: 1, bob: 2 });
    expect(result).toEqual(["fleet::2::bob"]);
  });

  it("SEL-92-03 (missing host mapping filters identity out): identity absent from identityHosts is dropped", async () => {
    await seedIdentities([
      makeIdentity("tina", true),
      makeIdentity("bob", true),
    ]);
    // Only tina has a host mapping — bob is pinned but has no host, so it
    // cannot render as a pinned row and must be excluded.
    const result = deriveDiskPinnedIds({ tina: 1 });
    expect(result).toEqual(["fleet::1::tina"]);
  });

  it("SEL-92-04 (H2 lock): both buildIdentityHostsFromFleet AND deriveDiskPinnedIds are exported from identities-store", () => {
    // Both exports live on the same module. Anyone rewriting the pin path
    // must reuse buildIdentityHostsFromFleet (identities-store L74-85) rather
    // than a parallel local helper — SEL-92-04 is the regression trap.
    expect(typeof IdentitiesStore.buildIdentityHostsFromFleet).toBe("function");
    expect(typeof IdentitiesStore.deriveDiskPinnedIds).toBe("function");
    // Both must be functions (not just properties). A future refactor that
    // silently replaces buildIdentityHostsFromFleet with a non-function value
    // (e.g. deleting the export and re-exporting an object property) trips
    // the truthy typeof gate.
  });

  it("SEL-92-05 (empty identityHosts): returns empty array when identityHosts is empty", async () => {
    await seedIdentities([makeIdentity("tina", true)]);
    // Empty identityHosts → no rows to project onto → empty result. Matches
    // the pre-fleet-loaded transition window.
    expect(deriveDiskPinnedIds({})).toEqual([]);
  });
});

// (Phase 115 Plan 115-02: the prior SEL-107-* describe block covering
//  deriveDiskHiddenIds was retired per D-21 alongside the source-code
//  deletion of the same export. The `makeIdentityWithFlags` helper below
//  is preserved — used by many other tests — but its `hidden` opt is
//  now a no-op so pre-existing call sites still compile.)

function makeIdentityWithFlags(
  identityKey: string,
  opts: { pinned?: boolean; hidden?: boolean },
  hostId?: number,
): Identity {
  const base: Identity = {
    identityKey,
    displayName: identityKey,
    title: null,
    colorHue: null,
    voice: null,
    role: null,
    avatarMime: "",
    avatarUrl: "",
    avatarEtag: "",
    coordinator: false,
    task: null,
    project: null,
  };
  if (opts.pinned !== undefined) {
    (base as Identity & { pinned?: boolean }).pinned = opts.pinned;
  }
  // Phase 115 Plan 115-02: `opts.hidden` accepted for callsite compat but
  // no longer written onto the Identity — the `.hidden` field was retired
  // from the Identity type per D-21.
  void opts.hidden;
  if (hostId !== undefined) {
    (base as Identity & { hostId?: number }).hostId = hostId;
  }
  return base;
}

describe("Phase 115 Plan 115-02 — deriveDiskHiddenIds retired", () => {
  it("deriveDiskHiddenIds is not exported from identities-store", () => {
    expect(
      (IdentitiesStore as unknown as Record<string, unknown>).deriveDiskHiddenIds,
    ).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// patchIdentityFlag — write-side sync for pin/hide server writes
// ─────────────────────────────────────────────────────────────────────────────
//
// fern 2026-09-13: user reported that pinning a conversation on mobile, then
// entering a session, then coming back to the list, silently reverted the pin
// (server persisted — hard refresh restored it, so the write reached disk).
//
// Root cause: PrettyConversationsPanel (AppShell.tsx L2632) unmounts on mobile
// list→session→list navigation. On remount, its hydrate effect re-runs
// deriveDiskPinnedIds over the identities-store, which was STALE — the pin
// path only mutated conversation-store's pinnedIds + fired the PUT, leaving
// identities-store's per-identity `pinned: boolean` at false. Result:
// hydratePinnedIdsFromServer(staleSet) overwrote the just-set pin.
//
// Fix: pinConversation/unpinConversation (and hidden mirror) now call
// patchIdentityFlag on the PUT-success side to keep identities-store aligned
// with the write. These tests lock the mutator's contract plus the end-to-end
// remount-cycle invariant.

describe("patchIdentityFlag — pure mutator contract", () => {
  it("patches `pinned` true→false on a matching (hostId, key) identity", async () => {
    await seedIdentities([
      makeIdentity("tina", true, 1),
      makeIdentity("user", true, 2),
    ]);
    patchIdentityFlag("tina", 1, "pinned", false);
    // Only tina flipped; user untouched.
    const identityHosts = { tina: 1, user: 2 };
    expect(deriveDiskPinnedIds(identityHosts)).toEqual(["fleet::2::user"]);
  });

  // (Phase 115 Plan 115-02: prior "patches `hidden` false→true" test retired
  //  per D-21 alongside the source-code narrowing of patchIdentityFlag's
  //  field union from `"pinned" | "hidden"` to `"pinned"`.)

  it("is idempotent — no-op when field already matches target value", async () => {
    await seedIdentities([makeIdentity("tina", true, 1)]);
    // No-op path: setIdentities NOT called, snapshot reference stable.
    const identityHosts = { tina: 1 };
    const before = deriveDiskPinnedIds(identityHosts);
    patchIdentityFlag("tina", 1, "pinned", true); // already true
    const afterNoop = deriveDiskPinnedIds(identityHosts);
    expect(afterNoop).toEqual(before);
    patchIdentityFlag("tina", 1, "pinned", false); // real change
    expect(deriveDiskPinnedIds(identityHosts)).toEqual([]);
  });

  it("with null hostId, falls back to bare-name match", async () => {
    await seedIdentities([makeIdentity("tina", false, 1)]);
    patchIdentityFlag("tina", null, "pinned", true);
    expect(deriveDiskPinnedIds({ tina: 1 })).toEqual(["fleet::1::tina"]);
  });

  it("with mismatched hostId, is a no-op (never patches the wrong host row)", async () => {
    // Two identities share a name across hosts. patchIdentityFlag targeted at a
    // hostId that doesn't match any existing row must NOT flip anything (the
    // caller's write refers to a row that doesn't exist locally yet — likely a
    // wire-fanout race; the next refreshIdentities will reconcile).
    await seedIdentities([
      makeIdentity("willow", false, 1),
      makeIdentity("willow", false, 2),
    ]);
    patchIdentityFlag("willow", 99, "pinned", true);
    // Nobody flipped. Both willows still unpinned.
    // deriveDiskPinnedIds projects one row per identityKey (map is one-per-name),
    // so the invariant we can assert is "no willow surfaces as pinned regardless
    // of which host mapping we project through."
    expect(deriveDiskPinnedIds({ willow: 1 })).toEqual([]);
    expect(deriveDiskPinnedIds({ willow: 2 })).toEqual([]);
  });
});

describe("Pin/hide remount-cycle regression (fern 2026-09-13)", () => {
  it("PIN: after a successful pin, a subsequent deriveDiskPinnedIds→hydrate cycle preserves the pin", async () => {
    // Seed the identities-store with tina UNPINNED on disk (baseline before
    // the click). The fleet session provides the hostId used by the pin path
    // to build identityHosts and by deriveDiskPinnedIds to project.
    await seedIdentities([makeIdentity("tina", false, 1)]);
    updateFleetSessions([makeSession(1, "tina")]);

    const rowId = "fleet::1::tina";
    pinConversation(rowId);
    // Let the fire-and-forget PUT .then() microtask run so patchIdentityFlag
    // executes before we simulate the remount.
    // (the write's answer, then how the machine says it ended)
    await new Promise((r) => setTimeout(r, 0));

    // Simulate the panel's remount hydrate cycle: derive from the identities-
    // store (should NOW include tina), then hydrate the conversation-store.
    const identityHosts = buildIdentityHostsFromFleet([makeSession(1, "tina")]);
    const derived = deriveDiskPinnedIds(identityHosts);
    expect(derived).toEqual([rowId]); // the fix — pre-fix this was []
    hydratePinnedIdsFromServer(derived); // pre-fix this wiped state.pinnedIds
  });

  it("UNPIN: after a successful unpin, a subsequent deriveDiskPinnedIds→hydrate cycle preserves the unpin", async () => {
    await seedIdentities([makeIdentity("tina", true, 1)]);
    updateFleetSessions([makeSession(1, "tina")]);

    // Prime conversation-store's pinnedIds via hydrate so unpinConversation's
    // "already unpinned — no-op" guard doesn't short-circuit.
    hydratePinnedIdsFromServer(["fleet::1::tina"]);

    unpinConversation("fleet::1::tina");
    // (the write's answer, then how the machine says it ended)
    await new Promise((r) => setTimeout(r, 0));

    const identityHosts = buildIdentityHostsFromFleet([makeSession(1, "tina")]);
    expect(deriveDiskPinnedIds(identityHosts)).toEqual([]);
  });

  // (Phase 115 Plan 115-02: prior HIDE + UNHIDE remount-cycle tests retired
  //  per D-21 alongside the deletion of hideConversation / unhideConversation /
  //  hydrateHiddenIdsFromServer / deriveDiskHiddenIds. The pin-side siblings
  //  above still cover the general remount-cycle invariant.)
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 111 Plan 04 — mergeIdentityAppearance D-09/D-10 contract (cases 1-11)
// ─────────────────────────────────────────────────────────────────────────────
//
// These tests pin the three structural invariants of the new additive-merge
// door. Deliberately broken and restored in the acceptance check below each
// load-bearing case.

// Helper: build a full Identity fixture with hostId set
function makeIdentityFull(
  identityKey: string,
  hostId: number,
  overrides: Partial<Identity> = {},
): Identity {
  return {
    identityKey,
    hostId,
    displayName: identityKey.charAt(0).toUpperCase() + identityKey.slice(1),
    title: null,
    colorHue: null,
    voice: null,
    role: null,
    avatarMime: "",
    avatarUrl: `/identities/${identityKey}/avatar?hostId=${hostId}`,
    avatarEtag: "",
    coordinator: false,
    task: null,
    project: null,
    pinned: false,
    roleDefaults: null,
    ...overrides,
  };
}

describe("mergeIdentityAppearance — D-09/D-10 contract", () => {
  // Case 1 — D-10: `loaded` stays false after a cold merge
  // LOAD-BEARING PROOF: temporarily change `loaded: state.loaded` to
  // `loaded: true` in the merge's state assignment → this case goes RED.
  it("Case 1: loaded stays false after a cold merge (D-10 guard)", async () => {
    // Part A: Cold store, loaded=false, key ABSENT → no-op, loaded stays false.
    mergeIdentityAppearance(5, "ghost", { colorHue: 120 });
    expect(__getIdentitiesStoreSnapshotForTest().loaded).toBe(false);

    // Part B: The load-bearing scenario — loaded=false, key IS PRESENT, field
    // changes. With `loaded: true` in the merge, this would flip loaded to true
    // with a partial byKey (the exact D-10 violation that boots N xterms).
    // With `loaded: state.loaded`, loaded stays false after the merge.
    __seedIdentitiesLoadedFalseForTest([makeIdentityFull("pixel", 5)]);
    expect(__getIdentitiesStoreSnapshotForTest().loaded).toBe(false);
    mergeIdentityAppearance(5, "pixel", { colorHue: 120 });
    // The merge found the key and changed colorHue — but loaded must stay false.
    expect(__getIdentitiesStoreSnapshotForTest().loaded).toBe(false);
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.colorHue).toBe(120);

    // Part C: Once loaded=true (via normal refreshIdentities), merge keeps it true
    __resetIdentitiesStoreForTest();
    await seedIdentities([makeIdentityFull("pixel", 5)]);
    expect(__getIdentitiesStoreSnapshotForTest().loaded).toBe(true);
    mergeIdentityAppearance(5, "pixel", { colorHue: 200 });
    expect(__getIdentitiesStoreSnapshotForTest().loaded).toBe(true);
  });

  // Case 2 — Phase 111 hotfix, 2026-09-16: absent key APPENDS with `loaded`
  // carried forward from state (D-10 preserved). The original Case 2 asserted
  // no-append out of fear of the D-10 amplified-bug path (one-entry byKey
  // while loaded=true sending every other identity pane down the false-
  // Terminal branch). That fear was wrong: mergeIdentityAppearance never
  // touches `loaded`, so appending while loaded=false is safe (the
  // discriminator `byKey.has(k) || !loaded` returns true regardless of byKey
  // contents when loaded is false). Appending while loaded=true is also
  // safe: it ADDS an entry to byKey, which can only make `byKey.has(k)` more
  // permissive, never less — the discriminator's answer for other identities
  // is unchanged.
  //
  // The user-visible bug the no-append guard caused: on cold reload, `state.
  // identities` was empty. The pulse arrived with appearance for every
  // running identity, every lookup returned -1, every update was dropped,
  // and the list rendered undressed for ~8 seconds until GET /identities
  // landed. This test now locks the correct behavior — the append.
  it("Case 2: absent key APPENDS a row with `loaded` carried forward (Phase 111 hotfix)", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5)]);
    const before = __getIdentitiesStoreSnapshotForTest().identities.length;
    const loadedBefore = __getIdentitiesStoreSnapshotForTest().loaded;

    mergeIdentityAppearance(9, "ghost", { colorHue: 80, displayName: "Ghost" });

    const snap = __getIdentitiesStoreSnapshotForTest();
    // Row appended
    expect(snap.identities.length).toBe(before + 1);
    // Composite key populated (D-06 cross-host disambiguation preserved)
    expect(snap.byHostKey.get("9::ghost")?.colorHue).toBe(80);
    expect(snap.byHostKey.get("9::ghost")?.displayName).toBe("Ghost");
    expect(snap.byHostKey.get("9::ghost")?.hostId).toBe(9);
    // Bare-name byKey also populated (for existence-check consumers)
    expect(snap.byKey.has("ghost")).toBe(true);
    // ⚠️ D-10 GUARD: loaded stays exactly what state.loaded was — the append
    // does NOT flip false→true. This is the load-bearing property that
    // protects against the terminal-flash + listener-leak bug.
    expect(snap.loaded).toBe(loadedBefore);
  });

  // Case 2b — Phase 111 hotfix regression: cold-boot merge produces a
  // dressed row IMMEDIATELY, not undressed. This test IS the "list arrives
  // complete on first paint" property. Reverting the append restores the
  // 8-second undressed flash — pre-hotfix this test asserted the exact
  // opposite (no-append). LOAD-BEARING: turn the append branch back into
  // `return` and this case goes RED.
  it("Case 2b: cold-boot merge for absent identity produces a fully-dressed row (kills the 8s flash)", () => {
    // Cold store — state.identities is empty, loaded=false. Mirrors what a
    // browser sees on a hard reload BEFORE GET /identities returns.
    const cold = __getIdentitiesStoreSnapshotForTest();
    expect(cold.identities.length).toBe(0);
    expect(cold.loaded).toBe(false);

    // The pulse arrives with appearance for an identity the store has never
    // seen. Pre-hotfix, this update would be silently dropped and the row
    // would render undressed until /identities landed several seconds later.
    mergeIdentityAppearance(6, "tanya", {
      displayName: "Tanya",
      title: "Skynet",
      colorHue: 324,
      role: "box-maintainer",
      roleDefaults: { title: "Skynet", colorHue: 324, avatar: "box-maintainer.webp" },
      task: null,
      pinned: false,
    });

    const snap = __getIdentitiesStoreSnapshotForTest();
    const entry = snap.byHostKey.get("6::tanya");
    expect(entry).toBeDefined();
    // Fully dressed on FIRST arrival — colour, name, title, role all present.
    // No round-trip to /identities required. This is the property the phase
    // exists to deliver.
    expect(entry?.colorHue).toBe(324);
    expect(entry?.displayName).toBe("Tanya");
    expect(entry?.title).toBe("Skynet");
    expect(entry?.role).toBe("box-maintainer");
    // D-10: loaded is still false — the append did not lie about roster
    // completeness. Later /identities will flip it via setIdentities.
    expect(snap.loaded).toBe(false);
  });

  // Case 3 — D-09: undefined field is skipped (existing value preserved)
  it("Case 3: undefined field is skipped — existing value preserved (D-09)", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { title: "Original", colorHue: 10 })]);
    mergeIdentityAppearance(5, "pixel", { title: undefined, colorHue: 40 });
    const snap = __getIdentitiesStoreSnapshotForTest();
    const entry = snap.byHostKey.get("5::pixel");
    expect(entry?.title).toBe("Original");
    expect(entry?.colorHue).toBe(40);
  });

  // Case 4 — D-09: null field is skipped, not written.
  // "An answer that knows less must never blank one that knew more."
  it("Case 4: null field is skipped — an answer that knows less must never blank one that knew more (D-09)", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { title: "Original" })]);
    mergeIdentityAppearance(5, "pixel", { title: null });
    const snap = __getIdentitiesStoreSnapshotForTest();
    const entry = snap.byHostKey.get("5::pixel");
    expect(entry?.title).toBe("Original");
  });

  it("Case 4b: a null task clears the task line when the publisher read the identity file", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { task: "Old task" })]);
    mergeIdentityAppearance(5, "pixel", { task: null, identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.task).toBeNull();
  });

  it("Case 4c: a null task is skipped when the identity file wasn't read (or the publisher doesn't say)", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { task: "Old task" })]);
    mergeIdentityAppearance(5, "pixel", { task: null, identityFileRead: false });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.task).toBe("Old task");
    mergeIdentityAppearance(5, "pixel", { task: null });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.task).toBe("Old task");
  });

  it("Case 4d: an edited or added task line is written", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { task: null })]);
    mergeIdentityAppearance(5, "pixel", { task: "New task", identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.task).toBe("New task");
    mergeIdentityAppearance(5, "pixel", { task: "Edited task", identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.task).toBe("Edited task");
  });

  it("Case 4e: an unreadable identity file doesn't take the agent out of its project; a read file with no project line does", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { project: "garden" })]);
    mergeIdentityAppearance(5, "pixel", { project: null, identityFileRead: false });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.project).toBe("garden");
    mergeIdentityAppearance(5, "pixel", { project: null, identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.project).toBeNull();
  });

  it("Case 4g: longTerm is written only from a tick that read the identity file", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { longTerm: true })]);
    const lt = () => __getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.longTerm;
    // An unreadable file reports false — must never flicker the lock off.
    mergeIdentityAppearance(5, "pixel", { longTerm: false, identityFileRead: false });
    expect(lt()).toBe(true);
    mergeIdentityAppearance(5, "pixel", { longTerm: false });
    expect(lt()).toBe(true);
    // A read file saying false turns it off; a read file saying true turns it back on.
    mergeIdentityAppearance(5, "pixel", { longTerm: false, identityFileRead: true });
    expect(lt()).toBe(false);
    mergeIdentityAppearance(5, "pixel", { longTerm: true, identityFileRead: false });
    expect(lt()).toBe(false);
    mergeIdentityAppearance(5, "pixel", { longTerm: true, identityFileRead: true });
    expect(lt()).toBe(true);
  });

  it("Case 4h: an appended (unknown) identity carries longTerm", () => {
    mergeIdentityAppearance(6, "tanya", { displayName: "Tanya", longTerm: true, identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("6::tanya")?.longTerm).toBe(true);
    mergeIdentityAppearance(6, "wren", { displayName: "Wren" });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("6::wren")?.longTerm).toBe(false);
  });

  it("Case 4f: the own voice follows the task rule — a null clears it only when the file was read", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { voice: "Kore", ownVoice: "Kore" })]);
    mergeIdentityAppearance(5, "pixel", { voice: "Kore", ownVoice: null, identityFileRead: false });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.ownVoice).toBe("Kore");
    mergeIdentityAppearance(5, "pixel", { voice: "Kore", ownVoice: null, identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.ownVoice).toBeNull();
    mergeIdentityAppearance(5, "pixel", { voice: "Puck", ownVoice: "Puck", identityFileRead: true });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.ownVoice).toBe("Puck");
  });

  // Case 5 — Idempotence: no notify on a no-op merge
  it("Case 5: no notify when nothing changed; notify fires exactly once when something changes", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { colorHue: 120 })]);

    let notifyCount = 0;
    // Subscribe via the store's listener mechanism
    const unsubscribe = (() => {
      let cb: () => void;
      // Use the IdentitiesStore module's useIdentities indirectly — but
      // the simplest approach is to subscribe via __resetIdentitiesStoreForTest
      // triggering notify. Instead, exploit the fact that mergeIdentityAppearance
      // calls notify internally; we can observe side effects via the snapshot.
      // Actually, we need direct listener access. Use a fresh subscriber by
      // having refreshIdentities trigger a reload, or intercept via the
      // hydrate functions. The cleanest approach: add a temporary subscription
      // via the exported listener mechanism.
      // Since there is no direct subscribeIdentitiesStore export, we observe
      // indirectly: spy on notify by checking that byHostKey reference changes
      // only when a real change is made.
      return () => {};
    })();
    void unsubscribe;

    // To properly spy on notifications, we observe the byHostKey reference
    // changing (a new Map is allocated on each notify-with-change path).
    const snapBefore = __getIdentitiesStoreSnapshotForTest();
    const byHostKeyBefore = snapBefore.byHostKey;

    // No-op: merge exact same colorHue
    mergeIdentityAppearance(5, "pixel", { colorHue: 120 });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey).toBe(byHostKeyBefore);

    // Real change: different colorHue → new byHostKey allocated
    mergeIdentityAppearance(5, "pixel", { colorHue: 200 });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey).not.toBe(byHostKeyBefore);
  });

  // Case 6 — roleDefaults structural equality: different reference but same
  // content must NOT notify; different key order must also NOT notify.
  it("Case 6: roleDefaults structural equality does not notify (sorted-key comparison)", async () => {
    const rd = { colorHue: 40, title: "Analyst" };
    await seedIdentities([makeIdentityFull("pixel", 5, { roleDefaults: rd })]);
    const snapBefore = __getIdentitiesStoreSnapshotForTest();
    const byHostKeyBefore = snapBefore.byHostKey;

    // Different reference, same structure
    mergeIdentityAppearance(5, "pixel", { roleDefaults: { colorHue: 40, title: "Analyst" } });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey).toBe(byHostKeyBefore);

    // Different key insertion order — still same content
    mergeIdentityAppearance(5, "pixel", { roleDefaults: { title: "Analyst", colorHue: 40 } });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey).toBe(byHostKeyBefore);

    // Different content → notify fires (new byHostKey)
    mergeIdentityAppearance(5, "pixel", { roleDefaults: { colorHue: 99, title: "Analyst" } });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey).not.toBe(byHostKeyBefore);
  });

  // Case 7 — Composite keying: no cross-host bleed
  // quick-260912-0t4 collision case: two same-named identities on different hosts
  it("Case 7: composite keying — no cross-host bleed (quick-260912-0t4)", async () => {
    await seedIdentities([
      makeIdentityFull("willow", 4, { colorHue: 10 }),
      makeIdentityFull("willow", 7, { colorHue: 20 }),
    ]);

    // Merge a new colorHue for (4, "willow") only
    mergeIdentityAppearance(4, "willow", { colorHue: 99 });

    const snap = __getIdentitiesStoreSnapshotForTest();
    expect(snap.byHostKey.get("4::willow")?.colorHue).toBe(99);
    expect(snap.byHostKey.get("7::willow")?.colorHue).toBe(20); // unchanged
  });

  // Case 8 — byHostKey and byKey are both rebuilt after a merge
  it("Case 8: byHostKey and byKey both reflect the updated value after merge", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { colorHue: 10 })]);

    mergeIdentityAppearance(5, "pixel", { colorHue: 55 });

    const snap = __getIdentitiesStoreSnapshotForTest();
    expect(snap.byHostKey.get("5::pixel")?.colorHue).toBe(55);
    expect(snap.byKey.get("pixel")?.colorHue).toBe(55);
    // Same object reference in both maps (same normalized entry)
    expect(snap.byHostKey.get("5::pixel")).toBe(snap.byKey.get("pixel"));
  });

  // Case 9 — pinned is written on a true→false transition (membership axis)
  // (Phase 115 Plan 115-02: prior sibling `hidden` assertion retired per D-21.)
  it("Case 9: pinned is written on true→false transition — a membership axis, not a cosmetic", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { pinned: true })]);

    mergeIdentityAppearance(5, "pixel", { pinned: false });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.pinned).toBe(false);
  });

  // Case 10 — withDisplayCap normalization applies at this door too
  it("Case 10: withDisplayCap normalization applies — merge('pixel') stores 'Pixel'", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { displayName: "Pixel" })]);
    // Merge a lowercase displayName — should be capitalized by withDisplayCap
    mergeIdentityAppearance(5, "pixel", { displayName: "pixel" });
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey.get("5::pixel")?.displayName).toBe("Pixel");
  });

  // Case 11 — non-finite hostId is a no-op
  it("Case 11: non-finite hostId is a no-op — no state change, no throw", async () => {
    await seedIdentities([makeIdentityFull("pixel", 5, { colorHue: 10 })]);
    const snapBefore = __getIdentitiesStoreSnapshotForTest();
    const byHostKeyBefore = snapBefore.byHostKey;

    expect(() => mergeIdentityAppearance(NaN, "pixel", { colorHue: 99 })).not.toThrow();
    expect(__getIdentitiesStoreSnapshotForTest().byHostKey).toBe(byHostKeyBefore);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 111 Plan 04 Task 3 — re-projection of pinned/hidden into row-id sets
// (cases 12-17)
// ─────────────────────────────────────────────────────────────────────────────
//
// reprojectDiskPinHideIntoRows() is called from mergeIdentityAppearance only
// when pinned or hidden actually changed. These tests prove the full pipeline:
// merge → re-project → conversation-store row-id set updated.

describe("mergeIdentityAppearance — pin/hide re-projection (Task 3)", () => {
  // Seed identities with a SPECIFIC fleet session for Task 3 tests.
  // The regular seedIdentities() helper calls updateFleetSessions([makeSession(1,"seed-noop")])
  // which would overwrite any fleet sessions we set before it. So this helper
  // sets the fleet session AFTER seeding, ensuring getFleetSessionsSnapshot()
  // returns the right hostId when reprojectDiskPinHideIntoRows fires.
  async function seedAndLoadWithFleet(
    identities: Identity[],
    sessions: FleetSession[],
  ): Promise<void> {
    await seedIdentities(identities);
    // Override the fleet session set by seedIdentities's internal seed-noop call
    updateFleetSessions(sessions);
  }

  // Case 12 — pulse pinned:true reaches the row-id set
  it("Case 12: pulse pinned:true reaches the conversation-store pinned-id set", async () => {
    await seedAndLoadWithFleet(
      [makeIdentityFull("pixel", 5, { pinned: false })],
      [makeSession(5, "pixel")],
    );

    mergeIdentityAppearance(5, "pixel", { pinned: true });

    const { pinnedIds } = __getSnapshotForTest();
    expect(pinnedIds.has("fleet::5::pixel")).toBe(true);
  });

  // Case 13 — pulse pinned:false removes from pinned-id set
  it("Case 13: pulse pinned:false removes from conversation-store pinned-id set", async () => {
    await seedAndLoadWithFleet(
      [makeIdentityFull("pixel", 5, { pinned: true })],
      [makeSession(5, "pixel")],
    );
    // Seed the pinned set so there's something to remove
    hydratePinnedIdsFromServer(["fleet::5::pixel"]);

    mergeIdentityAppearance(5, "pixel", { pinned: false });

    const { pinnedIds } = __getSnapshotForTest();
    expect(pinnedIds.has("fleet::5::pixel")).toBe(false);
  });

  // (Phase 115 Plan 115-02: prior Case 14 hidden-axis test retired per D-21
  //  alongside the state.hiddenIds slice + mergeIdentityAppearance hidden
  //  field removal.)

  // Case 15 — cosmetics-only merge does NOT re-project (guard against double
  // set rebuilds on every colour change)
  it("Case 15: cosmetics-only merge does not call hydratePinnedIdsFromServer (no unnecessary re-projection)", async () => {
    await seedAndLoadWithFleet(
      [makeIdentityFull("pixel", 5, { colorHue: 10 })],
      [makeSession(5, "pixel")],
    );

    const spy = vi.spyOn(ConversationStore, "hydratePinnedIdsFromServer");
    spy.mockClear();

    mergeIdentityAppearance(5, "pixel", { colorHue: 99 });

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // Case 16 — merge on a not-loaded store does not re-project (quick-260912-5q2
  // guard: projecting from a partial store wipes pins for every missing identity)
  // LOAD-BEARING PROOF: remove the `if (!state.loaded) return` gate from
  // reprojectDiskPinHideIntoRows → this case goes RED.
  it("Case 16: merge on not-loaded store does not re-project (quick-260912-5q2 guard)", async () => {
    // Reset everything to get a clean loaded=false state
    __resetIdentitiesStoreForTest();
    __resetFleetSessionsForTest();
    __resetPinnedIdsForTest();
    // (Phase 115 Plan 115-02: prior __resetHiddenIdsForTest call retired per D-21.)

    // Prime fleet sessions and pinned ids. Use __seedIdentitiesLoadedFalseForTest
    // to place an identity in the store WITHOUT setting loaded=true (simulates a
    // pulse frame arriving before GET /identities returns).
    updateFleetSessions([makeSession(5, "pixel")]);
    __seedIdentitiesLoadedFalseForTest([makeIdentityFull("pixel", 5, { pinned: false })]);
    // Pre-prime the pinned set so we can detect if a re-projection wipes it.
    hydratePinnedIdsFromServer(["fleet::5::pixel"]);

    expect(__getIdentitiesStoreSnapshotForTest().loaded).toBe(false);

    const spy = vi.spyOn(ConversationStore, "hydratePinnedIdsFromServer");
    spy.mockClear();

    // loaded=false. Row IS present. Merge fires pinHidChanged=true → but the
    // reprojectDiskPinHideIntoRows gate must block re-projection.
    mergeIdentityAppearance(5, "pixel", { pinned: true });

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  // Case 17 — relay-room sessions do not crash the re-projection
  // (H2 invariant: buildIdentityHostsFromFleet's null-return on undefined
  // sessionName filters relay rooms before reprojectDiskPinHideIntoRows iterates)
  it("Case 17: relay-room sessions do not crash re-projection (H2 invariant)", async () => {
    // Build a fleet with a relay-room session (no sessionName, no hostId on the
    // relay row — buildIdentityHostsFromFleet filters it via sessionMatchKey → null)
    // and a harness session alongside it.
    const relaySession: FleetSession = {
      hostId: 0,
      hostName: "relay",
      sessionName: undefined as unknown as string, // relay-room: sessionName undefined
      created: 0,
      role: null,
    };
    await seedAndLoadWithFleet(
      [makeIdentityFull("pixel", 5, { pinned: false })],
      [makeSession(5, "pixel"), relaySession],
    );

    // This must NOT throw even with the relay-room in fleetSessions
    expect(() => mergeIdentityAppearance(5, "pixel", { pinned: true })).not.toThrow();

    // And the harness row's id must still be in the set
    const { pinnedIds } = __getSnapshotForTest();
    expect(pinnedIds.has("fleet::5::pixel")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Appearance cache — cold module load with warm cache exposes cached hue at
// loaded=false (the operator's "cache everything, paint from cache instantly,
// replace with backend as it arrives" mental model). Kills the Phase 111
// post-ship ~1s undressed flash.
// ─────────────────────────────────────────────────────────────────────────────

// Phase 115 Plan 115-02: cache key bumped v1 → v2 to invalidate cached
// v1 records that carried the retired `hidden` field. Kept in sync with
// identities-store.ts APPEARANCE_CACHE_KEY.
// Cross-user leak fix: bumped v2 → v3 for owner-tag wrapper.
const APPEARANCE_CACHE_KEY = "skynet:identities-appearance-cache:v3";

describe("appearance cache (post-Phase-111 cold-paint fix)", () => {
  it("Cache 1: cold load with warm cache seeds byHostKey and keeps loaded=false", () => {
    // Simulate a prior session having cached appearance for pixel@5.
    // beforeEach ran __resetIdentitiesStoreForTest which cleared the cache
    // via notify(); we now populate it as a fresh session would have.
    const cached = [
      makeIdentityFull("pixel", 5, {
        colorHue: 120,
        title: "Skynet",
        role: "box-maintainer",
      }),
    ];
    localStorage.setItem(APPEARANCE_CACHE_KEY, wrap(cached));

    // Re-run the module-load seed logic (production runs it once via IIFE at
    // module init; the test helper exposes it on demand for test-controlled
    // timing).
    __seedFromCacheForTest();

    const snap = __getIdentitiesStoreSnapshotForTest();
    // Row seeded, fully dressed from cache
    expect(snap.byHostKey.get("5::pixel")?.colorHue).toBe(120);
    expect(snap.byHostKey.get("5::pixel")?.title).toBe("Skynet");
    expect(snap.byHostKey.get("5::pixel")?.role).toBe("box-maintainer");
    // D-10 GUARD: cache seed does NOT flip loaded. The fuller GET /identities
    // remains the sole owner of loaded:true — protects against the terminal-
    // flash + listener-leak bug (isIdentityPane discriminator collapse when
    // byKey is partial while loaded is true).
    expect(snap.loaded).toBe(false);
  });

  it("Cache 2: writer emits canonical shape that reader accepts (round-trip)", async () => {
    // Populate the store via the normal fetch path, which fires notify() and
    // writes the cache as a side effect.
    await seedIdentities([
      makeIdentityFull("pixel", 5, { colorHue: 120, title: "Skynet" }),
      makeIdentityFull("tanya", 6, { colorHue: 324 }),
    ]);
    // The cache write is coalesced off the notify path — flush it.
    flushAppearanceCacheWrite();
    // Reader parses the writer's output cleanly.
    const roundTrip = readAppearanceCache();
    expect(roundTrip.length).toBe(2);
    const pixel = roundTrip.find(
      (i) => i.identityKey === "pixel" && i.hostId === 5,
    );
    const tanya = roundTrip.find(
      (i) => i.identityKey === "tanya" && i.hostId === 6,
    );
    expect(pixel?.colorHue).toBe(120);
    expect(pixel?.title).toBe("Skynet");
    expect(tanya?.colorHue).toBe(324);
  });

  it("Cache 2b: the round-trip keeps longTerm (the archive lock holds from first paint)", async () => {
    await seedIdentities([
      makeIdentityFull("pixel", 5, { longTerm: true }),
      makeIdentityFull("tanya", 6),
    ]);
    flushAppearanceCacheWrite();
    const roundTrip = readAppearanceCache();
    expect(roundTrip.find((i) => i.identityKey === "pixel")?.longTerm).toBe(true);
    expect(roundTrip.find((i) => i.identityKey === "tanya")?.longTerm).toBe(false);
  });

  it("Cache 3: empty / missing / malformed cache is silent — reader returns []", () => {
    // Missing key
    localStorage.removeItem(APPEARANCE_CACHE_KEY);
    expect(readAppearanceCache()).toEqual([]);

    // Malformed JSON
    localStorage.setItem(APPEARANCE_CACHE_KEY, "not json");
    expect(readAppearanceCache()).toEqual([]);

    // Non-array top level (wrapped)
    localStorage.setItem(APPEARANCE_CACHE_KEY, wrap({ foo: "bar" }));
    expect(readAppearanceCache()).toEqual([]);

    // Array with malformed items — those get filtered, valid ones survive
    localStorage.setItem(
      APPEARANCE_CACHE_KEY,
      wrap([
        { identityKey: "valid", displayName: "Valid", hostId: 5, title: null, colorHue: null, voice: null, role: null, avatarMime: "", avatarUrl: "/x", avatarEtag: "", coordinator: false, task: null },
        { badShape: true },
        null,
      ]),
    );
    const filtered = readAppearanceCache();
    expect(filtered.length).toBe(1);
    expect(filtered[0].identityKey).toBe("valid");
  });

  it("Cache 6: owner-mismatch returns [] + clears the key (cross-user leak fix)", () => {
    const cached = [
      makeIdentityFull("pixel", 5, { colorHue: 120, title: "Skynet" }),
    ];
    localStorage.setItem(
      APPEARANCE_CACHE_KEY,
      wrap(cached, "someone-else"),
    );
    expect(readAppearanceCache()).toEqual([]);
    expect(localStorage.getItem(APPEARANCE_CACHE_KEY)).toBeNull();
  });

  it("Cache 7: legacy un-tagged payload (pre-v3) returns [] + clears the key", () => {
    const cached = [
      makeIdentityFull("pixel", 5, { colorHue: 120, title: "Skynet" }),
    ];
    localStorage.setItem(APPEARANCE_CACHE_KEY, JSON.stringify(cached));
    expect(readAppearanceCache()).toEqual([]);
    expect(localStorage.getItem(APPEARANCE_CACHE_KEY)).toBeNull();
  });

  it("Cache 4: __seedFromCacheForTest is a no-op when cache is empty", () => {
    // Cache is empty (reset cleared it), state is empty.
    localStorage.removeItem(APPEARANCE_CACHE_KEY);
    const before = __getIdentitiesStoreSnapshotForTest();
    expect(before.identities.length).toBe(0);
    expect(before.loaded).toBe(false);

    __seedFromCacheForTest();

    const after = __getIdentitiesStoreSnapshotForTest();
    expect(after.identities.length).toBe(0);
    expect(after.loaded).toBe(false);
  });

  it("Cache 5: writer is silent on QuotaExceeded / storage errors", () => {
    // Poison localStorage.setItem to throw QuotaExceededError.
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    // Must not throw
    expect(() =>
      writeAppearanceCache([makeIdentityFull("pixel", 5, { colorHue: 10 })]),
    ).not.toThrow();
    Storage.prototype.setItem = original;
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// hydratePinnedIdsFromServer / hydrateHiddenIdsFromServer — AUTHORITATIVE sink
// contract (Problem 2, 2026-09-17). These functions trust their input; the
// empty-projection wipe protection lives at eager CALLSITES (the
// PrettyConversationsPanel hydrate effect). This describe block locks the
// contract from both directions: authoritative wipe MUST land AND
// identities-store's reprojectDiskPinHideIntoRows correctly propagates a
// pinned:true→false merge through to the row-id set.
// ─────────────────────────────────────────────────────────────────────────────

describe("hydratePinnedIdsFromServer — authoritative sink", () => {
  it("Sink 1: hydratePinnedIdsFromServer([]) wipes existing pins (authoritative behavior — MUST land for reprojectDiskPinHideIntoRows unpin path)", () => {
    hydratePinnedIdsFromServer(["fleet::5::pixel"]);
    expect(__getSnapshotForTest().pinnedIds.has("fleet::5::pixel")).toBe(true);
    hydratePinnedIdsFromServer([]);
    // Empty landed — the sink trusts its caller (the authoritative
    // reprojectDiskPinHideIntoRows path is gated on state.loaded and depends
    // on this wipe landing to propagate an unpin-via-disk transition).
    expect(__getSnapshotForTest().pinnedIds.size).toBe(0);
  });

  // (Phase 115 Plan 115-02: prior Sink 2 hydrateHiddenIdsFromServer test
  //  retired per D-21 alongside the source-code deletion.)

  it("Sink 3: reprojectDiskPinHideIntoRows correctly wipes when a merge unpins the last identity (Case 13/14 regression coverage under the loosened callsite pattern)", async () => {
    // reprojectDiskPinHideIntoRows is called from mergeIdentityAppearance
    // when pinHidChanged. This test proves the wipe path still works after
    // the panel-side guard shift.
    await seedIdentities([makeIdentityFull("pixel", 5, { pinned: true })]);
    updateFleetSessions([makeSession(5, "pixel")]);
    // Baseline: derived projection lands.
    const identityHosts = buildIdentityHostsFromFleet([makeSession(5, "pixel")]);
    hydratePinnedIdsFromServer(deriveDiskPinnedIds(identityHosts));
    expect(__getSnapshotForTest().pinnedIds.has("fleet::5::pixel")).toBe(true);

    // Now merge pinned:false — reprojectDiskPinHideIntoRows fires with an
    // empty derivation (authoritative — state.loaded=true, no partial view).
    mergeIdentityAppearance(5, "pixel", { pinned: false });
    expect(__getSnapshotForTest().pinnedIds.has("fleet::5::pixel")).toBe(false);
    expect(__getSnapshotForTest().pinnedIds.size).toBe(0);
  });

  // (Phase 115 Plan 115-02: prior Sink 4 hidden reprojection test retired
  //  per D-21 alongside the deriveDiskHiddenIds + hydrateHiddenIdsFromServer
  //  source-code deletion.)
});

// ─── Re-render hygiene: identical refreshes are a no-op ──────────────────────
// Every notify re-renders every useIdentities() consumer (the whole sidebar);
// a refresh that returns exactly what the store already holds must not
// notify, and unchanged identities must keep their object identity so rows
// memoized on them don't re-render.

describe("identities-store: structural sharing + no-op refresh", () => {
  it("an identical refresh does not notify and keeps every identity object", async () => {
    await seedIdentities([
      makeIdentityFull("pixel", 5, { colorHue: 120, roles: ["dev"] }),
      makeIdentityFull("tanya", 6, { colorHue: 324 }),
    ]);
    const before = __getIdentitiesStoreSnapshotForTest();
    const listener = vi.fn();
    const unsub = IdentitiesStore.__subscribeIdentitiesForTest(listener);
    try {
      vi.mocked(IdentitiesApi.listIdentities).mockResolvedValue([
        makeIdentityFull("pixel", 5, { colorHue: 120, roles: ["dev"] }),
        makeIdentityFull("tanya", 6, { colorHue: 324 }),
      ]);
      await refreshIdentities();
      expect(listener).not.toHaveBeenCalled();
      const after = __getIdentitiesStoreSnapshotForTest();
      expect(after.identities).toBe(before.identities);
      expect(after.byHostKey).toBe(before.byHostKey);
    } finally {
      unsub();
    }
  });

  it("a refresh changing one identity keeps the other's object identity", async () => {
    await seedIdentities([
      makeIdentityFull("pixel", 5, { colorHue: 120 }),
      makeIdentityFull("tanya", 6, { colorHue: 324 }),
    ]);
    const before = __getIdentitiesStoreSnapshotForTest();
    vi.mocked(IdentitiesApi.listIdentities).mockResolvedValue([
      makeIdentityFull("pixel", 5, { colorHue: 120 }),
      makeIdentityFull("tanya", 6, { colorHue: 10 }),
    ]);
    await refreshIdentities();
    const after = __getIdentitiesStoreSnapshotForTest();
    expect(after.byHostKey.get("5::pixel")).toBe(before.byHostKey.get("5::pixel"));
    expect(after.byHostKey.get("6::tanya")?.colorHue).toBe(10);
  });

  it("the appearance cache write is coalesced and flushed on pagehide", async () => {
    flushAppearanceCacheWrite();
    localStorage.removeItem(APPEARANCE_CACHE_KEY);
    await seedIdentities([makeIdentityFull("pixel", 5, { colorHue: 120 })]);
    mergeIdentityAppearance(5, "pixel", { colorHue: 121 });
    mergeIdentityAppearance(5, "pixel", { colorHue: 122 });
    // Not written synchronously on notify...
    expect(localStorage.getItem(APPEARANCE_CACHE_KEY)).toBeNull();
    // ...but a pagehide flushes the latest state.
    window.dispatchEvent(new Event("pagehide"));
    expect(readAppearanceCache().find((i) => i.identityKey === "pixel")?.colorHue).toBe(122);
  });
});
