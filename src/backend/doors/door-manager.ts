/**
 * doors/door-manager.ts — keeps one door open on every machine that runs agents.
 *
 * A door is a listening address on the machine's own loopback
 * (127.0.0.1:DOOR_PORT), opened over Takoyaki's own SSH connection to it.
 * Whatever connects to it on the machine is carried down that connection to
 * the door server (door-server.ts), tagged with the machine. The connection
 * is key-checked (host-trust/), so a door exists only while the machine shows
 * its remembered key. Machines are their SSH keys: entries Takoyaki hasn't
 * tied to a key yet get no door until they are, and several entries for one
 * machine share its one door.
 *
 * No door, no relay and no services for that machine's agents: a machine
 * that's unreachable, waiting on a changed key, or cut off by an admin
 * simply has none (an open door closes when either of the last two happens).
 * If one of a machine's entries can't get in, the next one is tried. Doors come back on their own once it's sorted.
 *
 * After a door opens, the machine is told its door address and its agents'
 * relay settings are pointed at it (machine-setup.ts).
 */
import type { Client } from "ssh2";
import { systemLogger } from "../utils/logger.js";

export const DOOR_PORT = 38008;
export const DOOR_ADDRESS = `http://127.0.0.1:${DOOR_PORT}`;
export const CHECK_INTERVAL_MS = 15_000;
const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;

export interface DoorHost {
  id: string;
  name: string;
  keyMachineId?: string | null;
  _connDetails: Record<string, unknown>;
}

export interface DoorManagerDeps {
  /** Every entry set to run agents, with what connecting takes. */
  listHosts(): Promise<DoorHost[]>;
  /** Machines an admin has cut off. */
  cutOff(): Promise<ReadonlySet<string>>;
  /** Machines with a changed key waiting for an admin: no door until it's settled. */
  waitingKey(): Promise<ReadonlySet<string>>;
  /** The machine an entry is tied to now (it may have changed while connecting). */
  machineOfEntry(entryId: number): Promise<string | null>;
  /** A key-checked connection to the entry; rejects on a refused key. */
  connect(details: Record<string, unknown>): Promise<Client>;
  /** Hand a stream that came through `machineId`'s door to the door server. */
  take(stream: NodeJS.ReadWriteStream, machineId: string): void;
  /** Point the machine at its door (best effort; retried on the next opening). */
  setUpMachine(client: Client, host: DoorHost): Promise<void>;
  now(): number;
}

interface Door {
  machineId: string;
  entryId: string;
  client: Client;
  openedAt: number;
}

export interface DoorStatus {
  machineId: string;
  entryId: string;
  openedAt: number;
}

/** A machine's door as admins see it; null for a machine that gets none (no agents, cut off, key waiting). */
export type DoorState =
  | { state: "open"; since: number }
  | { state: "closed"; trouble: string | null; troubleAt: number | null; nextTryAt: number | null };

export function createDoorManager(deps: DoorManagerDeps) {
  const doors = new Map<string, Door>();
  const opening = new Set<string>();
  /** Closed by an admin while a door for it was still opening: that door mustn't stay. */
  const closedWhileOpening = new Set<string>();
  const retry = new Map<string, { at: number; wait: number }>();
  /** Machines that should have a door, as of the last pass. */
  let wantedNow = new Set<string>();
  /** Why a machine's door last failed to open, until it opens. */
  const trouble = new Map<string, { at: number; error: string }>();
  let timer: NodeJS.Timeout | null = null;
  let passing: Promise<void> | null = null;
  let stopped = false;

  function closeDoor(machineId: string, why: string): void {
    const door = doors.get(machineId);
    if (!door) return;
    doors.delete(machineId);
    try {
      door.client.end();
    } catch {
      // already gone
    }
    systemLogger.info("doors: door closed", { operation: "door_closed", machineId, entryId: door.entryId, reason: why });
  }

  function backOff(machineId: string): void {
    const before = retry.get(machineId)?.wait ?? 0;
    const wait = Math.min(RETRY_MAX_MS, Math.max(RETRY_MIN_MS, before * 2));
    retry.set(machineId, { at: deps.now() + wait, wait });
  }

  /** Connect through the first of the machine's entries that lets Takoyaki in. */
  async function connectAny(machineId: string, hosts: DoorHost[]): Promise<{ client: Client; host: DoorHost }> {
    let last: unknown = null;
    for (const host of hosts) {
      try {
        return { client: await deps.connect(host._connDetails), host };
      } catch (err) {
        last = err;
        systemLogger.info("doors: couldn't connect through one of a machine's entries; trying the next", {
          operation: "door_entry_connect_failed",
          machineId,
          entryId: host.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    throw last instanceof Error ? last : new Error("no entry to connect through");
  }

  /** Still wanted: not cut off or waiting on a key since this opening began. */
  async function stillWanted(machineId: string): Promise<boolean> {
    const [cutOff, waiting] = await Promise.all([deps.cutOff(), deps.waitingKey()]);
    return !cutOff.has(machineId) && !waiting.has(machineId) && !closedWhileOpening.has(machineId);
  }

  async function open(machineId: string, hosts: DoorHost[]): Promise<void> {
    opening.add(machineId);
    closedWhileOpening.delete(machineId);
    let client: Client | null = null;
    let host = hosts[0];
    try {
      ({ client, host } = await connectAny(machineId, hosts));
      // The key check may have tied the entry to another machine (a re-installed box).
      const now = await deps.machineOfEntry(Number(host.id));
      if (now !== machineId) throw new Error(`entry now belongs to machine ${now ?? "none"}`);
      const c = client;
      await new Promise<void>((resolve, reject) => {
        c.forwardIn("127.0.0.1", DOOR_PORT, (err) => (err ? reject(err) : resolve()));
      });
      c.on("tcp connection", (info, accept, reject) => {
        if (info.destPort !== DOOR_PORT || stopped || doors.get(machineId)?.client !== c) {
          reject();
          return;
        }
        const stream = accept();
        deps.take(stream as unknown as NodeJS.ReadWriteStream, machineId);
      });
      const lost = (why: string) => () => {
        if (doors.get(machineId)?.client === c) {
          closeDoor(machineId, why);
          backOff(machineId);
          trouble.set(machineId, { at: deps.now(), error: why });
        }
      };
      c.on("close", lost("connection closed"));
      c.on("end", lost("connection ended"));
      c.on("error", lost("connection error"));
      if (stopped) throw new Error("stopping");
      // An admin may have cut it off (or a key change arrived) while it was opening.
      if (!(await stillWanted(machineId))) throw new Error("cut off or waiting on a key while opening");
      doors.set(machineId, { machineId, entryId: host.id, client: c, openedAt: deps.now() });
      retry.delete(machineId);
      trouble.delete(machineId);
      systemLogger.info("doors: door open", { operation: "door_opened", machineId, entryId: host.id, host: host.name });
      // Outside the pass: a slow machine mustn't hold up every other door.
      const setupHost = host;
      void deps.setUpMachine(c, setupHost).catch((err) => {
        systemLogger.warn("doors: couldn't point the machine at its door; will try again when it reopens", {
          operation: "door_setup_failed",
          machineId,
          entryId: setupHost.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } catch (err) {
      if (client && doors.get(machineId)?.client !== client) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      // Closed by an admin mid-opening: a Reconnect should open it at once, not after a back-off.
      if (!closedWhileOpening.has(machineId)) {
        backOff(machineId);
        trouble.set(machineId, { at: deps.now(), error: err instanceof Error ? err.message : String(err) });
      }
      systemLogger.warn("doors: couldn't open a door; trying again later", {
        operation: "door_open_failed",
        machineId,
        entryId: host.id,
        host: host.name,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      opening.delete(machineId);
    }
  }

  async function pass(): Promise<void> {
    const [hosts, cutOff, waiting] = await Promise.all([deps.listHosts(), deps.cutOff(), deps.waitingKey()]);
    const wanted = new Map<string, DoorHost[]>();
    for (const h of [...hosts].sort((a, b) => Number(a.id) - Number(b.id))) {
      const m = h.keyMachineId;
      if (!m || cutOff.has(m) || waiting.has(m)) continue;
      wanted.set(m, [...(wanted.get(m) ?? []), h]);
    }
    wantedNow = new Set(wanted.keys());
    for (const machineId of [...trouble.keys()]) if (!wanted.has(machineId)) trouble.delete(machineId);
    for (const machineId of [...doors.keys()]) {
      if (!wanted.has(machineId)) {
        closeDoor(
          machineId,
          cutOff.has(machineId) ? "cut off" : waiting.has(machineId) ? "key changed, waiting for an admin" : "no longer runs agents",
        );
      }
    }
    const now = deps.now();
    const opens: Promise<void>[] = [];
    for (const [machineId, entries] of wanted) {
      if (doors.has(machineId) || opening.has(machineId)) continue;
      const r = retry.get(machineId);
      if (r && r.at > now) continue;
      opens.push(open(machineId, entries));
    }
    await Promise.all(opens);
  }

  function runPass(): Promise<void> {
    passing ??= pass()
      .catch((err) => {
        systemLogger.warn("doors: pass failed", {
          operation: "door_pass_failed",
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        passing = null;
      });
    return passing;
  }

  return {
    start(): void {
      stopped = false;
      void runPass();
      timer = setInterval(() => void runPass(), CHECK_INTERVAL_MS);
      timer.unref?.();
    },
    /** Run a pass now (after a cut-off, a reconnect or a newly tied machine). */
    soon(): Promise<void> {
      return runPass();
    },
    /** Close one machine's door now and let the next pass decide (cut off). */
    close(machineId: string, why: string): void {
      if (opening.has(machineId)) closedWhileOpening.add(machineId);
      closeDoor(machineId, why);
      retry.delete(machineId);
    },
    /** For the admin's Machine keys list. */
    doorOf(machineId: string): DoorState | null {
      const door = doors.get(machineId);
      if (door) return { state: "open", since: door.openedAt };
      if (!wantedNow.has(machineId)) return null;
      const t = trouble.get(machineId);
      return { state: "closed", trouble: t?.error ?? null, troubleAt: t?.at ?? null, nextTryAt: retry.get(machineId)?.at ?? null };
    },
    status(): DoorStatus[] {
      return [...doors.values()].map((d) => ({ machineId: d.machineId, entryId: d.entryId, openedAt: d.openedAt }));
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      await passing;
      for (const machineId of [...doors.keys()]) closeDoor(machineId, "stopping");
    },
  };
}

export type DoorManager = ReturnType<typeof createDoorManager>;
