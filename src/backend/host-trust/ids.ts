/**
 * host-trust/ids.ts — naming a host entry's machine.
 *
 * Two answers, for two kinds of question:
 *
 *  - Who belongs to a machine (relay reach, whose services an agent may act
 *    for): only entries tied to the machine by its SSH key count. An entry
 *    Takoyaki hasn't connected through yet belongs to nothing.
 *  - Which records go with a box (outside-service grants and credentials,
 *    instance-wide sync state): the key machine once known, else the old
 *    address-group id. A key machine takes that id over where it can
 *    (machines.ts), so records kept before carry across.
 */
import { hostMachines } from "../database/db/schema.js";

export interface EntryIds {
  id: number;
  machineId: number | null;
  keyMachineId: number | null;
}

/**
 * `claimed`: every key-machine id handed out (machines.ts claimedMachineIds).
 * An untied entry whose old group id a key machine already holds is a box
 * nothing has confirmed yet (say, an entry just pointed somewhere new): it
 * gets no machine, so it can't pick up that machine's records. Null then.
 */
export function recordsMachineId(row: EntryIds, claimed: ReadonlySet<number>): string | null {
  if (row.keyMachineId !== null && row.keyMachineId !== undefined) return String(row.keyMachineId);
  const legacy = row.machineId ?? row.id;
  return claimed.has(legacy) ? null : String(legacy);
}

/** claimedMachineIds through drizzle; empty when the table isn't there yet. */
export async function loadClaimedMachineIds(db: {
  select: (fields: { id: typeof hostMachines.id }) => { from: (t: typeof hostMachines) => PromiseLike<Array<{ id: number }>> };
}): Promise<Set<number>> {
  try {
    const rows = await db.select({ id: hostMachines.id }).from(hostMachines);
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set();
  }
}
