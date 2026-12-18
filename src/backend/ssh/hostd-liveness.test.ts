import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Client } from "ssh2";
import {
  HostdChannelLostError,
  HostdDeadlineError,
  HostdUnavailableError,
  SILENCE_LIMIT_MS,
  STALL_LIMIT_MS,
  transferCapMs,
  __resetHostdForTests,
  enableHostd,
  hostdChannelFor,
  hostdSourceFrame,
} from "./hostd-channel.js";

// The channel's liveness rules against a scripted helper on a fake clock: the
// helper's heartbeat (not replies to our pings) says it is alive, its byte
// count says whether a request we are still sending is moving, and a
// request's time limit starts only once the helper says it arrived — so a
// large request over a slow link is never cut for taking long to send.

class ScriptedStream extends EventEmitter {
  stderr = new EventEmitter();
  written: string[] = [];
  closed = false;
  write(d: string | Buffer) {
    if (Buffer.isBuffer(d) && d.equals(hostdSourceFrame())) return true;
    this.written.push(d.toString());
    return true;
  }
  close() {
    this.closed = true;
  }
  say(msg: Record<string, unknown>) {
    this.emit("data", Buffer.from(JSON.stringify(msg) + "\n"));
  }
  /** Request lines (not pings) written so far. */
  requests(): Array<Record<string, unknown>> {
    return this.written
      .map((w) => JSON.parse(w) as Record<string, unknown>)
      .filter((m) => m.t === "exec");
  }
  /** Bytes of every line written so far — what the helper's rx counts. */
  bytes(): number {
    return this.written.reduce((n, w) => n + Buffer.byteLength(w), 0);
  }
}

function makeClient(): { conn: Client; streams: ScriptedStream[] } {
  const ee = new EventEmitter() as EventEmitter & { exec: unknown; _sock: unknown };
  const streams: ScriptedStream[] = [];
  ee._sock = { remoteAddress: "100.64.0.9", remotePort: 22 };
  ee.exec = (_cmd: string, cb: (err: Error | null, s: ScriptedStream) => void) => {
    const s = new ScriptedStream();
    streams.push(s);
    queueMicrotask(() => cb(null, s));
  };
  return { conn: ee as unknown as Client, streams };
}

async function readyChannel() {
  const { conn, streams } = makeClient();
  enableHostd(conn);
  const ch = hostdChannelFor(conn)!;
  await vi.advanceTimersByTimeAsync(0);
  const s = streams[0];
  s.say({ t: "hello", v: 2, pid: 1 });
  conns.push(conn);
  return { ch, s };
}

/** Advance the clock in heartbeat-sized steps, the helper reporting `rx()` each time. */
async function heartbeatFor(s: ScriptedStream, ms: number, rx: () => number) {
  for (let t = 0; t < ms; t += 5_000) {
    await vi.advanceTimersByTimeAsync(5_000);
    s.say({ t: "alive", rx: rx() });
  }
}

const conns: Client[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const c of conns.splice(0)) __resetHostdForTests(c);
  vi.useRealTimers();
});

describe("hostd channel liveness", () => {
  it("lets a large request take minutes to send while its bytes keep arriving", async () => {
    const { ch, s } = await readyChannel();
    const outcome = vi.fn();
    void ch.run("cat > f", 1_000, Buffer.alloc(3_000_000, 1)).then(
      (r) => outcome("ok", r.code),
      (e: Error) => outcome("err", e.name),
    );
    const total = s.bytes();
    // Three minutes in transit, the helper's count creeping up, no ping ever answered.
    let rx = 0;
    await heartbeatFor(s, 180_000, () => (rx = Math.min(total - 1, rx + 10_000)));
    expect(outcome).not.toHaveBeenCalled();
    expect(s.closed).toBe(false);
    // Arrives, runs, answers.
    const id = s.requests()[0].id;
    s.say({ t: "alive", rx: s.bytes() });
    s.say({ t: "got", id });
    s.say({ t: "result", id, code: 0, out: "", err: "", ms: 5, timeout: false, truncated: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toHaveBeenCalledWith("ok", 0);
  });

  it("starts the time limit when the helper says the request arrived", async () => {
    const { ch, s } = await readyChannel();
    const outcome = vi.fn();
    void ch.run("sleep 99", 1_000).then(
      () => outcome("ok"),
      (e: Error) => outcome("err", e),
    );
    // Long past the limit + grace, but the request hasn't arrived yet.
    await heartbeatFor(s, 15_000, () => 0);
    expect(outcome).not.toHaveBeenCalled();
    s.say({ t: "got", id: s.requests()[0].id });
    await vi.advanceTimersByTimeAsync(5_999);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(outcome).toHaveBeenCalledWith("err", expect.any(HostdDeadlineError));
  });

  it("gives up on a helper it hasn't heard from", async () => {
    const { ch, s } = await readyChannel();
    const outcome = vi.fn();
    void ch.run("true", 60_000).then(
      () => outcome("ok"),
      (e: Error) => outcome("err", e),
    );
    await vi.advanceTimersByTimeAsync(SILENCE_LIMIT_MS + 5_001);
    expect(s.closed).toBe(true);
    expect(ch.isDead).toBe(true);
    expect(outcome).toHaveBeenCalledWith("err", expect.any(HostdChannelLostError));
  });

  it("gives up on a request whose bytes stop arriving, though the helper is still talking", async () => {
    const { ch, s } = await readyChannel();
    const outcome = vi.fn();
    void ch.run("cat > f", 60_000, Buffer.alloc(100_000, 1)).then(
      () => outcome("ok"),
      (e: Error) => outcome("err", e),
    );
    await heartbeatFor(s, STALL_LIMIT_MS - 5_000, () => 4_096);
    expect(outcome).not.toHaveBeenCalled();
    await heartbeatFor(s, 20_000, () => 4_096);
    expect(ch.isDead).toBe(true);
    expect(outcome).toHaveBeenCalledWith("err", expect.any(HostdChannelLostError));
  });

  it("an idle, caught-up channel doesn't count its quiet time against the next request", async () => {
    const { ch, s } = await readyChannel();
    // An hour idle: pings go out, the helper counts them, heartbeats keep coming.
    await heartbeatFor(s, 3_600_000, () => s.bytes());
    expect(ch.isDead).toBe(false);
    const outcome = vi.fn();
    void ch.run("cat > f", 60_000, Buffer.alloc(50_000, 1)).then(
      () => outcome("ok"),
      (e: Error) => outcome("err", e),
    );
    const before = s.bytes();
    // The next heartbeat hasn't seen the new bytes yet; that's not a stall.
    await heartbeatFor(s, 10_000, () => before - 1);
    expect(ch.isDead).toBe(false);
    expect(outcome).not.toHaveBeenCalled();
  });

  it("lets a large result take minutes to come back once the helper says it's on its way", async () => {
    const { ch, s } = await readyChannel();
    const outcome = vi.fn();
    void ch.run("cat big", 1_000).then(
      (r) => outcome("ok", r.stdout.length),
      (e: Error) => outcome("err", e.name),
    );
    const id = s.requests()[0].id;
    s.say({ t: "got", id });
    await vi.advanceTimersByTimeAsync(500);
    const out = Buffer.alloc(3_000_000, 7).toString("base64");
    const line = JSON.stringify({ t: "result", id, code: 0, out, err: "", ms: 400, timeout: false, truncated: false }) + "\n";
    s.say({ t: "sending", id, bytes: line.length });
    // Three minutes of result trickling in. No heartbeat can get past it, and
    // our pings keep going out unconfirmed: neither counts as a stall.
    const pieces = 36;
    const size = Math.ceil(line.length / pieces);
    for (let i = 0; i < pieces - 1; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      s.emit("data", Buffer.from(line.slice(i * size, (i + 1) * size)));
    }
    expect(outcome).not.toHaveBeenCalled();
    expect(ch.isDead).toBe(false);
    s.emit("data", Buffer.from(line.slice((pieces - 1) * size)));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).toHaveBeenCalledWith("ok", 3_000_000);
  });

  it("still gives up on a request the helper never acknowledges", async () => {
    const { ch, s } = await readyChannel();
    const outcome = vi.fn();
    void ch.run("true", 1_000).then(
      () => outcome("ok"),
      (e: Error) => outcome("err", e),
    );
    const cap = transferCapMs(s.bytes());
    // Heartbeats keep coming and every byte has arrived, but no "got".
    await heartbeatFor(s, cap - 5_000, () => s.bytes());
    expect(outcome).not.toHaveBeenCalled();
    await heartbeatFor(s, 10_000, () => s.bytes());
    expect(outcome).toHaveBeenCalledWith("err", expect.any(HostdDeadlineError));
    expect(ch.isDead).toBe(false);
  });

  it("a request queued while the helper starts still fails fast if it never starts", async () => {
    const { conn } = makeClient();
    enableHostd(conn);
    conns.push(conn);
    const ch = hostdChannelFor(conn)!;
    const outcome = vi.fn();
    void ch.run("true", 60_000).then(
      () => outcome("ok"),
      (e: Error) => outcome("err", e),
    );
    await vi.advanceTimersByTimeAsync(10_001);
    expect(outcome).toHaveBeenCalledWith("err", expect.any(HostdUnavailableError));
  });
});
