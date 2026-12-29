/**
 * relay-isolation/admin.ts — what the admin panel's Relay section shows and
 * changes: the openings, the reach limit, whether the relay has the latest list, and the
 * machine that runs Takoyaki (outside isolation). Also settling a name the
 * one-time placement step flagged, which is a hidden admin request, not a
 * panel feature.
 *
 * Shape: shape-relay-openings-admin (campaign relay-isolation).
 */
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "../database/db/index.js";
import { hosts, users } from "../database/db/schema.js";
import type { RelayIsolationStatus } from "./handoff.js";
import type { Opening } from "./reach.js";
import {
  addOpening,
  getAgentRecord,
  getReachLimit,
  listAgentConflicts,
  listAgentRecords,
  listOpeningRows,
  recordAgentMachine,
  removeOpening,
  type OpeningRow,
} from "./store.js";

export interface AdminMachine {
  machineId: string;
  name: string;
  /** Address and port, so two names for one box can be told apart. */
  address: string;
  /** The machine running Takoyaki and its relay. */
  local: boolean;
}

export interface AdminAgent {
  mxid: string;
  name: string;
  machineId: string;
  machineName: string;
}

export type OpeningEnd =
  | { type: "machine"; machineId: string; name: string; address: string | null; gone: boolean }
  | { type: "agent"; mxid: string; name: string; machineName: string | null; gone: boolean };

export interface AdminOpening {
  id: number;
  kind: Exclude<Opening["kind"], "all">;
  ends: [OpeningEnd, OpeningEnd];
  /** Something this opening points at no longer exists. */
  gone: boolean;
  openedBy: string | null;
  openedAt: string;
}

export interface RelayOverview {
  /** null when isolation isn't running in this process (relay not set up). */
  status: RelayIsolationStatus | null;
  allMachines: { id: number; openedBy: string | null; openedAt: string } | null;
  openings: AdminOpening[];
  /** What the pickers offer: machines that run agents, live agents with a recorded machine. */
  machines: AdminMachine[];
  agents: AdminAgent[];
  takoyakiMachine: AdminMachine | null;
  /** The most different agents one agent may reach in an hour. */
  reachLimit: number;
}

export interface AdminDeps {
  status(): RelayIsolationStatus | null;
  /** Machines that run agents. */
  machines(): Promise<AdminMachine[]>;
  /** Accounts the relay has switched off (archived agents and the like). */
  switchedOff(): Promise<ReadonlySet<string>>;
}

async function usernames(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, ids));
  return new Map(rows.map((r) => [r.id, r.username]));
}

/**
 * Each machine that still has at least one host entry tied to it by its key
 * (host-trust/), named after its first entry.
 */
async function machinesWithHostRows(): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: hosts.id, keyMachineId: hosts.keyMachineId, name: hosts.name })
    .from(hosts)
    .where(isNotNull(hosts.keyMachineId));
  const out = new Map<string, string>();
  for (const r of rows.sort((a, b) => a.id - b.id)) {
    const machineId = String(r.keyMachineId);
    if (!out.has(machineId)) out.set(machineId, r.name || `host ${r.id}`);
  }
  return out;
}

function addressOf(ip: string, port: number): string {
  return port && port !== 22 ? `${ip}:${port}` : ip;
}

/**
 * Machines that run agents, one per SSH key (host-trust/), read straight from
 * the host entries (no credentials touched). An entry Takoyaki hasn't
 * connected through yet belongs to no machine and isn't listed. Named after
 * the machine's first entry.
 */
export async function listAgentMachinesForAdmin(isLocal: (hostId: number) => boolean): Promise<AdminMachine[]> {
  const rows = await db
    .select({ id: hosts.id, keyMachineId: hosts.keyMachineId, name: hosts.name, ip: hosts.ip, port: hosts.port })
    .from(hosts)
    .where(and(eq(hosts.runsFleetSubstrate, true), isNotNull(hosts.keyMachineId)));
  const byMachine = new Map<string, typeof rows>();
  for (const r of rows.sort((a, b) => a.id - b.id)) {
    const machineId = String(r.keyMachineId);
    byMachine.set(machineId, [...(byMachine.get(machineId) ?? []), r]);
  }
  const out: AdminMachine[] = [];
  for (const [machineId, group] of byMachine) {
    const first = group[0];
    out.push({
      machineId,
      name: first.name || `host ${first.id}`,
      address: addressOf(first.ip, first.port),
      local: group.some((r) => isLocal(r.id)),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function liveAgents(deps: AdminDeps, machines: AdminMachine[]): Promise<AdminAgent[]> {
  const [records, off] = await Promise.all([listAgentRecords(), deps.switchedOff()]);
  const machineName = new Map(machines.map((m) => [m.machineId, m.name]));
  return records
    .filter((r) => !off.has(r.mxid))
    .map((r) => ({
      mxid: r.mxid,
      name: r.identityName,
      machineId: r.machineId,
      machineName: machineName.get(r.machineId) ?? `machine ${r.machineId}`,
    }))
    .sort((x, y) => x.name.localeCompare(y.name) || x.machineName.localeCompare(y.machineName));
}

export async function relayOverview(deps: AdminDeps): Promise<RelayOverview> {
  const machines = await deps.machines();
  const [agents, rows, withRows, reachLimit] = await Promise.all([
    liveAgents(deps, machines),
    listOpeningRows(),
    machinesWithHostRows(),
    getReachLimit(),
  ]);
  const names = await usernames([...new Set(rows.map((r) => r.createdBy).filter((x): x is string => !!x))]);
  const byMachine = new Map(machines.map((m) => [m.machineId, m]));
  const byAgent = new Map(agents.map((a) => [a.mxid, a]));

  const machineEnd = (machineId: string): OpeningEnd => {
    const m = byMachine.get(machineId);
    return {
      type: "machine",
      machineId,
      name: m?.name ?? withRows.get(machineId) ?? `machine ${machineId}`,
      address: m?.address ?? null,
      gone: !withRows.has(machineId),
    };
  };
  const agentEnd = (mxid: string): OpeningEnd => {
    const a = byAgent.get(mxid);
    return {
      type: "agent",
      mxid,
      name: a?.name ?? mxid.replace(/^@/, "").replace(/:.*$/, ""),
      machineName: a?.machineName ?? null,
      gone: !a,
    };
  };

  let allMachines: RelayOverview["allMachines"] = null;
  const openings: AdminOpening[] = [];
  for (const r of rows) {
    const openedBy = r.createdBy ? (names.get(r.createdBy) ?? null) : null;
    const o = r.opening;
    if (o.kind === "all") {
      allMachines ??= { id: r.id, openedBy, openedAt: r.createdAt };
      continue;
    }
    const ends: [OpeningEnd, OpeningEnd] =
      o.kind === "machine-machine"
        ? [machineEnd(o.a), machineEnd(o.b)]
        : o.kind === "agent-agent"
          ? [agentEnd(o.a), agentEnd(o.b)]
          : [agentEnd(o.agent), machineEnd(o.machine)];
    openings.push({ id: r.id, kind: o.kind, ends, gone: ends.some((e) => e.gone), openedBy, openedAt: r.createdAt });
  }

  return {
    status: deps.status(),
    allMachines,
    openings,
    machines,
    agents,
    takoyakiMachine: machines.find((m) => m.local) ?? null,
    reachLimit,
  };
}

export type OpeningRequest =
  | { kind: "all" }
  | { kind: "machine-machine"; a: string; b: string }
  | { kind: "agent-agent"; a: string; b: string }
  | { kind: "agent-machine"; agent: string; machine: string };

/** Parse an untrusted request body into an opening, or say what's wrong with it. */
export function parseOpeningRequest(body: unknown): OpeningRequest | { error: string } {
  if (!body || typeof body !== "object") return { error: "expected an opening" };
  const b = body as Record<string, unknown>;
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 300;
  switch (b.kind) {
    case "all":
      return { kind: "all" };
    case "machine-machine":
    case "agent-agent":
      if (!str(b.a) || !str(b.b)) return { error: "both ends are needed" };
      if (b.a === b.b) return { error: "the two ends must differ" };
      return { kind: b.kind, a: b.a, b: b.b };
    case "agent-machine":
      if (!str(b.agent) || !str(b.machine)) return { error: "both ends are needed" };
      return { kind: "agent-machine", agent: b.agent, machine: b.machine };
    default:
      return { error: "unknown kind of opening" };
  }
}

export type AddResult =
  | { ok: true; id: number }
  | { ok: false; status: 400 | 409; error: string };

/** Add an opening an admin asked for. Its ends must be things the pickers offer. */
export async function addRequestedOpening(deps: AdminDeps, o: OpeningRequest, adminId: string): Promise<AddResult> {
  if (o.kind !== "all") {
    const machines = await deps.machines();
    const agents = await liveAgents(deps, machines);
    const isMachine = (id: string) => machines.some((m) => m.machineId === id);
    const agent = (mxid: string) => agents.find((a) => a.mxid === mxid);
    if (o.kind === "machine-machine" && (!isMachine(o.a) || !isMachine(o.b))) {
      return { ok: false, status: 400, error: "both ends must be machines that run agents" };
    }
    if (o.kind === "agent-agent" && (!agent(o.a) || !agent(o.b))) {
      return { ok: false, status: 400, error: "both ends must be live agents with a recorded machine" };
    }
    if (o.kind === "agent-machine") {
      const a = agent(o.agent);
      if (!a) return { ok: false, status: 400, error: "the agent must be live and have a recorded machine" };
      if (!isMachine(o.machine)) return { ok: false, status: 400, error: "the machine must run agents" };
      if (a.machineId === o.machine) return { ok: false, status: 400, error: "that agent already lives on that machine" };
    }
  }
  const id = await addOpening(o, adminId);
  if (id === null) return { ok: false, status: 409, error: "that opening is already there" };
  return { ok: true, id };
}

export async function removeRequestedOpening(id: number): Promise<OpeningRow | null> {
  return removeOpening(id);
}

export type PlaceResult = { ok: true } | { ok: false; status: 400 | 404; error: string };

/**
 * Settle a name the one-time step flagged because it found it on several
 * machines: the admin says which of them it lives on. Agents the step never
 * reached are placed by running the step again, and a name on record that
 * isn't flagged is never moved — reach elsewhere is what openings are for.
 */
export async function placeFlaggedAgent(mxid: string, machineId: string): Promise<PlaceResult> {
  const conflict = (await listAgentConflicts()).find((c) => c.mxid === mxid);
  if (!conflict) return { ok: false, status: 404, error: "that agent isn't flagged" };
  if (!conflict.machineIds.includes(machineId)) {
    return { ok: false, status: 400, error: `that agent was found on machines ${conflict.machineIds.join(", ")} only` };
  }
  const record = await getAgentRecord(mxid);
  const identityName = record?.identityName ?? mxid.replace(/^@/, "").replace(/:.*$/, "");
  await recordAgentMachine({ mxid, machineId, identityName, source: "admin" });
  return { ok: true };
}
