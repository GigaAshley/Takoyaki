/**
 * /sharing — the "Shared with" control for agents, roles, projects, sidebar
 * apps and scheduled tasks.
 *
 *   GET  /sharing?hostId&kind&slug                     → who it's shared with, everyone on the machine
 *   GET  /sharing/people?hostId                        → everyone on the machine (a new task's list)
 *   POST /sharing/plan { hostId, kind, slug, add?, remove?, shareRoles?, shareRolesFor? }
 *                                                      → what the change reaches
 *   PUT  /sharing      { same }                        → apply it
 *
 * A change is the people ticked (`add`) and unticked (`remove`), applied to
 * the list as it is on disk at that moment — never a whole list built from a
 * stale copy, so two people changing the same list don't undo each other.
 *
 * Who-can-see is organization, not security: machine access stays the only
 * boundary. Anyone who can see a thing may change its list. On a machine with
 * a single person every answer is `{ multiUser: false }` (worked out before
 * any SSH) and nothing is written. A thing's list is answered only to someone
 * it is visible to, and things hidden from the caller are counted in a
 * confirm, never named.
 *
 * Shapes: .planning/shape-sharing-agents-roles-projects.closed.md,
 *         .planning/shape-sharing-apps-tasks.closed.md
 */
import express from "express";
import type { Request, Response } from "express";
import type { AuthenticatedRequest } from "../../../types/index.js";
import { AuthManager } from "../../utils/auth-manager.js";
import { databaseLogger } from "../../utils/logger.js";
import { getUsernameForUserId } from "../../utils/host-user-counter.js";
import { ShareError } from "../../sharing/sharing-plan.js";
import {
  applyShare,
  describe,
  load,
  parseChange,
  parseHostId,
  parseTarget,
  peopleOn,
  planFor,
  planSummary,
} from "../../sharing/sharing-change.js";
import { HttpError, withHost } from "../../sharing/host-conn.js";
import { resolveHostById } from "../../ssh/host-resolver.js";

const router = express.Router();
const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();

/** The caller's username; 404 when they have none. */
async function youFor(userId: string): Promise<string> {
  const you = await getUsernameForUserId(userId);
  if (!you) throw new HttpError(404, "Not found");
  return you;
}

function sendError(res: Response, err: unknown, ctx: Record<string, unknown>): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof ShareError) {
    const status = err.code === "not_found" ? 404 : 400;
    res.status(status).json({ error: err.message, code: err.code });
    return;
  }
  databaseLogger.error("sharing: request failed", {
    operation: "sharing_failed",
    ...ctx,
    error: err instanceof Error ? err.message : String(err),
  });
  res.status(500).json({ error: "sharing failed" });
}

router.get("/", authenticateJWT, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const t = parseTarget(req.query as Record<string, unknown>);
  if (typeof t === "string") {
    res.status(400).json({ error: t });
    return;
  }
  try {
    const { people, names } = await peopleOn(t.hostId);
    if (people.length < 2) {
      // Still only for the caller's own hosts.
      if (!(await resolveHostById(t.hostId, userId))) throw new HttpError(404, "Host not found");
      res.json({ multiUser: false });
      return;
    }
    const you = await youFor(userId);
    const out = await withHost(t.hostId, userId, async (conn) => {
      const loaded = await load(conn, t, userId, you, people);
      return { ...describe(loaded.state, t, loaded.you), names };
    });
    res.json(out);
  } catch (err) {
    sendError(res, err, { userId, ...t });
  }
});

router.get("/people", authenticateJWT, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const hostId = parseHostId((req.query as Record<string, unknown>).hostId);
  if (typeof hostId === "string") {
    res.status(400).json({ error: hostId });
    return;
  }
  try {
    if (!(await resolveHostById(hostId, userId))) throw new HttpError(404, "Host not found");
    const { people, names } = await peopleOn(hostId);
    const you = await getUsernameForUserId(userId);
    if (people.length < 2 || !you) {
      res.json({ multiUser: false });
      return;
    }
    res.json({ multiUser: true, you, people, names });
  } catch (err) {
    sendError(res, err, { userId, hostId, op: "people" });
  }
});

router.post("/plan", authenticateJWT, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const t = parseTarget(body);
  const change = parseChange(body);
  if (typeof t === "string" || typeof change === "string") {
    res.status(400).json({ error: typeof t === "string" ? t : change });
    return;
  }
  try {
    const { people, names } = await peopleOn(t.hostId);
    if (people.length < 2) throw new HttpError(409, "Only one person uses this host");
    const you = await youFor(userId);
    const out = await withHost(t.hostId, userId, async (conn) => {
      const loaded = await load(conn, t, userId, you, people);
      return { ...planSummary(planFor(loaded, t, change), loaded.state, loaded.you), names };
    });
    res.json(out);
  } catch (err) {
    sendError(res, err, { userId, ...t, op: "plan" });
  }
});

router.put("/", authenticateJWT, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const t = parseTarget(body);
  const change = parseChange(body);
  if (typeof t === "string" || typeof change === "string") {
    res.status(400).json({ error: typeof t === "string" ? t : change });
    return;
  }
  try {
    const { people, names } = await peopleOn(t.hostId);
    if (people.length < 2) throw new HttpError(409, "Only one person uses this host");
    const you = await youFor(userId);
    const { control } = await applyShare(t, change, { userId, you }, people);
    const out = "gone" in control ? control : { ...control, names };
    res.json(out);
  } catch (err) {
    sendError(res, err, { userId, ...t, op: "apply" });
  }
});

export default router;
