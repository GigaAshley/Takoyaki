/**
 * The admin panel's Relay section against an in-memory database: the
 * overview, adding and removing openings, rows pointing at something gone,
 * and settling a name the one-time step flagged.
 */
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
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { forceSave: vi.fn().mockResolvedValue(undefined), triggerSave: vi.fn().mockResolvedValue(undefined) },
}));

import {
  addRequestedOpening,
  parseOpeningRequest,
  placeFlaggedAgent,
  relayOverview,
  removeRequestedOpening,
  type AdminDeps,
  type AdminMachine,
  type OpeningRequest,
} from "./admin.js";
import { addOpening, getAgentRecord, listAgentConflicts, listOpenings, recordAgentMachine } from "./store.js";
import { listAgentMachinesForAdmin } from "./admin.js";

const SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, machine_id INTEGER, key_machine_id INTEGER, name TEXT, ip TEXT NOT NULL DEFAULT '',
    port INTEGER NOT NULL DEFAULT 22, runs_fleet_substrate INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE relay_agent_machines (mxid TEXT PRIMARY KEY, machine_id TEXT NOT NULL, identity_name TEXT NOT NULL,
    source TEXT NOT NULL, recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE relay_agent_conflicts (mxid TEXT PRIMARY KEY, machines TEXT NOT NULL,
    first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE relay_openings (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, a TEXT, b TEXT,
    created_by TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
`;

// Machines that run agents: 10 runs Takoyaki itself, 20 is cara's, 30 the CEO's.
const MACHINES: AdminMachine[] = [
  { machineId: "10", name: "t1000", address: "100.99.149.8", local: true },
  { machineId: "20", name: "cara-box", address: "10.0.0.20:2222", local: false },
  { machineId: "30", name: "ceo-box", address: "10.0.0.30", local: false },
];

let switchedOff = new Set<string>();
const deps: AdminDeps = {
  status: () => ({ inEffect: true, confirmedAt: 1, lastError: null, failingSince: null }),
  machines: async () => MACHINES,
  switchedOff: async () => switchedOff,
};

async function agent(mxid: string, machineId: string): Promise<void> {
  await recordAgentMachine({ mxid, machineId, identityName: mxid.slice(1, mxid.indexOf(":")), source: "birth" });
}

async function add(o: OpeningRequest) {
  return addRequestedOpening(deps, o, "u-ann");
}

beforeEach(async () => {
  sqlite = new Database(":memory:");
  sqlite.exec(SCHEMA);
  drizzleDb = drizzle(sqlite);
  sqlite.exec(`
    INSERT INTO users VALUES ('u-ann', 'ann');
    INSERT INTO ssh_data (id, machine_id, key_machine_id, name) VALUES (10, 10, 10, 't1000'), (11, 10, 10, 'my t1000'),
      (20, NULL, 20, 'cara-box'), (30, 30, 30, 'ceo-box'), (40, 40, 40, 'printer');
  `);
  switchedOff = new Set();
  await agent("@ace:s", "20");
  await agent("@boss:s", "30");
  await agent("@old:s", "20");
});

describe("relay overview", () => {
  it("starts with nothing open, offers agent machines and live agents, and names Takoyaki's machine", async () => {
    switchedOff = new Set(["@old:s"]);
    const o = await relayOverview(deps);
    expect(o.allMachines).toBeNull();
    expect(o.openings).toEqual([]);
    expect(o.machines.map((m) => m.machineId)).toEqual(["10", "20", "30"]);
    expect(o.agents).toEqual([
      { mxid: "@ace:s", name: "ace", machineId: "20", machineName: "cara-box" },
      { mxid: "@boss:s", name: "boss", machineId: "30", machineName: "ceo-box" },
    ]);
    expect(o.takoyakiMachine?.name).toBe("t1000");
    expect(o.reachLimit).toBe(10);
    expect(o.status?.inEffect).toBe(true);
  });

  it("lists each opening with its ends, who opened it and when", async () => {
    await add({ kind: "machine-machine", a: "20", b: "30" });
    await add({ kind: "agent-machine", agent: "@ace:s", machine: "30" });
    const o = await relayOverview(deps);
    expect(o.openings).toHaveLength(2);
    const [mm, am] = o.openings;
    expect(mm.kind).toBe("machine-machine");
    expect(mm.ends.map((e) => (e.type === "machine" ? [e.name, e.address] : null))).toEqual([
      ["cara-box", "10.0.0.20:2222"],
      ["ceo-box", "10.0.0.30"],
    ]);
    expect(mm.openedBy).toBe("ann");
    expect(mm.openedAt).toBeTruthy();
    expect(am.ends[0]).toMatchObject({ type: "agent", name: "ace", machineName: "cara-box", gone: false });
    expect(am.gone).toBe(false);
  });

  it("'all machines' is shown on its own, and the other openings stay stored under it", async () => {
    await add({ kind: "machine-machine", a: "20", b: "30" });
    const added = await add({ kind: "all" });
    expect(added.ok).toBe(true);
    let o = await relayOverview(deps);
    expect(o.allMachines).toMatchObject({ openedBy: "ann" });
    expect(o.openings).toHaveLength(1);
    await removeRequestedOpening(o.allMachines!.id);
    o = await relayOverview(deps);
    expect(o.allMachines).toBeNull();
    expect(await listOpenings()).toEqual([{ kind: "machine-machine", a: "20", b: "30" }]);
  });

  it("keeps an opening whose agent was archived or whose machine lost its last host entry, marked gone", async () => {
    await add({ kind: "agent-agent", a: "@ace:s", b: "@old:s" });
    await add({ kind: "machine-machine", a: "20", b: "30" });
    switchedOff = new Set(["@old:s"]);
    sqlite.exec(`DELETE FROM ssh_data WHERE id = 30`);
    const o = await relayOverview(deps);
    expect(o.openings).toHaveLength(2);
    const [aa, mm] = o.openings;
    expect(aa.gone).toBe(true);
    expect(aa.ends[1]).toMatchObject({ type: "agent", name: "old", gone: true });
    expect(aa.ends[0].gone).toBe(false);
    expect(mm.gone).toBe(true);
    expect(mm.ends[1]).toMatchObject({ type: "machine", machineId: "30", gone: true });
  });
});

describe("adding and removing openings", () => {
  it("refuses an exact duplicate, including the same two ends the other way round", async () => {
    expect((await add({ kind: "machine-machine", a: "20", b: "30" })).ok).toBe(true);
    expect(await add({ kind: "machine-machine", a: "30", b: "20" })).toMatchObject({ ok: false, status: 409 });
    expect((await add({ kind: "agent-agent", a: "@boss:s", b: "@ace:s" })).ok).toBe(true);
    expect(await add({ kind: "agent-agent", a: "@ace:s", b: "@boss:s" })).toMatchObject({ ok: false, status: 409 });
    expect((await add({ kind: "all" })).ok).toBe(true);
    expect(await add({ kind: "all" })).toMatchObject({ ok: false, status: 409 });
  });

  it("allows overlapping openings without comment", async () => {
    expect((await add({ kind: "machine-machine", a: "20", b: "30" })).ok).toBe(true);
    expect((await add({ kind: "agent-machine", agent: "@ace:s", machine: "30" })).ok).toBe(true);
    expect((await add({ kind: "agent-agent", a: "@ace:s", b: "@boss:s" })).ok).toBe(true);
  });

  it("only takes ends the pickers offer", async () => {
    switchedOff = new Set(["@old:s"]);
    // Machine 40 has a host entry but doesn't run agents.
    expect(await add({ kind: "machine-machine", a: "20", b: "40" })).toMatchObject({ ok: false, status: 400 });
    expect(await add({ kind: "agent-agent", a: "@ace:s", b: "@ghost:s" })).toMatchObject({ ok: false, status: 400 });
    expect(await add({ kind: "agent-agent", a: "@ace:s", b: "@old:s" })).toMatchObject({ ok: false, status: 400 });
    expect(await add({ kind: "agent-machine", agent: "@ace:s", machine: "20" })).toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringMatching(/already lives/),
    });
    expect(await listOpenings()).toEqual([]);
  });

  it("removing takes the row away; a second removal finds nothing", async () => {
    const added = await add({ kind: "machine-machine", a: "20", b: "30" });
    if (added.ok === false) throw new Error(added.error);
    const removed = await removeRequestedOpening(added.id);
    expect(removed).toMatchObject({ opening: { kind: "machine-machine", a: "20", b: "30" }, createdBy: "u-ann" });
    expect(await removeRequestedOpening(added.id)).toBeNull();
    expect(await listOpenings()).toEqual([]);
  });
});

describe("parsing an opening request", () => {
  it("takes the four kinds and refuses anything else", () => {
    expect(parseOpeningRequest({ kind: "all" })).toEqual({ kind: "all" });
    expect(parseOpeningRequest({ kind: "machine-machine", a: "1", b: "2" })).toEqual({ kind: "machine-machine", a: "1", b: "2" });
    expect(parseOpeningRequest({ kind: "agent-machine", agent: "@a:s", machine: "2" })).toEqual({
      kind: "agent-machine",
      agent: "@a:s",
      machine: "2",
    });
    expect(parseOpeningRequest({ kind: "agent-agent", a: "@a:s", b: "@a:s" })).toHaveProperty("error");
    expect(parseOpeningRequest({ kind: "machine-machine", a: "1" })).toHaveProperty("error");
    expect(parseOpeningRequest({ kind: "machine-machine", a: 1, b: 2 })).toHaveProperty("error");
    expect(parseOpeningRequest({ kind: "everything" })).toHaveProperty("error");
    expect(parseOpeningRequest(null)).toHaveProperty("error");
  });
});

describe("settling a flagged name", () => {
  beforeEach(() => {
    sqlite.exec(`INSERT INTO relay_agent_conflicts (mxid, machines) VALUES ('@twin:s', '["20","30"]')`);
  });

  it("places the agent on one of the machines it was found on and clears the flag", async () => {
    expect(await placeFlaggedAgent("@twin:s", "30")).toEqual({ ok: true });
    expect(await getAgentRecord("@twin:s")).toMatchObject({ machineId: "30", identityName: "twin", source: "admin" });
    expect(await listAgentConflicts()).toEqual([]);
  });

  it("refuses a machine it wasn't found on", async () => {
    expect(await placeFlaggedAgent("@twin:s", "10")).toMatchObject({ ok: false, status: 400 });
    expect(await getAgentRecord("@twin:s")).toBeNull();
  });

  it("never moves an agent that's on record and not flagged", async () => {
    expect(await placeFlaggedAgent("@ace:s", "30")).toMatchObject({ ok: false, status: 404 });
    expect((await getAgentRecord("@ace:s"))?.machineId).toBe("20");
  });

  it("a flagged name that already has a record keeps its folder name when settled", async () => {
    await recordAgentMachine({ mxid: "@twin:s", machineId: "20", identityName: "twin-folder", source: "initial" });
    sqlite.exec(`INSERT OR REPLACE INTO relay_agent_conflicts (mxid, machines) VALUES ('@twin:s', '["20","30"]')`);
    expect(await placeFlaggedAgent("@twin:s", "30")).toEqual({ ok: true });
    expect(await getAgentRecord("@twin:s")).toMatchObject({ machineId: "30", identityName: "twin-folder" });
  });
});

describe("the machines the pickers offer", () => {
  it("lists one entry per machine key that runs agents, named after its first entry, marking Takoyaki's own", async () => {
    sqlite.exec(`
      DELETE FROM ssh_data;
      INSERT INTO ssh_data (id, machine_id, key_machine_id, name, ip, port, runs_fleet_substrate) VALUES
        (10, 10, 10, 't1000', '100.99.149.8', 22, 1),
        (11, 10, 10, 'my t1000', '100.99.149.8', 22, 1),
        (20, NULL, 20, 'cara-box', '10.0.0.20', 2222, 1),
        (21, 21, 21, 'cara-box via lan', '192.168.1.20', 22, 1),
        (25, 25, 21, 'cara-box again', '10.0.0.21', 22, 1),
        (30, 10, NULL, 'not seen yet', '100.99.149.8', 22, 1),
        (40, 40, 40, 'printer', '10.0.0.40', 22, 0);
    `);
    expect(await listAgentMachinesForAdmin((id) => id === 11)).toEqual([
      { machineId: "20", name: "cara-box", address: "10.0.0.20:2222", local: false },
      { machineId: "21", name: "cara-box via lan", address: "192.168.1.20", local: false },
      { machineId: "10", name: "t1000", address: "100.99.149.8", local: true },
    ]);
  });

  it("an opening's machine that stopped running agents still shows its name, not a number", async () => {
    await addOpening({ kind: "machine-machine", a: "20", b: "40" }, "u-ann");
    const o = await relayOverview(deps);
    expect(o.openings[0].ends[1]).toMatchObject({ type: "machine", machineId: "40", name: "printer", gone: false });
  });
});

describe("openings change one at a time", () => {
  it("two admins adding the same opening at once store it once", async () => {
    const results = await Promise.all([
      add({ kind: "all" }),
      add({ kind: "all" }),
      add({ kind: "machine-machine", a: "20", b: "30" }),
      add({ kind: "machine-machine", a: "30", b: "20" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(await listOpenings()).toHaveLength(2);
  });
});
