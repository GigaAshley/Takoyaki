/**
 * relay-isolation/store.ts — Takoyaki's own records behind relay isolation:
 * which machine each agent's relay account was created for, agent names seen
 * on a machine other than their own (for admins), and the openings.
 *
 * The agent record is the only source of "where does this agent live". A
 * machine reporting an agent never overrides it (see backfill.ts).
 */
import { eq } from "drizzle-orm";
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

export type AgentRecordSource = "birth" | "reactivate" | "backfill";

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

/** The machine a host row belongs to: every user's row for one box shares it. */
export async function machineIdForHostRow(hostId: number): Promise<string | null> {
  const rows = await db
    .select({ id: hosts.id, machineId: hosts.machineId })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .limit(1);
  if (rows.length === 0) return null;
  return String(rows[0].machineId ?? rows[0].id);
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
 * Record (or move) an agent's machine. Only Takoyaki's own account creation
 * paths call this with "birth"/"reactivate": those are the moments Takoyaki
 * itself decides where an account lives.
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

/** Insert a backfill record only if the agent has none (first claim wins). */
export async function recordBackfilledAgent(rec: Omit<AgentMachineRecord, "source">): Promise<boolean> {
  const result = await db
    .insert(relayAgentMachines)
    .values({ ...rec, source: "backfill", recordedAt: new Date().toISOString() })
    .onConflictDoNothing()
    .run();
  const inserted = result.changes > 0;
  if (inserted) {
    databaseLogger.info("relay isolation: existing agent recorded from its machine", {
      operation: "relay_isolation_agent_backfilled",
      mxid: rec.mxid,
      machineId: rec.machineId,
    });
    save("relay-isolation-agent-backfill");
  }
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
export async function noteAgentConflict(mxid: string, machineIds: readonly string[]): Promise<void> {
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
  save("relay-isolation-agent-conflict");
}

export async function listOpenings(): Promise<Opening[]> {
  const rows = await db.select().from(relayOpenings);
  const out: Opening[] = [];
  for (const r of rows) {
    if (r.kind === "all") out.push({ kind: "all" });
    else if (r.kind === "machine-machine" && r.a && r.b) out.push({ kind: "machine-machine", a: r.a, b: r.b });
    else if (r.kind === "agent-agent" && r.a && r.b) out.push({ kind: "agent-agent", a: r.a, b: r.b });
    else if (r.kind === "agent-machine" && r.a && r.b) out.push({ kind: "agent-machine", agent: r.a, machine: r.b });
  }
  return out;
}

export async function getSetting(key: string): Promise<string | null> {
  const rows = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
  return rows[0]?.value ?? null;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
  save(`relay-isolation-setting-${key}`);
}
