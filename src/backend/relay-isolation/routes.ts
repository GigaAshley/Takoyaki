/**
 * Admin routes for relay isolation.
 *
 * POST /relay-isolation/place-existing-agents — the one-time step at upgrade:
 * records the machine of every agent (live and archived) that predates
 * isolation. Re-running only fills in what is still missing. Admin only.
 *
 * Mount point: app.use("/relay-isolation", relayIsolationRoutes)
 */
import express from "express";
import type { Request, Response } from "express";
import { AuthManager } from "../utils/auth-manager.js";
import { authLogger } from "../utils/logger.js";
import type { AuthenticatedRequest } from "../../types/index.js";
import { runInitialPlacement } from "./index.js";

const router = express.Router();
const requireAdmin = AuthManager.getInstance().createAdminMiddleware();

router.post("/place-existing-agents", requireAdmin, async (req: Request, res: Response): Promise<void> => {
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

export default router;
