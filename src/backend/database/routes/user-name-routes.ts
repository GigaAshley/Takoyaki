/**
 * Person name — the name a person is shown by (utils/person-name.ts).
 *
 *   PUT /users/me/name     → { displayName }   (body: { name })
 *   PUT /users/:id/name    → { displayName }   admin, any person (body: { name })
 *
 * A name can be changed but not cleared: an empty or too-long name is a 400.
 * The relay display name follows in the background; a relay that can't be
 * reached never fails the request.
 */

import type { AuthenticatedRequest } from "../../../types/index.js";
import type { RequestHandler, Response, Router } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { authLogger } from "../../utils/logger.js";
import { MAX_PERSON_NAME_LENGTH, setPersonName } from "../../utils/person-name.js";

const INVALID_NAME = `A name is needed (up to ${MAX_PERSON_NAME_LENGTH} characters)`;

async function answer(res: Response, userId: string, name: unknown, operation: string): Promise<void> {
  const result = await setPersonName(userId, name, operation);
  if (result.status === "invalid") {
    res.status(400).json({ error: INVALID_NAME });
    return;
  }
  if (result.status === "no_such_person") {
    res.status(404).json({ error: "User not found" });
    return;
  }
  res.json({ displayName: result.displayName });
}

export function registerUserNameRoutes(router: Router, authenticateJWT: RequestHandler): void {
  /**
   * @openapi
   * /users/me/name:
   *   put:
   *     summary: Set the current user's name
   *     description: The name the caller is shown by. Required to be non-empty; it can be changed but not cleared.
   *     tags:
   *       - Users
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               name:
   *                 type: string
   *     responses:
   *       200:
   *         description: The name as saved.
   *       400:
   *         description: Name missing, empty or too long.
   *       404:
   *         description: User not found.
   */
  router.put("/me/name", authenticateJWT, async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    try {
      await answer(res, userId, (req.body ?? {}).name, "person_name_set_by_self");
    } catch (err) {
      authLogger.error("Failed to set own name", err, { operation: "person_name_set_failed", userId });
      res.status(500).json({ error: "Failed to set name" });
    }
  });

  /**
   * @openapi
   * /users/{id}/name:
   *   put:
   *     summary: Set a user's name (admin only)
   *     description: The name the person is shown by. Required to be non-empty; it can be changed but not cleared.
   *     tags:
   *       - Users
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               name:
   *                 type: string
   *     responses:
   *       200:
   *         description: The name as saved.
   *       400:
   *         description: Name missing, empty or too long.
   *       403:
   *         description: Not authorized.
   *       404:
   *         description: User not found.
   */
  router.put("/:id/name", authenticateJWT, async (req, res) => {
    const userId = (req as AuthenticatedRequest).userId;
    const targetId = req.params.id as string;
    try {
      const caller = await db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId)).limit(1);
      if (caller.length === 0 || !caller[0].isAdmin) {
        return res.status(403).json({ error: "Not authorized" });
      }
      await answer(res, targetId, (req.body ?? {}).name, "person_name_set_by_admin");
    } catch (err) {
      authLogger.error("Failed to set a user's name", err, {
        operation: "person_name_set_failed",
        userId,
        targetId,
      });
      res.status(500).json({ error: "Failed to set name" });
    }
  });
}
