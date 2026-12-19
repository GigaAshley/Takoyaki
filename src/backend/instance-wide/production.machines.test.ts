/**
 * listMachines groups the boxes instance-wide sync reaches by their SSH key
 * once known (host-trust/), and by the old address group until then.
 */
import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

const substrate = vi.hoisted(() => ({ records: [] as Array<Record<string, unknown>> }));
vi.mock("../distributor/list-substrate-hosts.js", () => ({ listSubstrateHosts: async () => substrate.records }));

import { listMachines } from "./production.js";

function db() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, is_admin INTEGER);
    CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, user_id TEXT, machine_id INTEGER, key_machine_id INTEGER);
    INSERT INTO users VALUES ('u-ann', 1), ('u-bob', 0);
    -- Two boxes behind different jump hosts share an address (old group 10); box 30 isn't seen yet.
    INSERT INTO ssh_data VALUES (10, 'u-ann', 10, 10), (11, 'u-bob', 10, 11), (30, 'u-ann', 30, NULL);
  `);
  const d = drizzle(sqlite);
  return () => d as never;
}

describe("listMachines", () => {
  it("splits boxes the address grouping merged, and keeps an unseen box on its old id", async () => {
    substrate.records = [
      { id: "10", name: "a", machineId: "10", keyMachineId: "10", _connDetails: {} },
      { id: "11", name: "b", machineId: "10", keyMachineId: "11", _connDetails: {} },
      { id: "30", name: "c", machineId: "30", keyMachineId: null, _connDetails: {} },
    ];
    const machines = await listMachines(db());
    expect(machines.map((m) => [m.machineId, m.hostRowIds, m.adminOwned, m.keyed])).toEqual([
      ["10", ["10"], true, true],
      ["11", ["11"], false, true],
      ["30", ["30"], true, false],
    ]);
  });
});
