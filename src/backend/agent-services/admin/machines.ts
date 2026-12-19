/**
 * agent-services/admin/machines.ts — the machines services can be switched
 * on for: host rows set to run agents, one entry per machine (entries tied to
 * one SSH key are one machine; see host-trust/ids.ts).
 */

import { loadClaimedMachineIds, recordsMachineId } from "../../host-trust/ids.js";
import { eq } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { hosts } from "../../database/db/schema.js";
import type { AgentMachine } from "./overview.js";

/** Agent machines: host rows set to run agents, one entry per machine. */
export async function listAgentMachines(): Promise<AgentMachine[]> {
  const rows = await getDb()
    .select({ id: hosts.id, name: hosts.name, machineId: hosts.machineId, keyMachineId: hosts.keyMachineId })
    .from(hosts)
    .where(eq(hosts.runsFleetSubstrate, true));
  const claimed = await loadClaimedMachineIds(getDb() as never);
  const byMachine = new Map<string, AgentMachine>();
  for (const r of rows.sort((a, b) => a.id - b.id)) {
    const machineId = recordsMachineId(r, claimed);
    // A box nothing has confirmed yet isn't offered (host-trust/ids.ts).
    if (machineId === null) continue;
    const m = byMachine.get(machineId) ?? { machineId, name: r.name || `host ${r.id}`, hostIds: [] };
    m.hostIds.push(String(r.id));
    byMachine.set(machineId, m);
  }
  return [...byMachine.values()].sort((a, b) => a.name.localeCompare(b.name));
}
