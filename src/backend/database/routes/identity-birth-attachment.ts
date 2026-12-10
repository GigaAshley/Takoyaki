/**
 * POST /identities/birth/attachment — put one of a new conversation's
 * attachments on the machine its agent will live on, before the agent exists.
 *
 * The new-conversation pane uploads each attached file here (raw bytes as the
 * body; filename, size and type in the query), then sends the agent's first
 * message — the words plus the landed files, in the same form a conversation's
 * own upload sends — with the birth request, so it reaches the newborn's inbox
 * whether or not its conversation is ever open. Files land exactly where a
 * conversation's uploads do (landStreamedUpload).
 *
 * The body is streamed straight to the machine: its content type is our own,
 * so none of the app-wide body parsers buffers it.
 */
import express from "express";
import type { Request, Response } from "express";
import { AuthManager } from "../../utils/auth-manager.js";
import { sshLogger } from "../../utils/logger.js";
import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { getHostSemaphore } from "../../ssh/host-semaphore-registry.js";
import { resolveHostById } from "../../ssh/host-resolver.js";
import {
  landStreamedUpload,
  StreamedUploadError,
  type StreamedUploadSource,
} from "../../ssh/pretty-view-upload.js";
import type { AuthenticatedRequest } from "../../../types/index.js";

/** The body's content type; anything else is refused. */
export const BIRTH_ATTACHMENT_CONTENT_TYPE = "application/vnd.takoyaki.attachment";

const SSH_CONNECT_TIMEOUT_MS = 5_000;

export interface BirthAttachmentDeps {
  resolveHostById: typeof resolveHostById;
  connectOneShot: (host: unknown, timeoutMs: number) => Promise<unknown>;
  landStreamedUpload: typeof landStreamedUpload;
}

const defaultDeps: BirthAttachmentDeps = {
  resolveHostById,
  connectOneShot: (host, timeoutMs) =>
    connectOneShot(host as Parameters<typeof connectOneShot>[0], timeoutMs),
  landStreamedUpload,
};

/** Status for a refusal: the caller's mistake (400) or the machine's (502). */
function statusFor(err: StreamedUploadError): number {
  if (err.reason === "sftp_error") return 502;
  if (err.reason === "per_file_size_overflow") return 413;
  return 400;
}

export function makeBirthAttachmentHandler(deps: BirthAttachmentDeps = defaultDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const userId = (req as AuthenticatedRequest).userId;
    const q = req.query as Record<string, unknown>;
    const hostId = Number(q.hostId);
    const filename = typeof q.filename === "string" ? q.filename : "";
    const size = Number(q.size);
    const mimetype = typeof q.mimetype === "string" && q.mimetype !== "" ? q.mimetype : "application/octet-stream";

    if (!req.is(BIRTH_ATTACHMENT_CONTENT_TYPE)) {
      res.status(415).json({ error: "unsupported_content_type" });
      return;
    }
    if (!Number.isInteger(hostId) || hostId <= 0 || filename === "" || !Number.isFinite(size)) {
      res.status(400).json({ error: "invalid_query" });
      return;
    }
    const host = await deps.resolveHostById(hostId, userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    const startedAt = Date.now();
    sshLogger.info(
      `[birth-attachment] start hostId=${hostId} filename=${JSON.stringify(filename)} size=${size} mimetype=${mimetype}`,
      { operation: "birth_attachment_start", hostId, size, mimetype },
    );
    try {
      const landed = await getHostSemaphore(hostId).run(async () => {
        let conn: { end?: () => void } | null = null;
        try {
          conn = (await deps.connectOneShot(host, SSH_CONNECT_TIMEOUT_MS)) as { end?: () => void };
        } catch (err) {
          throw new StreamedUploadError(
            "sftp_error",
            `couldn't connect to the machine: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          return await deps.landStreamedUpload(
            conn as Parameters<typeof landStreamedUpload>[0],
            { filename, size, mimetype },
            req as unknown as StreamedUploadSource,
          );
        } finally {
          try {
            conn.end?.();
          } catch {
            /* ignore */
          }
        }
      });
      sshLogger.info(
        `[birth-attachment] landed hostId=${hostId} size=${size} landingPath=${landed.landingPath} elapsedMs=${Date.now() - startedAt}`,
        { operation: "birth_attachment_landed", hostId, size, landingPath: landed.landingPath },
      );
      res.json({ filename, size, mimetype, landingPath: landed.landingPath, uploadTimestamp: landed.uploadTimestamp });
    } catch (err) {
      const e =
        err instanceof StreamedUploadError
          ? err
          : new StreamedUploadError("sftp_error", err instanceof Error ? err.message : String(err));
      sshLogger.warn(
        `[birth-attachment] failed hostId=${hostId} size=${size} reason=${e.reason} message=${e.message} elapsedMs=${Date.now() - startedAt}`,
        { operation: "birth_attachment_failed", hostId, size, reason: e.reason, error: e.message },
      );
      // The browser is gone; nobody to answer.
      if (e.reason === "client_gone" || res.headersSent) return;
      res.status(statusFor(e)).json({ error: e.reason, message: e.message });
    }
  };
}

const router = express.Router();
const authenticateJWT = AuthManager.getInstance().createAuthMiddleware();
router.post("/", authenticateJWT, makeBirthAttachmentHandler());

export default router;
