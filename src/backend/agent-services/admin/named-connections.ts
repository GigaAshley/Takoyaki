/**
 * agent-services/admin/named-connections.ts — a service's named connections
 * (e.g. postgres-query's databases), and which machines may use each.
 *
 * The admin names each connection and may write a note for agents. The
 * connection itself (e.g. a connection string) is a key in the key store,
 * CONNECTION_<id>, so it is kept like every other key (the database or AWS
 * Parameter Store) and never returned by any route. Renaming keeps the key
 * and the machines; removing drops the machines and deletes the key.
 *
 * A machine may use a connection only when it's ticked for it. A machine
 * switched off loses its ticks (onServiceSwitchedOff), so one switched on
 * starts with nothing ticked, unless the service has exactly one
 * connection (onServiceSwitchedOn).
 */

import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { agentServiceNamedConnectionGrants, agentServiceNamedConnections } from "../../database/db/schema.js";
import { systemLogger } from "../../utils/logger.js";
import { CONNECTION_NAME_RE, type ServiceDefinition } from "../engine/types.js";
import { enabledMachines } from "./grants.js";
import type { InstanceKeyStore } from "./key-store.js";
import { persist } from "./persist.js";

export const CONNECTION_NAME_RULE = "letters, numbers and dashes (up to 40), starting with a letter or number";
export const MAX_NOTE_LENGTH = 200;

export interface NamedConnection {
  id: number;
  service: string;
  name: string;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Why a change was refused, for the admin. */
export class NamedConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NamedConnectionError";
  }
}

export const keyNameFor = (id: number) => `CONNECTION_${id}`;

const isUniqueClash = (err: unknown) => /UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err));

export async function listConnections(service: string): Promise<NamedConnection[]> {
  const rows = await getDb()
    .select()
    .from(agentServiceNamedConnections)
    .where(eq(agentServiceNamedConnections.service, service));
  return rows
    .map((r) => ({ id: r.id, service: r.service, name: r.name, note: r.note, createdAt: r.createdAt, updatedAt: r.updatedAt }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

export async function getConnection(service: string, id: number): Promise<NamedConnection | null> {
  return (await listConnections(service)).find((c) => c.id === id) ?? null;
}

function checkName(name: string): string {
  const n = name.trim();
  if (!CONNECTION_NAME_RE.test(n)) throw new NamedConnectionError(`The name must be ${CONNECTION_NAME_RULE}.`);
  return n;
}

function checkNote(note: string | null | undefined): string | null {
  const n = (note ?? "").trim().replace(/\s+/g, " ");
  if (n.length > MAX_NOTE_LENGTH) throw new NamedConnectionError(`The note must be at most ${MAX_NOTE_LENGTH} characters.`);
  return n || null;
}

async function assertNameFree(service: string, name: string, except: number | null): Promise<void> {
  const clash = (await listConnections(service)).find((c) => c.id !== except && c.name.toLowerCase() === name.toLowerCase());
  if (clash) throw new NamedConnectionError(`There's already one called ${clash.name}.`);
}

/** Adds a connection: the row first, then its key. The row goes again if the key can't be saved. */
export async function addConnection(
  keyStore: InstanceKeyStore,
  service: string,
  input: { name: string; note?: string | null; value: string },
  by: string | null,
): Promise<NamedConnection> {
  const name = checkName(input.name);
  const note = checkNote(input.note);
  await assertNameFree(service, name, null);
  const now = new Date().toISOString();
  let row: { id: number };
  try {
    [row] = await getDb()
      .insert(agentServiceNamedConnections)
      .values({ service, name, note, createdAt: now, updatedAt: now, updatedBy: by })
      .returning();
  } catch (err) {
    // Two adds at once: the database's own unique name index catches the second.
    if (isUniqueClash(err)) throw new NamedConnectionError(`There's already one called ${name}.`);
    throw err;
  }
  try {
    await keyStore.set(service, keyNameFor(row.id), input.value, by);
  } catch (err) {
    await getDb().delete(agentServiceNamedConnections).where(eq(agentServiceNamedConnections.id, row.id));
    throw err;
  }
  await persist("agent_service_connection_added");
  return { id: row.id, service, name, note, createdAt: now, updatedAt: now };
}

/** Renames, re-notes and/or replaces the connection itself; machines stay ticked. */
export async function updateConnection(
  keyStore: InstanceKeyStore,
  service: string,
  id: number,
  change: { name?: string; note?: string | null; value?: string },
  by: string | null,
): Promise<NamedConnection> {
  const current = await getConnection(service, id);
  if (!current) throw new NamedConnectionError("No such connection.");
  const name = change.name !== undefined ? checkName(change.name) : current.name;
  const note = change.note !== undefined ? checkNote(change.note) : current.note;
  if (name !== current.name) await assertNameFree(service, name, id);
  if (change.value !== undefined) await keyStore.set(service, keyNameFor(id), change.value, by);
  const updatedAt = new Date().toISOString();
  try {
    await getDb()
      .update(agentServiceNamedConnections)
      .set({ name, note, updatedAt, updatedBy: by })
      .where(eq(agentServiceNamedConnections.id, id));
  } catch (err) {
    if (isUniqueClash(err)) throw new NamedConnectionError(`There's already one called ${name}.`);
    throw err;
  }
  await persist("agent_service_connection_updated");
  return { ...current, name, note, updatedAt };
}

/** Takes it off every machine and deletes its key. */
export async function removeConnection(keyStore: InstanceKeyStore, service: string, id: number): Promise<void> {
  const current = await getConnection(service, id);
  if (!current) throw new NamedConnectionError("No such connection.");
  // The connection itself goes first: if the key store refuses, the row stays for the admin to retry.
  await keyStore.remove(service, keyNameFor(id));
  const db = getDb();
  await db.delete(agentServiceNamedConnectionGrants).where(eq(agentServiceNamedConnectionGrants.connectionId, id));
  await db.delete(agentServiceNamedConnections).where(eq(agentServiceNamedConnections.id, id));
  await persist("agent_service_connection_removed");
}

/** Machine ids ticked for each of a service's connections. */
export async function connectionMachines(service: string): Promise<Map<number, Set<string>>> {
  const ids = (await listConnections(service)).map((c) => c.id);
  const out = new Map<number, Set<string>>(ids.map((id) => [id, new Set()]));
  if (ids.length === 0) return out;
  const rows = await getDb()
    .select()
    .from(agentServiceNamedConnectionGrants)
    .where(inArray(agentServiceNamedConnectionGrants.connectionId, ids));
  for (const r of rows) out.get(r.connectionId)?.add(r.machineId);
  return out;
}

/** True if anything changed. */
export async function setConnectionMachine(
  service: string,
  id: number,
  machineId: string,
  on: boolean,
  by: string | null,
): Promise<boolean> {
  if (!(await getConnection(service, id))) throw new NamedConnectionError("No such connection.");
  const db = getDb();
  const where = and(eq(agentServiceNamedConnectionGrants.connectionId, id), eq(agentServiceNamedConnectionGrants.machineId, machineId));
  const has = (await db.select().from(agentServiceNamedConnectionGrants).where(where)).length > 0;
  if (has === on) return false;
  if (on) {
    await db
      .insert(agentServiceNamedConnectionGrants)
      .values({ connectionId: id, machineId, updatedAt: new Date().toISOString(), updatedBy: by })
      .onConflictDoNothing();
  } else {
    await db.delete(agentServiceNamedConnectionGrants).where(where);
  }
  await persist("agent_service_connection_machine_set");
  return true;
}

/** The connections a machine may use for a service. */
export async function connectionsForMachine(service: string, machineId: string): Promise<NamedConnection[]> {
  const all = await listConnections(service);
  if (all.length === 0) return [];
  const rows = await getDb()
    .select({ connectionId: agentServiceNamedConnectionGrants.connectionId })
    .from(agentServiceNamedConnectionGrants)
    .where(
      and(
        eq(agentServiceNamedConnectionGrants.machineId, machineId),
        inArray(
          agentServiceNamedConnectionGrants.connectionId,
          all.map((c) => c.id),
        ),
      ),
    );
  const ticked = new Set(rows.map((r) => r.connectionId));
  return all.filter((c) => ticked.has(c.id));
}

/** A machine just switched off: its ticks go, so switching it back on starts from nothing. */
export async function onServiceSwitchedOff(def: ServiceDefinition, machineId: string): Promise<void> {
  if (!def.connections) return;
  const ids = (await listConnections(def.name)).map((c) => c.id);
  if (ids.length === 0) return;
  await getDb()
    .delete(agentServiceNamedConnectionGrants)
    .where(and(eq(agentServiceNamedConnectionGrants.machineId, machineId), inArray(agentServiceNamedConnectionGrants.connectionId, ids)));
  await persist("agent_service_connection_machine_cleared");
}

/** A machine just switched on: with exactly one connection there's nothing to choose, so it's ticked. */
export async function onServiceSwitchedOn(def: ServiceDefinition, machineId: string, by: string | null): Promise<void> {
  if (!def.connections) return;
  const all = await listConnections(def.name);
  if (all.length === 1) await setConnectionMachine(def.name, all[0].id, machineId, true, by);
}

/**
 * Carries a service's old single key over as its first named connection:
 * named by the service (e.g. after the database it points at), ticked for
 * every machine the service is on for. The row and its ticks go in at once.
 * The old key is removed later, at a start that finds the connection already
 * there (so it has survived a restart), and never while the service has
 * no connection. One carry-over runs at a time per service.
 */
const carrying = new Map<string, Promise<void>>();

export function carryOverSingleKey(keyStore: InstanceKeyStore, def: ServiceDefinition): Promise<void> {
  const running = carrying.get(def.name);
  if (running) return running;
  const p = carryOver(keyStore, def).finally(() => carrying.delete(def.name));
  carrying.set(def.name, p);
  return p;
}

async function carryOver(keyStore: InstanceKeyStore, def: ServiceDefinition): Promise<void> {
  const spec = def.connections;
  if (!spec?.carryOverKey) return;
  const existing = await listConnections(def.name);
  const value = await keyStore.get(def.name, spec.carryOverKey);
  if (!value) return;
  if (existing.length > 0) {
    // Carried over at an earlier start, or set up by an admin: the old key is done with.
    await keyStore.remove(def.name, spec.carryOverKey);
    systemLogger.info("agent-services: removed the old single key, now carried over", {
      operation: "agent_services_connection_old_key_removed",
      service: def.name,
    });
    return;
  }
  const suggested = spec.nameFor?.(value) ?? null;
  const name = suggested && CONNECTION_NAME_RE.test(suggested) ? suggested : "main";
  const machines = [...(await enabledMachines(def.name))];
  const now = new Date().toISOString();
  const id = getDb().transaction((tx) => {
    const row = tx
      .insert(agentServiceNamedConnections)
      .values({ service: def.name, name, note: null, createdAt: now, updatedAt: now, updatedBy: null })
      .returning({ id: agentServiceNamedConnections.id })
      .get();
    for (const machineId of machines) {
      tx.insert(agentServiceNamedConnectionGrants).values({ connectionId: row.id, machineId, updatedAt: now, updatedBy: null }).run();
    }
    return row.id;
  });
  try {
    await keyStore.set(def.name, keyNameFor(id), value, null);
  } catch (err) {
    getDb().transaction((tx) => {
      tx.delete(agentServiceNamedConnectionGrants).where(eq(agentServiceNamedConnectionGrants.connectionId, id)).run();
      tx.delete(agentServiceNamedConnections).where(eq(agentServiceNamedConnections.id, id)).run();
    });
    throw err;
  }
  await persist("agent_service_connection_carried_over");
  systemLogger.info("agent-services: carried a single key over as a named connection", {
    operation: "agent_services_connection_carried_over",
    service: def.name,
    name,
    machines: machines.length,
  });
}
