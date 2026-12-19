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
 * simply has none. Doors come back on their own once it's sorted.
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

export function createDoorManager(deps: DoorManagerDeps) {
  const doors = new Map<string, Door>();
  const opening = new Set<string>();
  const retry = new Map<string, { at: number; wait: number }>();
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

  async function open(machineId: string, host: DoorHost): Promise<void> {
    opening.add(machineId);
    let client: Client | null = null;
    try {
      client = await deps.connect(host._connDetails);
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
        }
      };
      c.on("close", lost("connection closed"));
      c.on("end", lost("connection ended"));
      c.on("error", lost("connection error"));
      if (stopped) throw new Error("stopping");
      doors.set(machineId, { machineId, entryId: host.id, client: c, openedAt: deps.now() });
      retry.delete(machineId);
      systemLogger.info("doors: door open", { operation: "door_opened", machineId, entryId: host.id, host: host.name });
      try {
        await deps.setUpMachine(c, host);
      } catch (err) {
        systemLogger.warn("doors: couldn't point the machine at its door; will try again when it reopens", {
          operation: "door_setup_failed",
          machineId,
          entryId: host.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      if (client && doors.get(machineId)?.client !== client) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      backOff(machineId);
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
    const [hosts, cutOff] = await Promise.all([deps.listHosts(), deps.cutOff()]);
    const wanted = new Map<string, DoorHost>();
    for (const h of [...hosts].sort((a, b) => Number(a.id) - Number(b.id))) {
      const m = h.keyMachineId;
      if (!m || cutOff.has(m) || wanted.has(m)) continue;
      wanted.set(m, h);
    }
    for (const machineId of [...doors.keys()]) {
      if (!wanted.has(machineId)) closeDoor(machineId, cutOff.has(machineId) ? "cut off" : "no longer runs agents");
    }
    const now = deps.now();
    const opens: Promise<void>[] = [];
    for (const [machineId, host] of wanted) {
      if (doors.has(machineId) || opening.has(machineId)) continue;
      const r = retry.get(machineId);
      if (r && r.at > now) continue;
      opens.push(open(machineId, host));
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
      closeDoor(machineId, why);
      retry.delete(machineId);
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
