/**
 * relay-isolation — the relay refuses every connection Takoyaki's reach rules
 * don't allow. Takoyaki keeps the records and works out the reach list
 * (reach.ts, inputs.ts, store.ts), hands it to the relay's add-on
 * (handoff.ts, docker/synapse/takoyaki_reach.py), and places agents that
 * predate isolation once (backfill.ts).
 *
 * Shape: shape-relay-isolation-enforcement (campaign relay-isolation).
 */
import { getMatrixAdminCreds } from "../matrix/matrix-admin-creds-store.js";
import { getSubscriptionRegistry } from "../fleet-status/subscription-registry.js";
import { databaseLogger } from "../utils/logger.js";
import { productionBackfillAccountCreatedAt, runBackfill } from "./backfill.js";
import { createHandoff, sendToRelay, type Handoff, type RelayIsolationStatus } from "./handoff.js";
import { gatherReachInputs, peopleWithMachineAccess } from "./inputs.js";
import { getAgentRecord, machineIdForHostRow, recordAgentMachine } from "./store.js";

let handoff: Handoff | null = null;

async function notAgentAccounts(): Promise<ReadonlySet<string>> {
  const accounts = new Set((await peopleWithMachineAccess()).map((p) => p.mxid));
  const admin = (await getMatrixAdminCreds())?.userId;
  if (admin) accounts.add(admin);
  return accounts;
}

export function startRelayIsolation(): void {
  if (handoff) return;
  handoff = createHandoff({
    gatherInputs: () => gatherReachInputs(),
    backfill: () =>
      runBackfill({
        sessions: () => getSubscriptionRegistry()?.getSnapshot() ?? [],
        machineIdForHostRow,
        serverName: async () => (await getMatrixAdminCreds())?.serverName ?? null,
        notAgentAccounts,
        accountCreatedAt: productionBackfillAccountCreatedAt,
        now: () => Date.now(),
      }),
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

/**
 * Takoyaki just created (or recreated) an agent's relay account for the
 * machine behind `hostId`: that is the agent's machine from now on.
 * Never throws — a failure leaves the agent unplaced (isolated) and logged.
 */
export async function recordAgentCreatedFor(opts: {
  mxid: string;
  hostId: number;
  identityName: string;
  source: "birth" | "reactivate";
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
    await recordAgentMachine({ mxid: opts.mxid, machineId, identityName: opts.identityName, source: opts.source });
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
