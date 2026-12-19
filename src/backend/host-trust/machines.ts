/**
 * host-trust/machines.ts — what a machine is: its SSH host key.
 *
 * Every host entry (an `ssh_data` row) that has shown Takoyaki the same key
 * belongs to the same machine, whatever address or account it uses. An entry
 * is tied to its machine the first time Takoyaki connects through it and sees
 * the key (the key comes before any password, so a wrong password doesn't
 * matter). An entry that has never connected is tied to nothing and counts as
 * access to nothing. Pointing an entry at a new address unties it.
 *
 * A tied entry that later shows a different key is refused, and the key waits
 * on the machine as pending until an admin accepts it (or keeps the old one).
 * Entries that still show the remembered key carry on. An untied entry that
 * shows a key some machine has pending is refused too: nobody gains access to
 * a machine through a key no admin has accepted.
 *
 * Machine ids: where possible a machine takes the old address-group id of
 * the first entry tied to it (`ssh_data.machine_id`), so records kept per
 * machine before this (outside-service grants, instance-wide sync state)
 * still point at the same box.
 *
 * Everything here runs synchronously on the SQLite handle, so two
 * connections seeing a new key at once can't create two machines.
 */
import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";

export interface PresentedKey {
  keyType: string;
  keyHex: string;
}

export type KeyVerdict =
  | { verdict: "ok"; machineId: number; tied: boolean }
  | { verdict: "changed"; machineId: number }
  | { verdict: "unconfirmed"; machineId: number };

interface MachineRow {
  id: number;
  key_type: string;
  key_hex: string;
  first_seen_at: string;
  last_seen_at: string | null;
  pending_key_type: string | null;
  pending_key_hex: string | null;
  pending_since: string | null;
  pending_entries: string | null;
}

/** Ids above this are never an entry id or an old address-group id. */
const FALLBACK_ID_BASE = 1_000_000_000;

export function applyHostTrustSchema(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS host_machines (
      id INTEGER PRIMARY KEY,
      key_type TEXT NOT NULL,
      key_hex TEXT NOT NULL UNIQUE,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT,
      pending_key_type TEXT,
      pending_key_hex TEXT,
      pending_since TEXT,
      pending_entries TEXT
    );
  `);
  try {
    sqlite.prepare("SELECT key_machine_id FROM ssh_data LIMIT 1").get();
  } catch {
    sqlite.exec("ALTER TABLE ssh_data ADD COLUMN key_machine_id INTEGER");
  }
  sqlite.exec("CREATE INDEX IF NOT EXISTS idx_ssh_data_key_machine ON ssh_data(key_machine_id)");
  // A new address may be a different box: forget the machine and the
  // per-entry key, so the next connection ties the entry afresh.
  const hasSshPort = (sqlite.prepare("PRAGMA table_info(ssh_data)").all() as Array<{ name: string }>).some(
    (c) => c.name === "ssh_port",
  );
  sqlite.exec(`
    CREATE TRIGGER IF NOT EXISTS ssh_data_key_machine_on_readdress
    AFTER UPDATE OF ip, port${hasSshPort ? ", ssh_port" : ""} ON ssh_data
    WHEN NOT (LOWER(TRIM(NEW.ip)) = LOWER(TRIM(OLD.ip)) AND NEW.port IS OLD.port${hasSshPort ? " AND NEW.ssh_port IS OLD.ssh_port" : ""})
    BEGIN
      UPDATE ssh_data SET key_machine_id = NULL, host_key_fingerprint = NULL, host_key_type = NULL
      WHERE id = NEW.id;
    END;
  `);
  carryOverRememberedKeys(sqlite);
}

/**
 * Entries that remembered a key under the old per-entry check are tied to
 * the machine with that key. One that disagrees with what the machine shows
 * now is caught as a changed key on its next connection.
 */
export function carryOverRememberedKeys(sqlite: Database, now: string = new Date().toISOString()): number {
  const rows = sqlite
    .prepare(
      `SELECT id, machine_id, host_key_fingerprint AS key_hex, host_key_type AS key_type
         FROM ssh_data
        WHERE key_machine_id IS NULL AND host_key_fingerprint IS NOT NULL AND host_key_fingerprint != ''
        ORDER BY id`,
    )
    .all() as Array<{ id: number; machine_id: number | null; key_hex: string; key_type: string | null }>;
  let tied = 0;
  const run = sqlite.transaction(() => {
    for (const r of rows) {
      const presented = { keyHex: r.key_hex.toLowerCase(), keyType: r.key_type || "unknown" };
      const existing = machineByKey(sqlite, presented.keyHex);
      const machineId = existing ? existing.id : createMachine(sqlite, r, presented, now);
      sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(machineId, r.id);
      tied++;
    }
  });
  run();
  return tied;
}

function machineByKey(sqlite: Database, keyHex: string): MachineRow | undefined {
  return sqlite.prepare("SELECT * FROM host_machines WHERE key_hex = ?").get(keyHex) as MachineRow | undefined;
}

function machineByPendingKey(sqlite: Database, keyHex: string): MachineRow | undefined {
  return sqlite.prepare("SELECT * FROM host_machines WHERE pending_key_hex = ? ORDER BY id LIMIT 1").get(keyHex) as
    | MachineRow
    | undefined;
}

function machineById(sqlite: Database, id: number): MachineRow | undefined {
  return sqlite.prepare("SELECT * FROM host_machines WHERE id = ?").get(id) as MachineRow | undefined;
}

function idInUse(sqlite: Database, id: number): boolean {
  return !!sqlite.prepare("SELECT 1 FROM host_machines WHERE id = ?").get(id);
}

function chooseMachineId(sqlite: Database, entry: { id: number; machine_id: number | null }): number {
  const legacy = entry.machine_id ?? entry.id;
  if (!idInUse(sqlite, legacy)) return legacy;
  if (!idInUse(sqlite, entry.id)) return entry.id;
  const max = (sqlite.prepare("SELECT MAX(id) AS m FROM host_machines").get() as { m: number | null }).m ?? 0;
  return Math.max(max + 1, FALLBACK_ID_BASE);
}

function createMachine(
  sqlite: Database,
  entry: { id: number; machine_id: number | null },
  key: PresentedKey,
  now: string,
): number {
  const id = chooseMachineId(sqlite, entry);
  sqlite
    .prepare("INSERT INTO host_machines (id, key_type, key_hex, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, key.keyType, key.keyHex, now, now);
  return id;
}

function addPending(sqlite: Database, m: MachineRow, key: PresentedKey, entryId: number | null, now: string): void {
  const sameKey = m.pending_key_hex === key.keyHex;
  const entries = sameKey ? parseIds(m.pending_entries) : [];
  if (entryId !== null && !entries.includes(entryId)) entries.push(entryId);
  sqlite
    .prepare(
      `UPDATE host_machines
          SET pending_key_type = ?, pending_key_hex = ?, pending_since = ?, pending_entries = ?
        WHERE id = ?`,
    )
    .run(key.keyType, key.keyHex, sameKey ? m.pending_since : now, JSON.stringify(entries), m.id);
}

function parseIds(raw: string | null): number[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x)) : [];
  } catch {
    return [];
  }
}

/**
 * The key an entry's connection is showing. Ties an untied entry, and
 * records a changed key as pending on its machine.
 */
export function checkEntryKey(
  sqlite: Database,
  entryId: number,
  presentedIn: PresentedKey,
  now: string = new Date().toISOString(),
): KeyVerdict | { verdict: "no-entry" } {
  const presented = { keyType: presentedIn.keyType, keyHex: presentedIn.keyHex.toLowerCase() };
  let out: KeyVerdict | { verdict: "no-entry" } = { verdict: "no-entry" };
  sqlite.transaction(() => {
    const entry = sqlite.prepare("SELECT id, machine_id, key_machine_id FROM ssh_data WHERE id = ?").get(entryId) as
      | { id: number; machine_id: number | null; key_machine_id: number | null }
      | undefined;
    if (!entry) return;
    const tiedTo = entry.key_machine_id !== null ? machineById(sqlite, entry.key_machine_id) : undefined;
    if (tiedTo) {
      if (tiedTo.key_hex === presented.keyHex) {
        sqlite.prepare("UPDATE host_machines SET last_seen_at = ? WHERE id = ?").run(now, tiedTo.id);
        out = { verdict: "ok", machineId: tiedTo.id, tied: false };
        return;
      }
      addPending(sqlite, tiedTo, presented, entry.id, now);
      out = { verdict: "changed", machineId: tiedTo.id };
      return;
    }
    const known = machineByKey(sqlite, presented.keyHex);
    if (known) {
      sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(known.id, entry.id);
      sqlite.prepare("UPDATE host_machines SET last_seen_at = ? WHERE id = ?").run(now, known.id);
      out = { verdict: "ok", machineId: known.id, tied: true };
      return;
    }
    const waiting = machineByPendingKey(sqlite, presented.keyHex);
    if (waiting) {
      addPending(sqlite, waiting, presented, entry.id, now);
      out = { verdict: "unconfirmed", machineId: waiting.id };
      return;
    }
    const id = createMachine(sqlite, entry, presented, now);
    sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(id, entry.id);
    out = { verdict: "ok", machineId: id, tied: true };
  })();
  return out;
}

/**
 * An admin accepts the key a machine has pending. If another machine already
 * has that key (the box was reached through a stale entry, or was re-keyed
 * to a key Takoyaki knew), this machine's entries join that one.
 */
export function acceptPendingKey(
  sqlite: Database,
  machineId: number,
  now: string = new Date().toISOString(),
): { accepted: false } | { accepted: true; machineId: number; mergedFrom?: number } {
  let out: { accepted: false } | { accepted: true; machineId: number; mergedFrom?: number } = { accepted: false };
  sqlite.transaction(() => {
    const m = machineById(sqlite, machineId);
    if (!m || !m.pending_key_hex) return;
    const other = machineByKey(sqlite, m.pending_key_hex);
    if (other && other.id !== m.id) {
      sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE key_machine_id = ?").run(other.id, m.id);
      sqlite.prepare("DELETE FROM host_machines WHERE id = ?").run(m.id);
      sqlite.prepare("UPDATE host_machines SET last_seen_at = ? WHERE id = ?").run(now, other.id);
      out = { accepted: true, machineId: other.id, mergedFrom: m.id };
      return;
    }
    // Untied entries that showed the pending key belong here once it's accepted.
    const waiting = parseIds(m.pending_entries);
    sqlite
      .prepare(
        `UPDATE host_machines
            SET key_type = ?, key_hex = ?, last_seen_at = ?,
                pending_key_type = NULL, pending_key_hex = NULL, pending_since = NULL, pending_entries = NULL
          WHERE id = ?`,
      )
      .run(m.pending_key_type ?? "unknown", m.pending_key_hex, now, m.id);
    for (const entryId of waiting) {
      sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ? AND key_machine_id IS NULL").run(m.id, entryId);
    }
    out = { accepted: true, machineId: m.id };
  })();
  return out;
}

/** An admin keeps the remembered key: the pending one is forgotten (and stays refused if shown again). */
export function keepRememberedKey(sqlite: Database, machineId: number): boolean {
  const result = sqlite
    .prepare(
      `UPDATE host_machines
          SET pending_key_type = NULL, pending_key_hex = NULL, pending_since = NULL, pending_entries = NULL
        WHERE id = ? AND pending_key_hex IS NOT NULL`,
    )
    .run(machineId);
  return result.changes > 0;
}

/** SHA256 fingerprint as `ssh-keygen -l` prints it. */
export function fingerprintOf(keyHex: string): string {
  const digest = createHash("sha256").update(Buffer.from(keyHex, "hex")).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

export interface MachineEntry {
  id: number;
  userId: string;
  name: string;
  address: string;
}

export interface MachineForAdmin {
  machineId: string;
  keyType: string;
  fingerprint: string;
  firstSeenAt: string;
  lastSeenAt: string | null;
  entries: MachineEntry[];
  /** Distinct addresses its entries reach it by; more than one gets a note. */
  addresses: string[];
  pending: null | { keyType: string; fingerprint: string; since: string; entryIds: number[] };
}

function addressOf(ip: string, port: number | null): string {
  const host = ip.trim().toLowerCase();
  return port && port !== 22 ? `${host}:${port}` : host;
}

export function listMachines(sqlite: Database): MachineForAdmin[] {
  const machines = sqlite.prepare("SELECT * FROM host_machines ORDER BY id").all() as MachineRow[];
  const entries = sqlite
    .prepare("SELECT id, user_id, name, ip, port, key_machine_id FROM ssh_data WHERE key_machine_id IS NOT NULL ORDER BY id")
    .all() as Array<{ id: number; user_id: string; name: string | null; ip: string; port: number | null; key_machine_id: number }>;
  const byMachine = new Map<number, typeof entries>();
  for (const e of entries) byMachine.set(e.key_machine_id, [...(byMachine.get(e.key_machine_id) ?? []), e]);
  return machines.map((m) => {
    const own = byMachine.get(m.id) ?? [];
    return {
      machineId: String(m.id),
      keyType: m.key_type,
      fingerprint: fingerprintOf(m.key_hex),
      firstSeenAt: m.first_seen_at,
      lastSeenAt: m.last_seen_at,
      entries: own.map((e) => ({ id: e.id, userId: e.user_id, name: e.name || `host ${e.id}`, address: addressOf(e.ip, e.port) })),
      addresses: [...new Set(own.map((e) => addressOf(e.ip, e.port)))].sort(),
      pending: m.pending_key_hex
        ? {
            keyType: m.pending_key_type ?? "unknown",
            fingerprint: fingerprintOf(m.pending_key_hex),
            since: m.pending_since ?? m.first_seen_at,
            entryIds: parseIds(m.pending_entries),
          }
        : null,
    };
  });
}

/** Entry id → its machine id (as a string), for entries tied to a machine. */
export function machineOfEntries(sqlite: Database): Map<number, string> {
  const rows = sqlite.prepare("SELECT id, key_machine_id FROM ssh_data WHERE key_machine_id IS NOT NULL").all() as Array<{
    id: number;
    key_machine_id: number;
  }>;
  return new Map(rows.map((r) => [r.id, String(r.key_machine_id)]));
}

export function machineOfEntry(sqlite: Database, entryId: number): string | null {
  const row = sqlite.prepare("SELECT key_machine_id FROM ssh_data WHERE id = ?").get(entryId) as
    | { key_machine_id: number | null }
    | undefined;
  return row?.key_machine_id != null ? String(row.key_machine_id) : null;
}

/** Machines with a key waiting for an admin, by id. */
export function unconfirmedMachineIds(sqlite: Database): Set<string> {
  const rows = sqlite.prepare("SELECT id FROM host_machines WHERE pending_key_hex IS NOT NULL").all() as Array<{ id: number }>;
  return new Set(rows.map((r) => String(r.id)));
}
