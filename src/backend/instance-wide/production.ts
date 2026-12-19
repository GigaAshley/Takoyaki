/**
 * instance-wide/production.ts — the production wiring for the engine: machine
 * enumeration from the DB, the local-host channel, and the process singleton.
 */
import { loadClaimedMachineIds, recordsMachineId } from "../host-trust/ids.js";
import { spawn } from "child_process";
import os from "os";
import { eq } from "drizzle-orm";
import { hosts, users } from "../database/db/schema.js";
import type { SshChannel, SshChannelExecOptions } from "../fleet-status/ssh-poll-orchestrator.js";
import {
  listSubstrateHosts,
  type SubstrateHostRecord,
} from "../distributor/list-substrate-hosts.js";
import { isLocalHostId } from "../claude-session/identity-artifact-reader.js";
import type { InstanceWideEngine, SyncMachine } from "./engine.js";

export interface ProductionMachine extends SyncMachine {
  /** The substrate host row used to reach the machine. */
  record: SubstrateHostRecord;
  local: boolean;
  /**
   * The machine is known by its SSH key (host-trust/), so its id is its key
   * machine's. Until then it goes by its old address-group id, which the key
   * machine takes over where it can, so sync state carries across.
   */
  keyed: boolean;
}

type GetDb = () => ReturnType<typeof import("../database/db/index.js").getDb>;

/**
 * Every fleet-substrate machine, one entry per physical box: entries tied to
 * one SSH key (host-trust/) are one machine; an entry not yet tied goes by its
 * old address group. A box several users registered is reached through its
 * primary row (id == machine id) when that row is a substrate row, else the
 * lowest-id substrate row. "Admin-owned"
 * is judged on that same row — the account whose home folder is actually
 * synced — so an employee's box an admin also registered never counts as the
 * admin's.
 */
export async function listMachines(getDb: GetDb): Promise<ProductionMachine[]> {
  const substrate = await listSubstrateHosts({ getDb });
  if (substrate.length === 0) return [];
  const rows = await getDb()
    .select({
      id: hosts.id,
      machineId: hosts.machineId,
      keyMachineId: hosts.keyMachineId,
      isAdmin: users.isAdmin,
    })
    .from(hosts)
    .leftJoin(users, eq(hosts.userId, users.id));

  const claimed = await loadClaimedMachineIds(getDb() as never);
  const byMachine = new Map<string, SubstrateHostRecord[]>();
  for (const rec of substrate) {
    // A box nothing has confirmed yet isn't synced (host-trust/ids.ts).
    if (rec.recordsId === null) continue;
    const mid = rec.recordsId ?? rec.keyMachineId ?? rec.machineId ?? rec.id;
    const list = byMachine.get(mid) ?? [];
    list.push(rec);
    byMachine.set(mid, list);
  }

  const out: ProductionMachine[] = [];
  for (const [machineId, recs] of byMachine) {
    recs.sort((a, b) => Number(a.id) - Number(b.id));
    const record = recs.find((r) => r.id === machineId) ?? recs[0];
    const machineRows = rows.filter((r) => recordsMachineId(r, claimed) === machineId);
    const syncedRow = machineRows.find((r) => String(r.id) === record.id);
    const hostRowIds = machineRows.map((r) => String(r.id));
    out.push({
      machineId,
      hostName: record.name,
      adminOwned: !!syncedRow?.isAdmin,
      hostRowIds,
      record,
      local: hostRowIds.some((id) => isLocalHostId(Number(id))),
      keyed: record.keyMachineId != null,
    });
  }
  return out.sort((a, b) => Number(a.machineId) - Number(b.machineId));
}

/**
 * Bash on the co-located host via the bind-mounted home (no SSH to self).
 * Runs as the container's root; host-ops re-owns what it writes.
 */
export function localChannel(): SshChannel {
  const home = process.env.HOME_HOST_DIR || os.homedir();
  return {
    exec(command: string, stdinBody?: Buffer, opts?: SshChannelExecOptions): Promise<string | null> {
      return new Promise((resolve) => {
        let child;
        try {
          // Own process group, so a timeout can stop the whole pipeline.
          child = spawn("bash", ["-c", command], {
            env: { ...process.env, HOME: home },
            stdio: ["pipe", "pipe", "pipe"],
            detached: true,
          });
        } catch {
          resolve(null);
          return;
        }
        // Honour the caller's time limit (host-ops relies on the channel for it).
        const timer = opts?.timeoutMs
          ? setTimeout(() => {
              try {
                if (child.pid) process.kill(-child.pid, "SIGKILL");
              } catch {
                /* already gone */
              }
              resolve(null);
            }, opts.timeoutMs)
          : undefined;
        timer?.unref?.();
        let stdout = "";
        child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf-8")));
        child.on("error", () => {
          if (timer) clearTimeout(timer);
          resolve(null);
        });
        child.on("close", (code: number | null) => {
          if (timer) clearTimeout(timer);
          resolve(code !== 0 && stdout === "" ? null : stdout.trim());
        });
        child.stdin.on("error", () => {});
        child.stdin.end(stdinBody ?? Buffer.alloc(0));
      });
    },
  };
}

let engine: InstanceWideEngine | null = null;
let machinesFn: (() => Promise<ProductionMachine[]>) | null = null;
let channelFn: ((m: ProductionMachine) => Promise<SshChannel | null>) | null = null;

export function setInstanceWide(
  e: InstanceWideEngine,
  listFn: () => Promise<ProductionMachine[]>,
  acquireFn?: (m: ProductionMachine) => Promise<SshChannel | null>,
): void {
  engine = e;
  machinesFn = listFn;
  channelFn = acquireFn ?? null;
}

/** A channel to run commands on a machine (bind-mounted home for the local one), or null. */
export async function acquireMachineChannel(m: ProductionMachine): Promise<SshChannel | null> {
  if (!channelFn) return null;
  try {
    return await channelFn(m);
  } catch {
    return null;
  }
}

export function getInstanceWide(): InstanceWideEngine | null {
  return engine;
}

export async function getMachines(): Promise<ProductionMachine[]> {
  return machinesFn ? machinesFn() : [];
}

/** The machine a hosts row points at, if it takes part in instance-wide sync. */
export async function machineForHostRow(hostId: number): Promise<ProductionMachine | null> {
  const id = String(hostId);
  return (await getMachines()).find((m) => m.hostRowIds.includes(id)) ?? null;
}

/**
 * The machine whose synced home folder this host row reaches — the synced row
 * itself, or another row logging into the same account on that box — else
 * null. Other accounts on the box hold only their users' own skills and roles.
 */
export async function syncedMachineForHostRow(
  hostId: number,
  rowUsername: () => Promise<unknown>,
): Promise<ProductionMachine | null> {
  const machine = await machineForHostRow(hostId);
  if (!machine) return null;
  if (machine.record.id === String(hostId)) return machine;
  const syncedUser = (machine.record._connDetails as { username?: unknown }).username;
  const username = await rowUsername();
  return typeof syncedUser === "string" && username === syncedUser ? machine : null;
}

/**
 * Skill/role names the app's own standard files use (built-in skills it
 * distributes, plus retired ones it actively deletes). Making one of these
 * instance-wide would have two mechanisms fighting over one folder.
 */
export function reservedNameCheck(
  catalogInstallPaths: string[],
  retiredDirs: readonly string[],
): (kind: "skill" | "role", name: string) => boolean {
  // A skill's real folder (fleet/skills) or its stand-in (.claude/skills).
  const skills = new Set<string>();
  for (const p of catalogInstallPaths) {
    const m = /^~\/(?:fleet|\.claude)\/skills\/([^/]+)\//.exec(p);
    if (m) skills.add(m[1]);
  }
  for (const d of retiredDirs) {
    const m = /^(?:fleet|\.claude)\/skills\/([^/]+)$/.exec(d);
    if (m) skills.add(m[1]);
  }
  return (kind, name) => kind === "skill" && skills.has(name);
}
