import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client, ClientChannel } from "ssh2";
import { sshLogger } from "../utils/logger.js";

/**
 * One long-lived exec channel per SSH connection, running the skynet-hostd
 * helper (substrate/scripts/skynet-hostd.py). This is how Skynet runs routine
 * commands on every host it keeps a long-lived connection to.
 *
 * Why: over Tailscale SSH every exec channel is a fresh login on the host (a
 * logind session per command). Skynet's pollers send several commands a
 * second per host; on a busy multi-user box that churn drove a polkitd leak. Routing every
 * routine command through one helper channel makes the whole stream cost one
 * login per connection.
 *
 * Which connections: the owner of a long-lived connection calls
 * `enableHostd(conn)` once after connecting. Short one-shot connections run
 * plain execs (they're one login anyway).
 *
 * Nothing is installed on the host: the helper's source travels with the
 * channel, so its version always matches the running Skynet and a brand-new
 * host works with no distributor sweep. The exec command is only a one-line
 * loader; the source follows on the channel's stdin, framed as
 * `<byte length>\n<source>`. Keeping the source off the command line matters:
 * Tailscale SSH logs every exec's full command to the host's syslog, one line
 * per source line. The host needs python3, which every fleet host already has.
 *
 * No fallback: if the helper can't start, commands on that connection fail
 * with a HostdUnavailableError naming why. A request the helper never
 * received is retried once on a fresh channel; one that was already sent is
 * never re-run (commands aren't all idempotent) and fails with a
 * HostdChannelLostError.
 *
 * Protocol: see the docblock in skynet-hostd.py. Keep the two in lockstep.
 */

export const HOSTD_PROTOCOL_VERSION = 2;
const HELLO_TIMEOUT_MS = 10_000;
// The helper exits after hearing nothing for IDLE_EXIT_S (60 s), so a channel
// whose hang-up was lost on a bad connection doesn't leave it behind: keep
// pings well inside that. Pings only keep an idle helper up; nothing waits
// on their replies, since a ping queues behind whatever request is still
// being sent and on a slow link that can take minutes.
export const PING_INTERVAL_MS = 10_000;
/**
 * Liveness comes from hearing from the helper: its heartbeat (every
 * HEARTBEAT_S = 5 s, sent on its own clock, so it never queues behind our
 * requests) or any output arriving. Nothing for this long means it or the
 * connection is gone.
 */
export const SILENCE_LIMIT_MS = 20_000;
/**
 * A request still being sent counts as moving while the heartbeat's byte
 * count keeps rising; no rise for this long means the upload is stuck. (A
 * heartbeat can't overtake a result line the helper is part-way through
 * sending, so that counts as moving too.)
 */
export const STALL_LIMIT_MS = 60_000;
const CHECK_INTERVAL_MS = 5_000;
/** Client-side grace past the helper's own time limit before we give up. */
const CLIENT_DEADLINE_GRACE_MS = 5_000;
/**
 * Outer bound on moving a request or a large result over the wire: the
 * liveness checks normally decide, this only stops a request the helper
 * never acknowledges from waiting forever. Generous: a link this slow
 * (2 KB/s) is barely usable.
 */
const TRANSFER_BASE_MS = 120_000;
const TRANSFER_FLOOR_BYTES_PER_S = 2_048;
export function transferCapMs(bytes: number): number {
  return TRANSFER_BASE_MS + Math.ceil((bytes / TRANSFER_FLOOR_BYTES_PER_S) * 1000);
}
/** Sanity cap on a stdin body (sent base64 inside one JSON line). */
export const HOSTD_MAX_STDIN_BYTES = 64 * 1024 * 1024;
/** After this many channel deaths within DEATH_WINDOW_MS, fail fast instead
 *  of reopening until the window passes. */
const MAX_DEATHS_IN_WINDOW = 3;
const DEATH_WINDOW_MS = 60_000;

/** Where the helper's source lives: bundled in the image, or the repo in dev/tests. */
const HOSTD_SOURCE_CANDIDATES = [
  "/app/fleet-substrate/scripts/skynet-hostd.py",
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../substrate/scripts/skynet-hostd.py"),
];

/**
 * Reads `<byte length>\n<source>` from stdin and runs the source as __main__.
 * It reads through sys.stdin.buffer, the same buffer the helper then reads its
 * requests from, so nothing read ahead is lost. Contains no single quotes.
 */
const HOSTD_LOADER =
  'import sys;b=sys.stdin.buffer;n=int(b.readline());' +
  'exec(compile(b.read(n),"skynet-hostd","exec"),{"__name__":"__main__"})';

let cachedSourceFrame: Buffer | null = null;

/** The exec command that starts the helper: a short, fixed loader. */
export function hostdCommand(): string {
  return `exec python3 -c '${HOSTD_LOADER}'`;
}

/** What the loader reads from stdin: the helper's source with a length line. */
export function hostdSourceFrame(): Buffer {
  if (cachedSourceFrame) return cachedSourceFrame;
  for (const p of HOSTD_SOURCE_CANDIDATES) {
    let src: Buffer;
    try {
      src = readFileSync(p);
    } catch {
      continue; /* try the next */
    }
    cachedSourceFrame = Buffer.concat([Buffer.from(`${src.length}\n`), src]);
    return cachedSourceFrame;
  }
  throw new Error(`skynet-hostd source not found (looked in ${HOSTD_SOURCE_CANDIDATES.join(", ")})`);
}

export interface HostdResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  ms: number;
  timeout: boolean;
  truncated: boolean;
}

/** The request never reached the helper (it couldn't start, or died first). */
export class HostdUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`skynet-hostd unavailable: ${reason}`);
    this.name = "HostdUnavailableError";
  }
}

/** The request was sent but the channel died before its result came back. */
export class HostdChannelLostError extends Error {
  constructor(readonly reason: string) {
    super(`skynet-hostd channel lost: ${reason}`);
    this.name = "HostdChannelLostError";
  }
}

/** The helper's own result never arrived within the time limit + grace. */
export class HostdDeadlineError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`skynet-hostd gave no result within ${timeoutMs}ms`);
    this.name = "HostdDeadlineError";
  }
}

interface Pending {
  resolve: (r: HostdResult) => void;
  reject: (e: Error) => void;
  /**
   * The current clock: a transfer cap while the request is on its way, the
   * time limit once the helper says it arrived, a transfer cap again once
   * it says a large result is on its way back.
   */
  timer: ReturnType<typeof setTimeout> | null;
  timeoutMs: number;
  phase: "sending" | "running" | "returning";
  preview: string;
}

interface Queued {
  line: string;
  id: string;
  pending: Pending;
}

type State = "starting" | "ready" | "dead";

let nextChannelSeq = 1;

export class HostdChannel {
  private state: State = "starting";
  private stream: ClientChannel | null = null;
  private buf = "";
  /** Chars of `buf` already known to hold no newline. */
  private scanned = 0;
  private stderrTail = "";
  private pending = new Map<string, Pending>();
  private queuedUntilReady: Queued[] = [];
  private nextId = 1;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHeardAt = 0;
  /** Request bytes written after the source frame (the helper's rx counts the same bytes). */
  private sentBytes = 0;
  private helperRx = 0;
  private rxMovedAt = 0;
  private readonly seq = nextChannelSeq++;
  private readonly startedAt = Date.now();

  constructor(
    private readonly conn: Client,
    private readonly peer: string,
    private readonly onDeath: (ch: HostdChannel, reason: string, neverReady: boolean) => void,
  ) {
    this.start();
  }

  get isDead(): boolean {
    return this.state === "dead";
  }

  private start(): void {
    sshLogger.info(`[hostd] open peer=${this.peer} ch=${this.seq}`, {
      operation: "hostd_open",
      peer: this.peer,
      channel: this.seq,
    });
    this.helloTimer = setTimeout(() => this.die("no hello", true), HELLO_TIMEOUT_MS);
    this.helloTimer.unref?.();
    try {
      const sourceFrame = hostdSourceFrame();
      this.conn.exec(hostdCommand(), (err, stream) => {
        if (err) {
          this.die(`exec failed: ${err.message}`, true);
          return;
        }
        if (this.state === "dead") {
          try {
            stream.close();
          } catch {
            /* ignore */
          }
          return;
        }
        this.stream = stream;
        stream.write(sourceFrame);
        stream.on("data", (d: Buffer) => this.onData(d));
        stream.stderr.on("data", (d: Buffer) => {
          this.stderrTail = (this.stderrTail + d.toString("utf-8")).slice(-500);
        });
        stream.on("error", (e: Error) => this.die(`stream error: ${e.message}`, this.state === "starting"));
        stream.on("close", (code: number | undefined) =>
          this.die(`helper exited code=${code ?? "none"}`, this.state === "starting"),
        );
      });
    } catch (e) {
      this.die(`exec threw: ${e instanceof Error ? e.message : String(e)}`, true);
    }
  }

  private onData(d: Buffer): void {
    this.lastHeardAt = Date.now();
    this.buf += d.toString("utf-8");
    let nl: number;
    while ((nl = this.buf.indexOf("\n", this.scanned)) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.scanned = 0;
      if (line.trim()) this.onLine(line);
    }
    this.scanned = this.buf.length;
    // Part-way through a line from the helper: its heartbeats are queued
    // behind it, so a still-unconfirmed upload isn't evidence of a stall.
    if (this.buf.length > 0) this.rxMovedAt = Date.now();
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Login banners / MOTD noise ahead of the hello are ignored; after
      // the hello, stdout is ours alone.
      if (this.state === "ready") {
        sshLogger.warn(`[hostd] unparseable line peer=${this.peer} ch=${this.seq}`, {
          operation: "hostd_bad_line",
          peer: this.peer,
        });
      }
      return;
    }
    switch (msg.t) {
      case "hello": {
        if (this.state !== "starting") return;
        if (msg.v !== HOSTD_PROTOCOL_VERSION) {
          this.die(`protocol v${String(msg.v)} != v${HOSTD_PROTOCOL_VERSION}`, true);
          return;
        }
        if (this.helloTimer) clearTimeout(this.helloTimer);
        this.helloTimer = null;
        this.state = "ready";
        this.lastHeardAt = Date.now();
        this.rxMovedAt = Date.now();
        sshLogger.info(
          `[hostd] ready peer=${this.peer} ch=${this.seq} pid=${String(msg.pid)} startMs=${Date.now() - this.startedAt} queued=${this.queuedUntilReady.length}`,
          { operation: "hostd_ready", peer: this.peer, channel: this.seq },
        );
        const queued = this.queuedUntilReady;
        this.queuedUntilReady = [];
        for (const q of queued) {
          this.pending.set(q.id, q.pending);
          this.write(q.line);
        }
        this.pingTimer = setInterval(() => this.ping(), PING_INTERVAL_MS);
        this.pingTimer.unref?.();
        this.checkTimer = setInterval(() => this.checkAlive(), CHECK_INTERVAL_MS);
        this.checkTimer.unref?.();
        return;
      }
      case "alive": {
        const rx = typeof msg.rx === "number" ? msg.rx : 0;
        if (rx > this.helperRx) {
          this.helperRx = rx;
          this.rxMovedAt = Date.now();
        }
        return;
      }
      case "got": {
        const id = String(msg.id);
        const p = this.pending.get(id);
        if (!p || p.phase !== "sending") return;
        p.phase = "running";
        this.arm(id, p, p.timeoutMs + CLIENT_DEADLINE_GRACE_MS);
        return;
      }
      case "sending": {
        const id = String(msg.id);
        const p = this.pending.get(id);
        if (!p || p.phase === "returning") return;
        p.phase = "returning";
        this.arm(id, p, transferCapMs(typeof msg.bytes === "number" ? msg.bytes : 0));
        return;
      }
      case "result": {
        const id = String(msg.id);
        const p = this.pending.get(id);
        if (!p) return; // already timed out client-side
        this.pending.delete(id);
        if (p.timer) clearTimeout(p.timer);
        p.resolve({
          code: typeof msg.code === "number" ? msg.code : null,
          stdout: Buffer.from(String(msg.out ?? ""), "base64"),
          stderr: Buffer.from(String(msg.err ?? ""), "base64"),
          ms: typeof msg.ms === "number" ? msg.ms : 0,
          timeout: msg.timeout === true,
          truncated: msg.truncated === true,
        });
        return;
      }
      case "error": {
        sshLogger.warn(`[hostd] helper error peer=${this.peer} ch=${this.seq} msg="${String(msg.msg)}"`, {
          operation: "hostd_helper_error",
          peer: this.peer,
        });
        const id = msg.id == null ? null : String(msg.id);
        const p = id ? this.pending.get(id) : undefined;
        if (id && p) {
          this.pending.delete(id);
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error(`skynet-hostd rejected the request: ${String(msg.msg)}`));
        }
        return;
      }
      default:
        return;
    }
  }

  private ping(): void {
    if (this.state !== "ready") return;
    this.write(JSON.stringify({ t: "ping", id: `p${this.nextId++}` }));
  }

  /** (Re)start a request's clock; running out fails it with HostdDeadlineError. */
  private arm(id: string, p: Pending, ms: number): void {
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      this.pending.delete(id);
      this.queuedUntilReady = this.queuedUntilReady.filter((q) => q.id !== id);
      p.reject(new HostdDeadlineError(p.timeoutMs));
    }, ms);
    p.timer.unref?.();
  }

  private checkAlive(now = Date.now()): void {
    if (this.state !== "ready") return;
    if (now - this.lastHeardAt > SILENCE_LIMIT_MS) {
      this.die("helper silent", false);
    } else if (this.sentBytes > this.helperRx && now - this.rxMovedAt > STALL_LIMIT_MS) {
      this.die("upload stalled", false);
    }
  }

  /**
   * Every byte after the source frame goes through here: the stall check
   * needs sentBytes to count exactly what the helper's rx counts.
   */
  private write(line: string): void {
    // Caught up until now: the stall clock starts with this write.
    if (this.sentBytes <= this.helperRx) this.rxMovedAt = Date.now();
    this.sentBytes += Buffer.byteLength(line) + 1;
    try {
      this.stream?.write(line + "\n");
    } catch (e) {
      this.die(`write failed: ${e instanceof Error ? e.message : String(e)}`, false);
    }
  }

  run(command: string, timeoutMs: number, stdin?: Buffer): Promise<HostdResult> {
    if (this.state === "dead") {
      return Promise.reject(new HostdUnavailableError("channel dead"));
    }
    if (stdin && stdin.length > HOSTD_MAX_STDIN_BYTES) {
      return Promise.reject(new HostdUnavailableError("stdin too large"));
    }
    const id = String(this.nextId++);
    const req: Record<string, unknown> = { t: "exec", id, cmd: command, timeout_ms: timeoutMs };
    if (stdin) req.stdin = stdin.toString("base64");
    const line = JSON.stringify(req);
    // The time limit starts when the helper says the request arrived. Until
    // then the channel's own checks (hello, silence, stall) decide whether
    // it's still on its way, with a generous transfer cap as the backstop.
    return new Promise<HostdResult>((resolve, reject) => {
      const pending: Pending = { resolve, reject, timer: null, timeoutMs, phase: "sending", preview: command.slice(0, 80) };
      this.arm(id, pending, transferCapMs(Buffer.byteLength(line)));
      if (this.state === "starting") {
        this.queuedUntilReady.push({ line, id, pending });
      } else {
        this.pending.set(id, pending);
        this.write(line);
      }
    });
  }

  /** Close the channel; the helper sees stdin EOF and kills what it runs. */
  close(reason = "closed by caller"): void {
    this.die(reason, false);
  }

  private die(reason: string, neverReady: boolean): void {
    if (this.state === "dead") return;
    const wasStarting = this.state === "starting";
    this.state = "dead";
    if (this.helloTimer) clearTimeout(this.helloTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.checkTimer) clearInterval(this.checkTimer);
    try {
      this.stream?.close();
    } catch {
      /* ignore */
    }
    const stderr = this.stderrTail.trim().replace(/\s+/g, " ").slice(0, 200);
    sshLogger.warn(
      `[hostd] ${wasStarting ? "unavailable" : "lost"} peer=${this.peer} ch=${this.seq} reason="${reason}" inFlight=${this.pending.size} queued=${this.queuedUntilReady.length} unacked=${this.sentBytes - this.helperRx} ageMs=${Date.now() - this.startedAt}${stderr ? ` stderr="${stderr}"` : ""}`,
      {
        operation: wasStarting ? "hostd_unavailable" : "hostd_lost",
        peer: this.peer,
        channel: this.seq,
        reason,
        inFlight: this.pending.size,
      },
    );
    // Never-sent requests may be retried on a fresh channel; sent ones can't
    // be safely re-run.
    for (const q of this.queuedUntilReady) {
      if (q.pending.timer) clearTimeout(q.pending.timer);
      q.pending.reject(new HostdUnavailableError(reason));
    }
    this.queuedUntilReady = [];
    for (const p of this.pending.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new HostdChannelLostError(reason));
    }
    this.pending.clear();
    this.onDeath(this, reason, neverReady && wasStarting);
  }
}

interface ConnState {
  channel: HostdChannel | null;
  deaths: number[];
  lastDeathReason: string;
}

const enabled = new WeakMap<Client, ConnState>();

function peerOf(conn: Client): string {
  try {
    const sock = (conn as unknown as { _sock?: { remoteAddress?: string; remotePort?: number } })._sock;
    if (sock?.remoteAddress) return sock.remoteAddress.replace(/^::ffff:/, "");
  } catch {
    /* ignore */
  }
  return "?";
}

/**
 * Mark a long-lived connection so its commands go through the helper. Call
 * once, right after the connection opens. Idempotent. The helper channel
 * itself opens lazily on the first command and closes with the connection.
 */
export function enableHostd(conn: Client): void {
  if (enabled.has(conn)) return;
  const state: ConnState = { channel: null, deaths: [], lastDeathReason: "" };
  enabled.set(conn, state);
  // A closed connection never gets a new helper; its later execs fail the
  // plain way, as they always have.
  const drop = () => {
    state.channel?.close("connection closed");
    state.channel = null;
    enabled.delete(conn);
  };
  try {
    conn.once?.("close", drop);
    conn.once?.("end", drop);
  } catch {
    /* fake clients in tests may not be emitters */
  }
}

/** Whether commands on `conn` go through the helper. */
export function hostdEnabled(conn: Client): boolean {
  return enabled.has(conn);
}

/**
 * The helper channel for `conn`, opening one if needed. Null when `conn`
 * isn't enabled (plain exec). Throws HostdUnavailableError when the helper
 * has died repeatedly in the last minute (fail fast rather than reopen).
 */
export function hostdChannelFor(conn: Client, now = Date.now()): HostdChannel | null {
  const state = enabled.get(conn);
  if (!state) return null;
  if (state.channel && !state.channel.isDead) return state.channel;
  state.deaths = state.deaths.filter((d) => now - d < DEATH_WINDOW_MS);
  if (state.deaths.length >= MAX_DEATHS_IN_WINDOW) {
    throw new HostdUnavailableError(
      `${state.deaths.length} helper failures in the last ${DEATH_WINDOW_MS / 1000}s, last: ${state.lastDeathReason}`,
    );
  }
  const peer = peerOf(conn);
  state.channel = new HostdChannel(conn, peer, (ch, reason) => {
    if (state.channel === ch) state.channel = null;
    if (reason === "connection closed") return;
    state.deaths.push(Date.now());
    state.lastDeathReason = reason;
  });
  return state.channel;
}

/** TEST-ONLY: drop a connection's helper state. */
export function __resetHostdForTests(conn: Client): void {
  enabled.get(conn)?.channel?.close("test reset");
  enabled.delete(conn);
}
