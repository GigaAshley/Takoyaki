/**
 * wake-room.ts — asks an agent's machine whether it has memory to start one
 * more agent for a person (shape-wake-memory-gate).
 *
 * The rule itself lives once per machine, in the substrate's `wake-room`
 * (installed at ~/.local/bin/wake-room), and the machine's supervisor asks the
 * same rule before every start it makes, so the two always agree. The app asks
 * it with the person line — room for one agent plus the buffer — before waking
 * a sleeping agent for a person's send, and before creating a conversation for
 * a person. A machine that hasn't got `wake-room` yet, or can't read its own
 * memory, answers null: the start goes ahead as before.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** Shown on a person's send that was refused because the machine is full. */
export const LOW_MEMORY_SEND_MESSAGE =
  "Not sent: this agent's machine is low on memory, so the agent can't start right now. Try again in a few minutes.";

/** Shown when creating a conversation was refused because the machine is full. */
export const LOW_MEMORY_BIRTH_MESSAGE =
  "Couldn't start this conversation: the machine is low on memory right now. Try again in a few minutes.";

/** Agent folder names are this shape (the orchestrator's IDENTITY_KEY_RE and then some). */
const NAME_RE = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * One SSH exec; prints `wake-room <exit> <line>`, or `wake-room missing`. Always exits 0.
 * With the agent's name, a "room" answer records the start on the machine (so a second
 * person's check a moment later counts it), and an agent already starting is answered "room".
 */
export function wakeRoomPersonCommand(name: string): string {
  const arg = NAME_RE.test(name) ? ` '${name}'` : "";
  return `b="$HOME/.local/bin/wake-room"; if [ -x "$b" ]; then o=$(timeout 10 "$b" person${arg} 2>/dev/null); echo "wake-room $? $o"; else echo "wake-room missing"; fi`;
}

export type WakeRoomVerdict = "room" | "no-room";

/** Parse WAKE_ROOM_PERSON_COMMAND's output. Anything but a clear answer is null. */
export function parseWakeRoom(out: string): { verdict: WakeRoomVerdict; line: string } | null {
  const last = out.trim().split("\n").pop() ?? "";
  const m = /^wake-room ([0-9]+) (.*)$/.exec(last);
  if (!m) return null;
  if (m[1] === "0" && m[2].startsWith("room ")) return { verdict: "room", line: m[2] };
  if (m[1] === "1" && m[2].startsWith("no-room ")) return { verdict: "no-room", line: m[2] };
  return null;
}

/**
 * Is there memory on the agent's machine to start one more agent for a
 * person? Null when the machine can't say (no wake-room yet, unreadable
 * memory, a failed exec) — callers then go ahead as before.
 */
export async function probeWakeRoomForPerson(
  conn: unknown,
  name: string,
  exec: (conn: unknown, cmd: string) => Promise<string>,
): Promise<{ verdict: WakeRoomVerdict; line: string } | null> {
  try {
    return parseWakeRoom(await exec(conn, wakeRoomPersonCommand(name)));
  } catch {
    return null;
  }
}

/**
 * The same question for the app's own machine, reached through its bind-mounted
 * home rather than SSH: runs that machine's installed wake-room with HOME set to
 * it, so it reads that machine's settings and recent starts. Null as above.
 */
export function probeWakeRoomForPersonLocal(
  homeRoot: string,
  name: string,
): Promise<{ verdict: WakeRoomVerdict; line: string } | null> {
  return new Promise((resolve) => {
    execFile(
      `${homeRoot}/.local/bin/wake-room`,
      NAME_RE.test(name) ? ["person", name] : ["person"],
      // Only what the script needs — not the server's own environment.
      {
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: homeRoot,
          ...(process.env.WAKE_ROOM_MEMINFO ? { WAKE_ROOM_MEMINFO: process.env.WAKE_ROOM_MEMINFO } : {}),
        },
        timeout: 10_000,
      },
      (err, stdout) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : -1) : 0;
        resolve(parseWakeRoom(`wake-room ${code} ${String(stdout ?? "").trim()}`));
      },
    );
  });
}

/**
 * Has the machine's supervisor held this agent's start for memory? Used while a
 * new agent made by another agent or a schedule waits to come up: held means it
 * was made and will start when there's room, not that its creation failed.
 * `conn` null = the app's own machine, read through its bind-mounted home.
 */
export async function isStartHeldForMemory(
  conn: unknown,
  name: string,
  exec: (conn: unknown, cmd: string) => Promise<string>,
  localHome: () => string,
): Promise<boolean> {
  if (!NAME_RE.test(name)) return false;
  if (conn === null) return existsSync(join(localHome(), ".claude", "agent-supervisor-state", "held", name));
  try {
    const out = await exec(conn, `[ -f "$HOME/.claude/agent-supervisor-state/held/${name}" ] && echo held || echo no`);
    return out.trim().split("\n").pop() === "held";
  } catch {
    return false;
  }
}
