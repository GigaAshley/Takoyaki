/**
 * host-trust/probe.ts — learning the key of entries nothing has connected
 * through yet.
 *
 * Most entries are tied to their machine within moments by Takoyaki's own
 * background connections. Some never would be: the machine Takoyaki runs on
 * is mostly reached without SSH, and an entry nobody uses sits untied. So
 * once a minute, each untied SSH entry that's reached directly gets a
 * handshake that stops as soon as the machine has shown its key: no sign-in
 * is attempted. Entries behind a jump host or proxy are left to the
 * connections that go through them.
 */
import ssh2 from "ssh2";
import { getSqlite } from "../database/db/index.js";
import { sshLogger } from "../utils/logger.js";
import { HOST_KEY_ALGORITHMS, judgeKey } from "./verify.js";

const { Client } = ssh2;

export const PROBE_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 10_000;
/** An entry whose machine didn't answer isn't asked again for this long. */
const RETRY_AFTER_MS = 10 * 60_000;
const AT_ONCE = 4;

interface Untied {
  id: number;
  ip: string;
  port: number;
}

/** Untied entries reached directly over SSH. */
export function untiedEntries(): Untied[] {
  return getSqlite()
    .prepare(
      `SELECT id, ip, COALESCE(ssh_port, port) AS port FROM ssh_data
        WHERE key_machine_id IS NULL
          AND COALESCE(connection_type, 'ssh') = 'ssh'
          AND COALESCE(enable_ssh, 1) = 1
          AND (jump_hosts IS NULL OR jump_hosts = '' OR jump_hosts = '[]')
          AND COALESCE(use_socks5, 0) = 0
        ORDER BY id`,
    )
    .all() as Untied[];
}

/** Opens a handshake to see the machine's key, and hangs up. Resolves whether the key was seen. */
export function probeKey(entry: Untied, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const conn = new Client();
    let seen = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        conn.end();
      } catch {
        /* already gone */
      }
      resolve(seen);
    };
    const timer = setTimeout(finish, timeoutMs);
    conn.on("error", finish);
    conn.on("close", finish);
    conn.on("ready", finish);
    try {
      conn.connect({
        host: entry.ip.trim(),
        port: entry.port || 22,
        username: "takoyaki-key-probe",
        readyTimeout: timeoutMs,
        algorithms: { serverHostKey: HOST_KEY_ALGORITHMS },
        hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
          seen = true;
          judgeKey({ hostId: entry.id, ip: entry.ip, port: entry.port, purpose: "key-probe", direct: true }, key);
          // Stop here: the key was all this connection was for.
          verify(false);
        },
      });
    } catch {
      finish();
    }
  });
}

/** Probe one entry now, if it is untied and reached directly; resolves when done. */
export async function probeEntryNow(entryId: number): Promise<void> {
  const e = untiedEntries().find((x) => x.id === entryId);
  if (e) await probeKey(e);
}

export function startKeyProbe(deps: { list?: () => Untied[]; probe?: (e: Untied) => Promise<boolean>; now?: () => number } = {}): {
  runOnce: () => Promise<void>;
  /** The pass started right away. */
  first: Promise<void>;
  stop: () => void;
} {
  const list = deps.list ?? untiedEntries;
  const probe = deps.probe ?? ((e: Untied) => probeKey(e));
  const now = deps.now ?? Date.now;
  const quietUntil = new Map<number, number>();
  let running = false;

  const runOnce = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const due = list().filter((e) => (quietUntil.get(e.id) ?? 0) <= now());
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(AT_ONCE, due.length) }, async () => {
          while (next < due.length) {
            const e = due[next++];
            const seen = await probe(e).catch(() => false);
            if (!seen) quietUntil.set(e.id, now() + RETRY_AFTER_MS);
            else quietUntil.delete(e.id);
          }
        }),
      );
    } catch (err) {
      sshLogger.warn("host trust: key probe pass failed", {
        operation: "host_trust_probe_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      running = false;
    }
  };

  const first = runOnce();
  const timer = setInterval(() => void runOnce(), PROBE_INTERVAL_MS);
  timer.unref?.();
  return { runOnce, first, stop: () => clearInterval(timer) };
}
