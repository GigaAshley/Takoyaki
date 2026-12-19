/**
 * agent-services/http/production.ts — the /agent-services router as the app
 * mounts it (database.ts), wired to the real credential store and host
 * table. boot.ts hands it the running engine and job store.
 */

import { loadClaimedMachineIds, recordsMachineId } from "../../host-trust/ids.js";
import { asc, eq } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { hosts } from "../../database/db/schema.js";
import type { RequestHost } from "../engine/engine.js";
import { identifyMachine } from "../machine-credentials/store.js";
import { createAgentServicesRouter, type ServiceRuntime } from "./routes.js";

let runtime: ServiceRuntime | null = null;

export function setServiceRuntime(rt: ServiceRuntime | null): void {
  runtime = rt;
}

/**
 * The host row a machine's requests run as: its lowest-numbered row set to
 * run agents. Machines are named as in admin/machines.ts.
 */
export async function hostForMachine(machineId: string): Promise<RequestHost | null> {
  const rows = await getDb()
    .select({ id: hosts.id, machineId: hosts.machineId, keyMachineId: hosts.keyMachineId })
    .from(hosts)
    .where(eq(hosts.runsFleetSubstrate, true))
    .orderBy(asc(hosts.id));
  const claimed = await loadClaimedMachineIds(getDb() as never);
  const row = rows.find((r) => recordsMachineId(r, claimed) === machineId);
  if (!row) return null;
  return { id: String(row.id), idNum: row.id, machineId };
}

export const agentServicesRouter = createAgentServicesRouter({
  runtime: () => runtime,
  identifyMachine: (token) => identifyMachine(token),
  hostForMachine,
});
