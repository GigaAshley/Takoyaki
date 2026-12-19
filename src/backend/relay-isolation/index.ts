/**
 * relay-isolation — the relay refuses every connection Takoyaki's reach rules
 * don't allow. Takoyaki keeps the records and works out the reach list
 * (reach.ts, inputs.ts, store.ts) and hands it to the relay's add-on
 * (handoff.ts, docker/synapse/takoyaki_reach.py). Agents that predate
 * isolation are placed once by an admin (initial-placement.ts).
 *
 * Shape: shape-relay-isolation-enforcement (campaign relay-isolation).
 */
import { probeEntryNow } from "../host-trust/probe.js";
import { getMatrixAdminCreds } from "../matrix/matrix-admin-creds-store.js";
import { acquireMachineChannel, getMachines } from "../instance-wide/production.js";
import { databaseLogger } from "../utils/logger.js";
import { createHandoff, sendToRelay, type Handoff, type RelayIsolationStatus } from "./handoff.js";
import { forgetSwitchedOffAccounts, gatherReachInputs, peopleWithMachineAccess, switchedOffAccounts } from "./inputs.js";
import { listAgentMachinesForAdmin, type AdminDeps } from "./admin.js";
import { isLocalHostId } from "../claude-session/identity-artifact-reader.js";
import { placeExistingAgents, type PlacementReport } from "./initial-placement.js";
import { getAgentRecord, machineIdForHostRow, recordAgentMachine } from "./store.js";
import { createFrozenRooms } from "./frozen.js";

let handoff: Handoff | null = null;

export function startRelayIsolation(): void {
  if (handoff) return;
  handoff = createHandoff({
    gatherInputs: () => gatherReachInputs(),
    send: sendToRelay,
    now: () => Date.now(),
  });
  handoff.start();
}

export function relayIsolationStatus(): RelayIsolationStatus | null {
  return handoff?.status() ?? null;
}

/** Frozen rooms and who can't reach whom, from Takoyaki's latest list. */
export const frozenRooms = createFrozenRooms({
  currentList: () => handoff?.currentList() ?? null,
  status: () => relayIsolationStatus(),
  now: () => Date.now(),
  confirmAgain: () => handoff?.confirmAgain(),
});

/** Ask for a reach-list pass now, after a change Takoyaki made itself. */
export function requestReachHandoff(): void {
  handoff?.requestSoon();
}

/** An admin changed the openings: not in effect until the relay confirms the new list. */
export function noteOpeningsChanged(): void {
  handoff?.markChanged();
}

/** What the admin panel's Relay section works from. */
export const adminDeps: AdminDeps = {
  status: () => relayIsolationStatus(),
  machines: () => listAgentMachinesForAdmin(isLocalHostId),
  switchedOff: () => switchedOffAccounts(),
};

async function notAgentAccounts(): Promise<ReadonlySet<string>> {
  const accounts = new Set((await peopleWithMachineAccess()).map((p) => p.mxid));
  const admin = (await getMatrixAdminCreds())?.userId;
  if (admin) accounts.add(admin);
  return accounts;
}

/** The admin's one-time placement of agents that predate isolation. */
export async function runInitialPlacement(): Promise<PlacementReport> {
  const report = await placeExistingAgents({
    machines: async () =>
      // Only machines known by their key: an entry Takoyaki hasn't connected
      // through yet belongs to no machine (host-trust/).
      (await getMachines()).filter((m) => m.keyed).map((m) => ({
        machineId: m.machineId,
        name: m.hostName,
        exec: async (command: string) => {
          const channel = await acquireMachineChannel(m);
          return channel ? channel.exec(command) : null;
        },
      })),
    serverName: async () => (await getMatrixAdminCreds())?.serverName ?? null,
    notAgentAccounts,
  });
  requestReachHandoff();
  return report;
}

/**
 * Takoyaki just created an agent's relay account at birth for the machine
 * behind `hostId`: that is the agent's machine from now on. Throws when the
 * record can't be written, so the birth fails (and rolls the account back)
 * rather than leaving an agent that can never use the relay.
 */
export async function recordAgentCreatedFor(opts: {
  mxid: string;
  hostId: number;
  identityName: string;
}): Promise<void> {
  let machineId = await machineIdForHostRow(opts.hostId);
  if (!machineId) {
    // The entry hasn't shown Takoyaki its machine's key yet (host-trust/): look now.
    await probeEntryNow(opts.hostId).catch(() => undefined);
    machineId = await machineIdForHostRow(opts.hostId);
  }
  if (!machineId) {
    databaseLogger.error("relay isolation: no machine for host row; birth can't place the agent", undefined, {
      operation: "relay_isolation_agent_unplaced",
      mxid: opts.mxid,
      hostId: opts.hostId,
    });
    throw new Error(`relay_isolation_unplaced: no machine for host ${opts.hostId}`);
  }
  await recordAgentMachine({ mxid: opts.mxid, machineId, identityName: opts.identityName, source: "birth" });
  requestReachHandoff();
}

/** An archived agent was switched back on: put it back on the list now. */
export function noteAccountReactivated(): void {
  forgetSwitchedOffAccounts();
  requestReachHandoff();
}

/**
 * The machine on record for an agent account, or null when it has none.
 * Used to refuse handing an account to a machine it doesn't live on.
 */
export async function recordedMachineOf(mxid: string): Promise<string | null> {
  return (await getAgentRecord(mxid))?.machineId ?? null;
}

export { machineIdForHostRow };
