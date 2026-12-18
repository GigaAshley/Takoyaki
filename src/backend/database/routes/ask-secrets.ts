import type { AuthenticatedRequest } from "../../../types/index.js";
import express from "express";
import type { Request, Response } from "express";
import { AuthManager } from "../../utils/auth-manager.js";
import { sshLogger } from "../../utils/logger.js";
import { HttpError, withHost } from "../../sharing/host-conn.js";
import { IdentityBeingArchivedError, IdentityGoneError } from "../../claude-session/per-identity-file.js";
import { IDENTITY_KEY_RE } from "../../claude-session/identity-artifact-reader.js";
import { MAX_SECRET_BYTES, secretSlug, writeIdentitySecret } from "../../claude-session/identity-secret-file.js";

// shape-tray-secrets: a secret answered in the tray goes here instead of into
// the chat. It is written straight onto the agent's machine and the reply is
// only where it landed; the compose box then sends the answer naming that
// place. The value is never logged or stored on the server.
//
//   POST /ask-secrets  body { hostId, identityName, askId, questionIndex, questionCount, value }
//     → 200 { path }   where the agent finds it
//     → 400 bad request · 404 not your machine · 410 agent gone or being archived
//     → 413 too large · 504 machine unreachable · 500 the write failed

const router = express.Router();
const authenticateJWT = AuthManager.getInstance().createAuthMiddleware();

export interface AskSecretRequest {
  hostId: number;
  identityName: string;
  askId: string;
  questionIndex: number;
  questionCount: number;
  value: string;
}

/** The request's fields, or an error string. Never echoes the value. */
export function validateAskSecretRequest(body: unknown): { ok: true; value: AskSecretRequest } | { ok: false; status: number; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, status: 400, error: "invalid request" };
  const b = body as Record<string, unknown>;
  const hostId = Number(b.hostId);
  if (!Number.isInteger(hostId) || hostId <= 0) return { ok: false, status: 400, error: "hostId is required" };
  if (typeof b.identityName !== "string" || !IDENTITY_KEY_RE.test(b.identityName)) {
    return { ok: false, status: 400, error: "identityName is required" };
  }
  if (typeof b.askId !== "string" || b.askId.length === 0 || b.askId.length > 200) return { ok: false, status: 400, error: "askId is required" };
  const questionCount = Number(b.questionCount);
  const questionIndex = Number(b.questionIndex);
  if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > 4) return { ok: false, status: 400, error: "invalid questionCount" };
  if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= questionCount) return { ok: false, status: 400, error: "invalid questionIndex" };
  if (typeof b.value !== "string" || b.value.length === 0) return { ok: false, status: 400, error: "value is required" };
  if (Buffer.byteLength(b.value, "utf-8") > MAX_SECRET_BYTES) return { ok: false, status: 413, error: "secret too large" };
  return { ok: true, value: { hostId, identityName: b.identityName, askId: b.askId, questionIndex, questionCount, value: b.value } };
}

router.post("/", authenticateJWT, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const v = validateAskSecretRequest(req.body);
  if (!v.ok) {
    const bad = v as { ok: false; status: number; error: string };
    return res.status(bad.status).json({ error: bad.error });
  }
  const { hostId, identityName, askId, questionIndex, questionCount, value } = v.value;
  const slug = secretSlug(askId, questionIndex, questionCount);
  try {
    const where = await withHost(hostId, userId, (conn) => writeIdentitySecret(identityName, slug, value, { hostId, conn }));
    return res.json({ path: where });
  } catch (err) {
    const status =
      err instanceof HttpError
        ? err.status
        : err instanceof IdentityGoneError || err instanceof IdentityBeingArchivedError
          ? 410
          : 500;
    sshLogger.warn("ask-secrets: couldn't write the secret", {
      operation: "identity_secret_write_failed",
      hostId,
      identityName,
      slug,
      status,
      error: err instanceof Error ? err.message : String(err),
    });
    const message =
      status === 404
        ? "Machine not found"
        : status === 504
          ? "The agent's machine can't be reached"
          : status === 410
            ? "This agent is gone or being archived"
            : "Couldn't write the secret on the agent's machine";
    return res.status(status).json({ error: message });
  }
});

export default router;
