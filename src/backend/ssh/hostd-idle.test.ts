import { describe, it, expect, afterEach } from "vitest";
import { PING_INTERVAL_MS, SILENCE_LIMIT_MS, hostdCommand, hostdSourceFrame } from "./hostd-channel.js";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The helper on its own, with a one-second idle limit: a helper that hears
// nothing from Skynet shuts down (a hang-up lost on a bad connection must not
// leave it waiting forever), while pings — or any bytes arriving — keep it up.

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../substrate/scripts/skynet-hostd.py");

const helpers: ChildProcess[] = [];
afterEach(() => {
  for (const h of helpers.splice(0)) if (h.exitCode === null) h.kill("SIGKILL");
});

/** `viaLoader`: start it the way Skynet does — the one-line loader fed the source on stdin. */
function startHelper(opts: { viaLoader?: boolean; heartbeatS?: string } = {}): {
  child: ChildProcess;
  lines: Array<Record<string, unknown>>;
  exited: Promise<number | null>;
} {
  const env = { ...process.env, SKYNET_HOSTD_IDLE_EXIT_S: "1", SKYNET_HOSTD_HEARTBEAT_S: opts.heartbeatS ?? "5" };
  const child = opts.viaLoader
    ? spawn("bash", ["-c", hostdCommand()], { stdio: ["pipe", "pipe", "pipe"], env })
    : spawn("python3", [SCRIPT], { stdio: ["pipe", "pipe", "pipe"], env });
  if (opts.viaLoader) child.stdin!.write(hostdSourceFrame());
  helpers.push(child);
  child.stdin!.on("error", () => {});
  const lines: Array<Record<string, unknown>> = [];
  let buf = "";
  child.stdout!.on("data", (d: Buffer) => {
    buf += d.toString("utf-8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      buf = buf.slice(nl + 1);
    }
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, lines, exited };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => T | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(50);
  }
}

function readPid(file: string): number | undefined {
  try {
    const n = Number(fs.readFileSync(file, "utf-8").trim());
    return n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/** Processes the test started directly, killed if a test fails part-way. */
const strays: number[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("skynet-hostd idle exit", () => {
  it("exits on its own when it hears nothing, killing what it was running", async () => {
    const h = startHelper();
    // A command that would outlive the helper if left behind; it leaves its pid in a file.
    const pidFile = path.join(os.tmpdir(), `hostd-idle-${process.pid}-${Date.now()}`);
    h.child.stdin!.write(JSON.stringify({ t: "exec", id: "1", cmd: `echo $$ > ${pidFile}; exec sleep 30`, timeout_ms: 60_000 }) + "\n");
    const sleeper = await until(() => readPid(pidFile));
    strays.push(sleeper);
    fs.rmSync(pidFile, { force: true });
    expect(alive(sleeper)).toBe(true);
    const code = await Promise.race([h.exited, sleep(5000).then(() => "still running")]);
    expect(code).toBe(0);
    expect(h.lines[0]).toMatchObject({ t: "hello" });
    await sleep(200);
    expect(alive(sleeper)).toBe(false);
  }, 10_000);

  it("stays up while pings keep arriving, and exits once they stop", async () => {
    const h = startHelper();
    let exitedEarly = false;
    void h.exited.then(() => (exitedEarly = true));
    for (let i = 0; i < 8; i++) {
      h.child.stdin!.write(JSON.stringify({ t: "ping", id: `p${i}` }) + "\n");
      await sleep(300);
    }
    expect(exitedEarly).toBe(false);
    expect(h.lines.filter((l) => l.t === "pong")).toHaveLength(8);
    const code = await Promise.race([h.exited, sleep(5000).then(() => "still running")]);
    expect(code).toBe(0);
  }, 10_000);

  it("a request arriving slowly in pieces counts as hearing from Skynet", async () => {
    const h = startHelper();
    const line = JSON.stringify({ t: "exec", id: "big", cmd: "wc -c", timeout_ms: 10_000, stdin: Buffer.alloc(30_000, 97).toString("base64") }) + "\n";
    const pieces = 8;
    const size = Math.ceil(line.length / pieces);
    for (let i = 0; i < pieces; i++) {
      h.child.stdin!.write(line.slice(i * size, (i + 1) * size));
      await sleep(300); // 2.4 s for the whole line — past the 1 s limit
    }
    const result = await until(() => h.lines.find((l) => l.t === "result" && l.id === "big"));
    expect(Buffer.from(String(result!.out), "base64").toString().trim()).toBe("30000");
  }, 10_000);

  it("still answers requests that come several to a chunk, and a last line without a newline", async () => {
    const h = startHelper();
    h.child.stdin!.write(
      JSON.stringify({ t: "ping", id: "a" }) + "\n" + JSON.stringify({ t: "ping", id: "b" }) + "\nnot json\n" + JSON.stringify({ t: "ping", id: "c" }),
    );
    h.child.stdin!.end();
    await h.exited;
    expect(h.lines.filter((l) => l.t === "pong").map((l) => l.id)).toEqual(["a", "b", "c"]);
    expect(h.lines.some((l) => l.t === "error" && l.msg === "bad json")).toBe(true);
  }, 10_000);

  it("a full pool shutting down doesn't start what was queued and leave it behind", async () => {
    const h = startHelper();
    for (let i = 0; i < 32; i++) {
      h.child.stdin!.write(JSON.stringify({ t: "exec", id: `s${i}`, cmd: "exec sleep 30", timeout_ms: 60_000 }) + "\n");
    }
    // The 33rd waits for a free slot; if it ever started, it would leave its pid here.
    const pidFile = path.join(os.tmpdir(), `hostd-queued-${process.pid}-${Date.now()}`);
    h.child.stdin!.write(JSON.stringify({ t: "exec", id: "q", cmd: `echo $$ > ${pidFile}; exec sleep 30`, timeout_ms: 60_000 }) + "\n");
    const code = await Promise.race([h.exited, sleep(8000).then(() => "still running")]);
    expect(code).toBe(0);
    await sleep(500);
    const leaked = readPid(pidFile);
    fs.rmSync(pidFile, { force: true });
    if (leaked) strays.push(leaked);
    expect(leaked === undefined || !alive(leaked)).toBe(true);
  }, 15_000);

  it("works the same started through the loader Skynet uses", async () => {
    const h = startHelper({ viaLoader: true });
    h.child.stdin!.write(JSON.stringify({ t: "ping", id: "x" }) + "\n");
    await until(() => h.lines.find((l) => l.t === "pong" && l.id === "x"));
    const code = await Promise.race([h.exited, sleep(5000).then(() => "still running")]);
    expect(code).toBe(0);
  }, 10_000);

  it("Skynet's pings come well inside the helper's idle limit, and its heartbeat well inside Skynet's silence limit", () => {
    const src = fs.readFileSync(SCRIPT, "utf-8");
    const idleS = Number(/SKYNET_HOSTD_IDLE_EXIT_S"\) or (\d+)/.exec(src)?.[1]);
    const heartbeatS = Number(/SKYNET_HOSTD_HEARTBEAT_S"\) or (\d+)/.exec(src)?.[1]);
    expect(idleS).toBeGreaterThan(0);
    expect(heartbeatS).toBeGreaterThan(0);
    // Each side must survive a few missed messages before giving up on the other.
    expect(PING_INTERVAL_MS * 4).toBeLessThan(idleS * 1000);
    expect(heartbeatS * 1000 * 3).toBeLessThan(SILENCE_LIMIT_MS);
  });
});

describe("skynet-hostd heartbeat and arrival", () => {
  it("keeps reading requests while a large result is stuck going out, and announces it first", async () => {
    const h = startHelper({ heartbeatS: "0.2" });
    // Stop draining its stdout, as a slow channel would.
    h.child.stdout!.pause();
    h.child.stdin!.write(JSON.stringify({ t: "exec", id: "big", cmd: "head -c 6000000 /dev/zero", timeout_ms: 10_000 }) + "\n");
    // Pings every 0.3 s for 3 s — three times the 1 s idle limit. A helper
    // blocked writing would stop reading them and idle-exit.
    let exited = false;
    void h.exited.then(() => (exited = true));
    for (let i = 0; i < 10; i++) {
      h.child.stdin!.write(JSON.stringify({ t: "ping", id: `p${i}` }) + "\n");
      await sleep(300);
    }
    expect(exited).toBe(false);
    h.child.stdout!.resume();
    const result = await until(() => h.lines.find((l) => l.t === "result" && l.id === "big"), 8000);
    expect(Buffer.from(String(result!.out), "base64").length).toBe(6_000_000);
    const sending = h.lines.findIndex((l) => l.t === "sending" && l.id === "big");
    expect(sending).toBeGreaterThanOrEqual(0);
    expect(sending).toBeLessThan(h.lines.indexOf(result!));
    expect(Number(h.lines[sending].bytes)).toBeGreaterThan(8_000_000);
  }, 15_000);

  it("doesn't announce small results", async () => {
    const h = startHelper();
    h.child.stdin!.write(JSON.stringify({ t: "exec", id: "s", cmd: "echo hi", timeout_ms: 10_000 }) + "\n");
    await until(() => h.lines.find((l) => l.t === "result" && l.id === "s"));
    expect(h.lines.some((l) => l.t === "sending")).toBe(false);
  }, 10_000);

  it("says a request has arrived as soon as its line is in, before it runs", async () => {
    const h = startHelper();
    h.child.stdin!.write(JSON.stringify({ t: "exec", id: "s", cmd: "sleep 0.5; echo done", timeout_ms: 10_000 }) + "\n");
    await until(() => h.lines.find((l) => l.t === "result" && l.id === "s"));
    const got = h.lines.findIndex((l) => l.t === "got" && l.id === "s");
    const result = h.lines.findIndex((l) => l.t === "result" && l.id === "s");
    expect(got).toBeGreaterThanOrEqual(0);
    expect(got).toBeLessThan(result);
  }, 10_000);

  it("heartbeats on its own while a request is still arriving, with the bytes received so far", async () => {
    const h = startHelper({ heartbeatS: "0.2" });
    const line = JSON.stringify({ t: "exec", id: "big", cmd: "wc -c", timeout_ms: 10_000, stdin: Buffer.alloc(30_000, 97).toString("base64") }) + "\n";
    const pieces = 6;
    const size = Math.ceil(line.length / pieces);
    for (let i = 0; i < pieces - 1; i++) {
      h.child.stdin!.write(line.slice(i * size, (i + 1) * size));
      await sleep(300);
    }
    // Not all there yet: no "got", but heartbeats with a rising byte count.
    expect(h.lines.some((l) => l.t === "got")).toBe(false);
    const rx = h.lines.filter((l) => l.t === "alive").map((l) => Number(l.rx));
    expect(rx.length).toBeGreaterThanOrEqual(3);
    expect(rx[rx.length - 1]).toBeGreaterThan(rx[0]);
    expect(rx[rx.length - 1]).toBeLessThan(line.length);
    h.child.stdin!.write(line.slice((pieces - 1) * size));
    await until(() => h.lines.find((l) => l.t === "got" && l.id === "big"));
    const last = await until(() => {
      const a = h.lines.filter((l) => l.t === "alive");
      const n = a.length ? Number(a[a.length - 1].rx) : 0;
      return n === line.length ? n : undefined;
    });
    expect(last).toBe(line.length);
  }, 10_000);
});
