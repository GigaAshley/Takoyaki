import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../utils/logger.js", () => ({
  databaseLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../matrix/matrix-room-actions-client.js", () => ({
  getRoomStateAdmin: vi.fn(),
  fetchEventAdmin: vi.fn(),
  leaveRoomAsUser: vi.fn(),
  putPowerLevelsAs: vi.fn(),
  setRoomNameAsUser: vi.fn(),
  getInstanceAdminMxid: vi.fn(),
  inviteAsUser: vi.fn(),
  adminJoinRoom: vi.fn(),
  adminLeaveRoom: vi.fn(),
  putPowerLevelsAsAdmin: vi.fn(),
}));
vi.mock("../matrix/matrix-admin-client.js", () => ({ listRooms: vi.fn() }));
vi.mock("./admin-rooms-ignore-list.js", () => ({ listAdminRooms: vi.fn() }));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn() },
}));
vi.mock("../database/db/index.js", () => ({ db: {} }));
vi.mock("../database/db/schema.js", () => ({ users: {} }));
vi.mock("./relay-room-sessions-store.js", () => ({
  markRelayRoomSessionInactive: vi.fn(),
  materializeRelayRoomSession: vi.fn(),
}));

import {
  leaveRelayRoom,
  planRenameGrant,
  renameRelayRoom,
  type RoomActionDeps,
} from "./relay-room-actions.js";
import {
  __resetRoomMembersCacheForTests,
  getRoomMembersInJoinOrder,
  invalidateRoomMembers,
  joinedMembersInJoinOrder,
  pickRoomFaces,
} from "./relay-room-faces.js";
import type { RoomStateEvent } from "../matrix/matrix-room-actions-client.js";

const ME = "@me_human:hs";
const AGENT = "@finch:hs";
const AGENT2 = "@bilbo:hs";
const PERSON = "@zed_human:hs";
const ADMIN = "@takoyaki-admin:hs";

function member(mxid: string, ts: number, membership = "join"): RoomStateEvent {
  return { type: "m.room.member", state_key: mxid, origin_server_ts: ts, content: { membership } };
}
function powerLevels(content: Record<string, unknown>): RoomStateEvent {
  return { type: "m.room.power_levels", state_key: "", content };
}
// An agent-created private_chat room, already claimed: the agent and the
// (non-member) admin at 100, invitees at 0.
function agentRoom(extra: RoomStateEvent[] = []): RoomStateEvent[] {
  return [
    member(AGENT, 100),
    member(ME, 200),
    powerLevels({
      users: { [AGENT]: 100, [ADMIN]: 100 },
      users_default: 0,
      state_default: 50,
      events: {},
    }),
    ...extra,
  ];
}
const humans = new Set([ME, PERSON]);
const isHuman = (m: string) => humans.has(m);

function makeDeps(over: Partial<RoomActionDeps> = {}): RoomActionDeps {
  return {
    leaveRoomAsUser: vi.fn().mockResolvedValue({ ok: true }),
    setRoomNameAsUser: vi.fn().mockResolvedValue({ ok: true }),
    getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: true, events: agentRoom() }),
    markRelayRoomSessionInactive: vi.fn().mockResolvedValue(undefined),
    materializeRelayRoomSession: vi.fn().mockResolvedValue(undefined),
    getAdminMxid: vi.fn().mockResolvedValue(ADMIN),
    inviteAsUser: vi.fn().mockResolvedValue({ ok: true }),
    adminJoinRoom: vi.fn().mockResolvedValue({ ok: true }),
    adminLeaveRoom: vi.fn().mockResolvedValue({ ok: true }),
    putPowerLevelsAsAdmin: vi.fn().mockResolvedValue({ ok: true }),
    claimRoom: vi.fn().mockResolvedValue("claimed"),
    sleep: vi.fn().mockResolvedValue(undefined),
    isFrozen: vi.fn().mockResolvedValue(false),
    ...over,
  };
}

describe("joinedMembersInJoinOrder", () => {
  it("lists joined members oldest join first, skipping left/invited", () => {
    const events = [
      member(PERSON, 300),
      member(AGENT, 100),
      member("@gone:hs", 50, "leave"),
      member("@maybe:hs", 60, "invite"),
      member(ME, 200),
      powerLevels({}),
    ];
    expect(joinedMembersInJoinOrder(events)).toEqual([AGENT, ME, PERSON]);
  });
});

describe("planRenameGrant", () => {
  it("grants just the right to rename: one step above the default, name requirement lowered to meet it", () => {
    // Standard private room: renaming needs 50, which is also the level for
    // removing and banning — the user must not get that.
    const plan = planRenameGrant(agentRoom(), ME, isHuman, ADMIN);
    expect(plan).toEqual({
      kind: "grant",
      content: expect.objectContaining({
        users: { [AGENT]: 100, [ADMIN]: 100, [ME]: 1 },
        events: { "m.room.name": 1 },
        state_default: 50,
      }),
    });
  });

  it("when renaming already sits one step above the default, raises the user to it and leaves the rule alone", () => {
    const events = [
      member(AGENT, 1),
      member(ME, 2),
      powerLevels({ users: { [AGENT]: 100, [ADMIN]: 100 }, events: { "m.room.name": 1 } }),
    ];
    const plan = planRenameGrant(events, ME, isHuman, ADMIN);
    expect(plan.kind).toBe("grant");
    if (plan.kind === "grant") {
      expect((plan.content.users as Record<string, number>)[ME]).toBe(1);
      expect(plan.content.events).toEqual({ "m.room.name": 1 });
    }
  });

  it("keeps a user's existing higher level", () => {
    const events = [
      member(AGENT, 1),
      member(ME, 2),
      powerLevels({ users: { [AGENT]: 100, [ADMIN]: 100, [ME]: 10 } }),
    ];
    const plan = planRenameGrant(events, ME, isHuman, ADMIN);
    expect(plan.kind === "grant" && plan.content).toMatchObject({
      users: { [ME]: 10 },
      events: { "m.room.name": 10 },
    });
  });

  it("refuses when the user isn't joined (removed, banned, only invited)", () => {
    const events = [
      member(AGENT, 1),
      member(ME, 2, "leave"),
      powerLevels({ users: { [AGENT]: 100, [ADMIN]: 100 } }),
    ];
    expect(planRenameGrant(events, ME, isHuman, ADMIN)).toEqual({ kind: "refuse", reason: "user_not_joined" });
  });

  it("refuses when another person in the room controls it, even though the admin could", () => {
    const events = [
      member(PERSON, 1),
      member(AGENT, 2),
      member(ME, 3),
      powerLevels({ users: { [PERSON]: 100, [AGENT]: 100, [ADMIN]: 100 } }),
    ];
    expect(planRenameGrant(events, ME, isHuman, ADMIN)).toEqual({
      kind: "refuse",
      reason: "person_controls_room",
    });
  });

  it("works after every agent has left: the admin alone can grant", () => {
    const events = [
      member(AGENT, 1, "leave"),
      member(ME, 2),
      member(PERSON, 3),
      powerLevels({ users: { [AGENT]: 100, [ADMIN]: 100 } }),
    ];
    expect(planRenameGrant(events, ME, isHuman, ADMIN).kind).toBe("grant");
  });

  it("treats someone on another chat server who controls the room as a person", () => {
    const events = [
      member("@them:elsewhere", 1),
      member(ME, 2),
      powerLevels({ users: { "@them:elsewhere": 100, [ADMIN]: 100 } }),
    ];
    expect(planRenameGrant(events, ME, isHuman, ADMIN)).toEqual({
      kind: "refuse",
      reason: "person_controls_room",
    });
  });

  it("needs the room claimed first when the admin isn't on its list", () => {
    const events = [member(AGENT, 1), member(ME, 2), powerLevels({ users: { [AGENT]: 100 } })];
    expect(planRenameGrant(events, ME, isHuman, ADMIN)).toEqual({ kind: "needs_claim" });
  });

  it("never counts the admin as a member, even mid-visit", () => {
    const events = [
      member(ADMIN, 1),
      member(ME, 2),
      powerLevels({ users: { [ADMIN]: 100 } }),
    ];
    expect(planRenameGrant(events, ME, (m) => m === ADMIN || isHuman(m), ADMIN).kind).toBe("grant");
  });
});

describe("pickRoomFaces", () => {
  const humansMap = new Map([
    [PERSON, { displayName: "zed", userId: "u-zed", avatarPath: "zed.webp" }],
    [ME, { displayName: "me", userId: "u-me", avatarPath: null }],
  ]);

  it("never shows the viewer, takes the first two others, counts the rest", () => {
    const faces = pickRoomFaces([AGENT, ME, PERSON, AGENT2], ME, humansMap);
    expect(faces.othersCount).toBe(3);
    expect(faces.faces).toEqual([
      { mxid: AGENT, kind: "agent", name: "finch" },
      { mxid: PERSON, kind: "human", name: "zed", userId: "u-zed", avatarPath: "zed.webp" },
    ]);
  });

  it("one other member → one face", () => {
    const faces = pickRoomFaces([ME, PERSON], ME, humansMap);
    expect(faces.faces.map((f) => f.mxid)).toEqual([PERSON]);
    expect(faces.othersCount).toBe(1);
  });
});

const noFetch = vi.fn().mockResolvedValue({ ok: false, status: 404, error: "none" });

describe("getRoomMembersInJoinOrder", () => {
  const getAdminMxid = vi.fn().mockResolvedValue(ADMIN);
  beforeEach(() => __resetRoomMembersCacheForTests());

  it("reads the room once per TTL and shares in-flight reads", async () => {
    const getRoomState = vi.fn().mockResolvedValue({ ok: true, events: agentRoom() });
    const [a, b] = await Promise.all([
      getRoomMembersInJoinOrder("!r:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid }),
      getRoomMembersInJoinOrder("!r:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid }),
    ]);
    expect(a).toEqual([AGENT, ME]);
    expect(b).toEqual([AGENT, ME]);
    await getRoomMembersInJoinOrder("!r:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid });
    expect(getRoomState).toHaveBeenCalledTimes(1);
  });

  it("orders by when members really joined, not their latest profile change", async () => {
    // AGENT joined at 100 then changed its name at 900; ME joined at 200.
    const events: RoomStateEvent[] = [
      { ...member(AGENT, 900), event_id: "$agent-rename", unsigned: { replaces_state: "$agent-join" } },
      { ...member(ME, 200), event_id: "$me-join", unsigned: { replaces_state: "$me-invite" } },
    ];
    const fetchEvent = vi.fn(async (id: string) => {
      if (id === "$agent-join") return { ok: true as const, event: { ...member(AGENT, 100), unsigned: { replaces_state: "$agent-invite" } } };
      if (id === "$agent-invite") return { ok: true as const, event: member(AGENT, 50, "invite") };
      if (id === "$me-invite") return { ok: true as const, event: member(ME, 150, "invite") };
      return { ok: false as const, status: 404, error: "none" };
    });
    const getRoomState = vi.fn().mockResolvedValue({ ok: true, events });
    expect(await getRoomMembersInJoinOrder("!p:hs", { getRoomState, fetchEvent, getAdminMxid })).toEqual([AGENT, ME]);
    expect(fetchEvent).toHaveBeenCalledTimes(3);
    // Answers are remembered: a later refresh of the room fetches nothing new.
    invalidateRoomMembers("!p:hs");
    await getRoomMembersInJoinOrder("!p:hs", { getRoomState, fetchEvent, getAdminMxid });
    await new Promise((r) => setTimeout(r, 0));
    expect(getRoomState).toHaveBeenCalledTimes(2);
    expect(fetchEvent).toHaveBeenCalledTimes(3);
  });

  it("answers an out-of-date room at once and refreshes it in the background", async () => {
    const getRoomState = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, events: agentRoom() })
      .mockResolvedValueOnce({ ok: true, events: [...agentRoom(), member(PERSON, 300)] });
    expect(await getRoomMembersInJoinOrder("!s:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid })).toEqual([AGENT, ME]);
    invalidateRoomMembers("!s:hs");
    // Out of date: the last known members come back straight away...
    expect(await getRoomMembersInJoinOrder("!s:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid })).toEqual([AGENT, ME]);
    await new Promise((r) => setTimeout(r, 0));
    // ...and the background refresh has landed for the next read.
    expect(await getRoomMembersInJoinOrder("!s:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid })).toEqual([AGENT, ME, PERSON]);
  });

  it("a walk cut short by a failed lookup isn't remembered", async () => {
    const events: RoomStateEvent[] = [
      { ...member(AGENT, 900), event_id: "$a2", unsigned: { replaces_state: "$a1" } },
      { ...member(ME, 200), event_id: "$m1" },
    ];
    const fetchEvent = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 502, error: "blip" })
      .mockResolvedValueOnce({ ok: true, event: member(AGENT, 100) });
    const getRoomState = vi.fn().mockResolvedValue({ ok: true, events });
    expect(await getRoomMembersInJoinOrder("!w:hs", { getRoomState, fetchEvent, getAdminMxid })).toEqual([ME, AGENT]);
    invalidateRoomMembers("!w:hs");
    await getRoomMembersInJoinOrder("!w:hs", { getRoomState, fetchEvent, getAdminMxid });
    await new Promise((r) => setTimeout(r, 0));
    expect(await getRoomMembersInJoinOrder("!w:hs", { getRoomState, fetchEvent, getAdminMxid })).toEqual([AGENT, ME]);
  });

  it("never shows the instance's admin account as a member", async () => {
    __resetRoomMembersCacheForTests();
    const getRoomState = vi.fn().mockResolvedValue({
      ok: true,
      events: [member(AGENT, 1), member(ADMIN, 2), member(ME, 3)],
    });
    expect(await getRoomMembersInJoinOrder("!adm:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid })).toEqual([
      AGENT,
      ME,
    ]);
  });

  it("returns null when the room can't be read", async () => {
    const getRoomState = vi.fn().mockResolvedValue({ ok: false, status: 502, error: "x" });
    expect(await getRoomMembersInJoinOrder("!r:hs", { getRoomState, fetchEvent: noFetch, getAdminMxid })).toBeNull();
  });
});

describe("leaveRelayRoom", () => {
  it("leaves as the user, then marks the row inactive", async () => {
    const deps = makeDeps();
    expect(await leaveRelayRoom("u-me", ME, "!r:hs", deps)).toEqual({ ok: true });
    expect(deps.leaveRoomAsUser).toHaveBeenCalledWith(ME, "!r:hs");
    expect(deps.markRelayRoomSessionInactive).toHaveBeenCalledWith("u-me", "!r:hs");
  });

  it("keeps the row when Matrix refuses", async () => {
    const deps = makeDeps({
      leaveRoomAsUser: vi.fn().mockResolvedValue({ ok: false, status: 502, error: "x" }),
    });
    expect((await leaveRelayRoom("u-me", ME, "!r:hs", deps)).ok).toBe(false);
    expect(deps.markRelayRoomSessionInactive).not.toHaveBeenCalled();
  });
});

describe("renameRelayRoom", () => {
  const forbidden = { ok: false, status: 403, error: "forbidden" };

  it("renames directly when the user already may", async () => {
    const deps = makeDeps();
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({
      ok: true,
      granted: false,
    });
    expect(deps.inviteAsUser).not.toHaveBeenCalled();
    expect(deps.materializeRelayRoomSession).toHaveBeenCalledWith("u-me", "!r:hs", "Plans");
  });

  it("brings the admin in to grant, takes it back out, then renames as the user", async () => {
    const setName = vi.fn().mockResolvedValueOnce(forbidden).mockResolvedValueOnce({ ok: true });
    const deps = makeDeps({ setRoomNameAsUser: setName });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({
      ok: true,
      granted: true,
    });
    expect(deps.inviteAsUser).toHaveBeenCalledWith(ME, "!r:hs", ADMIN);
    expect(deps.adminJoinRoom).toHaveBeenCalledWith("!r:hs");
    expect(deps.putPowerLevelsAsAdmin).toHaveBeenCalledWith(
      "!r:hs",
      expect.objectContaining({ users: { [AGENT]: 100, [ADMIN]: 100, [ME]: 1 } }),
    );
    expect(deps.adminLeaveRoom).toHaveBeenCalledWith("!r:hs");
    expect(deps.claimRoom).not.toHaveBeenCalled();
    expect(setName).toHaveBeenCalledTimes(2);
  });

  it("the admin leaves even when its grant fails", async () => {
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValue(forbidden),
      putPowerLevelsAsAdmin: vi.fn().mockResolvedValue({ ok: false, status: 504, error: "timeout" }),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toMatchObject({
      ok: false,
      reason: "failed",
    });
    expect(deps.adminLeaveRoom).toHaveBeenCalledWith("!r:hs");
  });

  it("leaves the admin's membership alone when it was already in the room", async () => {
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValueOnce(forbidden).mockResolvedValueOnce({ ok: true }),
      getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: true, events: agentRoom([member(ADMIN, 300)]) }),
    });
    expect((await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).ok).toBe(true);
    expect(deps.inviteAsUser).not.toHaveBeenCalled();
    expect(deps.adminJoinRoom).not.toHaveBeenCalled();
    expect(deps.adminLeaveRoom).not.toHaveBeenCalled();
  });

  it("keeps trying to take the admin back out", async () => {
    const leave = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 502, error: "x" })
      .mockResolvedValueOnce({ ok: true });
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValueOnce(forbidden).mockResolvedValueOnce({ ok: true }),
      adminLeaveRoom: leave,
    });
    expect((await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).ok).toBe(true);
    expect(leave).toHaveBeenCalledTimes(2);
  });

  it("isn't 'stranded' when the admin is on the list but couldn't be given enough to grant", async () => {
    const weak = [member(AGENT, 1), member(ME, 2), powerLevels({ users: { [AGENT]: 50, [ADMIN]: 50, [ME]: 50 }, events: { "m.room.name": 60, "m.room.power_levels": 50 } })];
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValue(forbidden),
      getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: true, events: weak }),
      claimRoom: vi.fn().mockResolvedValue("already"),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({
      ok: false,
      reason: "not_allowed",
    });
  });

  it("claims an unclaimed room first, then grants", async () => {
    const unclaimed = [member(AGENT, 1), member(ME, 2), powerLevels({ users: { [AGENT]: 100 } })];
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValueOnce(forbidden).mockResolvedValueOnce({ ok: true }),
      getRoomStateAdmin: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, events: unclaimed })
        .mockResolvedValueOnce({ ok: true, events: agentRoom() }),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({
      ok: true,
      granted: true,
    });
    expect(deps.claimRoom).toHaveBeenCalledWith("!r:hs");
  });

  it("says the room is stranded when nobody left can let the admin on", async () => {
    const stranded = [
      member(AGENT, 1, "leave"),
      member(ME, 2),
      member(PERSON, 3),
      powerLevels({ users: { [AGENT]: 100 } }),
    ];
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValue(forbidden),
      getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: true, events: stranded }),
      claimRoom: vi.fn().mockResolvedValue("stranded"),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({
      ok: false,
      reason: "stranded",
    });
    expect(deps.inviteAsUser).not.toHaveBeenCalled();
    expect(deps.adminJoinRoom).not.toHaveBeenCalled();
  });

  it("says not allowed when a person controls the room, bringing nobody in", async () => {
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValue(forbidden),
      getRoomStateAdmin: vi.fn().mockResolvedValue({
        ok: true,
        events: [member(PERSON, 1), member(ME, 2), powerLevels({ users: { [PERSON]: 100, [ADMIN]: 100 } })],
      }),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({
      ok: false,
      reason: "not_allowed",
    });
    expect(deps.inviteAsUser).not.toHaveBeenCalled();
    expect(deps.claimRoom).not.toHaveBeenCalled();
  });

  it("refuses a frozen room up front, without touching the relay (relay isolation)", async () => {
    const deps = makeDeps({ isFrozen: vi.fn().mockResolvedValue(true) });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({ ok: false, reason: "frozen" });
    expect(deps.setRoomNameAsUser).not.toHaveBeenCalled();
  });

  it("says frozen when the relay refuses the name as frozen, bringing nobody in", async () => {
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValue({ ok: false, status: 403, error: "frozen" }),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toEqual({ ok: false, reason: "frozen" });
    expect(deps.adminJoinRoom).not.toHaveBeenCalled();
  });

  it("reports other failures as failed, not as not-allowed", async () => {
    const deps = makeDeps({
      setRoomNameAsUser: vi.fn().mockResolvedValue({ ok: false, status: 502, error: "x" }),
    });
    expect(await renameRelayRoom("u-me", ME, "!r:hs", "Plans", isHuman, deps)).toMatchObject({
      ok: false,
      reason: "failed",
    });
  });
});
