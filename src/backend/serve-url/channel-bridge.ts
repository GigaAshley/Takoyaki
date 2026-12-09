import type { Duplex } from "node:stream";
import { sshLogger } from "../utils/logger.js";

/**
 * Bridge a local tunnel socket to its SSH forwardOut channel.
 *
 * Tailscale SSH drops the WHOLE connection when the client closes a channel
 * while the server is still sending on it (see ssh/channel-hangup.ts), so
 * every other request sharing that pooled connection dies with "No response
 * from server". A browser abandoning a request (a video element skipping
 * ahead does it constantly) used to do exactly that: the local socket went
 * away and the channel was destroyed mid-send.
 *
 * So when the local side goes away first, the channel is never closed from
 * our side while data is still arriving:
 *   1. Send EOF (end our side), stop forwarding to the dead socket, keep
 *      reading so the server isn't stalled on a full window.
 *   2. Done when the server closes the channel (the usual case — it finishes
 *      the response and hangs up).
 *   3. Close from our side once nothing has arrived for `idleMs` (the
 *      response is over and the server is just holding the connection open —
 *      nothing in flight, so the close is safe).
 *   4. Last resort: close anyway after `maxMs` or `maxBytes` drained.
 */
export type BridgeLimits = { idleMs: number; maxMs: number; maxBytes: number };

export const DRAIN_LIMITS: BridgeLimits = {
  idleMs: 2000,
  maxMs: 30_000,
  maxBytes: 64 * 1024 * 1024,
};

export function bridgeSocketToChannel(
  sock: Duplex,
  channel: Duplex,
  target: string,
  limits: BridgeLimits = DRAIN_LIMITS,
): void {
  // Closed by the server, or failed: either way there is nothing to drain.
  let channelDone = false;
  channel.once("close", () => {
    channelDone = true;
  });

  sock.pipe(channel).pipe(sock);
  channel.on("error", () => {
    channelDone = true;
    sock.destroy();
  });
  sock.on("error", () => {});

  sock.once("close", () => {
    if (channelDone) return;
    channel.unpipe(sock);
    sock.unpipe(channel);

    let drained = 0;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = Date.now();

    const finish = (reason: "idle" | "max_time" | "max_bytes") => {
      if (channelDone) return;
      if (idleTimer !== null) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      const log = reason === "idle" ? sshLogger.info : sshLogger.warn;
      log.call(sshLogger, "serve-url tunnel: closing drained channel", {
        operation: "serve_url_tunnel_drain_close",
        target,
        reason,
        drainedBytes: drained,
        drainMs: Date.now() - startedAt,
      });
      channel.destroy();
    };

    const armIdle = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish("idle"), limits.idleMs);
    };
    const maxTimer = setTimeout(() => finish("max_time"), limits.maxMs);

    channel.once("close", () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      clearTimeout(maxTimer);
    });
    channel.on("data", (chunk: Buffer) => {
      drained += chunk.length;
      if (drained >= limits.maxBytes) finish("max_bytes");
      else armIdle();
    });
    try {
      if (!channel.writableEnded) channel.end();
    } catch {
      /* already ended */
    }
    channel.resume();
    armIdle();
  });
}
