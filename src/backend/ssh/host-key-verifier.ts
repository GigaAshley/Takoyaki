import type { WebSocket } from "ws";
import { eq } from "drizzle-orm";
import { db, getSqlite } from "../database/db/index.js";
import { sessions } from "../database/db/schema.js";
import { isRecentlyConfirmed } from "../utils/recent-auth.js";
import { acceptPendingKey, fingerprintOf, listMachines } from "../host-trust/machines.js";
import { HostKeyRefusedError, judgeKey, keyFromBuffer } from "../host-trust/verify.js";
import { callerIsAdmin } from "../instance-wide/admin.js";
import { DatabaseSaveTrigger } from "../utils/database-save-trigger.js";
import { sshLogger } from "../utils/logger.js";

interface HostKeyVerificationData {
  scenario: "new" | "changed";
  ip: string;
  port: number;
  hostname?: string;
  fingerprint: string;
  oldFingerprint?: string;
  keyType: string;
  oldKeyType?: string;
  algorithm: string;
}

interface VerificationResponse {
  action: "accept" | "reject";
}

/**
 * Host-key checks for connections made on a person's behalf (terminal, files,
 * docker, stats, and the jump hosts on their way). The rule is host-trust's:
 * the key the machine is known by goes through, anything else waits for an
 * admin. An admin with a terminal open is asked there and can accept the new
 * key on the spot, if their sign-in has confirmed it's them in the last few
 * minutes (as the admin panel requires); everyone else is refused with the
 * reason.
 */
/** The session confirmed it's the person within the recent-auth window. */
async function sessionRecentlyConfirmed(sessionId: string | null, userId: string): Promise<boolean> {
  if (!sessionId) return false;
  try {
    const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    return !!session && session.userId === userId && isRecentlyConfirmed(session.confirmedAt);
  } catch {
    return false;
  }
}

export class SSHHostKeyVerifier {
  static async createHostVerifier(
    hostId: number | null,
    ip: string,
    port: number,
    ws: WebSocket | null,
    userId: string,
    isJumpHost: boolean = false,
    sessionId: string | null = null,
  ): Promise<(hostkey: Buffer, verify: (valid: boolean) => void) => void> {
    const purpose = isJumpHost ? "jump-host" : "session";
    return (hostkey: Buffer, verify: (valid: boolean) => void): void => {
      const verdict = judgeKey({ hostId, ip, port, purpose, userId }, hostkey);
      if (verdict.ok) {
        verify(true);
        return;
      }
      const refused = verdict.refused;
      if (!refused || !ws) {
        verify(false);
        return;
      }
      (async () => {
        try {
          if (!(await callerIsAdmin(userId)) || !(await sessionRecentlyConfirmed(sessionId, userId))) {
            verify(false);
            return;
          }
          const accepted = await this.askAdmin(ws, refused, ip, port, hostkey);
          if (accepted) {
            // Only the key this admin was shown is accepted.
            const result = acceptPendingKey(getSqlite(), refused.machineId, keyFromBuffer(hostkey).keyHex);
            DatabaseSaveTrigger.forceSave("host-trust-key-accepted").catch(() => undefined);
            if (result.accepted) {
              void import("../relay-isolation/index.js").then((m) => m.requestReachHandoff()).catch(() => undefined);
            }
            sshLogger.warn("host trust: admin accepted a machine's new key from a terminal", {
              operation: "host_trust_key_accepted",
              hostId,
              machineId: refused.machineId,
              result,
              userId,
            });
            // Accepting ties nothing to the wrong machine: check again.
            verify(judgeKey({ hostId, ip, port, purpose, userId }, hostkey).ok);
            return;
          }
          sshLogger.warn("host trust: admin rejected a machine's new key", {
            operation: "host_trust_key_rejected",
            hostId,
            machineId: refused.machineId,
            userId,
          });
          verify(false);
        } catch (error) {
          sshLogger.error("host trust: asking about a changed key failed", error, {
            operation: "host_trust_ask_failed",
            hostId,
            userId,
          });
          verify(false);
        }
      })();
    };
  }

  private static askAdmin(
    ws: WebSocket,
    refused: HostKeyRefusedError,
    ip: string,
    port: number,
    hostkey: Buffer,
  ): Promise<boolean> {
    const machine = listMachines(getSqlite()).find((m) => m.machineId === String(refused.machineId));
    const presented = keyFromBuffer(hostkey);
    return this.promptUserForChangedKey(
      ws,
      ip,
      port,
      machine?.entries[0]?.name,
      fingerprintOf(presented.keyHex),
      machine?.fingerprint ?? "unknown",
      presented.keyType,
      machine?.keyType ?? "unknown",
      "sha256",
    );
  }

  private static async promptUserForChangedKey(
    ws: WebSocket,
    ip: string,
    port: number,
    hostname: string | undefined,
    fingerprint: string,
    oldFingerprint: string,
    keyType: string,
    oldKeyType: string,
    algorithm: string,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => {
        ws.removeListener("message", messageHandler);
        sshLogger.error("Host key verification timeout (changed key)", {
          operation: "host_key_timeout",
          ip,
          port,
        });
        resolve(false);
      }, 120000);

      const messageHandler = (data: Buffer) => {
        try {
          const message = JSON.parse(data.toString());

          if (message.type === "host_key_verification_response") {
            clearTimeout(timeout);
            ws.removeListener("message", messageHandler);

            const response = message.data as VerificationResponse;
            resolve(response.action === "accept");
          }
        } catch (error) {
          sshLogger.error(
            "Error parsing host key verification response",
            error,
          );
        }
      };

      ws.on("message", messageHandler);

      const verificationData: HostKeyVerificationData = {
        scenario: "changed",
        ip,
        port,
        hostname,
        fingerprint,
        oldFingerprint,
        keyType,
        oldKeyType,
        algorithm,
      };

      ws.send(
        JSON.stringify({
          type: "host_key_changed",
          data: verificationData,
        }),
      );
    });
  }
}
