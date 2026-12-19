/**
 * Admin routes for host trust: machines as Takoyaki knows them by their SSH
 * key, and the keys waiting for an admin.
 *
 *   GET  /host-trust/machines             — every machine, changed keys first
 *   POST /host-trust/machines/:id/accept {keyHex}  — accept the new key the admin was shown
 *   POST /host-trust/machines/:id/keep   {keyHex}  — keep the remembered key; that new one stays refused
 *   POST /host-trust/machines/:id/cut-off          — no door: its agents reach neither relay nor services
 *   POST /host-trust/machines/:id/reconnect        — undo a cut-off
 *
 * Accept and keep name the waiting key the admin saw, so a different one
 * can't slip in between reading and clicking. Every change needs a recent
 * "confirm it's you".
 *
 * Mount point: app.use("/host-trust", hostTrustRoutes)
 */
import express from "express";
import type { Request, Response } from "express";
import { inArray } from "drizzle-orm";
import { db, getSqlite } from "../database/db/index.js";
import { users } from "../database/db/schema.js";
import { closeDoorNow, doorOf, doorsSoon } from "../doors/index.js";
import type { DoorState } from "../doors/door-manager.js";
import { requestReachHandoff } from "../relay-isolation/index.js";
import { AuthManager } from "../utils/auth-manager.js";
import { requireRecentAuth } from "../utils/recent-auth.js";
import { DatabaseSaveTrigger } from "../utils/database-save-trigger.js";
import { authLogger } from "../utils/logger.js";
import type { AuthenticatedRequest } from "../../types/index.js";
import { acceptPendingKey, keepRememberedKey, listMachines, setCutOff, type MachineForAdmin } from "./machines.js";

const router = express.Router();
const requireAdmin = AuthManager.getInstance().createAdminMiddleware();

export interface MachineView extends Omit<MachineForAdmin, "entries"> {
  name: string;
  entries: Array<{ id: number; name: string; address: string; owner: string }>;
  /** Its agents' door to the app; null when it gets none (no agents, cut off, or a key waiting). */
  door: DoorState | null;
}

export async function machinesForAdmin(): Promise<MachineView[]> {
  const machines = listMachines(getSqlite());
  const ownerIds = [...new Set(machines.flatMap((m) => m.entries.map((e) => e.userId)))];
  const owners =
    ownerIds.length === 0
      ? new Map<string, string>()
      : new Map(
          (await db.select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, ownerIds))).map(
            (u) => [u.id, u.username],
          ),
        );
  return machines
    .map((m) => ({
      ...m,
      name: m.entries[0]?.name ?? `machine ${m.machineId}`,
      door: doorOf(m.machineId),
      entries: m.entries.map((e) => ({ id: e.id, name: e.name, address: e.address, owner: owners.get(e.userId) ?? e.userId })),
    }))
    .sort((a, b) => Number(!!b.pending) - Number(!!a.pending) || a.name.localeCompare(b.name));
}

router.get("/machines", requireAdmin, async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json({ machines: await machinesForAdmin() });
  } catch (err) {
    authLogger.error("host trust: listing machines failed", err, { operation: "host_trust_list_failed" });
    res.status(500).json({ error: "couldn't list machines" });
  }
});

function machineIdParam(req: Request): number | null {
  const raw = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function keyHexParam(req: Request): string | null {
  const v = (req.body as { keyHex?: unknown } | undefined)?.keyHex;
  return typeof v === "string" && /^[0-9a-f]+$/i.test(v) ? v : null;
}

router.post("/machines/:id/accept", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  const id = machineIdParam(req);
  const keyHex = keyHexParam(req);
  if (id === null || keyHex === null) {
    res.status(400).json({ error: "bad machine id or key" });
    return;
  }
  const result = acceptPendingKey(getSqlite(), id, keyHex);
  if (!result.accepted) {
    const differs = "reason" in result && result.reason === "key-differs";
    res.status(differs ? 409 : 404).json({
      error:
        differs
          ? "The key waiting for this machine isn't the one you were shown. Look again before accepting."
          : "This machine has no new key waiting.",
    });
    return;
  }
  DatabaseSaveTrigger.forceSave("host-trust-key-accepted").catch(() => undefined);
  // Merged machines or newly tied entries change who reaches whom, and may open a door.
  requestReachHandoff();
  doorsSoon();
  authLogger.warn("host trust: admin accepted a machine's new key", {
    operation: "host_trust_key_accepted",
    adminId,
    machineId: id,
    result,
  });
  res.json({ ok: true, machineId: String(result.machineId), mergedFrom: result.mergedFrom ? String(result.mergedFrom) : null });
});

router.post("/machines/:id/keep", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  const id = machineIdParam(req);
  const keyHex = keyHexParam(req);
  if (id === null || keyHex === null) {
    res.status(400).json({ error: "bad machine id or key" });
    return;
  }
  if (!keepRememberedKey(getSqlite(), id, keyHex)) {
    res.status(404).json({ error: "This machine has no such key waiting." });
    return;
  }
  DatabaseSaveTrigger.forceSave("host-trust-key-kept").catch(() => undefined);
  authLogger.warn("host trust: admin kept a machine's remembered key", {
    operation: "host_trust_key_kept",
    adminId,
    machineId: id,
  });
  res.json({ ok: true });
});

async function cutOffOrReconnect(req: Request, res: Response, cutOff: boolean): Promise<void> {
  const adminId = (req as AuthenticatedRequest).userId;
  const id = machineIdParam(req);
  if (id === null) {
    res.status(400).json({ error: "bad machine id" });
    return;
  }
  let by: string | null = null;
  try {
    by = (await db.select({ username: users.username }).from(users).where(inArray(users.id, [adminId])))[0]?.username ?? null;
  } catch {
    // name is only for the panel
  }
  if (!setCutOff(getSqlite(), id, cutOff, by)) {
    res.status(404).json({ error: "No such machine." });
    return;
  }
  DatabaseSaveTrigger.forceSave(cutOff ? "host-trust-machine-cut-off" : "host-trust-machine-reconnected").catch(() => undefined);
  if (cutOff) closeDoorNow(String(id));
  else doorsSoon();
  authLogger.warn(cutOff ? "host trust: admin cut a machine off" : "host trust: admin reconnected a machine", {
    operation: cutOff ? "host_trust_machine_cut_off" : "host_trust_machine_reconnected",
    adminId,
    machineId: id,
  });
  res.json({ ok: true });
}

router.post("/machines/:id/cut-off", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  await cutOffOrReconnect(req, res, true);
});

router.post("/machines/:id/reconnect", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  await cutOffOrReconnect(req, res, false);
});

export default router;
