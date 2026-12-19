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
  claimedMachineIds,
  machineOfEntry,
  setCutOff,
  cutOffMachineIds,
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
    expect(listMachines(sqlite)).toEqual([]);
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
    expect(checkEntryKey(sqlite, a, K2, "2026-12-19T10:00:00Z")).toEqual({ verdict: "changed", machineId: a, recorded: true });
    // Seen again: still refused, nothing new to record.
    expect(checkEntryKey(sqlite, a, K2)).toEqual({ verdict: "changed", machineId: a, recorded: false });
    expect(checkEntryKey(sqlite, b, K1).verdict).toBe("ok");
    const [m] = listMachines(sqlite);
    expect(m.pending).toEqual({
      keyType: "ssh-ed25519",
      keyHex: "bb22",
      fingerprint: fingerprintOf("bb22"),
      since: "2026-12-19T10:00:00Z",
      entryIds: [a],
      mergesWith: null,
    });
    // The entry stays on its machine meanwhile.
    expect(machineOfEntry(sqlite, a)).toBe(String(a));
  });

  it("an untied entry showing a pending key is refused and gains nothing", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K2);
    const late = entry("carl", "10.0.0.1");
    expect(checkEntryKey(sqlite, late, K2)).toEqual({ verdict: "unconfirmed", machineId: a, recorded: true });
    expect(machineOfEntry(sqlite, late)).toBeNull();
  });

  it("accepting it lets everyone through again, and ties the entries that were waiting", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K2);
    const late = entry("carl", "10.0.0.1");
    checkEntryKey(sqlite, late, K2);
    expect(acceptPendingKey(sqlite, a, "BB22")).toEqual({ accepted: true, machineId: a });
    expect(checkEntryKey(sqlite, a, K2).verdict).toBe("ok");
    expect(machineOfEntry(sqlite, late)).toBe(String(a));
    expect(listMachines(sqlite)[0].pending).toBeNull();
    // The old key is now the changed one.
    expect(checkEntryKey(sqlite, a, K1).verdict).toBe("changed");
  });

  it("accepting a key another machine already has merges the two", () => {
    const a = entry("ana", "10.0.0.1");
    const b = entry("bob", "10.0.0.2");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K2);
    checkEntryKey(sqlite, a, K2);
    expect(listMachines(sqlite).find((m) => m.machineId === String(a))?.pending?.mergesWith).toBe(String(b));
    expect(acceptPendingKey(sqlite, a, "bb22")).toEqual({ accepted: true, machineId: b, mergedFrom: a });
    expect(machineOfEntry(sqlite, a)).toBe(String(b));
    expect(listMachines(sqlite).map((m) => m.machineId)).toEqual([String(b)]);
    // The merged machine's id is never handed out again.
    expect(claimedMachineIds(sqlite)).toEqual(new Set([a, b]));
  });

  it("merging moves the merged machine's records to the survivor", () => {
    sqlite.exec(`
      CREATE TABLE relay_agent_machines (mxid TEXT PRIMARY KEY, machine_id TEXT NOT NULL);
      CREATE TABLE agent_service_grants (service TEXT NOT NULL, machine_id TEXT NOT NULL, PRIMARY KEY (service, machine_id));
      CREATE TABLE relay_openings (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, a TEXT, b TEXT);
    `);
    const a = entry("ana", "10.0.0.1");
    const b = entry("bob", "10.0.0.2");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K2);
    sqlite.exec(`
      INSERT INTO relay_agent_machines VALUES ('@x:s', '${a}'), ('@y:s', '${b}');
      INSERT INTO agent_service_grants VALUES ('phone', '${a}'), ('phone', '${b}'), ('image', '${a}');
      INSERT INTO relay_openings (kind, a, b) VALUES ('machine-machine', '${a}', '99'), ('agent-machine', '@z:s', '${a}');
    `);
    checkEntryKey(sqlite, a, K2);
    acceptPendingKey(sqlite, a, "bb22");
    const all = (q: string) => sqlite.prepare(q).all();
    expect(all("SELECT mxid, machine_id FROM relay_agent_machines ORDER BY mxid")).toEqual([
      { mxid: "@x:s", machine_id: String(b) },
      { mxid: "@y:s", machine_id: String(b) },
    ]);
    expect(all("SELECT service, machine_id FROM agent_service_grants ORDER BY service")).toEqual([
      { service: "image", machine_id: String(b) },
      { service: "phone", machine_id: String(b) },
    ]);
    expect(all("SELECT a, b FROM relay_openings ORDER BY id")).toEqual([
      { a: String(b), b: "99" },
      { a: "@z:s", b: String(b) },
    ]);
  });

  it("only the key the admin was shown is accepted", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K2);
    expect(acceptPendingKey(sqlite, a, "cc33")).toEqual({ accepted: false, reason: "key-differs" });
    expect(checkEntryKey(sqlite, a, K2).verdict).toBe("changed");
  });

  it("a different key while one waits doesn't replace it", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K2);
    expect(checkEntryKey(sqlite, a, K3)).toEqual({ verdict: "changed", machineId: a, recorded: false });
    expect(listMachines(sqlite)[0].pending?.keyHex).toBe("bb22");
  });

  it("keeping the remembered key forgets the pending one, which stays refused", () => {
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, a, K3);
    expect(keepRememberedKey(sqlite, a, "bb22")).toBe(false);
    expect(keepRememberedKey(sqlite, a, "cc33")).toBe(true);
    expect(listMachines(sqlite)[0].pending).toBeNull();
    // Turned away for good: refused again, but it doesn't come back to wait.
    expect(checkEntryKey(sqlite, a, K3)).toEqual({ verdict: "changed", machineId: a, recorded: false });
    expect(listMachines(sqlite)[0].pending).toBeNull();
    expect(acceptPendingKey(sqlite, 12345, "cc33")).toEqual({ accepted: false, reason: "nothing-waiting" });
  });
});

describe("where the connection actually went", () => {
  it("a connection to another address says nothing about the entry's machine", () => {
    const e = entry("ana", "10.0.0.1");
    expect(checkEntryKey(sqlite, e, K1, undefined, { ip: "203.0.113.9", port: 22, direct: true })).toEqual({ verdict: "unbound" });
    expect(machineOfEntry(sqlite, e)).toBeNull();
    checkEntryKey(sqlite, e, K1, undefined, { ip: " 10.0.0.1 ", port: 22, direct: true });
    expect(machineOfEntry(sqlite, e)).toBe(String(e));
    // Nor does it put a key waiting on the entry's machine.
    expect(checkEntryKey(sqlite, e, K2, undefined, { ip: "10.0.0.1", port: 2222, direct: true })).toEqual({ verdict: "unbound" });
    expect(listMachines(sqlite)[0].pending).toBeNull();
  });

  it("going straight to an entry reached through a jump host or proxy counts for nothing", () => {
    sqlite.exec("ALTER TABLE ssh_data ADD COLUMN jump_hosts TEXT; ALTER TABLE ssh_data ADD COLUMN use_socks5 INTEGER");
    const viaJump = entry("ana", "192.168.1.10");
    sqlite.prepare("UPDATE ssh_data SET jump_hosts = ? WHERE id = ?").run('[{"hostId":7}]', viaJump);
    expect(checkEntryKey(sqlite, viaJump, K1, undefined, { ip: "192.168.1.10", port: 22, direct: true })).toEqual({
      verdict: "unbound",
    });
    expect(checkEntryKey(sqlite, viaJump, K1, undefined, { ip: "192.168.1.10", port: 22, direct: false }).verdict).toBe("ok");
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

  it("a new jump host or proxy unties it too", () => {
    freshDb();
    sqlite.exec("ALTER TABLE ssh_data ADD COLUMN jump_hosts TEXT; ALTER TABLE ssh_data ADD COLUMN use_socks5 INTEGER");
    applyHostTrustSchema(sqlite);
    const a = entry("ana", "10.0.0.1");
    checkEntryKey(sqlite, a, K1);
    sqlite.prepare("UPDATE ssh_data SET jump_hosts = ? WHERE id = ?").run('[{"hostId":3}]', a);
    expect(machineOfEntry(sqlite, a)).toBeNull();
    checkEntryKey(sqlite, a, K1);
    sqlite.prepare("UPDATE ssh_data SET use_socks5 = 1 WHERE id = ?").run(a);
    expect(machineOfEntry(sqlite, a)).toBeNull();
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

  it("a cut-off survives a merge, and only live machines can be cut off", () => {
    const a = entry("ana", "10.0.0.1");
    const b = entry("bob", "10.0.0.2");
    checkEntryKey(sqlite, a, K1);
    checkEntryKey(sqlite, b, K2);
    expect(setCutOff(sqlite, a, true, "ann")).toBe(true);
    expect(listMachines(sqlite).find((m) => m.machineId === String(a))?.cutOff).toMatchObject({ by: "ann" });
    checkEntryKey(sqlite, a, K2);
    acceptPendingKey(sqlite, a, "bb22");
    expect(cutOffMachineIds(sqlite)).toEqual(new Set([String(a), String(b)]));
    expect(setCutOff(sqlite, a, false, null)).toBe(false);
    expect(setCutOff(sqlite, b, false, null)).toBe(true);
    expect(setCutOff(sqlite, 424242, true, null)).toBe(false);
  });
});
