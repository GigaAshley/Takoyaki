/**
 * Relay isolation records against an in-memory database: who has access to
 * which machine, placing agents at birth and once from their machines, and
 * conflicts. The relay's own side is tested by docker/synapse/test/run.sh.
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
vi.mock("../matrix/matrix-admin-creds-store.js", () => ({
  getMatrixAdminCreds: vi.fn(async () => ({ userId: "@skynet-admin:s", serverName: "s" })),
}));
vi.mock("../relay-sessions/registry-rooms.js", () => ({
  getAgentsRegistryRoomId: vi.fn(async () => "!agents:s"),
  getHumansRegistryRoomId: vi.fn(async () => "!humans:s"),
}));
vi.mock("../matrix/matrix-admin-client.js", () => ({ getUserAccountStatus: vi.fn() }));
vi.mock("../fleet-status/subscription-registry.js", () => ({ getSubscriptionRegistry: () => null }));

import { gatherReachInputs, peopleWithMachineAccess } from "./inputs.js";
import { __resetBackfillForTests, runBackfill, type BackfillDeps } from "./backfill.js";
import { listAgentConflicts, listAgentRecords, recordAgentMachine } from "./store.js";
import { recordAgentCreatedFor, recordedMachineOf } from "./index.js";
import { computeReachList } from "./reach.js";

const SCHEMA = `
  CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, mxid TEXT);
  CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, machine_id INTEGER);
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
  __resetBackfillForTests();
  // Machines: 10 is a box ann and ben both registered (rows 10 and 11), 20 is
  // cara's (row 20), 30 is the CEO's (row 30).
  sqlite.exec(`
    INSERT INTO users VALUES ('u-ann','ann','@ann_human:s'), ('u-ben','ben','@ben_human:s'),
      ('u-cara','cara','@cara_human:s'), ('u-ceo','ceo','@ceo_human:s'), ('u-dan','dan','@dan_human:s'),
      ('u-eve','eve','@eve_human:s'), ('u-nomxid','nomxid',NULL);
    INSERT INTO ssh_data VALUES (10,'u-ann',10), (11,'u-ben',10), (20,'u-cara',NULL), (30,'u-ceo',30);
  `);
});

describe("peopleWithMachineAccess", () => {
  it("counts every user who registered a machine, sharing one machine id across their rows", async () => {
    const people = new Map((await peopleWithMachineAccess()).map((p) => [p.mxid, p.machineIds]));
    expect(people.get("@ann_human:s")).toEqual(["10"]);
    expect(people.get("@ben_human:s")).toEqual(["10"]);
    // A row with no machine id is its own machine.
    expect(people.get("@cara_human:s")).toEqual(["20"]);
    expect(people.get("@dan_human:s")).toEqual([]);
    expect(people.has("nomxid")).toBe(false);
  });

  it("adds unexpired direct and group shares, ignoring expired ones", async () => {
    sqlite.exec(`
      INSERT INTO host_access (host_id, user_id, role_id, expires_at) VALUES
        (30, 'u-dan', NULL, NULL),
        (20, 'u-dan', NULL, '2000-01-01T00:00:00.000Z'),
        (20, NULL, 7, '2999-01-01T00:00:00.000Z');
      INSERT INTO user_roles (user_id, role_id) VALUES ('u-eve', 7);
    `);
    const people = new Map((await peopleWithMachineAccess()).map((p) => [p.mxid, p.machineIds]));
    expect(people.get("@dan_human:s")).toEqual(["30"]);
    expect(people.get("@eve_human:s")).toEqual(["20"]);
  });
});

describe("recording where agents live", () => {
  it("birth records the machine behind the host row and settles an earlier conflict", async () => {
    sqlite.exec(`INSERT INTO relay_agent_conflicts (mxid, machines) VALUES ('@ace:s', '["10","30"]')`);
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 11, identityName: "ace", source: "birth" });
    expect(await recordedMachineOf("@ace:s")).toBe("10");
    expect(await listAgentConflicts()).toEqual([]);
  });

  it("an unknown host row leaves the agent unplaced, without throwing", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 999, identityName: "ace", source: "birth" });
    expect(await recordedMachineOf("@ace:s")).toBeNull();
  });

  it("gathered inputs feed the reach list: agents, people, admin, directory rooms", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 10, identityName: "ace", source: "birth" });
    await recordAgentCreatedFor({ mxid: "@ceo-agent:s", hostId: 30, identityName: "ceo-agent", source: "birth" });
    const list = computeReachList(await gatherReachInputs(async () => new Set()));
    expect(list.reach["@ace:s"]).toEqual(["@ann_human:s", "@ben_human:s"]);
    expect(list.reach["@ceo-agent:s"]).toEqual(["@ceo_human:s"]);
    expect(list.exempt).toEqual(["@skynet-admin:s"]);
    expect(list.directory_rooms).toEqual(["!agents:s", "!humans:s"]);
  });

  it("openings stored by admins reach the list", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 10, identityName: "ace", source: "birth" });
    await recordAgentCreatedFor({ mxid: "@ceo-agent:s", hostId: 30, identityName: "ceo-agent", source: "birth" });
    sqlite.exec(`INSERT INTO relay_openings (kind, a, b) VALUES ('machine-machine', '10', '30')`);
    const list = computeReachList(await gatherReachInputs(async () => new Set()));
    expect(list.reach["@ace:s"]).toContain("@ceo-agent:s");
    sqlite.exec(`DELETE FROM relay_openings; INSERT INTO relay_openings (kind) VALUES ('all')`);
    expect(computeReachList(await gatherReachInputs(async () => new Set())).open_all).toBe(true);
  });

  it("an archived (switched-off) agent keeps its record but is left off the list and reaches nobody", async () => {
    await recordAgentCreatedFor({ mxid: "@ace:s", hostId: 10, identityName: "ace", source: "birth" });
    await recordAgentCreatedFor({ mxid: "@old:s", hostId: 10, identityName: "old", source: "birth" });
    const list = computeReachList(await gatherReachInputs(async () => new Set(["@old:s"])));
    expect(list.reach["@old:s"]).toBeUndefined();
    expect(list.agents).not.toContain("@old:s");
    expect(list.reach["@ace:s"]).not.toContain("@old:s");
    expect(await recordedMachineOf("@old:s")).toBe("10");
  });
});

describe("runBackfill — placing agents that predate isolation", () => {
  const CUTOFF = 1_800_000_000;
  function deps(
    sessions: Array<{ hostId: string; tmuxSession: string | null }>,
    created: Record<string, number | null> = {},
  ): BackfillDeps & { lookups: string[] } {
    const lookups: string[] = [];
    return {
      lookups,
      sessions: () => sessions,
      machineIdForHostRow: async (id) => (({ 10: "10", 11: "10", 20: "20", 30: "30" }) as Record<number, string>)[id] ?? null,
      serverName: async () => "s",
      notAgentAccounts: async () => new Set(["@ann_human:s", "@skynet-admin:s"]),
      accountCreatedAt: async (mxid) => {
        lookups.push(mxid);
        return { ok: true, createdAt: mxid in created ? created[mxid] : CUTOFF - 100 };
      },
      now: () => CUTOFF * 1000,
    };
  }

  it("places an existing agent on the machine that reports it", async () => {
    expect(await runBackfill(deps([{ hostId: "11", tmuxSession: "ace" }]))).toBe(true);
    expect(await listAgentRecords()).toEqual([{ mxid: "@ace:s", machineId: "10", identityName: "ace", source: "backfill" }]);
  });

  it("one machine reported through two users' rows is still one machine", async () => {
    await runBackfill(deps([{ hostId: "10", tmuxSession: "ace" }, { hostId: "11", tmuxSession: "ace" }]));
    expect(await recordedMachineOf("@ace:s")).toBe("10");
    expect(await listAgentConflicts()).toEqual([]);
  });

  it("only accounts created before isolation can be placed this way", async () => {
    const d = deps([{ hostId: "10", tmuxSession: "newbie" }], { "@newbie:s": CUTOFF + 5 });
    expect(await runBackfill(d)).toBe(false);
    expect(await recordedMachineOf("@newbie:s")).toBeNull();
    // ...and it isn't asked about again.
    await runBackfill(d);
    expect(d.lookups).toEqual(["@newbie:s"]);
  });

  it("accounts that don't exist (or are switched off) stay unplaced", async () => {
    await runBackfill(deps([{ hostId: "10", tmuxSession: "ghost" }], { "@ghost:s": null }));
    expect(await recordedMachineOf("@ghost:s")).toBeNull();
  });

  it("a name two machines report before it's placed stays unplaced and is flagged", async () => {
    await runBackfill(deps([{ hostId: "10", tmuxSession: "ace" }, { hostId: "30", tmuxSession: "ace" }]));
    expect(await recordedMachineOf("@ace:s")).toBeNull();
    expect(await listAgentConflicts()).toMatchObject([{ mxid: "@ace:s", machineIds: ["10", "30"] }]);
    // Even once only one machine reports it, it stays unplaced for an admin.
    await runBackfill(deps([{ hostId: "30", tmuxSession: "ace" }]));
    expect(await recordedMachineOf("@ace:s")).toBeNull();
  });

  it("a machine claiming an agent placed elsewhere changes nothing, and is flagged", async () => {
    await recordAgentMachine({ mxid: "@ceo-agent:s", machineId: "30", identityName: "ceo-agent", source: "birth" });
    const d = deps([{ hostId: "20", tmuxSession: "ceo-agent" }]);
    expect(await runBackfill(d)).toBe(false);
    expect(await recordedMachineOf("@ceo-agent:s")).toBe("30");
    expect(await listAgentConflicts()).toMatchObject([{ mxid: "@ceo-agent:s", machineIds: ["20", "30"] }]);
    expect(d.lookups).toEqual([]);
  });

  it("never places a person's or the admin's account as an agent", async () => {
    const d = deps([
      { hostId: "20", tmuxSession: "ann_human" },
      { hostId: "20", tmuxSession: "skynet-admin" },
    ]);
    expect(await runBackfill(d)).toBe(false);
    expect(await listAgentRecords()).toEqual([]);
    expect(d.lookups).toEqual([]);
  });

  it("an unreachable relay places nothing and tries again next pass", async () => {
    const d = deps([{ hostId: "10", tmuxSession: "ace" }]);
    d.accountCreatedAt = async () => ({ ok: false });
    expect(await runBackfill(d)).toBe(false);
    expect(await runBackfill(deps([{ hostId: "10", tmuxSession: "ace" }]))).toBe(true);
  });

  it("stops placing agents seven days after the cutoff", async () => {
    await runBackfill(deps([])); // fixes the cutoff
    const late = { ...deps([{ hostId: "10", tmuxSession: "ace" }]), now: () => (CUTOFF + 7 * 86_400 + 1) * 1000 };
    expect(await runBackfill(late)).toBe(false);
    expect(late.lookups).toEqual([]);
    const inTime = { ...deps([{ hostId: "10", tmuxSession: "ace" }]), now: () => (CUTOFF + 7 * 86_400 - 60) * 1000 };
    expect(await runBackfill(inTime)).toBe(true);
  });

  it("the cutoff is fixed the first time and kept", async () => {
    await runBackfill(deps([]));
    await runBackfill({ ...deps([{ hostId: "10", tmuxSession: "ace" }]), now: () => (CUTOFF + 10_000) * 1000 });
    const row = sqlite.prepare("SELECT value FROM settings WHERE key = 'relay_isolation_backfill_cutoff'").get() as
      | { value: string }
      | undefined;
    // Fixed on the very first pass (the moment isolation started), even with
    // nothing reported yet; later passes keep it.
    expect(row?.value).toBe(String(CUTOFF));
  });
});
