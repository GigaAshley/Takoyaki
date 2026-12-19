import { describe, expect, it } from "vitest";
import { canReach, createFrozenRooms, findClashes, nameClashes } from "./frozen.js";
import type { ReachList } from "./reach.js";
import type { RelayIsolationStatus } from "./handoff.js";

const S = ":t.example";
const a1 = `@a1${S}`; // agent on machine A
const a2 = `@a2${S}`; // agent on machine A
const b1 = `@b1${S}`; // agent on machine B
const ana = `@ana${S}`; // person with access to A
const bob = `@bob${S}`; // person with access to B
const admin = `@skynet-admin${S}`;

function list(over: Partial<ReachList> = {}): ReachList {
  return {
    open_all: false,
    agents: [a1, a2, b1],
    exempt: [admin],
    directory_rooms: ["!dir:t.example"],
    reach: {
      [a1]: [a2, ana],
      [a2]: [a1, ana],
      [b1]: [bob],
      [ana]: [a1, a2, bob],
      [bob]: [b1, ana],
    },
    ...over,
  };
}

describe("canReach — the same answer the relay's add-on gives", () => {
  it("follows the list, both ways, and yourself", () => {
    expect(canReach(list(), a1, a2)).toBe(true);
    expect(canReach(list(), ana, bob)).toBe(true);
    expect(canReach(list(), a1, b1)).toBe(false);
    expect(canReach(list(), ana, b1)).toBe(false);
    expect(canReach(list(), b1, b1)).toBe(true);
  });
  it("lets the admin account reach anyone", () => {
    expect(canReach(list(), admin, b1)).toBe(true);
    expect(canReach(list(), a1, admin)).toBe(true);
  });
  it("'all machines' joins agents, never people to other machines", () => {
    const l = list({ open_all: true });
    expect(canReach(l, a1, b1)).toBe(true);
    expect(canReach(l, ana, b1)).toBe(false);
  });
  it("an account not on the list reaches nobody", () => {
    expect(canReach(list(), `@ghost${S}`, ana)).toBe(false);
  });
});

describe("findClashes", () => {
  it("lists every pair that can't reach each other, once, in member order", () => {
    expect(findClashes(list(), [ana, a1, b1, a1])).toEqual([
      { a: ana, b: b1 },
      { a: a1, b: b1 },
    ]);
    expect(findClashes(list(), [ana, a1, a2])).toEqual([]);
  });
});

function tracker(opts: { list?: ReachList | null; status?: RelayIsolationStatus | null; now?: () => number } = {}) {
  const state = {
    list: opts.list === undefined ? list() : opts.list,
    status: opts.status === undefined ? ({ inEffect: true, confirmedAt: 1_000, lastError: null, failingSince: null } as RelayIsolationStatus) : opts.status,
    now: 5_000,
  };
  const rooms = createFrozenRooms({
    currentList: () => state.list,
    status: () => state.status,
    now: () => state.now,
  });
  return { rooms, state };
}

describe("roomReach — whether a room is frozen", () => {
  it("is frozen with the clashes when some members can't reach each other", () => {
    const { rooms } = tracker();
    expect(rooms.roomReach("!r:t", [ana, a1, b1])).toEqual({
      frozen: true,
      clashes: [{ a: ana, b: b1 }, { a: a1, b: b1 }],
    });
    expect(rooms.roomReach("!r:t", [ana, a1])).toEqual({ frozen: false, clashes: [] });
  });

  it("comes back by itself when the rules allow it again", () => {
    const { rooms, state } = tracker();
    expect(rooms.roomReach("!r:t", [a1, b1]).frozen).toBe(true);
    state.list = list({ open_all: true });
    expect(rooms.roomReach("!r:t", [a1, b1])).toEqual({ frozen: false, clashes: [] });
  });

  it("never calls a directory room frozen", () => {
    const { rooms } = tracker();
    expect(rooms.roomReach("!dir:t.example", [a1, b1]).frozen).toBe(false);
  });

  it("before Takoyaki has worked out any list, nothing is frozen on its own word", () => {
    const { rooms } = tracker({ list: null });
    expect(rooms.roomReach("!r:t", [a1, b1])).toEqual({ frozen: false, clashes: [] });
    expect(rooms.clashesAmong([a1, b1])).toBeNull();
    expect(rooms.canReach(a1, b1)).toBeNull();
  });

  it("after the relay refuses a post as frozen, stays frozen until the relay confirms a list after that", () => {
    const { rooms, state } = tracker();
    rooms.noteRefused("!r:t"); // at 5_000; last confirmation was 1_000
    expect(rooms.roomReach("!r:t", [a1, a2])).toEqual({ frozen: true, clashes: [] });

    state.now = 6_000;
    // Not caught up yet: the latest list isn't in effect.
    state.status = { inEffect: false, confirmedAt: 6_000, lastError: null, failingSince: null };
    expect(rooms.roomReach("!r:t", [a1, a2]).frozen).toBe(true);

    // Caught up: in effect and confirmed after the refusal.
    state.status = { inEffect: true, confirmedAt: 6_000, lastError: null, failingSince: null };
    expect(rooms.roomReach("!r:t", [a1, a2])).toEqual({ frozen: false, clashes: [] });
    // And it doesn't come back afterwards.
    expect(rooms.roomReach("!r:t", [a1, a2]).frozen).toBe(false);
  });

  it("a refusal asks the relay to confirm the list again", () => {
    let asked = 0;
    const rooms = createFrozenRooms({ currentList: () => list(), status: () => null, now: () => 0, confirmAgain: () => asked++ });
    rooms.noteRefused("!r:t");
    expect(asked).toBe(1);
  });

  it("a confirmation from before the refusal doesn't clear it", () => {
    const { rooms } = tracker(); // confirmedAt 1_000 < refusal at 5_000
    rooms.noteRefused("!r:t");
    expect(rooms.roomReach("!r:t", [a1, a2]).frozen).toBe(true);
  });
});

describe("nameClashes", () => {
  it("uses a person's name, an agent's account name, and marks the viewer", () => {
    const humans = new Map([[ana, { displayName: "Ana" }]]);
    expect(nameClashes([{ a: ana, b: b1 }], ana, humans)).toEqual([
      { a: { mxid: ana, name: "Ana", you: true }, b: { mxid: b1, name: "b1", you: false } },
    ]);
  });
});
