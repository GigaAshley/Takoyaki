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
export interface EntryIds {
  id: number;
  machineId: number | null;
  keyMachineId: number | null;
}

export function recordsMachineId(row: EntryIds): string {
  return String(row.keyMachineId ?? row.machineId ?? row.id);
}
