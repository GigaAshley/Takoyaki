import { describe, it, expect, afterEach } from "vitest";
import { PING_INTERVAL_MS, PONG_TIMEOUT_MS, hostdCommand, hostdSourceFrame } from "./hostd-channel.js";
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
function startHelper(opts: { viaLoader?: boolean } = {}): {
  child: ChildProcess;
  lines: Array<Record<string, unknown>>;
  exited: Promise<number | null>;
} {
  const env = { ...process.env, SKYNET_HOSTD_IDLE_EXIT_S: "1" };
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

  it("Skynet's pings come well inside the helper's idle limit", () => {
    const src = fs.readFileSync(SCRIPT, "utf-8");
    const idleS = Number(/SKYNET_HOSTD_IDLE_EXIT_S"\) or (\d+)/.exec(src)?.[1]);
    expect(idleS).toBeGreaterThan(0);
    // A healthy channel must survive a few missed pings before the helper gives up.
    expect((PING_INTERVAL_MS + PONG_TIMEOUT_MS) * 2).toBeLessThan(idleS * 1000);
  });
});
