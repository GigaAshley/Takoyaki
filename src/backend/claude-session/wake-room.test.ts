/**
 * wake-room.test.ts — the app's side of the memory check before waking an
 * agent for a person (shape-wake-memory-gate):
 *
 *   WR-1: parseWakeRoom reads room / no-room; anything unclear is null
 *   WR-2: probeWakeRoomForPerson — a failed exec is null (the start goes ahead)
 *   WR-3: probeWakeRoomForPersonLocal runs the machine's installed wake-room
 *         with HOME set to that machine's home; a "room" answer records the
 *         start, so a second person's check counts it, and the same agent
 *         asked again is "already starting"; missing → null
 *   WR-3b: isStartHeldForMemory reads the supervisor's held record
 *   WR-4: a send to a sleeping agent on a full machine is refused with the
 *         low-memory reason, and nobody is woken or typed to
 *   WR-5: room, or a machine that can't say → the wake and the send go ahead
 *   WR-6: a send to an awake agent never asks
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../utils/logger.js", () => {
  const makeLogger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() });
  const systemLogger = makeLogger();
  return {
    sshLogger: makeLogger(), authLogger: makeLogger(), databaseLogger: makeLogger(), apiLogger: makeLogger(),
    systemLogger, fileLogger: makeLogger(), statsLogger: makeLogger(), tunnelLogger: makeLogger(),
    dashboardLogger: makeLogger(), guacLogger: makeLogger(), versionLogger: makeLogger(), logger: systemLogger,
    setGlobalLogLevel: vi.fn(), getGlobalLogLevel: vi.fn(() => "info"),
  };
});

import {
  LOW_MEMORY_SEND_MESSAGE,
  parseWakeRoom,
  probeWakeRoomForPerson,
  probeWakeRoomForPersonLocal,
  wakeRoomPersonCommand,
  isStartHeldForMemory,
  type WakeRoomVerdict,
} from "./wake-room.js";
import { __applyInputMessageForTests } from "./claude-session-server.js";

const repoRoot = join(__dirname, "..", "..", "..");

describe("wake-room answers", () => {
  it("WR-1: parses room and no-room; anything else is null", () => {
    expect(parseWakeRoom("wake-room 0 room free=900 need=850 growing=0\n")).toEqual({ verdict: "room", line: "room free=900 need=850 growing=0" });
    expect(parseWakeRoom("motd\nwake-room 1 no-room free=700 need=850 growing=1")).toEqual({ verdict: "no-room", line: "no-room free=700 need=850 growing=1" });
    expect(parseWakeRoom("wake-room missing")).toBeNull();
    expect(parseWakeRoom("wake-room 3 unknown can't read free memory")).toBeNull();
    expect(parseWakeRoom("wake-room 0 no-room free=1 need=2 growing=0")).toBeNull();
    expect(parseWakeRoom("")).toBeNull();
  });

  it("WR-2: a failed exec is null; the command asks the person line", async () => {
    expect(await probeWakeRoomForPerson({}, "alpha", async () => { throw new Error("ssh down"); })).toBeNull();
    const seen: string[] = [];
    await probeWakeRoomForPerson({}, "alpha", async (_c, cmd) => { seen.push(cmd); return "wake-room 0 room free=1 need=1 growing=0"; });
    expect(seen).toEqual([wakeRoomPersonCommand("alpha")]);
    expect(wakeRoomPersonCommand("alpha")).toContain(`"$b" person 'alpha'`);
    // A name that isn't a folder name is never put in the command.
    expect(wakeRoomPersonCommand("a'; rm -rf ~")).toContain(`"$b" person 2>`);
  });

  describe("WR-3: the app's own machine", () => {
    let home = "";
    afterEach(() => {
      if (home) rmSync(home, { recursive: true, force: true });
      delete process.env.WAKE_ROOM_MEMINFO;
    });
    const install = (availMb: number) => {
      home = mkdtempSync(join(tmpdir(), "wake-room-home-"));
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      copyFileSync(join(repoRoot, "substrate", "scripts", "wake-room"), join(home, ".local", "bin", "wake-room"));
      chmodSync(join(home, ".local", "bin", "wake-room"), 0o755);
      writeFileSync(join(home, "meminfo"), `MemTotal: 4000000 kB\nMemAvailable: ${availMb * 1024} kB\n`);
      process.env.WAKE_ROOM_MEMINFO = join(home, "meminfo");
    };

    it("room and no-room, with that machine's own settings", async () => {
      install(900);
      writeFileSync(join(home, ".claude", "agent-supervisor.conf"), "WAKE_BUFFER_MB=600\n");
      expect(await probeWakeRoomForPersonLocal(home, "alpha")).toEqual({ verdict: "no-room", line: "no-room free=900 need=950 growing=0" });
      writeFileSync(join(home, ".claude", "agent-supervisor.conf"), "");
      expect(await probeWakeRoomForPersonLocal(home, "alpha")).toEqual({ verdict: "room", line: "room free=900 need=850 growing=0" });
    });

    it("a room answer records the start: the next person's check counts it; the same agent is already starting", async () => {
      install(1100);
      expect((await probeWakeRoomForPersonLocal(home, "alpha"))?.line).toBe("room free=1100 need=850 growing=0");
      expect(await probeWakeRoomForPersonLocal(home, "bravo")).toEqual({ verdict: "no-room", line: "no-room free=1100 need=1200 growing=1" });
      expect(await probeWakeRoomForPersonLocal(home, "alpha")).toEqual({ verdict: "room", line: "room already-starting" });
    });

    it("not installed → null", async () => {
      home = mkdtempSync(join(tmpdir(), "wake-room-home-"));
      expect(await probeWakeRoomForPersonLocal(home, "alpha")).toBeNull();
    });

    it("WR-3b: held record, local and over SSH", async () => {
      home = mkdtempSync(join(tmpdir(), "wake-room-home-"));
      const exec = async () => "";
      expect(await isStartHeldForMemory(null, "alpha", exec, () => home)).toBe(false);
      mkdirSync(join(home, ".claude", "agent-supervisor-state", "held"), { recursive: true });
      writeFileSync(join(home, ".claude", "agent-supervisor-state", "held", "alpha"), "1\nmatrix\n\n");
      expect(await isStartHeldForMemory(null, "alpha", exec, () => home)).toBe(true);
      expect(await isStartHeldForMemory({}, "alpha", async () => "held\n", () => home)).toBe(true);
      expect(await isStartHeldForMemory({}, "alpha", async () => "no", () => home)).toBe(false);
      expect(await isStartHeldForMemory({}, "alpha", async () => { throw new Error("x"); }, () => home)).toBe(false);
      expect(await isStartHeldForMemory({}, "../x", async () => "held", () => home)).toBe(false);
    });
  });
});

describe("a person's send to a sleeping agent", () => {
  const fakeConn = {} as import("ssh2").Client;
  const WAKE = "touch ~/fleet/identities/'test-agent'/.person-start 2>/dev/null; rm -f ~/fleet/identities/'test-agent'/.dormant";
  const BODY = "tmux send-keys -l -t 'test-agent' -- 'hello'";

  async function send(room: WakeRoomVerdict | null, dormant = true) {
    const execCalls: string[] = [];
    const frames: Array<Record<string, unknown>> = [];
    const roomProbe = vi.fn(async () => room);
    const t0 = 1_000_000;
    await __applyInputMessageForTests({
      sshConn: fakeConn,
      currentTmuxSession: "test-agent",
      currentHostId: 42,
      execCommand: vi.fn((_c: unknown, cmd: string) => { execCalls.push(cmd); return Promise.resolve(""); }),
      data: "hello\r",
      messageQueueItemId: "mqid-1",
      wsSend: (f: object) => { frames.push(f as Record<string, unknown>); },
      dormantLastEmitted: () => dormant,
      setWakeTriggerTs: vi.fn(),
      markerCommand: vi.fn(async () => new Date(t0 + 10_000).toISOString()),
      now: () => t0,
      paneProbe: vi.fn(async () => ({ isIdentity: true, dormantSentinel: false, claudeRunning: true })),
      roomProbe,
    });
    return { execCalls, frames, roomProbe };
  }

  it("WR-4: full machine → refused with the reason; no wake, nothing typed", async () => {
    const { execCalls, frames } = await send("no-room");
    expect(frames).toContainEqual({ type: "send_keys_error", mqid: "mqid-1", reason: "low_memory", message: LOW_MEMORY_SEND_MESSAGE });
    expect(execCalls).not.toContain(WAKE);
    expect(execCalls).not.toContain(BODY);
  });

  it("WR-5: room, or no answer → the wake (marked a person's) and the send go ahead", async () => {
    for (const room of ["room", null] as const) {
      const { execCalls, frames } = await send(room);
      expect(execCalls.indexOf(WAKE)).toBeGreaterThanOrEqual(0);
      expect(execCalls.indexOf(BODY)).toBeGreaterThan(execCalls.indexOf(WAKE));
      expect(frames.some((f) => f.reason === "low_memory")).toBe(false);
    }
  });

  it("WR-6: an awake agent → never asked", async () => {
    const { roomProbe, execCalls } = await send("no-room", false);
    expect(roomProbe).not.toHaveBeenCalled();
    expect(execCalls).toContain(BODY);
  });
});
