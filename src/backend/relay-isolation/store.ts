/**
 * relay-isolation/store.ts — Takoyaki's own records behind relay isolation:
 * which machine each agent's relay account was created for, agent names seen
 * on a machine other than their own (for admins), and the openings.
 *
 * The agent record is the only source of "where does this agent live". It is
 * written at birth, and once for agents that predate isolation by an admin
 * (initial-placement.ts). A machine reporting an agent never overrides it.
 *
 * Also the reach limit: the most different agents one agent may reach on the
 * relay in an hour (shape-relay-reach-limit).
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../database/db/index.js";
import {
  hosts,
  relayAgentConflicts,
  relayAgentMachines,
  relayOpenings,
  settings,
} from "../database/db/schema.js";
import { DatabaseSaveTrigger } from "../utils/database-save-trigger.js";
import { databaseLogger } from "../utils/logger.js";
import type { Opening } from "./reach.js";

/** birth: Takoyaki created it there. initial: the one-time step. admin: an admin settled a flagged name. */
export type AgentRecordSource = "birth" | "initial" | "admin";

export interface AgentMachineRecord {
  mxid: string;
  machineId: string;
  identityName: string;
  source: AgentRecordSource;
}

function save(reason: string): void {
  DatabaseSaveTrigger.forceSave(reason).catch((err: unknown) => {
    databaseLogger.warn("relay isolation: save failed (row is in memory; next save writes it)", {
      operation: "relay_isolation_save_failed",
      reason,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * The machine a host entry reached, known by its SSH key (host-trust/); null
 * until Takoyaki has connected through the entry.
 */
export async function machineIdForHostRow(hostId: number): Promise<string | null> {
  const rows = await db
    .select({ keyMachineId: hosts.keyMachineId })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .limit(1);
  if (rows.length === 0 || rows[0].keyMachineId === null) return null;
  return String(rows[0].keyMachineId);
}

export async function listAgentRecords(): Promise<AgentMachineRecord[]> {
  const rows = await db.select().from(relayAgentMachines);
  return rows.map((r) => ({
    mxid: r.mxid,
    machineId: r.machineId,
    identityName: r.identityName,
    source: r.source as AgentRecordSource,
  }));
}

export async function getAgentRecord(mxid: string): Promise<AgentMachineRecord | null> {
  const rows = await db.select().from(relayAgentMachines).where(eq(relayAgentMachines.mxid, mxid)).limit(1);
  if (rows.length === 0) return null;
  const r = rows[0];
  return { mxid: r.mxid, machineId: r.machineId, identityName: r.identityName, source: r.source as AgentRecordSource };
}

/**
 * Record (or move) an agent's machine. Agent birth calls this, the moment
 * Takoyaki itself decides where an account lives; so does an admin settling a
 * name the one-time step flagged (placement.ts).
 */
export async function recordAgentMachine(rec: AgentMachineRecord): Promise<void> {
  await db
    .insert(relayAgentMachines)
    .values({ ...rec, recordedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: relayAgentMachines.mxid,
      set: {
        machineId: rec.machineId,
        identityName: rec.identityName,
        source: rec.source,
        recordedAt: new Date().toISOString(),
      },
    });
  // A fresh decision by Takoyaki settles any earlier conflict over the name.
  await db.delete(relayAgentConflicts).where(eq(relayAgentConflicts.mxid, rec.mxid));
  databaseLogger.info("relay isolation: agent machine recorded", {
    operation: "relay_isolation_agent_recorded",
    mxid: rec.mxid,
    machineId: rec.machineId,
    source: rec.source,
  });
  save("relay-isolation-agent-record");
}

/** The admin's one-time placement: insert only if the agent has no record. */
/** `deferSave`: the caller saves once after many (each save writes the whole database). */
export async function recordInitialPlacement(
  rec: Omit<AgentMachineRecord, "source">,
  opts: { deferSave?: boolean } = {},
): Promise<boolean> {
  const result = await db
    .insert(relayAgentMachines)
    .values({ ...rec, source: "initial", recordedAt: new Date().toISOString() })
    .onConflictDoNothing()
    .run();
  const inserted = result.changes > 0;
  if (inserted && !opts.deferSave) save("relay-isolation-initial-placement");
  return inserted;
}

export interface AgentConflict {
  mxid: string;
  machineIds: string[];
  firstSeenAt: string;
}

export async function listAgentConflicts(): Promise<AgentConflict[]> {
  const rows = await db.select().from(relayAgentConflicts);
  return rows.map((r) => ({
    mxid: r.mxid,
    machineIds: parseMachines(r.machines),
    firstSeenAt: r.firstSeenAt,
  }));
}

function parseMachines(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Note that an agent name was seen on these machines; merges with what's stored. */
export async function noteAgentConflict(
  mxid: string,
  machineIds: readonly string[],
  opts: { deferSave?: boolean } = {},
): Promise<void> {
  const existing = await db.select().from(relayAgentConflicts).where(eq(relayAgentConflicts.mxid, mxid)).limit(1);
  const before = existing.length > 0 ? parseMachines(existing[0].machines) : [];
  const merged = [...new Set([...before, ...machineIds])].sort();
  if (existing.length > 0 && merged.length === before.length) return;
  await db
    .insert(relayAgentConflicts)
    .values({ mxid, machines: JSON.stringify(merged), firstSeenAt: new Date().toISOString() })
    .onConflictDoUpdate({ target: relayAgentConflicts.mxid, set: { machines: JSON.stringify(merged) } });
  databaseLogger.warn("relay isolation: agent name reported by more than one machine — left as recorded, flagged for admins", {
    operation: "relay_isolation_agent_conflict",
    mxid,
    machineIds: merged,
  });
  if (!opts.deferSave) save("relay-isolation-agent-conflict");
}

/** Save now, after writes made with `deferSave`. */
export function saveRelayIsolation(reason: string): void {
  save(reason);
}

export async function listOpenings(): Promise<Opening[]> {
  return (await listOpeningRows()).map((r) => r.opening);
}

export interface OpeningRow {
  id: number;
  opening: Opening;
  createdBy: string | null;
  createdAt: string;
}

function toOpening(kind: string, a: string | null, b: string | null): Opening | null {
  if (kind === "all") return { kind: "all" };
  if (!a || !b) return null;
  if (kind === "machine-machine") return { kind: "machine-machine", a, b };
  if (kind === "agent-agent") return { kind: "agent-agent", a, b };
  if (kind === "agent-machine") return { kind: "agent-machine", agent: a, machine: b };
  return null;
}

export async function listOpeningRows(): Promise<OpeningRow[]> {
  const rows = await db.select().from(relayOpenings);
  const out: OpeningRow[] = [];
  for (const r of rows.sort((x, y) => x.id - y.id)) {
    const opening = toOpening(r.kind, r.a, r.b);
    if (opening) out.push({ id: r.id, opening, createdBy: r.createdBy, createdAt: r.createdAt });
  }
  return out;
}

/** Stored ends of an opening. Two-way kinds keep their ends in one order so a duplicate is the same row. */
function storedEnds(o: Opening): { a: string | null; b: string | null } {
  switch (o.kind) {
    case "all":
      return { a: null, b: null };
    case "agent-machine":
      return { a: o.agent, b: o.machine };
    default:
      return o.a <= o.b ? { a: o.a, b: o.b } : { a: o.b, b: o.a };
  }
}

// Openings change one at a time, so two admins adding the same one at once
// can't both pass the duplicate check.
let openingsQueue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const next = openingsQueue.then(fn, fn);
  openingsQueue = next.catch(() => undefined);
  return next;
}

/** Add an opening; null when the same opening is already there. */
export function addOpening(o: Opening, createdBy: string): Promise<number | null> {
  return oneAtATime(() => insertOpening(o, createdBy));
}

async function insertOpening(o: Opening, createdBy: string): Promise<number | null> {
  const { a, b } = storedEnds(o);
  const existing = await db
    .select({ id: relayOpenings.id })
    .from(relayOpenings)
    .where(
      and(
        eq(relayOpenings.kind, o.kind),
        a === null ? isNull(relayOpenings.a) : eq(relayOpenings.a, a),
        b === null ? isNull(relayOpenings.b) : eq(relayOpenings.b, b),
      ),
    )
    .limit(1);
  if (existing.length > 0) return null;
  const result = await db
    .insert(relayOpenings)
    .values({ kind: o.kind, a, b, createdBy, createdAt: new Date().toISOString() })
    .run();
  save("relay-isolation-opening-added");
  return Number(result.lastInsertRowid);
}

/** Remove an opening; the removed one, or null when there was no such row. */
export function removeOpening(id: number): Promise<OpeningRow | null> {
  return oneAtATime(() => deleteOpening(id));
}

async function deleteOpening(id: number): Promise<OpeningRow | null> {
  const row = (await listOpeningRows()).find((r) => r.id === id) ?? null;
  if (!row) return null;
  await db.delete(relayOpenings).where(eq(relayOpenings.id, id));
  save("relay-isolation-opening-removed");
  return row;
}

export const REACH_LIMIT_DEFAULT = 10;
export const REACH_LIMIT_MIN = 1;
export const REACH_LIMIT_MAX = 100;
const REACH_LIMIT_SETTING = "relay_reach_limit";

export function isValidReachLimit(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= REACH_LIMIT_MIN && n <= REACH_LIMIT_MAX;
}

/** The reach limit in effect; the default when none was set or the stored one is unusable. */
export async function getReachLimit(): Promise<number> {
  const row = (await db.select().from(settings).where(eq(settings.key, REACH_LIMIT_SETTING)))[0];
  const n = row ? Number(row.value) : NaN;
  return isValidReachLimit(n) ? n : REACH_LIMIT_DEFAULT;
}

export async function setReachLimit(n: number): Promise<void> {
  if (!isValidReachLimit(n)) throw new RangeError(`reach limit must be a whole number from ${REACH_LIMIT_MIN} to ${REACH_LIMIT_MAX}`);
  await db
    .insert(settings)
    .values({ key: REACH_LIMIT_SETTING, value: String(n) })
    .onConflictDoUpdate({ target: settings.key, set: { value: String(n) } });
  save("relay-isolation-reach-limit");
}
