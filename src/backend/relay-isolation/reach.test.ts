import { describe, expect, it } from "vitest";
import { computeReachList, type ReachInputs } from "./reach.js";
import { canReach } from "./frozen.js";

// Machines: m1 (agents a1, a2), m2 (b1), m3 (c1 — the "CEO" machine).
// People: p (access to m1), q (m2), r (m3), boss (m1 and m3), nobody (no machines).
const a1 = "@a1:s";
const a2 = "@a2:s";
const b1 = "@b1:s";
const c1 = "@c1:s";
const p = "@p_human:s";
const q = "@q_human:s";
const r = "@r_human:s";
const boss = "@boss_human:s";
const nobody = "@nobody_human:s";

function inputs(overrides: Partial<ReachInputs> = {}): ReachInputs {
  return {
    agents: [
      { mxid: a1, machineId: "m1" },
      { mxid: a2, machineId: "m1" },
      { mxid: b1, machineId: "m2" },
      { mxid: c1, machineId: "m3" },
    ],
    people: [
      { mxid: p, machineIds: ["m1"] },
      { mxid: q, machineIds: ["m2"] },
      { mxid: r, machineIds: ["m3"] },
      { mxid: boss, machineIds: ["m1", "m3"] },
      { mxid: nobody, machineIds: [] },
    ],
    openings: [],
    adminMxid: "@skynet-admin:s",
    directoryRooms: ["!agents:s", "!humans:s"],
    doorKeySha256: "ab".repeat(32),
    reachLimit: 10,
    ...overrides,
  };
}

// The rule the relay's add-on and frozen.ts both apply to the list.
const reaches = (list: ReturnType<typeof computeReachList>, x: string, y: string) => canReach(list, x, y);

describe("computeReachList — the default", () => {
  const list = computeReachList(inputs());

  it("agents on the same machine reach each other", () => {
    expect(reaches(list, a1, a2)).toBe(true);
    expect(reaches(list, a2, a1)).toBe(true);
  });

  it("agents on different machines don't", () => {
    expect(reaches(list, a1, c1)).toBe(false);
    expect(reaches(list, c1, a1)).toBe(false);
    expect(reaches(list, a1, b1)).toBe(false);
  });

  it("an agent reaches the people with access to its machine, and only them", () => {
    expect(reaches(list, a1, p)).toBe(true);
    expect(reaches(list, a1, boss)).toBe(true);
    expect(reaches(list, a1, r)).toBe(false);
    expect(reaches(list, c1, boss)).toBe(true);
    expect(reaches(list, c1, p)).toBe(false);
  });

  it("a person reaches agents on every machine they have access to", () => {
    for (const agent of [a1, a2, c1]) expect(reaches(list, boss, agent)).toBe(true);
    expect(reaches(list, boss, b1)).toBe(false);
  });

  it("people reach each other, including people with no machines", () => {
    expect(reaches(list, p, r)).toBe(true);
    expect(reaches(list, nobody, q)).toBe(true);
    expect(reaches(list, nobody, a1)).toBe(false);
  });

  it("is two-way everywhere", () => {
    for (const [x, ys] of Object.entries(list.reach)) {
      for (const y of ys) expect(reaches(list, y, x)).toBe(true);
    }
  });

  it("lists every placed account, even one that reaches nobody, and the agents", () => {
    const lonely = computeReachList(inputs({ agents: [{ mxid: "@solo:s", machineId: "m9" }], people: [] }));
    expect(lonely.reach["@solo:s"]).toEqual([]);
    expect(lonely.agents).toEqual(["@solo:s"]);
  });

  it("exempts only the admin account and passes the directory rooms through", () => {
    expect(list.exempt).toEqual(["@skynet-admin:s"]);
    expect(list.directory_rooms).toEqual(["!agents:s", "!humans:s"]);
    expect(list.open_all).toBe(false);
    expect(computeReachList(inputs({ adminMxid: null })).exempt).toEqual([]);
  });

  it("an account placed as an agent gets only agent reach, never a person's as well", () => {
    const mixed = computeReachList(inputs({ agents: [...inputs().agents, { mxid: p, machineId: "m3" }] }));
    expect(mixed.agents).toContain(p);
    // The agent record wins: p is placed on m3 as an agent and gets no
    // person-to-person reach on top.
    expect(reaches(mixed, p, q)).toBe(false);
  });

  it("is deterministic (sorted) so unchanged inputs hash the same", () => {
    const shuffled = inputs();
    shuffled.agents = [...shuffled.agents].reverse();
    shuffled.people = [...shuffled.people].reverse();
    expect(JSON.stringify(computeReachList(shuffled))).toEqual(JSON.stringify(list));
  });
});

describe("computeReachList — openings", () => {
  it("machine to machine joins every agent on both, two-way", () => {
    const list = computeReachList(inputs({ openings: [{ kind: "machine-machine", a: "m1", b: "m3" }] }));
    expect(reaches(list, a1, c1)).toBe(true);
    expect(reaches(list, c1, a2)).toBe(true);
    expect(reaches(list, a1, b1)).toBe(false);
  });

  it("agent to agent joins just those two", () => {
    const list = computeReachList(inputs({ openings: [{ kind: "agent-agent", a: a1, b: c1 }] }));
    expect(reaches(list, a1, c1)).toBe(true);
    expect(reaches(list, c1, a1)).toBe(true);
    expect(reaches(list, a2, c1)).toBe(false);
  });

  it("agent to machine joins the agent with every agent on the machine", () => {
    const list = computeReachList(inputs({ openings: [{ kind: "agent-machine", agent: b1, machine: "m1" }] }));
    expect(reaches(list, b1, a1)).toBe(true);
    expect(reaches(list, a2, b1)).toBe(true);
    expect(reaches(list, b1, c1)).toBe(false);
  });

  it("all machines is a flag the relay applies to agents only", () => {
    const list = computeReachList(inputs({ openings: [{ kind: "all" }] }));
    expect(list.open_all).toBe(true);
    expect(list.agents).toEqual([a1, a2, b1, c1].sort());
    expect(list.agents).not.toContain(p);
  });

  it("never gives a person reach to a machine they lack access to", () => {
    const list = computeReachList(
      inputs({
        openings: [
          { kind: "all" },
          { kind: "machine-machine", a: "m1", b: "m3" },
          { kind: "agent-machine", agent: a1, machine: "m3" },
        ],
      }),
    );
    expect(reaches(list, p, c1)).toBe(false);
    expect(reaches(list, r, a1)).toBe(false);
  });

  it("ignores openings naming accounts that aren't placed agents", () => {
    const list = computeReachList(
      inputs({
        openings: [
          { kind: "agent-agent", a: p, b: c1 },
          { kind: "agent-machine", agent: "@ghost:s", machine: "m3" },
        ],
      }),
    );
    expect(reaches(list, p, c1)).toBe(false);
    expect(list.reach["@ghost:s"]).toBeUndefined();
  });
});

describe("computeReachList — doors", () => {
  it("names each agent's machine, the people, and the door key's hash", () => {
    const list = computeReachList(inputs());
    expect(list.machines).toEqual({ [a1]: "m1", [a2]: "m1", [b1]: "m2", [c1]: "m3" });
    expect(list.people).toEqual([boss, nobody, p, q, r]);
    expect(list.door_key_sha256).toBe("ab".repeat(32));
  });

  it("an account placed as an agent is never also listed as a person", () => {
    const list = computeReachList(inputs({ people: [...inputs().people, { mxid: a1, machineIds: ["m1"] }] }));
    expect(list.people).not.toContain(a1);
    expect(list.machines[a1]).toBe("m1");
  });

  it("carries the reach limit", () => {
    expect(computeReachList(inputs()).reach_limit).toBe(10);
    expect(computeReachList(inputs({ reachLimit: 4 })).reach_limit).toBe(4);
  });

  it("no door key yet: none is handed over", () => {
    expect(computeReachList(inputs({ doorKeySha256: null })).door_key_sha256).toBeUndefined();
  });
});

describe("computeReachList — size", () => {
  it("stays small with a thousand agents on each of two opened machines", () => {
    const many = (m: string) => Array.from({ length: 1000 }, (_, i) => ({ mxid: `@${m}-${i}:s`, machineId: m }));
    const list = computeReachList(
      inputs({ agents: [...many("m1"), ...many("m2")], openings: [{ kind: "machine-machine", a: "m1", b: "m2" }] }),
    );
    const entries = Object.values(list.reach).reduce((n, v) => n + v.length, 0);
    expect(entries).toBeLessThan(20_000);
    expect(list.machine_links).toEqual([["m1", "m2"]]);
    expect(reaches(list, "@m1-0:s", "@m1-999:s")).toBe(true);
    expect(reaches(list, "@m1-0:s", "@m2-5:s")).toBe(true);
  });
});
