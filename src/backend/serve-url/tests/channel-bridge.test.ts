/**
 * The tunnel must never close an SSH channel while the server is still
 * sending on it — Tailscale SSH drops the whole pooled connection when that
 * happens. When the local socket goes away first, the channel is half-closed
 * and drained until the server hangs up, the data goes quiet, or a limit hits.
 */
import { Duplex } from "node:stream";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/logger.js", () => ({
  sshLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { bridgeSocketToChannel } from "../channel-bridge.js";
import { sshLogger } from "../../utils/logger.js";

/** A fake SSH channel: `toServer` collects what we write, `push` is what the server sends. */
function fakeChannel() {
  const toServer: Buffer[] = [];
  let ended = false;
  const ch = new Duplex({
    autoDestroy: false, // ssh2 closes channels itself; only count our destroy calls
    read() {},
    write(chunk, _enc, cb) {
      toServer.push(Buffer.from(chunk));
      cb();
    },
    final(cb) {
      ended = true;
      cb();
    },
  });
  const destroySpy = vi.spyOn(ch, "destroy");
  return {
    ch,
    toServer,
    destroySpy,
    isEnded: () => ended,
    serverSends: (s: string | Buffer) => ch.push(s),
    serverCloses: () => {
      ch.push(null);
      ch.emit("close");
    },
  };
}

/** A fake local tunnel socket: `received` is what reaches the browser side. */
function fakeSock() {
  const received: Buffer[] = [];
  const sock = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      received.push(Buffer.from(chunk));
      cb();
    },
  });
  return { sock, received, browserSends: (s: string) => sock.push(s) };
}

const limits = { idleMs: 100, maxMs: 1000, maxBytes: 1000 };
const tick = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(sshLogger.info).mockClear();
  vi.mocked(sshLogger.warn).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("bridgeSocketToChannel", () => {
  it("carries bytes both ways", async () => {
    const s = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(s.sock, c.ch, "t", limits);
    s.browserSends("GET /");
    c.serverSends("200 OK");
    await tick();
    expect(Buffer.concat(c.toServer).toString()).toBe("GET /");
    expect(Buffer.concat(s.received).toString()).toBe("200 OK");
  });

  it("does not destroy the channel while the server is still sending after the socket goes away", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    sock.destroy();
    await tick();
    expect(c.isEnded()).toBe(true); // EOF sent
    expect(c.destroySpy).not.toHaveBeenCalled();

    // Server keeps sending, more often than the idle window.
    for (let i = 0; i < 5; i++) {
      c.serverSends(Buffer.alloc(10));
      await tick();
      vi.advanceTimersByTime(60);
    }
    expect(c.destroySpy).not.toHaveBeenCalled();

    // Server finishes and hangs up itself: we never close from our side.
    c.serverCloses();
    await tick();
    vi.advanceTimersByTime(5000);
    expect(c.destroySpy).not.toHaveBeenCalled();
  });

  it("closes the channel once nothing has arrived for the idle window", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    sock.destroy();
    await tick();
    c.serverSends("tail");
    await tick();
    vi.advanceTimersByTime(99);
    expect(c.destroySpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(c.destroySpy).toHaveBeenCalledTimes(1);
    expect(sshLogger.info).toHaveBeenCalledWith(
      "serve-url tunnel: closing drained channel",
      expect.objectContaining({ reason: "idle", drainedBytes: 4 }),
    );
  });

  it("gives up after the byte limit", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    sock.destroy();
    await tick();
    c.serverSends(Buffer.alloc(1500));
    await tick();
    expect(c.destroySpy).toHaveBeenCalledTimes(1);
    expect(sshLogger.warn).toHaveBeenCalledWith(
      "serve-url tunnel: closing drained channel",
      expect.objectContaining({ reason: "max_bytes" }),
    );
  });

  it("gives up after the time limit", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    sock.destroy();
    await tick();
    for (let i = 0; i < 20; i++) {
      c.serverSends("x");
      await tick();
      vi.advanceTimersByTime(60);
    }
    expect(c.destroySpy).toHaveBeenCalledTimes(1);
    expect(sshLogger.warn).toHaveBeenCalledWith(
      "serve-url tunnel: closing drained channel",
      expect.objectContaining({ reason: "max_time" }),
    );
  });

  it("does nothing more when the channel already closed before the socket", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    c.serverCloses();
    await tick();
    sock.destroy();
    await tick();
    vi.advanceTimersByTime(5000);
    expect(c.destroySpy).not.toHaveBeenCalled();
  });

  it("a socket that ends cleanly passes EOF through and the server's hang-up finishes it", async () => {
    const s = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(s.sock, c.ch, "t", limits);
    s.sock.push(null); // browser side ends cleanly
    await tick();
    expect(c.isEnded()).toBe(true);
    c.serverSends("done");
    c.serverCloses();
    await tick();
    s.sock.destroy();
    await tick();
    vi.advanceTimersByTime(5000);
    expect(c.destroySpy).not.toHaveBeenCalled();
    expect(Buffer.concat(s.received).toString()).toBe("done");
  });

  it("does not drain a channel that failed", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    c.ch.emit("error", new Error("No response from server"));
    await tick();
    vi.advanceTimersByTime(5000);
    expect(c.destroySpy).not.toHaveBeenCalled();
    expect(sshLogger.info).not.toHaveBeenCalled();
    expect(sshLogger.warn).not.toHaveBeenCalled();
  });

  it("tears down the socket when the channel errors", async () => {
    const { sock } = fakeSock();
    const c = fakeChannel();
    bridgeSocketToChannel(sock, c.ch, "t", limits);
    c.ch.emit("error", new Error("No response from server"));
    await tick();
    expect(sock.destroyed).toBe(true);
  });
});
