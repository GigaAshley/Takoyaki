/**
 * relay-isolation — the relay refuses every connection Takoyaki's reach rules
 * don't allow. Takoyaki keeps the records and works out the reach list
 * (reach.ts, inputs.ts, store.ts) and hands it to the relay's add-on
 * (handoff.ts, docker/synapse/takoyaki_reach.py). Agents that predate
 * isolation are placed once by an admin (initial-placement.ts).
 *
 * Shape: shape-relay-isolation-enforcement (campaign relay-isolation).
 */
import { getMatrixAdminCreds } from "../matrix/matrix-admin-creds-store.js";
import { acquireMachineChannel, getMachines } from "../instance-wide/production.js";
import { databaseLogger } from "../utils/logger.js";
import { createHandoff, sendToRelay, type Handoff, type RelayIsolationStatus } from "./handoff.js";
import { gatherReachInputs, peopleWithMachineAccess } from "./inputs.js";
import { placeExistingAgents, type PlacementReport } from "./initial-placement.js";
import { getAgentRecord, machineIdForHostRow, recordAgentMachine } from "./store.js";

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

/** Ask for a reach-list pass now, after a change Takoyaki made itself. */
export function requestReachHandoff(): void {
  handoff?.requestSoon();
}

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
      (await getMachines()).map((m) => ({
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
 * behind `hostId`: that is the agent's machine from now on.
 * Never throws — a failure leaves the agent unplaced (isolated) and logged.
 */
export async function recordAgentCreatedFor(opts: {
  mxid: string;
  hostId: number;
  identityName: string;
}): Promise<void> {
  try {
    const machineId = await machineIdForHostRow(opts.hostId);
    if (!machineId) {
      databaseLogger.error("relay isolation: no machine for host row; agent left unplaced", undefined, {
        operation: "relay_isolation_agent_unplaced",
        mxid: opts.mxid,
        hostId: opts.hostId,
      });
      return;
    }
    await recordAgentMachine({ mxid: opts.mxid, machineId, identityName: opts.identityName, source: "birth" });
    requestReachHandoff();
  } catch (err) {
    databaseLogger.error("relay isolation: recording the agent's machine failed; agent left unplaced", err, {
      operation: "relay_isolation_agent_record_failed",
      mxid: opts.mxid,
      hostId: opts.hostId,
    });
  }
}

/**
 * The machine on record for an agent account, or null when it has none.
 * Used to refuse handing an account to a machine it doesn't live on.
 */
export async function recordedMachineOf(mxid: string): Promise<string | null> {
  return (await getAgentRecord(mxid))?.machineId ?? null;
}

export { machineIdForHostRow };
