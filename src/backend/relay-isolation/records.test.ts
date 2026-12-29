/**
 * Relay isolation records against an in-memory database: who has access to
 * which machine, placing agents at birth and by the admin's one-time step,
 * and conflicts. The relay's own side is tested by docker/synapse/test/run.sh.
 */
import { canReach } from "./frozen.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

let sqlite: Database.Database;
let drizzleDb: ReturnType<typeof drizzle>;

vi.mock("../database/db/index.js", () => ({
  get db() {
    return drizzleDb;
  },
}));
vi.mock("../doors/door-key.js", () => ({
  getDoorKey: async () => "door-key",
  doorKeySha256: (k: string) => `sha256-of-${k}`,
}));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { forceSave: vi.fn().mockResolvedValue(undefined), triggerSave: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock("../matrix/matrix-admin-creds-store.js", () => ({
  getMatrixAdminCreds: vi.fn(async () => ({ userId: "@skynet-admin:s", serverName: "s" })),
}));
vi.mock("../relay-sessions/registry-rooms.js", () => ({
  getAgentsRegistryRoomId: vi.fn(async () => "!agents:s"),
  getHumansRegistryRoomId: vi.fn(async () => "!humans:s"),
}));
vi.mock("../instance-wide/production.js", () => ({ getMachines: vi.fn(async () => []), acquireMachineChannel: vi.fn() }));
const probe = vi.hoisted(() => ({ probeEntryNow: vi.fn(async (_id: number) => undefined) }));
vi.mock("../host-trust/probe.js", () => probe);

import { gatherReachInputs, peopleWithMachineAccess } from "./inputs.js";
import { placeExistingAgents, type PlacementDeps } from "./initial-placement.js";
import { getReachLimit, listAgentConflicts, listAgentRecords, recordAgentMachine, setReachLimit } from "./store.js";
import { recordAgentCreatedFor, recordedMachineOf } from "./index.js";
import { computeReachList } from "./reach.js";

const SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, mxid TEXT);
  CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, machine_id INTEGER, key_machine_id INTEGER);
  CREATE TABLE host_access (id INTEGER PRIMARY KEY AUTOINCREMENT, host_id INTEGER NOT NULL, user_id TEXT,
    role_id INTEGER, expires_at TEXT);
  CREATE TABLE user_roles (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, role_id INTEGER NOT NULL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE relay_agent_machines (mxid TEXT PRIMARY KEY, machine_id TEXT NOT NULL, identity_name TEXT NOT NULL,
    source TEXT NOT NULL, recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE relay_agent_conflicts (mxid TEXT PRIMARY KEY, machines TEXT NOT NULL,
    first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE relay_openings (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, a TEXT, b TEXT,
    created_by TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
`;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(SCHEMA);
  drizzleDb = drizzle(sqlite);
  // Machines, by key: 10 is a box ann and ben both have (rows 10 and 11), 20
  // is cara's (row 20), 30 is the CEO's (row 30). Row 40 is dan's entry for
  // the CEO's address that has never connected: tied to nothing.
  probe.probeEntryNow.mockClear();
  sqlite.exec(`
    INSERT INTO users VALUES ('u-ann','ann','@ann_human:s'), ('u-ben','ben','@ben_human:s'),
      ('u-cara','cara','@cara_human:s'), ('u-ceo','ceo','@ceo_human:s'), ('u-dan','dan','@dan_human:s'),
      ('u-eve','eve','@eve_human:s'), ('u-nomxid','nomxid',NULL);
    INSERT INTO ssh_data VALUES (10,'u-ann',10,10), (11,'u-ben',10,10), (20,'u-cara',NULL,20), (30,'u-ceo',30,30),
      (40,'u-dan',30,NULL);
  `);
});

describe("peopleWithMachineAccess", () => {
  it("counts every user with an entry tied to a machine by its key", async () => {
    const people = new Map((await peopleWithMachineAccess()).map((p) => [p.mxid, p.machineIds]));
    expect(people.get("@ann_human:s")).toEqual(["10"]);
    expect(people.get("@ben_human:s")).toEqual(["10"]);
    expect(people.get("@cara_human:s")).toEqual(["20"]);
    expect(people.has("nomxid")).toBe(false);
  });

  it("an entry that never connected counts for nothing, whatever address it names", async () => {
    const people = new Map((await peopleWithMachineAccess()).map((p) => [p.mxid, p.machineIds]));
    expect(people.get("@dan_human:s")).toEqual([]);
  });

  it("host shares count for nothing", async () => {
    sqlite.exec(`
      INSERT INTO host_access (host_id, user_id, role_id, expires_at) VALUES
        (30, 'u-dan', NULL, NULL),
        (20, NULL, 7, '2999-01-01T00:00:00.000Z');
      INSERT INTO user_roles (user_id, role_id) VALUES ('u-eve', 7);
    `);
    const people = new Map((await peopleWithMachineAccess()).map((p) => [p.mxid, p.machineIds]));
    expect(people.get("@dan_human:s")).toEqual([]);
    expect(people.get("@eve_human:s")).toEqual([]);
  });
});

describe("recording where agents live", () => {
  it("birth records the machine behind the host row and settles an earlier conflict", async () => {
    sqlite.exec(`INSERT INTO relay_agent_conflicts (mxid, machines) VALUES ('@ace:s', '["10","30"]')`);
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 11, identityName: "ace" });
    expect(await recordedMachineOf("@ace:s")).toBe("10");
    expect(await listAgentConflicts()).toEqual([]);
  });

  it("an entry not yet tied is asked for its key at birth, and placed once it has shown it", async () => {
    probe.probeEntryNow.mockImplementationOnce(async (id: number) => {
      sqlite.prepare("UPDATE ssh_data SET key_machine_id = 30 WHERE id = ?").run(id);
    });
    await recordAgentCreatedFor({ mxid: "@dan-agent:s", hostId: 40, identityName: "dan-agent" });
    expect(probe.probeEntryNow).toHaveBeenCalledWith(40);
    expect(await recordedMachineOf("@dan-agent:s")).toBe("30");
  });

  it("an entry that can't show its key fails the birth rather than leave the agent unplaced", async () => {
    await expect(recordAgentCreatedFor({ mxid: "@dan-agent:s", hostId: 40, identityName: "dan-agent" })).rejects.toThrow(/unplaced/);
  });

  it("an unknown host row fails the birth rather than leave the agent unplaced", async () => {
    await expect(recordAgentCreatedFor({ mxid: "@ace:s", hostId: 999, identityName: "ace" })).rejects.toThrow(/unplaced/);
    expect(await recordedMachineOf("@ace:s")).toBeNull();
  });

  it("gathered inputs feed the reach list: agents, people, admin, directory rooms, doors", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 10, identityName: "ace" });
    await recordAgentCreatedFor({ mxid: "@ceo-agent:s", hostId: 30, identityName: "ceo-agent" });
    const list = computeReachList(await gatherReachInputs(async () => new Set()));
    expect(list.reach["@ace:s"]).toEqual(["@ann_human:s", "@ben_human:s"]);
    expect(list.reach["@ceo-agent:s"]).toEqual(["@ceo_human:s"]);
    expect(list.exempt).toEqual(["@skynet-admin:s"]);
    expect(list.directory_rooms).toEqual(["!agents:s", "!humans:s"]);
    // Doors: each agent's machine, who the people are, and the door key's hash for the relay.
    expect(list.machines).toEqual({ "@ace:s": "10", "@ceo-agent:s": "30" });
    expect(list.people).toEqual(expect.arrayContaining(["@ann_human:s", "@ben_human:s", "@ceo_human:s"]));
    expect(list.people).not.toContain("@ace:s");
    expect(list.door_key_sha256).toBe("sha256-of-door-key");
    expect(list.reach_limit).toBe(10);
  });

  it("the reach limit an admin sets reaches the list; a bad stored one falls back to 10", async () => {
    expect(await getReachLimit()).toBe(10);
    await setReachLimit(25);
    expect(await getReachLimit()).toBe(25);
    expect(computeReachList(await gatherReachInputs(async () => new Set())).reach_limit).toBe(25);
    await setReachLimit(3);
    expect(computeReachList(await gatherReachInputs(async () => new Set())).reach_limit).toBe(3);
    for (const bad of [0, 101, 2.5]) await expect(setReachLimit(bad)).rejects.toThrow(RangeError);
    expect(await getReachLimit()).toBe(3);
    sqlite.exec(`UPDATE settings SET value = 'lots' WHERE key = 'relay_reach_limit'`);
    expect(await getReachLimit()).toBe(10);
  });

  it("openings stored by admins reach the list", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 10, identityName: "ace" });
    await recordAgentCreatedFor({ mxid: "@ceo-agent:s", hostId: 30, identityName: "ceo-agent" });
    sqlite.exec(`INSERT INTO relay_openings (kind, a, b) VALUES ('machine-machine', '10', '30')`);
    const list = computeReachList(await gatherReachInputs(async () => new Set()));
    expect(list.machine_links).toEqual([["10", "30"]]);
    expect(canReach(list, "@ace:s", "@ceo-agent:s")).toBe(true);
    sqlite.exec(`DELETE FROM relay_openings; INSERT INTO relay_openings (kind) VALUES ('all')`);
    expect(computeReachList(await gatherReachInputs(async () => new Set())).open_all).toBe(true);
  });

  it("an archived (switched-off) agent keeps its record but is left off the list and reaches nobody", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 10, identityName: "ace" });
    await recordAgentCreatedFor({ mxid: "@old:s", hostId: 10, identityName: "old" });
    const list = computeReachList(await gatherReachInputs(async () => new Set(["@old:s"])));
    expect(list.reach["@old:s"]).toBeUndefined();
    expect(list.agents).not.toContain("@old:s");
    expect(list.reach["@ace:s"]).not.toContain("@old:s");
    expect(await recordedMachineOf("@old:s")).toBe("10");
  });
});

describe("placeExistingAgents — the admin's one-time placement", () => {
  type Listing = Record<string, string | null>; // machine id -> folder listing, null = unreachable
  function deps(listing: Listing): PlacementDeps {
    return {
      machines: async () =>
        Object.keys(listing).map((machineId) => ({
          machineId,
          name: `box-${machineId}`,
          exec: async () => listing[machineId],
        })),
      serverName: async () => "s",
      notAgentAccounts: async () => new Set(["@ann_human:s", "@skynet-admin:s"]),
    };
  }
  const folders = (...names: string[]) => [...names, "__done__"].join("\n");

  it("records every live and archived agent folder on its machine", async () => {
    const report = await placeExistingAgents(deps({ "10": folders("ace", "old-archived"), "30": folders("ceo-agent") }));
    expect(report.placed).toEqual([
      { mxid: "@ace:s", machineId: "10" },
      { mxid: "@ceo-agent:s", machineId: "30" },
      { mxid: "@old-archived:s", machineId: "10" },
    ]);
    expect((await listAgentRecords()).every((r) => r.source === "initial")).toBe(true);
  });

  it("never moves an agent that already has a record, and flags the other machine", async () => {
    await recordAgentMachine({ mxid: "@ceo-agent:s", machineId: "30", identityName: "ceo-agent", source: "birth" });
    const report = await placeExistingAgents(deps({ "20": folders("ceo-agent") }));
    expect(report.placed).toEqual([]);
    expect(report.alreadyRecorded).toBe(1);
    expect(await recordedMachineOf("@ceo-agent:s")).toBe("30");
    expect(await listAgentConflicts()).toMatchObject([{ mxid: "@ceo-agent:s", machineIds: ["20", "30"] }]);
  });

  it("a name on two machines is left unplaced and flagged", async () => {
    const report = await placeExistingAgents(deps({ "10": folders("ace"), "30": folders("ace") }));
    expect(report.placed).toEqual([]);
    expect(report.conflicts).toEqual([{ mxid: "@ace:s", machineIds: ["10", "30"] }]);
    expect(await recordedMachineOf("@ace:s")).toBeNull();
  });

  it("never places a person's or the admin's account as an agent", async () => {
    const report = await placeExistingAgents(deps({ "20": folders("ann_human", "skynet-admin") }));
    expect(report.placed).toEqual([]);
    expect(report.ignored).toEqual(["@ann_human:s", "@skynet-admin:s"]);
  });

  it("reports unreachable machines; running again fills in only what's missing", async () => {
    const first = await placeExistingAgents(deps({ "10": folders("ace"), "30": null }));
    expect(first.unreachableMachines).toEqual([{ machineId: "30", name: "box-30" }]);
    const second = await placeExistingAgents(deps({ "10": folders("ace"), "30": folders("ceo-agent") }));
    expect(second.placed).toEqual([{ mxid: "@ceo-agent:s", machineId: "30" }]);
    expect(second.alreadyRecorded).toBe(1);
  });

  it("uses the account an agent's relay file names, when it's on this relay", async () => {
    const report = await placeExistingAgents(
      deps({ "10": ["ace\t@ace-box-maintainer:s", "ace-2\t@ace:s", "odd\t@odd:elsewhere", "__done__"].join("\n") }),
    );
    expect(report.placed).toEqual([
      { mxid: "@ace-box-maintainer:s", machineId: "10" },
      { mxid: "@ace:s", machineId: "10" },
      { mxid: "@odd:s", machineId: "10" },
    ]);
  });

  it("a cut-off listing counts as unreachable, and odd folder names are skipped", async () => {
    const report = await placeExistingAgents(deps({ "10": "ace\nbe", "20": folders("Bad Name", ".hidden", "fine") }));
    expect(report.unreachableMachines).toEqual([{ machineId: "10", name: "box-10" }]);
    expect(report.placed).toEqual([{ mxid: "@fine:s", machineId: "20" }]);
  });
});

describe("asking the relay which accounts are switched off", () => {
  it("shares one question between callers at once, and waits a while after the relay couldn't answer", async () => {
    const { switchedOffAccounts, __resetSwitchedOffForTests } = await import("./inputs.js");
    const { getMatrixAdminCreds } = await import("../matrix/matrix-admin-creds-store.js");
    vi.mocked(getMatrixAdminCreds).mockResolvedValue({
      userId: "@skynet-admin:s",
      serverName: "s",
      homeserverBase: "http://relay",
      accessToken: "t",
    } as never);
    __resetSwitchedOffForTests();
    const fetchMock = vi.fn(async () => new Response("down", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const t = 1_000_000;
      await Promise.all([switchedOffAccounts(t), switchedOffAccounts(t), switchedOffAccounts(t)]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await switchedOffAccounts(t + 5_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fetchMock.mockImplementation(async () =>
        new Response(JSON.stringify({ users: [{ name: "@old:s", deactivated: true }] }), { status: 200 }),
      );
      expect([...(await switchedOffAccounts(t + 16_000))]).toEqual(["@old:s"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      __resetSwitchedOffForTests();
    }
  });
});
