import { describe, expect, it, vi } from "vitest";

vi.mock("../utils/logger.js", () => ({
  databaseLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../database/db/index.js", () => ({ db: {} }));
vi.mock("../database/db/schema.js", () => ({ users: {} }));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn() },
}));
vi.mock("../matrix/matrix-admin-client.js", () => ({ listRooms: vi.fn() }));
vi.mock("../matrix/matrix-room-actions-client.js", () => ({
  getInstanceAdminMxid: vi.fn(),
  getRoomStateAdmin: vi.fn(),
  putPowerLevelsAs: vi.fn(),
  fetchEventAdmin: vi.fn(),
}));
vi.mock("./admin-rooms-ignore-list.js", () => ({ listAdminRooms: vi.fn() }));

import {
  claimRoom,
  GranterThrottle,
  needsClaim,
  planClaim,
  runClaimPass,
  STRANDED_RECHECK_MS,
  type ClaimDeps,
  type ClaimPassDeps,
} from "./room-admin-claim.js";
import type { RoomStateEvent } from "../matrix/matrix-room-actions-client.js";

const ADMIN = "@takoyaki-admin:hs";
const AGENT = "@finch:hs";
const AGENT2 = "@bilbo:hs";
const ME = "@me_human:hs";
const REMOTE = "@someone:elsewhere";

function member(mxid: string, ts: number, membership = "join"): RoomStateEvent {
  return { type: "m.room.member", state_key: mxid, origin_server_ts: ts, content: { membership } };
}
function powerLevels(content: Record<string, unknown>): RoomStateEvent {
  return { type: "m.room.power_levels", state_key: "", content };
}

describe("planClaim", () => {
  it("adds the admin at the strongest present member's level, made by that member", () => {
    const events = [
      member(AGENT, 1),
      member(ME, 2),
      powerLevels({ users: { [AGENT]: 100 }, users_default: 0, state_default: 50, events: {} }),
    ];
    expect(planClaim(events, ADMIN)).toEqual({
      kind: "claim",
      steps: [{ granter: AGENT, content: expect.objectContaining({ users: { [AGENT]: 100, [ADMIN]: 100 } }) }],
    });
  });

  it("acts through a person who controls the room as readily as an agent", () => {
    const events = [member(ME, 1), member(AGENT, 2), powerLevels({ users: { [ME]: 100 } })];
    const plan = planClaim(events, ADMIN);
    expect(plan.kind === "claim" && plan.steps.map((x) => x.granter)).toEqual([ME]);
  });

  it("offers every member who can, strongest first, each giving no more than they hold", () => {
    const events = [
      member(ME, 1),
      member(AGENT2, 2),
      member(AGENT, 3),
      powerLevels({ users: { [AGENT]: 100, [AGENT2]: 50, [ME]: 10 } }),
    ];
    const plan = planClaim(events, ADMIN);
    expect(plan.kind === "claim" && plan.steps.map((x) => [x.granter, (x.content.users as Record<string, number>)[ADMIN]])).toEqual([
      [AGENT, 100],
      [AGENT2, 50],
    ]);
  });

  it("an unlimited creator (room version 12) can claim, handing out 100", () => {
    const events = [
      { type: "m.room.create", state_key: "", sender: ME, content: { room_version: "12" } },
      member(ME, 1),
      powerLevels({ users: {} }),
    ];
    const plan = planClaim(events, ADMIN);
    expect(plan.kind === "claim" && plan.steps[0]).toMatchObject({
      granter: ME,
      content: { users: { [ADMIN]: 100 } },
    });
  });

  it("opens inviting to everyone in the room, since that's how the admin gets back in", () => {
    const events = [member(AGENT, 1), member(ME, 2), powerLevels({ users: { [AGENT]: 100 }, invite: 50 })];
    const plan = planClaim(events, ADMIN);
    expect(plan.kind === "claim" && plan.steps[0].content.invite).toBe(0);
  });

  it("sends nothing when the change would leave the levels as they are", () => {
    const events = [
      member(AGENT, 1),
      member(ME, 2),
      powerLevels({ users: { [AGENT]: 40, [ADMIN]: 100 }, invite: 50, events: { "m.room.power_levels": 40 } }),
    ];
    expect(planClaim(events, ADMIN)).toEqual({ kind: "already" });
  });

  it("re-claims a room where the admin is listed but inviting is closed", () => {
    const events = [
      member(AGENT, 1),
      member(ME, 2),
      powerLevels({ users: { [AGENT]: 100, [ADMIN]: 100 }, invite: 50 }),
    ];
    expect(planClaim(events, ADMIN).kind).toBe("claim");
  });

  it("leaves a room alone when the admin already holds control", () => {
    const events = [member(AGENT, 1), member(ME, 2), powerLevels({ users: { [AGENT]: 100, [ADMIN]: 100 } })];
    expect(planClaim(events, ADMIN)).toEqual({ kind: "already" });
  });

  it("calls a room with nobody in it empty", () => {
    const events = [member(AGENT, 1, "leave"), powerLevels({ users: { [AGENT]: 100 } })];
    expect(planClaim(events, ADMIN)).toEqual({ kind: "empty" });
  });

  it("calls a room stranded when nobody present controls it", () => {
    const events = [
      member(AGENT, 1, "leave"),
      member(ME, 2),
      powerLevels({ users: { [AGENT]: 100 } }),
    ];
    expect(planClaim(events, ADMIN)).toEqual({ kind: "stranded", reason: "nobody_controls_room" });
  });

  it("can't act through someone on another server", () => {
    const events = [member(REMOTE, 1), member(ME, 2), powerLevels({ users: { [REMOTE]: 100 } })];
    expect(planClaim(events, ADMIN).kind).toBe("stranded");
  });

  it("doesn't count a visiting admin as someone in the room", () => {
    const events = [member(ADMIN, 1), powerLevels({ users: { [ADMIN]: 100 } })];
    expect(planClaim(events, ADMIN)).toEqual({ kind: "empty" });
  });
});

describe("claimRoom", () => {
  const room = [member(AGENT, 1), member(AGENT2, 2), powerLevels({ users: { [AGENT]: 100, [AGENT2]: 100 } })];
  function deps(over: Partial<ClaimDeps> = {}): ClaimDeps {
    return {
      getAdminMxid: vi.fn().mockResolvedValue(ADMIN),
      getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: true, events: room }),
      putPowerLevelsAs: vi.fn().mockResolvedValue({ ok: true }),
      ...over,
    };
  }

  it("claims through the first member who can", async () => {
    const d = deps();
    expect(await claimRoom("!r:hs", d)).toBe("claimed");
    expect(d.putPowerLevelsAs).toHaveBeenCalledWith(
      AGENT,
      "!r:hs",
      expect.objectContaining({ users: { [AGENT]: 100, [AGENT2]: 100, [ADMIN]: 100 } }),
    );
  });

  it("moves on past a member whose account is shut down", async () => {
    const put = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 403, error: "deactivated" })
      .mockResolvedValueOnce({ ok: true });
    const d = deps({ putPowerLevelsAs: put });
    expect(await claimRoom("!r:hs", d)).toBe("claimed");
    expect(put).toHaveBeenLastCalledWith(AGENT2, "!r:hs", expect.anything());
  });

  it("stranded when every member refuses", async () => {
    const d = deps({ putPowerLevelsAs: vi.fn().mockResolvedValue({ ok: false, status: 403, error: "x" }) });
    expect(await claimRoom("!r:hs", d)).toBe("stranded");
  });

  it("a member held back by the homeserver means later, not stranded, and isn't asked again meanwhile", async () => {
    const throttle = new GranterThrottle(() => 0);
    const put = vi.fn().mockResolvedValue({ ok: false, status: 429, error: "limited", retryAfterMs: 5_000 });
    const d = deps({ putPowerLevelsAs: put });
    expect(await claimRoom("!r:hs", d, throttle)).toBe("failed");
    expect(throttle.isHeld(AGENT)).toBe(true);
    put.mockClear();
    expect(await claimRoom("!r2:hs", d, throttle)).toBe("failed");
    expect(put).not.toHaveBeenCalled();
  });

  it("a room the homeserver won't show is set aside with the stranded ones", async () => {
    const d = deps({ getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: false, status: 404, error: "x" }) });
    expect(await claimRoom("!r:hs", d)).toBe("stranded");
  });

  it("an outage is a retry, not a verdict", async () => {
    const d = deps({ putPowerLevelsAs: vi.fn().mockResolvedValue({ ok: false, status: 504, error: "timeout" }) });
    expect(await claimRoom("!r:hs", d)).toBe("failed");
    const d2 = deps({ getRoomStateAdmin: vi.fn().mockResolvedValue({ ok: false, status: 502, error: "x" }) });
    expect(await claimRoom("!r:hs", d2)).toBe("failed");
  });
});

describe("needsClaim", () => {
  it("handles each room once, and looks at stranded rooms again a day later", () => {
    const now = 10 * STRANDED_RECHECK_MS;
    expect(needsClaim(undefined, now)).toBe(true);
    expect(needsClaim({ outcome: "claimed", checkedAt: 0 }, now)).toBe(false);
    expect(needsClaim({ outcome: "empty", checkedAt: 0 }, now)).toBe(false);
    expect(needsClaim({ outcome: "empty", checkedAt: 0 }, now, 0)).toBe(false);
    expect(needsClaim({ outcome: "empty", checkedAt: 0 }, now, 2)).toBe(true);
    expect(needsClaim({ outcome: "stranded", checkedAt: now - 1000 }, now)).toBe(false);
    expect(needsClaim({ outcome: "stranded", checkedAt: now - STRANDED_RECHECK_MS }, now)).toBe(true);
  });
});

describe("runClaimPass", () => {
  function passDeps(over: Partial<ClaimPassDeps> = {}): ClaimPassDeps {
    return {
      listRooms: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          rooms: [
            { room_id: "!a:hs", joined_members: 2 },
            { room_id: "!registry:hs", joined_members: 90 },
          ],
          nextBatch: 2,
        })
        .mockResolvedValueOnce({
          ok: true,
          rooms: [
            { room_id: "!done:hs", joined_members: 2 },
            { room_id: "!empty:hs", joined_members: 0 },
            { room_id: "!flaky:hs", joined_members: 3 },
          ],
        }),
      listAdminRooms: vi.fn().mockResolvedValue(["!registry:hs"]),
      loadClaimRecords: vi.fn().mockReturnValue(new Map([["!done:hs", { outcome: "claimed", checkedAt: 0 }]])),
      recordClaim: vi.fn(),
      claimRoom: vi.fn(async (roomId: string) => (roomId === "!flaky:hs" ? "failed" : "claimed")),
      now: () => 1_000,
      ...over,
    };
  }

  it("walks every page, skips handled and registry rooms, remembers all but retries", async () => {
    const d = passDeps();
    expect(await runClaimPass(d)).toEqual({ claimed: 1, already: 0, empty: 1, stranded: 0, failed: 1 });
    expect(d.claimRoom).toHaveBeenCalledTimes(2);
    expect(d.claimRoom).not.toHaveBeenCalledWith("!registry:hs");
    expect(d.claimRoom).not.toHaveBeenCalledWith("!done:hs");
    expect(d.claimRoom).not.toHaveBeenCalledWith("!empty:hs");
    expect(d.recordClaim).toHaveBeenCalledWith("!a:hs", "claimed");
    expect(d.recordClaim).toHaveBeenCalledWith("!empty:hs", "empty");
    expect(d.recordClaim).not.toHaveBeenCalledWith("!flaky:hs", expect.anything());
  });

  it("does nothing when the room list can't be read", async () => {
    const d = passDeps({ listRooms: vi.fn().mockResolvedValue({ ok: false, status: 502, error: "x" }) });
    expect(await runClaimPass(d)).toBeNull();
    expect(d.claimRoom).not.toHaveBeenCalled();
  });
});
