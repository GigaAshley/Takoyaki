/**
 * doors — everything a machine's agents say to Takoyaki comes through
 * Takoyaki's own key-checked connection to that machine.
 *
 * Each machine that runs agents gets a door on that connection, reachable
 * only from the machine itself (door-manager.ts). Relay traffic through it is
 * passed to the relay labelled with the machine and the door key
 * (door-server.ts, door-key.ts), and the relay's add-on refuses an agent's
 * account anywhere but its own machine's door. Service calls through it are
 * that machine's calls. The relay itself is reachable only from the computer
 * Takoyaki runs on.
 *
 * Shape: shape-relay-account-machine-pinning (campaign relay-isolation).
 */
import { getDb, getSqlite } from "../database/db/index.js";
import { listSubstrateHosts } from "../distributor/list-substrate-hosts.js";
import { agentServicesRouter } from "../agent-services/http/production.js";
import { cutOffMachineIds, machineOfEntry, machinesWithWaitingKey } from "../host-trust/machines.js";
import { getMatrixAdminCreds } from "../matrix/matrix-admin-creds-store.js";
import { connectOneShot } from "../ssh/ssh-one-shot.js";
import { systemLogger } from "../utils/logger.js";
import { getDoorKey } from "./door-key.js";
import { createDoorManager, DOOR_PORT, type DoorManager, type DoorState } from "./door-manager.js";
import { startDoorServer } from "./door-server.js";
import { setUpMachine } from "./machine-setup.js";

const CONNECT_TIMEOUT_MS = 15_000;

let manager: DoorManager | null = null;

export async function startDoors(): Promise<void> {
  if (manager) return;
  const server = await startDoorServer({
    relayBase: async () => (await getMatrixAdminCreds())?.homeserverBase ?? null,
    doorKey: () => getDoorKey(),
    doorPort: DOOR_PORT,
    servicesRouter: agentServicesRouter,
  });
  manager = createDoorManager({
    listHosts: () => listSubstrateHosts({ getDb }),
    cutOff: async () => cutOffMachineIds(getSqlite()),
    waitingKey: async () => machinesWithWaitingKey(getSqlite()),
    machineOfEntry: async (entryId) => machineOfEntry(getSqlite(), entryId),
    connect: (details) => connectOneShot(details as Parameters<typeof connectOneShot>[0], CONNECT_TIMEOUT_MS),
    take: (stream, machineId) => server.take(stream, machineId),
    setUpMachine: async (client, host) => setUpMachine(client, host, (await getMatrixAdminCreds())?.serverName ?? null),
    now: () => Date.now(),
  });
  manager.start();
  systemLogger.info("doors: started", { operation: "doors_started" });
}

/** An admin cut a machine off: close its door now. */
export function closeDoorNow(machineId: string): void {
  manager?.close(machineId, "cut off");
}

/** Something changed that may open a door (reconnect, a newly tied machine). */
export function doorsSoon(): void {
  void manager?.soon();
}

export function doorStatus() {
  return manager?.status() ?? [];
}

/** A machine's door for the admin's Machine keys list (null: it gets none, or doors aren't running). */
export function doorOf(machineId: string): DoorState | null {
  return manager?.doorOf(machineId) ?? null;
}
