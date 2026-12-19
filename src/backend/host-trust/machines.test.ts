import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { applyMachineIdSchema } from "../database/db/machine-id-migration.js";
import {
  acceptPendingKey,
  applyHostTrustSchema,
  checkEntryKey,
  fingerprintOf,
  keepRememberedKey,
  listMachines,
  machineOfEntries,
  machineOfEntry,
  unconfirmedMachineIds,
} from "./machines.js";

let sqlite: Database.Database;

const K1 = { keyType: "ssh-ed25519", keyHex: "aa11" };
const K2 = { keyType: "ssh-ed25519", keyHex: "bb22" };
const K3 = { keyType: "ssh-ed25519", keyHex: "cc33" };

function entry(userId: string, ip: string, opts: { port?: number; key?: string; name?: string } = {}): number {
  return Number(
    sqlite
      .prepare("INSERT INTO ssh_data (user_id, name, ip, port, host_key_fingerprint, host_key_type) VALUES (?, ?, ?, ?, ?, ?)")
      .run(userId, opts.name ?? `${userId}@${ip}`, ip, opts.port ?? 22, opts.key ?? null, opts.key ? "ssh-ed25519" : null)
      .lastInsertRowid,
  );
}

function freshDb(): void {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE ssh_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT,
      ip TEXT NOT NULL,
      port INTEGER NOT NULL,
      host_key_fingerprint TEXT,
      host_key_type TEXT
    );
  `);
  applyMachineIdSchema(sqlite);
}

beforeEach(() => {
  freshDb();
  applyHostTrustSchema(sqlite);
});

describe("tying entries to machines by key", () => {
  it("an entry that never connected belongs to no machine", () => {
    const e = entry("ana", "10.0.0.1");
    expect(machineOfEntry(sqlite, e)).toBeNull();
    expect(machineOfEntries(sqlite).size).toBe(0);
  });

  it("the first key seen makes the machine, keeping the old address-group id", () => {
    const first = entry("ana", "10.0.0.1");
    const second = entry("bob", "10.0.0.1");
    expect(checkEntryKey(sqlite, second, K1)).toEqual({ verdict: "ok", machineId: first, tied: true });
    expect(checkEntryKey(sqlite, first, K1)).toEqual({ verdict: "ok", machineId: first, tied: true });
    expect(checkEntryKey(sqlite, first, K1)).toEqual({ verdict: "ok", machineId: first, tied: false });
  });

  it("one box at two addresses is one machine, and shows both addresses", () => {
    const a = entry("ana", "100.64.0.1");
    const b = entry("ana", "192.168.1.5");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K1);
    expect(machineOfEntry(sqlite, b)).toBe(String(a));
    expect(listMachines(sqlite)[0].addresses).toEqual(["100.64.0.1", "192.168.1.5"]);
  });

  it("two boxes sharing an address behind different jump hosts are two machines", () => {
    const a = entry("ana", "192.168.1.10");
    const b = entry("bob", "192.168.1.10");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K2);
    expect(machineOfEntry(sqlite, a)).toBe(String(a));
    expect(machineOfEntry(sqlite, b)).toBe(String(b));
  });

  it("the account an entry signs in as doesn't matter", () => {
    // Same box, whatever login: only the key counts.
    const a = entry("ana", "10.0.0.1");
    const b = entry("ana", "10.0.0.1", { port: 22 });
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K1);
    expect(machineOfEntry(sqlite, a)).toBe(machineOfEntry(sqlite, b));
  });

  it("an unknown entry gets no verdict", () => {
    expect(checkEntryKey(sqlite, 999, K1)).toEqual({ verdict: "no-entry" });
  });
});

describe("a changed key", () => {
  it("is refused, waits on the machine, and only for entries that see it", () => {
    const a = entry("ana", "10.0.0.1");
    const b = entry("bob", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K1);
    expect(checkEntryKey(sqlite, a, K2, "2026-12-19T10:00:00Z")).toEqual({ verdict: "changed", machineId: a });
    expect(checkEntryKey(sqlite, b, K1).verdict).toBe("ok");
    const [m] = listMachines(sqlite);
    expect(m.pending).toEqual({ keyType: "ssh-ed25519", fingerprint: fingerprintOf("bb22"), since: "2026-12-19T10:00:00Z", entryIds: [a] });
    expect(unconfirmedMachineIds(sqlite)).toEqual(new Set([String(a)]));
    // The entry stays on its machine meanwhile.
    expect(machineOfEntry(sqlite, a)).toBe(String(a));
  });

  it("an untied entry showing a pending key is refused and gains nothing", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K2);
    const late = entry("carl", "10.0.0.1");
    expect(checkEntryKey(sqlite, late, K2)).toEqual({ verdict: "unconfirmed", machineId: a });
    expect(machineOfEntry(sqlite, late)).toBeNull();
  });

  it("accepting it lets everyone through again, and ties the entries that were waiting", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K2);
    const late = entry("carl", "10.0.0.1");
    checkEntryKey(sqlite, late, K2);
    expect(acceptPendingKey(sqlite, a)).toEqual({ accepted: true, machineId: a });
    expect(checkEntryKey(sqlite, a, K2).verdict).toBe("ok");
    expect(machineOfEntry(sqlite, late)).toBe(String(a));
    expect(unconfirmedMachineIds(sqlite).size).toBe(0);
    // The old key is now the changed one.
    expect(checkEntryKey(sqlite, a, K1).verdict).toBe("changed");
  });

  it("accepting a key another machine already has merges the two", () => {
    const a = entry("ana", "10.0.0.1");
    const b = entry("bob", "10.0.0.2");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K2);
    checkEntryKey(sqlite, a, K2);
    expect(acceptPendingKey(sqlite, a)).toEqual({ accepted: true, machineId: b, mergedFrom: a });
    expect(machineOfEntry(sqlite, a)).toBe(String(b));
    expect(listMachines(sqlite).map((m) => m.machineId)).toEqual([String(b)]);
  });

  it("keeping the remembered key forgets the pending one, which stays refused", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K3);
    expect(keepRememberedKey(sqlite, a)).toBe(true);
    expect(listMachines(sqlite)[0].pending).toBeNull();
    expect(checkEntryKey(sqlite, a, K3).verdict).toBe("changed");
    expect(acceptPendingKey(sqlite, 12345)).toEqual({ accepted: false });
  });
});

describe("pointing an entry at a new address", () => {
  it("unties it and forgets its old key", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    sqlite.prepare("UPDATE ssh_data SET ip = ? WHERE id = ?").run("10.0.0.9", a);
    expect(machineOfEntry(sqlite, a)).toBeNull();
    // Same address in another case is not a move.
    checkEntryKey(sqlite, a, K1);
    sqlite.prepare("UPDATE ssh_data SET ip = ? WHERE id = ?").run(" 10.0.0.9 ".toUpperCase(), a);
    expect(machineOfEntry(sqlite, a)).toBe(String(a));
  });
});

describe("the upgrade", () => {
  it("keys remembered per entry carry over, grouped by key", () => {
    freshDb();
    const a = entry("ana", "10.0.0.1", { key: "AA11" });
    const b = entry("bob", "10.0.0.1", { key: "aa11" });
    const c = entry("carl", "10.0.0.3");
    applyHostTrustSchema(sqlite);
    expect(machineOfEntry(sqlite, a)).toBe(String(a));
    expect(machineOfEntry(sqlite, b)).toBe(String(a));
    expect(machineOfEntry(sqlite, c)).toBeNull();
    // Running again changes nothing.
    applyHostTrustSchema(sqlite);
    expect(listMachines(sqlite)).toHaveLength(1);
  });

  it("a carried-over key the machine no longer shows is a changed key", () => {
    freshDb();
    const a = entry("ana", "10.0.0.1", { key: "aa11" });
    applyHostTrustSchema(sqlite);
    expect(checkEntryKey(sqlite, a, K2).verdict).toBe("changed");
  });
});

describe("fingerprints", () => {
  it("match ssh-keygen's SHA256 form", () => {
    expect(fingerprintOf("00")).toBe("SHA256:bjQLnP+zepicpUTmu3gKLHiQHT+zNzh2hRGjBhevoB0");
  });
});
