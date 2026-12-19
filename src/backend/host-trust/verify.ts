/**
 * host-trust/verify.ts — the one host-key check every SSH connection makes.
 *
 * Hand `hostKeyVerifier(...)` to ssh2 as `hostVerifier`. It ties an entry to
 * its machine on first sight, lets through the key the machine is known by,
 * and refuses anything else (a changed key waits for an admin, see
 * machines.ts). A connection with no host entry behind it (quick connect, an
 * admin probing an address before adding it) has nothing to check against
 * and goes ahead.
 *
 * All connections offer the same host-key algorithms in the same order, so a
 * box shows the same one of its keys to every part of Takoyaki.
 */
import type { ServerHostKeyAlgorithm } from "ssh2";
import { getSqlite } from "../database/db/index.js";
import { DatabaseSaveTrigger } from "../utils/database-save-trigger.js";
import { sshLogger } from "../utils/logger.js";
import { checkEntryKey, type PresentedKey, type SeenRoute } from "./machines.js";

export const KEY_CHANGED_MESSAGE = "This machine's key changed. An admin needs to accept the new one.";

export const HOST_KEY_ALGORITHMS: ServerHostKeyAlgorithm[] = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp521",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp256",
  "rsa-sha2-512",
  "rsa-sha2-256",
  "ssh-rsa",
  "ssh-dss",
];

export class HostKeyRefusedError extends Error {
  readonly reason: "changed" | "unconfirmed";
  readonly machineId: number;
  constructor(reason: "changed" | "unconfirmed", machineId: number) {
    super(KEY_CHANGED_MESSAGE);
    this.name = "HostKeyRefusedError";
    this.reason = reason;
    this.machineId = machineId;
  }
}

export function keyFromBuffer(key: Buffer): PresentedKey {
  let keyType = "unknown";
  if (key.length >= 4) {
    const len = key.readUInt32BE(0);
    if (len <= 256 && len <= key.length - 4) {
      const t = key.toString("utf8", 4, 4 + len);
      if (t.startsWith("ssh-") || t.startsWith("ecdsa-")) keyType = t;
    }
  }
  return { keyType, keyHex: key.toString("hex") };
}

export interface VerifyTarget {
  /** The host entry the connection goes through; null when there is none. */
  hostId: number | null | undefined;
  ip: string;
  port: number;
  /** What the connection is for, for the log. */
  purpose: string;
  userId?: string | null;
  /**
   * True when the connection goes straight to `ip`:`port` without the
   * entry's jump hosts or proxy. A connection like that to an entry that is
   * reached through them shows some other box's key, which says nothing about
   * the entry's machine.
   */
  direct?: boolean;
}

/** Filled in when the check refuses, so the caller can say why. */
export interface VerifyOutcome {
  refused?: HostKeyRefusedError;
}

export type CheckKey = (hostId: number, key: PresentedKey, seen: SeenRoute) => ReturnType<typeof checkEntryKey>;

const realCheck: CheckKey = (hostId, key, seen) => checkEntryKey(getSqlite(), hostId, key, undefined, seen);
let checkKey: CheckKey = realCheck;

export function __setCheckKeyForTests(fn: CheckKey | null): void {
  checkKey = fn ?? realCheck;
}

/**
 * The verdict for a key a connection is showing. Never throws: a check that
 * can't run refuses.
 */
export function judgeKey(target: VerifyTarget, raw: Buffer): { ok: boolean; refused?: HostKeyRefusedError } {
  if (target.hostId === null || target.hostId === undefined) return { ok: true };
  const presented = keyFromBuffer(raw);
  try {
    const v = checkKey(target.hostId, presented, { ip: target.ip, port: target.port, direct: target.direct === true });
    if (v.verdict === "ok") {
      if (v.tied) {
        sshLogger.info("host trust: entry tied to its machine", {
          operation: "host_trust_entry_tied",
          hostId: target.hostId,
          machineId: v.machineId,
          ip: target.ip,
          port: target.port,
          purpose: target.purpose,
          keyType: presented.keyType,
        });
        DatabaseSaveTrigger.triggerSave("host-trust-tie");
      }
      return { ok: true };
    }
    // Nothing to check against: no such entry, or the connection didn't go
    // where the entry points. Nothing is tied or recorded either way.
    if (v.verdict === "no-entry" || v.verdict === "unbound") {
      if (v.verdict === "unbound") {
        sshLogger.info("host trust: connection didn't go where its entry points; key not counted", {
          operation: "host_trust_unbound",
          hostId: target.hostId,
          ip: target.ip,
          port: target.port,
          purpose: target.purpose,
          direct: target.direct === true,
        });
      }
      return { ok: true };
    }
    sshLogger.warn("host trust: connection refused, the machine's key isn't the one remembered", {
      operation: "host_trust_key_refused",
      verdict: v.verdict,
      hostId: target.hostId,
      machineId: v.machineId,
      ip: target.ip,
      port: target.port,
      purpose: target.purpose,
      keyType: presented.keyType,
      userId: target.userId ?? undefined,
    });
    if (v.recorded) DatabaseSaveTrigger.forceSave("host-trust-key-pending").catch(() => undefined);
    return { ok: false, refused: new HostKeyRefusedError(v.verdict, v.machineId) };
  } catch (err) {
    sshLogger.error("host trust: key check failed, connection refused", err, {
      operation: "host_trust_check_failed",
      hostId: target.hostId,
      ip: target.ip,
      port: target.port,
      purpose: target.purpose,
    });
    return { ok: false };
  }
}

/** For ssh2's `hostVerifier`. */
export function hostKeyVerifier(target: VerifyTarget, outcome?: VerifyOutcome): (key: Buffer, verify: (ok: boolean) => void) => void {
  return (key, verify) => {
    const v = judgeKey(target, key);
    if (!v.ok && outcome && v.refused) outcome.refused = v.refused;
    verify(v.ok);
  };
}

/** ssh2's error when a host verifier says no. */
export function isHostKeyRejection(err: unknown): boolean {
  return err instanceof Error && /verification failed|Host denied/i.test(err.message);
}

/** A connection refused for a changed key, however far up it was passed. */
export function isKeyChangedError(err: unknown): boolean {
  return err instanceof HostKeyRefusedError || (err instanceof Error && err.message.includes(KEY_CHANGED_MESSAGE));
}
