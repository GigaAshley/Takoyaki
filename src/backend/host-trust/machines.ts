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
  /** `recorded`: this sighting changed what waits for an admin (worth saving). */
  | { verdict: "changed"; machineId: number; recorded: boolean }
  | { verdict: "unconfirmed"; machineId: number; recorded: boolean }
  /**
   * The connection didn't go where the entry points (another address, or
   * straight to an entry that is reached through a jump host or proxy): it
   * says nothing about the entry's machine, so nothing is tied or recorded.
   */
  | { verdict: "unbound" };

/** Where a connection actually went, to compare with where its entry points. */
export interface SeenRoute {
  ip: string;
  port: number;
  /** True when the connection went straight to the address, not through the entry's jump host or proxy. */
  direct: boolean;
}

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
  rejected_keys: string | null;
  merged_into: number | null;
  cut_off_at: string | null;
  cut_off_by: string | null;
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
  for (const [column, type] of [
    ["rejected_keys", "TEXT"],
    ["merged_into", "INTEGER"],
    ["cut_off_at", "TEXT"],
    ["cut_off_by", "TEXT"],
  ] as const) {
    const has = (sqlite.prepare("PRAGMA table_info(host_machines)").all() as Array<{ name: string }>).some(
      (c) => c.name === column,
    );
    if (!has) sqlite.exec(`ALTER TABLE host_machines ADD COLUMN ${column} ${type}`);
  }
  try {
    sqlite.prepare("SELECT key_machine_id FROM ssh_data LIMIT 1").get();
  } catch {
    sqlite.exec("ALTER TABLE ssh_data ADD COLUMN key_machine_id INTEGER");
  }
  sqlite.exec("CREATE INDEX IF NOT EXISTS idx_ssh_data_key_machine ON ssh_data(key_machine_id)");
  // A new address or route may be a different box: forget the machine and
  // the per-entry key, so the next connection ties the entry afresh.
  const columns = new Set(
    (sqlite.prepare("PRAGMA table_info(ssh_data)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  const watched = ["ip", "port", "ssh_port", "jump_hosts", "use_socks5", "socks5_host", "socks5_port", "socks5_proxy_chain"].filter(
    (c) => columns.has(c),
  );
  const same = watched.map((c) => (c === "ip" ? "LOWER(TRIM(NEW.ip)) = LOWER(TRIM(OLD.ip))" : `NEW.${c} IS OLD.${c}`));
  sqlite.exec("DROP TRIGGER IF EXISTS ssh_data_key_machine_on_readdress");
  sqlite.exec(`
    CREATE TRIGGER ssh_data_key_machine_on_readdress
    AFTER UPDATE OF ${watched.join(", ")} ON ssh_data
    WHEN NOT (${same.join(" AND ")})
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
  return sqlite
    .prepare("SELECT * FROM host_machines WHERE pending_key_hex = ? AND merged_into IS NULL ORDER BY id LIMIT 1")
    .get(keyHex) as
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

/**
 * Records a key the machine showed that isn't its remembered one, for an
 * admin. Only the first such key waits: a different one while it waits is
 * refused without replacing it, so what an admin reads is what they accept.
 * A key an admin turned away stays turned away. Returns whether anything
 * changed.
 */
function addPending(sqlite: Database, m: MachineRow, key: PresentedKey, entryId: number | null, now: string): boolean {
  if (parseStrings(m.rejected_keys).includes(key.keyHex)) return false;
  if (m.pending_key_hex && m.pending_key_hex !== key.keyHex) return false;
  const entries = parseIds(m.pending_entries);
  const isNew = !m.pending_key_hex;
  if (!isNew && (entryId === null || entries.includes(entryId))) return false;
  if (entryId !== null && !entries.includes(entryId)) entries.push(entryId);
  sqlite
    .prepare(
      `UPDATE host_machines
          SET pending_key_type = ?, pending_key_hex = ?, pending_since = ?, pending_entries = ?
        WHERE id = ?`,
    )
    .run(key.keyType, key.keyHex, isNew ? now : m.pending_since, JSON.stringify(entries), m.id);
  return true;
}

function parseStrings(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function normalizeHost(ip: string): string {
  return ip.trim().replace(/^\[|\]$/g, "").toLowerCase();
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
 *
 * `seen` is where the connection actually went. When it isn't where the
 * entry points (another address or port, or straight to an entry that is
 * reached through a jump host or proxy), the key belongs to whatever answered
 * there, not to the entry's machine: nothing is tied or recorded.
 */
export function checkEntryKey(
  sqlite: Database,
  entryId: number,
  presentedIn: PresentedKey,
  now: string = new Date().toISOString(),
  seen?: SeenRoute,
): KeyVerdict | { verdict: "no-entry" } {
  const presented = { keyType: presentedIn.keyType, keyHex: presentedIn.keyHex.toLowerCase() };
  let out: KeyVerdict | { verdict: "no-entry" } = { verdict: "no-entry" };
  sqlite.transaction(() => {
    const entry = sqlite.prepare("SELECT * FROM ssh_data WHERE id = ?").get(entryId) as
      | {
          id: number;
          machine_id: number | null;
          key_machine_id: number | null;
          ip: string;
          port: number | null;
          ssh_port?: number | null;
          jump_hosts?: string | null;
          use_socks5?: number | null;
        }
      | undefined;
    if (!entry) return;
    if (seen) {
      const ports = new Set([entry.port, entry.ssh_port].filter((p): p is number => typeof p === "number"));
      if (ports.size === 0) ports.add(22);
      const routed = !!entry.use_socks5 || !!(entry.jump_hosts && entry.jump_hosts !== "[]" && entry.jump_hosts.trim() !== "");
      if (normalizeHost(seen.ip) !== normalizeHost(entry.ip) || !ports.has(seen.port) || (seen.direct && routed)) {
        out = { verdict: "unbound" };
        return;
      }
    }
    const tiedTo = entry.key_machine_id !== null ? machineById(sqlite, entry.key_machine_id) : undefined;
    if (tiedTo && tiedTo.merged_into === null) {
      if (tiedTo.key_hex === presented.keyHex) {
        sqlite.prepare("UPDATE host_machines SET last_seen_at = ? WHERE id = ?").run(now, tiedTo.id);
        out = { verdict: "ok", machineId: tiedTo.id, tied: false };
        return;
      }
      const recorded = addPending(sqlite, tiedTo, presented, entry.id, now);
      out = { verdict: "changed", machineId: tiedTo.id, recorded };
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
      const recorded = addPending(sqlite, waiting, presented, entry.id, now);
      out = { verdict: "unconfirmed", machineId: waiting.id, recorded };
      return;
    }
    const id = createMachine(sqlite, entry, presented, now);
    sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(id, entry.id);
    out = { verdict: "ok", machineId: id, tied: true };
  })();
  return out;
}

/**
 * Records kept per machine elsewhere: when two machines become one, the
 * merged one's rows move to the survivor. [table, machine column, other key
 * columns (for rows the survivor already has)].
 */
const PER_MACHINE_TABLES: ReadonlyArray<{ table: string; column: string; keys: string[] }> = [
  { table: "relay_agent_machines", column: "machine_id", keys: ["mxid"] },
  { table: "agent_service_grants", column: "machine_id", keys: ["service"] },
  { table: "agent_service_named_connection_grants", column: "machine_id", keys: ["connection_id"] },
];

function tableExists(sqlite: Database, table: string): boolean {
  return !!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

function moveRecords(sqlite: Database, from: number, to: number): void {
  const a = String(from);
  const b = String(to);
  for (const { table, column, keys } of PER_MACHINE_TABLES) {
    if (!tableExists(sqlite, table)) continue;
    const clash = keys.map((k) => `s.${k} = ${table}.${k}`).join(" AND ");
    // Where the survivor already has the same record, it keeps its own.
    sqlite
      .prepare(
        `DELETE FROM ${table} WHERE ${column} = ? AND EXISTS (SELECT 1 FROM ${table} s WHERE s.${column} = ? AND ${clash})`,
      )
      .run(a, b);
    sqlite.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(b, a);
  }
  // Openings naming the merged machine now name the survivor.
  if (tableExists(sqlite, "relay_openings")) {
    sqlite.prepare("UPDATE relay_openings SET a = ? WHERE a = ? AND kind = 'machine-machine'").run(b, a);
    sqlite.prepare("UPDATE relay_openings SET b = ? WHERE b = ? AND kind IN ('machine-machine', 'agent-machine')").run(b, a);
  }
}

export type AcceptResult =
  | { accepted: false; reason: "nothing-waiting" | "key-differs" }
  | { accepted: true; machineId: number; mergedFrom?: number };

/**
 * An admin accepts the key a machine has pending. `expectedKeyHex` is the key
 * the admin was shown: if what's waiting is anything else, nothing happens.
 * If another machine already has that key, this machine's entries and
 * records join that one, and this machine's id is never used again.
 */
export function acceptPendingKey(
  sqlite: Database,
  machineId: number,
  expectedKeyHex: string,
  now: string = new Date().toISOString(),
): AcceptResult {
  let out: AcceptResult = { accepted: false, reason: "nothing-waiting" };
  sqlite.transaction(() => {
    const m = machineById(sqlite, machineId);
    if (!m || m.merged_into !== null || !m.pending_key_hex) return;
    if (m.pending_key_hex !== expectedKeyHex.toLowerCase()) {
      out = { accepted: false, reason: "key-differs" };
      return;
    }
    const waiting = parseIds(m.pending_entries);
    const other = machineByKey(sqlite, m.pending_key_hex);
    if (other && other.id !== m.id) {
      sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE key_machine_id = ?").run(other.id, m.id);
      moveRecords(sqlite, m.id, other.id);
      // A cut-off stays in force on the machine the two become.
      if (m.cut_off_at) {
        sqlite
          .prepare("UPDATE host_machines SET cut_off_at = COALESCE(cut_off_at, ?), cut_off_by = COALESCE(cut_off_by, ?) WHERE id = ?")
          .run(m.cut_off_at, m.cut_off_by, other.id);
      }
      // Kept, so its id is never handed to another box (which would inherit
      // anything still filed under it).
      sqlite
        .prepare(
          `UPDATE host_machines
              SET merged_into = ?, key_hex = ?, pending_key_type = NULL, pending_key_hex = NULL,
                  pending_since = NULL, pending_entries = NULL
            WHERE id = ?`,
        )
        .run(other.id, `merged:${m.id}`, m.id);
      sqlite.prepare("UPDATE host_machines SET last_seen_at = ? WHERE id = ?").run(now, other.id);
      for (const entryId of waiting) {
        sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ? AND key_machine_id IS NULL").run(other.id, entryId);
      }
      out = { accepted: true, machineId: other.id, mergedFrom: m.id };
      return;
    }
    // Untied entries that showed the pending key belong here once it's accepted.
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

/**
 * An admin keeps the remembered key: the pending one is turned away for good
 * (refused quietly whenever it shows again). `expectedKeyHex` as for accept.
 */
export function keepRememberedKey(sqlite: Database, machineId: number, expectedKeyHex: string): boolean {
  let done = false;
  sqlite.transaction(() => {
    const m = machineById(sqlite, machineId);
    if (!m || !m.pending_key_hex || m.pending_key_hex !== expectedKeyHex.toLowerCase()) return;
    const rejected = [...new Set([...parseStrings(m.rejected_keys), m.pending_key_hex])];
    sqlite
      .prepare(
        `UPDATE host_machines
            SET rejected_keys = ?, pending_key_type = NULL, pending_key_hex = NULL, pending_since = NULL, pending_entries = NULL
          WHERE id = ?`,
      )
      .run(JSON.stringify(rejected), m.id);
    done = true;
  })();
  return done;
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
  /** An admin cut the machine off: no door, so its agents reach neither the relay nor services. */
  cutOff: null | { at: string; by: string | null };
  pending: null | {
    keyType: string;
    /** What accepting or keeping must name, so the admin acts on the key they saw. */
    keyHex: string;
    fingerprint: string;
    since: string;
    entryIds: number[];
    /** Another machine already known by this key: accepting makes the two one. */
    mergesWith: string | null;
  };
}

function addressOf(ip: string, port: number | null): string {
  const host = ip.trim().toLowerCase();
  return port && port !== 22 ? `${host}:${port}` : host;
}

export function listMachines(sqlite: Database): MachineForAdmin[] {
  const machines = sqlite.prepare("SELECT * FROM host_machines WHERE merged_into IS NULL ORDER BY id").all() as MachineRow[];
  const entries = sqlite
    .prepare("SELECT id, user_id, name, ip, port, key_machine_id FROM ssh_data WHERE key_machine_id IS NOT NULL ORDER BY id")
    .all() as Array<{ id: number; user_id: string; name: string | null; ip: string; port: number | null; key_machine_id: number }>;
  const byMachine = new Map<number, typeof entries>();
  for (const e of entries) byMachine.set(e.key_machine_id, [...(byMachine.get(e.key_machine_id) ?? []), e]);
  const byKey = new Map(machines.map((m) => [m.key_hex, m]));
  const out: MachineForAdmin[] = [];
  for (const m of machines) {
    const own = byMachine.get(m.id) ?? [];
    // A machine no entry reaches any more has nothing to show or accept.
    if (own.length === 0) continue;
    const mergesWith = m.pending_key_hex ? byKey.get(m.pending_key_hex) : undefined;
    out.push({
      machineId: String(m.id),
      keyType: m.key_type,
      fingerprint: fingerprintOf(m.key_hex),
      firstSeenAt: m.first_seen_at,
      lastSeenAt: m.last_seen_at,
      entries: own.map((e) => ({ id: e.id, userId: e.user_id, name: e.name || `host ${e.id}`, address: addressOf(e.ip, e.port) })),
      addresses: [...new Set(own.map((e) => addressOf(e.ip, e.port)))].sort(),
      cutOff: m.cut_off_at ? { at: m.cut_off_at, by: m.cut_off_by ?? null } : null,
      pending: m.pending_key_hex
        ? {
            keyType: m.pending_key_type ?? "unknown",
            keyHex: m.pending_key_hex,
            fingerprint: fingerprintOf(m.pending_key_hex),
            since: m.pending_since ?? m.first_seen_at,
            entryIds: parseIds(m.pending_entries),
            mergesWith: mergesWith && mergesWith.id !== m.id ? String(mergesWith.id) : null,
          }
        : null,
    });
  }
  return out;
}

export function machineOfEntry(sqlite: Database, entryId: number): string | null {
  const row = sqlite.prepare("SELECT key_machine_id FROM ssh_data WHERE id = ?").get(entryId) as
    | { key_machine_id: number | null }
    | undefined;
  return row?.key_machine_id != null ? String(row.key_machine_id) : null;
}

/**
 * Cut a machine off, or reconnect it. A cut-off machine gets no door
 * (doors/), so its agents reach neither the relay nor services. False when
 * there's no such machine (or it was merged into another).
 */
export function setCutOff(sqlite: Database, machineId: number, cutOff: boolean, by: string | null, now: string = new Date().toISOString()): boolean {
  const result = cutOff
    ? sqlite
        .prepare("UPDATE host_machines SET cut_off_at = COALESCE(cut_off_at, ?), cut_off_by = COALESCE(cut_off_by, ?) WHERE id = ? AND merged_into IS NULL")
        .run(now, by, machineId)
    : sqlite.prepare("UPDATE host_machines SET cut_off_at = NULL, cut_off_by = NULL WHERE id = ? AND merged_into IS NULL").run(machineId);
  return result.changes > 0;
}

/** Machines with a changed key waiting for an admin. */
export function machinesWithWaitingKey(sqlite: Database): Set<string> {
  const rows = sqlite.prepare("SELECT id FROM host_machines WHERE pending_key_hex IS NOT NULL AND merged_into IS NULL").all() as Array<{ id: number }>;
  return new Set(rows.map((r) => String(r.id)));
}

/** Machines an admin has cut off. */
export function cutOffMachineIds(sqlite: Database): Set<string> {
  const rows = sqlite.prepare("SELECT id FROM host_machines WHERE cut_off_at IS NOT NULL").all() as Array<{ id: number }>;
  return new Set(rows.map((r) => String(r.id)));
}

/** Every machine id ever handed out, merged ones included. */
export function claimedMachineIds(sqlite: Database): Set<number> {
  const rows = sqlite.prepare("SELECT id FROM host_machines").all() as Array<{ id: number }>;
  return new Set(rows.map((r) => r.id));
}
