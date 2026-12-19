/**
 * outside-sends/routes.ts — the person's side of held sends, and the admin's
 * switch.
 *
 *   GET  /users/outside-sends              every send of the caller's: waiting
 *                                          ones with their card, decided ones
 *                                          as the line their conversation keeps
 *   POST /users/outside-sends/:id/send     the caller presses Send (confirm-it's-you)
 *   POST /users/outside-sends/:id/discard  the caller presses Don't send
 *
 *   GET  /users/admin/outside-sends  { holding }
 *   PUT  /users/admin/outside-sends  { holding: boolean } (confirm-it's-you)
 *
 * A press only ever comes from the person's own signed-in session: Send sits
 * behind confirm-it's-you, which access keys can never pass, so an agent
 * holding app credentials can't approve anything.
 */

import express, {
  type Request,
  type RequestHandler,
  type Response,
  type Router,
} from "express";
import type { AuthenticatedRequest } from "../../../types/index.js";
import { AuthManager } from "../../utils/auth-manager.js";
import {
  requireBrowserSession,
  requireRecentAuth,
} from "../../utils/recent-auth.js";
import { systemLogger } from "../../utils/logger.js";
import { decide, holdingOn, setHolding, viewFor } from "./held.js";

const ID_RE = /^[0-9a-f-]{36}$/;

export function createOutsideSendsRouter(): Router {
  const router = express.Router();
  const authenticateJWT = AuthManager.getInstance().createAuthMiddleware();

  // The person's own browser only: an agent holding an access key can neither read nor decide cards.
  router.get(
    "/",
    authenticateJWT,
    requireBrowserSession,
    async (req: Request, res: Response) => {
      try {
        res.json({
          sends: await viewFor((req as AuthenticatedRequest).userId),
        });
      } catch (err) {
        systemLogger.error("outside-sends: list failed", {
          operation: "outside_sends_list_failed",
          error: err instanceof Error ? err.message : String(err),
        });
        res.status(500).json({ error: "couldn't read your sends" });
      }
    },
  );

  const press = async (req: Request, res: Response, send: boolean) => {
    const id = String(req.params.id ?? "");
    if (!ID_RE.test(id))
      return res.status(404).json({ error: "no such send waiting for you" });
    try {
      const r = await decide((req as AuthenticatedRequest).userId, id, send);
      if (r.ok === false) return res.status(r.status).json({ error: r.error });
      return res.json({ state: r.state, summary: r.summary });
    } catch (err) {
      systemLogger.error("outside-sends: decision failed", {
        operation: "outside_sends_decide_failed",
        heldId: id,
        send,
        error: err instanceof Error ? err.message : String(err),
      });
      return res
        .status(500)
        .json({ error: "that didn't go through; try again" });
    }
  };
  router.post(
    "/:id/send",
    authenticateJWT,
    requireRecentAuth,
    async (req: Request, res: Response) => press(req, res, true),
  );
  router.post(
    "/:id/discard",
    authenticateJWT,
    requireBrowserSession,
    async (req: Request, res: Response) => press(req, res, false),
  );
  return router;
}

/** The admin's switch, beside Admin → Services (mounted under /users). */
export function registerOutsideSendsAdminRoutes(
  router: Router,
  requireAdmin: RequestHandler,
): void {
  router.get(
    "/admin/outside-sends",
    requireAdmin,
    async (_req: Request, res: Response) => {
      res.json({ holding: await holdingOn() });
    },
  );
  router.put(
    "/admin/outside-sends",
    requireAdmin,
    requireRecentAuth,
    async (req: Request, res: Response) => {
      const holding = (req.body ?? {}).holding;
      if (typeof holding !== "boolean")
        return res.status(400).json({ error: "holding must be true or false" });
      await setHolding(holding, (req as AuthenticatedRequest).userId);
      return res.json({ holding });
    },
  );
}
