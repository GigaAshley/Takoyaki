/**
 * agent-services/boot.ts — start the engine and the job store. Called once
 * from starter.ts.
 *
 * Machines send requests through their door (src/backend/doors/), which is
 * what identifies the machine, to the router in http/routes.ts (mounted by
 * database.ts); this hands that router the running engine and job store.
 * The key store is the one the instance chose in its server settings
 * (admin/choose-store.ts), picked on first use. The engine reads keys,
 * settings and machine switches from the stores in admin/, and records each
 * answer there. Identity reactivate, new agents and roles
 * (spawn-requests/direct-route.ts) and sharing changes
 * (sharing/share-service.ts) are the app's own machinery riding the same
 * requests: core handlers, answered for every machine.
 */

import { systemLogger } from "../utils/logger.js";
import { listSubstrateHosts } from "../distributor/list-substrate-hosts.js";
import { getDb } from "../database/db/index.js";
import { createAgentServiceEngine } from "./engine/engine.js";
import { createJobStore } from "./engine/jobs.js";
import { hostForMachine, setServiceRuntime } from "./http/production.js";
import outsideSendWithdraw from "./outside-sends/withdraw.js";
import {
  outsideSendsDeps,
  setHeldSendsNotifier,
  setOutsideSendsRuntime,
  settleInterrupted,
  sweepGoneConversations,
  sweepUntold,
} from "./outside-sends/held.js";
import { getRegistry } from "../fleet-status/registry-holder.js";
import { FRAME_SCHEMA_VERSION } from "../fleet-status/wire-protocol.js";
import { AGENT_SERVICES } from "./registry.js";
import { resolveActingUser } from "./user-secrets/acting-user.js";
import { getUserSecret } from "./user-secrets/store.js";
import identityReactivate from "../matrix/identity-reactivate.js";
import { createDirectBirthServices } from "../spawn-requests/direct-route.js";
import { getHostOwnerUserId } from "../spawn-requests/worker.js";
import { createShareService } from "../sharing/share-service.js";
import { applyShare, previewShare } from "../sharing/sharing-change.js";
import { listMachinePeople } from "../distributor/machine-people.js";
import { enqueue as enqueueBirth } from "../spawn-requests/queue.js";
import { getKeyStore } from "./admin/key-store.js";
import { effectiveSettings } from "./admin/settings-store.js";
import { isEnabled } from "./admin/grants.js";
import { recordUsage } from "./admin/usage.js";
import { carryOverSingleKey, connectionsForMachine, keyNameFor, listConnections } from "./admin/named-connections.js";
import { warnOrphanedGrants } from "./admin/orphaned-grants.js";
import { openAccount, sweep as sweepConnectedAccounts } from "./accounts/connections.js";

const JOB_SWEEP_INTERVAL_MS = 60_000;
/** Retry telling agents the outcome of their held sends. */
const HELD_SWEEP_INTERVAL_MS = 60_000;
/** Retry cancellations a provider didn't answer, and cancel deleted people's connections. */
const ACCOUNT_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export async function startAgentServices(): Promise<void> {
  // Choose now (if nothing has yet), so a setup mistake is logged at start.
  getKeyStore();
  await warnOrphanedGrants();
  // A service that used to take one key (e.g. one database) gets it as its first named connection.
  for (const def of AGENT_SERVICES) {
    if (!def.connections) continue;
    await carryOverSingleKey(getKeyStore(), def).catch((err) =>
      systemLogger.warn("agent-services: couldn't carry the single key over yet; retried at next start", {
        operation: "agent_services_connection_carry_over_failed",
        service: def.name,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  const directRouteDeps = {
    enqueue: enqueueBirth,
    connDetailsFor: async (hostId: string) => {
      const hosts = await listSubstrateHosts({ getDb });
      return hosts.find((h) => h.id === hostId)?._connDetails ?? null;
    },
  };
  const directBirth = createDirectBirthServices(directRouteDeps);
  const share = createShareService({
    peopleOn: async (hostId) => (await listMachinePeople(hostId))?.map((p) => p.username) ?? null,
    ownerOf: getHostOwnerUserId,
    preview: previewShare,
    apply: applyShare,
  });
  const coreHandlers = [identityReactivate, outsideSendWithdraw, ...directBirth, share];
  const engine = createAgentServiceEngine({
    services: AGENT_SERVICES,
    coreHandlers,
    isEnabled,
    getKey: (service, name) => getKeyStore().get(service, name),
    getSettings: (def) => effectiveSettings(def.name, def.settings),
    recordUsage: (r) => recordUsage(r),
    async connectionsFor(service, machineId) {
      let total = (await listConnections(service)).length;
      if (total === 0) {
        // The carry-over at start may have found the key store unreachable.
        const def = AGENT_SERVICES.find((d) => d.name === service);
        if (def) {
          await carryOverSingleKey(getKeyStore(), def).catch((err) =>
            systemLogger.warn("agent-services: couldn't carry the single key over yet", {
              operation: "agent_services_connection_carry_over_failed",
              service,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        total = (await listConnections(service)).length;
      }
      const mine = await connectionsForMachine(service, machineId);
      return { total, mine: mine.map((c) => ({ id: c.id, name: c.name, note: c.note })) };
    },
    connectionValue: (service, id) => getKeyStore().get(service, keyNameFor(id)),
    resolveActingUser,
    loadUserSecret: getUserSecret,
    openAccount,
    outsideSends: outsideSendsDeps,
  });
  const jobs = createJobStore();
  const sweepTimer = setInterval(() => jobs.sweep(), JOB_SWEEP_INTERVAL_MS);
  setServiceRuntime({ engine, jobs, services: [...AGENT_SERVICES, ...coreHandlers] });

  // Outside sends held for the person's press (outside-sends/).
  setOutsideSendsRuntime({ engine, hostForMachine });
  setHeldSendsNotifier((userId) =>
    getRegistry()?.publishToUser(userId, { schemaVersion: FRAME_SCHEMA_VERSION, type: "held-sends-changed" }),
  );
  const heldSweep = () =>
    sweepUntold().catch((err) =>
      systemLogger.warn("outside-sends: telling agents failed", {
        operation: "outside_sends_sweep_failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  await settleInterrupted().catch((err) =>
    systemLogger.warn("outside-sends: couldn't settle sends interrupted by the restart", {
      operation: "outside_sends_settle_failed",
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  void heldSweep();
  let heldSweeps = 0;
  const heldSweepTimer = setInterval(() => {
    void heldSweep();
    // Every quarter hour: conversations archived while nobody was looking.
    if (++heldSweeps % 15 === 0) {
      void sweepGoneConversations().catch((err) =>
        systemLogger.warn("outside-sends: checking for gone conversations failed", {
          operation: "outside_sends_gone_sweep_failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }, HELD_SWEEP_INTERVAL_MS);
  heldSweepTimer.unref?.();

  const accountSweep = () =>
    sweepConnectedAccounts().catch((err) =>
      systemLogger.warn("Connected accounts sweep failed", {
        operation: "agent_service_account_sweep_failed",
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  void accountSweep();
  const accountSweepTimer = setInterval(() => void accountSweep(), ACCOUNT_SWEEP_INTERVAL_MS);
  accountSweepTimer.unref?.();

  systemLogger.info("Agent services started", {
    operation: "agent_services_started",
    services: AGENT_SERVICES.map((s) => s.name),
    keyStore: getKeyStore().info().label,
  });

  process.once("SIGTERM", () => {
    clearInterval(sweepTimer);
    clearInterval(accountSweepTimer);
    clearInterval(heldSweepTimer);
    engine.stop();
    setServiceRuntime(null);
  });
}
