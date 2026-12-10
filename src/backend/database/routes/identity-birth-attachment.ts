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
import type { Client as SSHClientType } from "ssh2";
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
import { BIRTH_ATTACHMENT_CONTENT_TYPE } from "../../../ui/api/pretty-view-upload-protocol.js";
import type { AuthenticatedRequest } from "../../../types/index.js";

export { BIRTH_ATTACHMENT_CONTENT_TYPE };

const SSH_CONNECT_TIMEOUT_MS = 5_000;

/** How long one upload may take end to end — nginx's 600s for this route,
 *  plus headroom. The server's whole-request limit is raised to this. */
export const BIRTH_ATTACHMENT_REQUEST_TIMEOUT_MS = 610_000;

/** The pane sends one file at a time, so a user never needs many at once;
 *  a machine's cap keeps these from crowding its shared SSH slots. */
export const MAX_UPLOADS_PER_USER = 2;
export const MAX_UPLOADS_PER_HOST = 4;

const inFlightByUser = new Map<string, number>();
const inFlightByHost = new Map<number, number>();

function take<K>(m: Map<K, number>, k: K): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}
function give<K>(m: Map<K, number>, k: K): void {
  const n = (m.get(k) ?? 1) - 1;
  if (n <= 0) m.delete(k);
  else m.set(k, n);
}

/** Test-only: forget every upload in flight. */
export function __resetInFlightForTest(): void {
  inFlightByUser.clear();
  inFlightByHost.clear();
}

export interface BirthAttachmentDeps {
  resolveHostById: typeof resolveHostById;
  connectOneShot: (host: unknown, timeoutMs: number) => Promise<SSHClientType>;
  landStreamedUpload: typeof landStreamedUpload;
}

const defaultDeps: BirthAttachmentDeps = {
  resolveHostById,
  connectOneShot: async (host, timeoutMs) =>
    (await connectOneShot(host as Parameters<typeof connectOneShot>[0], timeoutMs)) as SSHClientType,
  landStreamedUpload,
};

/** Status for a refusal: the caller's mistake (400) or the machine's (502). */
function statusFor(err: StreamedUploadError): number {
  if (err.reason === "sftp_error") return 502;
  if (err.reason === "per_file_size_overflow") return 413;
  if (err.reason === "idle_timeout") return 408;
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
      refuse(req, res, 415, { error: "unsupported_content_type" });
      return;
    }
    if (!Number.isInteger(hostId) || hostId <= 0 || filename === "" || !Number.isFinite(size)) {
      refuse(req, res, 400, { error: "invalid_query" });
      return;
    }
    const host = await deps.resolveHostById(hostId, userId);
    if (!host) {
      refuse(req, res, 404, { error: "unknown_host" });
      return;
    }

    if ((inFlightByUser.get(userId) ?? 0) >= MAX_UPLOADS_PER_USER || (inFlightByHost.get(hostId) ?? 0) >= MAX_UPLOADS_PER_HOST) {
      sshLogger.warn(
        `[birth-attachment] refused hostId=${hostId} reason=too_many_uploads userInFlight=${inFlightByUser.get(userId) ?? 0} hostInFlight=${inFlightByHost.get(hostId) ?? 0}`,
        { operation: "birth_attachment_refused", hostId, reason: "too_many_uploads" },
      );
      refuse(req, res, 429, { error: "too_many_uploads" });
      return;
    }
    take(inFlightByUser, userId);
    take(inFlightByHost, hostId);

    const startedAt = Date.now();
    sshLogger.info(
      `[birth-attachment] start hostId=${hostId} filename=${JSON.stringify(filename)} size=${size} mimetype=${mimetype}`,
      { operation: "birth_attachment_start", hostId, size, mimetype },
    );
    try {
      const landed = await getHostSemaphore(hostId).run(async () => {
        let conn: SSHClientType;
        try {
          conn = await deps.connectOneShot(host, SSH_CONNECT_TIMEOUT_MS);
        } catch (err) {
          throw new StreamedUploadError(
            "sftp_error",
            `couldn't connect to the machine: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          return await deps.landStreamedUpload(
            conn,
            { filename, size, mimetype },
            req as unknown as StreamedUploadSource,
          );
        } finally {
          try {
            conn.end();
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
      refuse(req, res, statusFor(e), { error: e.reason, message: e.message });
    } finally {
      give(inFlightByUser, userId);
      give(inFlightByHost, hostId);
    }
  };
}

/**
 * Answer without reading the rest of the body: the connection closes once
 * the answer is out, so the browser stops sending (and learns why) instead
 * of pushing the remaining bytes into a stalled socket.
 */
function refuse(req: Request, res: Response, status: number, body: Record<string, unknown>): void {
  res.setHeader("Connection", "close");
  res.once("finish", () => req.destroy());
  res.status(status).json(body);
}

const router = express.Router();
const authenticateJWT = AuthManager.getInstance().createAuthMiddleware();
router.post("/", authenticateJWT, makeBirthAttachmentHandler());

export default router;
