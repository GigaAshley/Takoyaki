/**
 * The key probe against a real SSH server: an untied entry is tied without
 * any sign-in, entries behind a jump host or proxy are left alone, and a
 * machine that doesn't answer is left quiet for a while.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database/db/index.js", () => ({ getSqlite: () => sqlite }));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn(() => Promise.resolve()) },
}));

import Database from "better-sqlite3";
import ssh2 from "ssh2";
import type { AddressInfo } from "node:net";
import { testHostKey } from "./test-host-key.js";
import { applyMachineIdSchema } from "../database/db/machine-id-migration.js";
import { applyHostTrustSchema, machineOfEntry } from "./machines.js";
import { probeEntryNow, startKeyProbe, untiedEntries } from "./probe.js";

const { Server } = ssh2;

let sqlite: Database.Database;
let server: InstanceType<typeof Server>;
let port: number;
let authAttempts = 0;

beforeEach(async () => {
  sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE ssh_data (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, ip TEXT NOT NULL, port INTEGER NOT NULL,
    ssh_port INTEGER, connection_type TEXT DEFAULT 'ssh', enable_ssh INTEGER DEFAULT 1, jump_hosts TEXT, use_socks5 INTEGER,
    host_key_fingerprint TEXT, host_key_type TEXT)`);
  applyMachineIdSchema(sqlite);
  applyHostTrustSchema(sqlite);
  authAttempts = 0;
  server = new Server({ hostKeys: [testHostKey()] }, (client) => {
    client.on("authentication", (ctx) => {
      authAttempts++;
      ctx.reject();
    });
    client.on("error", () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  sqlite.close();
});

function entry(cols: Record<string, unknown> = {}): number {
  const row = { user_id: "ana", ip: "127.0.0.1", port, ...cols };
  const keys = Object.keys(row);
  return Number(
    sqlite
      .prepare(`INSERT INTO ssh_data (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`)
      .run(...Object.values(row)).lastInsertRowid,
  );
}

describe("key probe", () => {
  it("ties an untied entry without signing in", async () => {
    const e = entry();
    await probeEntryNow(e);
    expect(machineOfEntry(sqlite, e)).toBe(String(e));
    expect(authAttempts).toBe(0);
    expect(untiedEntries()).toEqual([]);
  });

  it("a new SSH port unties the entry, like a new address", async () => {
    const e = entry();
    await probeEntryNow(e);
    sqlite.prepare("UPDATE ssh_data SET ssh_port = 2222 WHERE id = ?").run(e);
    expect(machineOfEntry(sqlite, e)).toBeNull();
  });

  it("leaves entries behind a jump host or proxy, and non-SSH entries, to their own connections", () => {
    entry({ jump_hosts: '[{"hostId":3}]' });
    entry({ use_socks5: 1 });
    entry({ connection_type: "rdp" });
    entry({ enable_ssh: 0 });
    const direct = entry();
    expect(untiedEntries().map((e) => e.id)).toEqual([direct]);
  });

  it("asks a machine that didn't answer again only after a while", async () => {
    let t = 1_000;
    const probe = vi.fn(async () => false);
    const p = startKeyProbe({ list: () => [{ id: 1, ip: "10.9.9.9", port: 22 }], probe, now: () => t });
    p.stop();
    await p.first;
    expect(probe).toHaveBeenCalledTimes(1);
    await p.runOnce();
    expect(probe).toHaveBeenCalledTimes(1);
    t += 10 * 60_000;
    await p.runOnce();
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
