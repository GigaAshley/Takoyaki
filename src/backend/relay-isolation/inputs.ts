/**
 * relay-isolation/inputs.ts — gathers what the reach rules need from
 * Takoyaki's own records: placed agents, people and the machines they can
 * use, openings, the relay admin account, the directory rooms and the reach
 * limit.
 *
 * A person has access to a machine when they own a host entry Takoyaki has
 * tied to it by its SSH key (host-trust/). Only admins create entries, so
 * that is the admin's grant. An entry that has never connected is tied to
 * nothing and counts for nothing; host sharing is switched off and counts
 * for nothing either.
 */
import { isNotNull } from "drizzle-orm";
import { db } from "../database/db/index.js";
import { hosts, users } from "../database/db/schema.js";
import { getMatrixAdminCreds } from "../matrix/matrix-admin-creds-store.js";
import { getAgentsRegistryRoomId, getHumansRegistryRoomId } from "../relay-sessions/registry-rooms.js";
import { doorKeySha256, getDoorKey } from "../doors/door-key.js";
import type { ReachInputs } from "./reach.js";
import { getReachLimit, listAgentRecords, listOpenings } from "./store.js";

export async function peopleWithMachineAccess(): Promise<Array<{ mxid: string; machineIds: string[] }>> {
  const people = await db
    .select({ id: users.id, mxid: users.mxid })
    .from(users)
    .where(isNotNull(users.mxid));

  const tied = await db
    .select({ userId: hosts.userId, keyMachineId: hosts.keyMachineId })
    .from(hosts)
    .where(isNotNull(hosts.keyMachineId));
  const machinesOf = new Map<string, Set<string>>();
  for (const row of tied) {
    const set = machinesOf.get(row.userId) ?? new Set<string>();
    set.add(String(row.keyMachineId));
    machinesOf.set(row.userId, set);
  }

  return people
    .filter((p): p is { id: string; mxid: string } => typeof p.mxid === "string" && p.mxid.length > 0)
    .map((p) => ({ mxid: p.mxid, machineIds: [...(machinesOf.get(p.id) ?? [])].sort() }));
}

/**
 * Relay accounts that are switched off (archiving does this). Their agent
 * records stay, so an un-archive can still be checked against them, but they
 * are left off the reach list and reach nobody. If the relay can't be asked,
 * the last answer stands.
 */
let lastSwitchedOff: ReadonlySet<string> = new Set();
let lastSwitchedOffAt = 0;
let lastFailedAt = 0;
let asking: Promise<ReadonlySet<string>> | null = null;
const SWITCHED_OFF_TTL_MS = 60_000;
/** After the relay couldn't be asked, wait this long before asking again. */
const FAILED_RETRY_MS = 15_000;

export async function switchedOffAccounts(now: number = Date.now()): Promise<ReadonlySet<string>> {
  if (lastSwitchedOffAt !== 0 && now - lastSwitchedOffAt < SWITCHED_OFF_TTL_MS) return lastSwitchedOff;
  if (lastFailedAt !== 0 && now - lastFailedAt < FAILED_RETRY_MS) return lastSwitchedOff;
  // Callers at the same moment (the hand-off and the admin panel) share one question to the relay.
  asking ??= askRelay(now).finally(() => {
    asking = null;
  });
  return asking;
}

async function askRelay(now: number): Promise<ReadonlySet<string>> {
  const failed = (): ReadonlySet<string> => {
    lastFailedAt = now;
    return lastSwitchedOff;
  };
  const creds = await getMatrixAdminCreds();
  if (!creds) return lastSwitchedOff;
  const found = new Set<string>();
  let from: string | null = "0";
  try {
    for (let page = 0; from !== null && page < 100; page++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15_000);
      try {
        const response = await fetch(
          `${creds.homeserverBase}/_synapse/admin/v2/users?deactivated=true&guests=false&limit=1000&from=${encodeURIComponent(from)}`,
          { headers: { Authorization: `Bearer ${creds.accessToken}` }, signal: controller.signal },
        );
        if (!response.ok) return failed();
        const body = (await response.json()) as { users?: Array<{ name?: unknown; deactivated?: unknown }>; next_token?: unknown };
        for (const u of body.users ?? []) {
          if (typeof u.name === "string" && (u.deactivated === true || u.deactivated === 1)) found.add(u.name);
        }
        from = typeof body.next_token === "string" || typeof body.next_token === "number" ? String(body.next_token) : null;
      } finally {
        clearTimeout(timeout);
      }
    }
  } catch {
    return failed();
  }
  lastSwitchedOff = found;
  lastSwitchedOffAt = now;
  lastFailedAt = 0;
  return found;
}

/** Ask the relay again on the next pass (e.g. after an un-archive). */
export function forgetSwitchedOffAccounts(): void {
  lastSwitchedOffAt = 0;
  lastFailedAt = 0;
}

export function __resetSwitchedOffForTests(): void {
  lastSwitchedOff = new Set();
  lastSwitchedOffAt = 0;
  lastFailedAt = 0;
  asking = null;
}

export async function gatherReachInputs(
  switchedOff: () => Promise<ReadonlySet<string>> = () => switchedOffAccounts(),
): Promise<ReachInputs> {
  const [agents, people, openings, creds, agentsRoom, humansRoom, off, doorKey, reachLimit] = await Promise.all([
    listAgentRecords(),
    peopleWithMachineAccess(),
    listOpenings(),
    getMatrixAdminCreds(),
    getAgentsRegistryRoomId(),
    getHumansRegistryRoomId(),
    switchedOff(),
    getDoorKey(),
    getReachLimit(),
  ]);
  return {
    agents: agents.filter((a) => !off.has(a.mxid)).map((a) => ({ mxid: a.mxid, machineId: a.machineId })),
    people,
    openings,
    adminMxid: creds?.userId ?? null,
    directoryRooms: [agentsRoom, humansRoom].filter((r): r is string => typeof r === "string"),
    doorKeySha256: doorKeySha256(doorKey),
    reachLimit,
  };
}
