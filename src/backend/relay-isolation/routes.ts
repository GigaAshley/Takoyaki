/**
 * Admin routes for relay isolation.
 *
 * POST /relay-isolation/place-existing-agents — the one-time step at upgrade:
 * records the machine of every agent (live and archived) that predates
 * isolation. Re-running only fills in what is still missing. Admin only.
 *
 * POST /relay-isolation/place-flagged-agent {mxid, machineId} — settles a name
 * that step found on several machines. Also a hidden admin request.
 *
 * The admin panel's Relay section (shape-relay-openings-admin):
 *   GET    /relay-isolation/overview       — openings, in-effect status, pickers
 *   POST   /relay-isolation/openings       — add {kind, a, b} / {kind:"agent-machine", agent, machine} / {kind:"all"}
 *   DELETE /relay-isolation/openings/:id   — remove
 *   PUT    /relay-isolation/reach-limit    — {limit}: most different agents one agent reaches an hour (1–100)
 *
 * Every change needs a recent "confirm it's you".
 *
 * Mount point: app.use("/relay-isolation", relayIsolationRoutes)
 */
import express from "express";
import type { Request, Response } from "express";
import { AuthManager } from "../utils/auth-manager.js";
import { requireRecentAuth } from "../utils/recent-auth.js";
import { authLogger } from "../utils/logger.js";
import type { AuthenticatedRequest } from "../../types/index.js";
import { adminDeps, noteOpeningsChanged, runInitialPlacement } from "./index.js";
import {
  addRequestedOpening,
  parseOpeningRequest,
  placeFlaggedAgent,
  relayOverview,
  removeRequestedOpening,
} from "./admin.js";
import { getReachLimit, isValidReachLimit, REACH_LIMIT_MAX, REACH_LIMIT_MIN, setReachLimit } from "./store.js";

const router = express.Router();
const requireAdmin = AuthManager.getInstance().createAdminMiddleware();

router.post("/place-existing-agents", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  try {
    const report = await runInitialPlacement();
    authLogger.info("relay isolation: admin placed existing agents", {
      operation: "relay_isolation_place_existing_agents",
      adminId,
      placed: report.placed.length,
      conflicts: report.conflicts.length,
      unreachable: report.unreachableMachines.length,
    });
    res.json({ ok: true, ...report });
  } catch (err) {
    authLogger.error("relay isolation: placing existing agents failed", err, {
      operation: "relay_isolation_place_existing_agents_failed",
      adminId,
    });
    res.status(500).json({ error: err instanceof Error ? err.message : "placing existing agents failed" });
  }
});

router.post("/place-flagged-agent", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  const { mxid, machineId } = (req.body ?? {}) as { mxid?: unknown; machineId?: unknown };
  if (typeof mxid !== "string" || typeof machineId !== "string") {
    res.status(400).json({ error: "mxid and machineId are needed" });
    return;
  }
  try {
    const result = await placeFlaggedAgent(mxid, machineId);
    if (result.ok === false) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    authLogger.info("relay isolation: admin placed a flagged agent", {
      operation: "relay_isolation_place_flagged_agent",
      adminId,
      mxid,
      machineId,
    });
    noteOpeningsChanged();
    res.json({ ok: true });
  } catch (err) {
    authLogger.error("relay isolation: placing a flagged agent failed", err, {
      operation: "relay_isolation_place_flagged_agent_failed",
      adminId,
      mxid,
    });
    res.status(500).json({ error: "placing the agent failed" });
  }
});

router.get("/overview", requireAdmin, async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json(await relayOverview(adminDeps));
  } catch (err) {
    authLogger.error("relay isolation: overview failed", err, { operation: "relay_isolation_overview_failed" });
    res.status(500).json({ error: "couldn't load the relay openings" });
  }
});

router.post("/openings", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  const parsed = parseOpeningRequest(req.body);
  if ("error" in parsed) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const result = await addRequestedOpening(adminDeps, parsed, adminId);
    if (result.ok === false) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    authLogger.info("relay isolation: admin added an opening", {
      operation: "relay_isolation_opening_added",
      adminId,
      openingId: result.id,
      opening: parsed,
    });
    noteOpeningsChanged();
    res.json({ ok: true, id: result.id });
  } catch (err) {
    authLogger.error("relay isolation: adding an opening failed", err, {
      operation: "relay_isolation_opening_add_failed",
      adminId,
    });
    res.status(500).json({ error: "adding the opening failed" });
  }
});

router.delete("/openings/:id", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(400).json({ error: "bad opening id" });
    return;
  }
  try {
    const removed = await removeRequestedOpening(id);
    if (!removed) {
      res.status(404).json({ error: "no such opening" });
      return;
    }
    authLogger.info("relay isolation: admin removed an opening", {
      operation: "relay_isolation_opening_removed",
      adminId,
      openingId: id,
      opening: removed.opening,
      openedBy: removed.createdBy,
      openedAt: removed.createdAt,
    });
    noteOpeningsChanged();
    res.json({ ok: true });
  } catch (err) {
    authLogger.error("relay isolation: removing an opening failed", err, {
      operation: "relay_isolation_opening_remove_failed",
      adminId,
      openingId: id,
    });
    res.status(500).json({ error: "removing the opening failed" });
  }
});

router.put("/reach-limit", requireAdmin, requireRecentAuth, async (req: Request, res: Response): Promise<void> => {
  const adminId = (req as AuthenticatedRequest).userId;
  const limit = (req.body ?? {}).limit as unknown;
  if (!isValidReachLimit(limit)) {
    res.status(400).json({ error: `The limit must be a whole number from ${REACH_LIMIT_MIN} to ${REACH_LIMIT_MAX}.` });
    return;
  }
  try {
    const previous = await getReachLimit();
    await setReachLimit(limit);
    authLogger.info("relay isolation: admin set the reach limit", {
      operation: "relay_isolation_reach_limit_set",
      adminId,
      previous,
      limit,
    });
    noteOpeningsChanged();
    res.json({ ok: true, limit });
  } catch (err) {
    authLogger.error("relay isolation: setting the reach limit failed", err, {
      operation: "relay_isolation_reach_limit_set_failed",
      adminId,
    });
    res.status(500).json({ error: "setting the limit failed" });
  }
});

export default router;
