/**
 * Phase 103 Plan 03a — Per-target SSH tunnel cache for serve-URL reverse proxy.
 *
 * For each `(host row, port)` target the agent constructs into a serve URL,
 * open exactly one SSH tunnel: a local TCP listener on 127.0.0.1 that pipes
 * bytes over `sshClient.forwardOut` into the agent's port on the agent's
 * box. Cache the resulting `{ server, tunnelPort }` keyed by
 * `${hostId}:${port}` so repeat requests (page load → many asset fetches
 * → HMR WS) all share the same tunnel instance.
 *
 * SSH reuse invariant (R&D GOTCHA 3): the underlying SSH client comes from
 * `withConnection(poolKey, factory, cb)` in ssh-connection-pool.ts. Do NOT
 * open our own ssh2 Client here — the pool caps at 3 conns × 10 MaxSessions
 * per host (~30 concurrent channels), plenty for serve-URL load. A parallel
 * pool would defeat that cap and blow past OpenSSH's MaxSessions on the
 * agent's sshd.
 *
 * No-eviction invariant (D-16): unlike ssh-connection-pool.ts, this cache
 * has NO periodic sweep and NO cleanup() method. Per-target tunnel =
 * 1 net.Server + 1 SSH channel from the shared pool. Realistic worst case
 * is ~50-100 (host, port) pairs per user for the container lifetime —
 * well under any resource limit. Add eviction only if pressure surfaces
 * post-ship (T-103-14 disposition = accept).
 *
 * Transparent recovery (D-15): when a tunnel dies (network flap, sshd
 * restart, target reboot), the local server's `close` event evicts the
 * Map entry. The NEXT request for that target rebuilds a fresh tunnel
 * through `withConnection` (which itself health-checks its pooled
 * client). In-flight WebSockets close with a transport-level close code
 * so the client's reconnect logic knows to retry.
 *
 * Info-leak invariant (T-40-05): log messages carry only `target`
 * (cacheKey) + `duration` + `errorClass` (Error.name). NEVER include
 * err.message, stack traces, or absolute paths.
 */

import net from "node:net";
import type { Client as SSHClient } from "ssh2";
import { connectionPool, getClientBornAt, withConnection, hostPoolKey } from "../ssh/ssh-connection-pool.js";
import { connectOneShot } from "../ssh/ssh-one-shot.js";
import { getHostSemaphore } from "../ssh/host-semaphore-registry.js";
import { sshLogger } from "../utils/logger.js";
import type { ServeTarget } from "./types.js";
import { bridgeSocketToChannel } from "./channel-bridge.js";

/* ------------------------------------------------------------------------ */
/*  Constants                                                               */
/* ------------------------------------------------------------------------ */

/** SSH connect timeout for factory-on-miss calls (ms). Matches the same
 *  constant name/value used across the rest of the backend. */
const SSH_CONNECT_TIMEOUT_MS = 5_000;

/**
 * Pool-miss factory: open a fresh SSH client under the shared per-host
 * semaphore (verify:ssh-cap).
 *
 * Only the CONNECT/HANDSHAKE is slotted, not the tunnel lifetime. A tunnel
 * lives for the container lifetime (D-16) and its forwardOut channels are
 * per-browser-socket and short-lived; holding a slot for the tunnel's life
 * would permanently consume one of the host's slots per (host, port) pair
 * and starve short exec work. The burst we bound here is N concurrent
 * cache misses / stale-client swaps all handshaking against one sshd at
 * once. No other acquire happens inside this run (no nesting → no deadlock).
 */
function connectUnderHostSlot(host: ServeTarget["host"]): ReturnType<typeof connectOneShot> {
  return getHostSemaphore(host.id).run(() => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS));
}

/* ------------------------------------------------------------------------ */
/*  Public types                                                            */
/* ------------------------------------------------------------------------ */

/**
 * A live tunnel instance. `tunnelPort` is what Plan 03b's proxy-factory
 * points `createProxyMiddleware({ target })` at; the `server` reference is
 * kept so callers (Plan 03b) can attach `error` / `close` listeners for
 * transparent-recovery signaling. `sshPoolKey` is exposed so callers can
 * correlate a tunnel with its SSH pool entry when diagnosing.
 */
export interface TunnelInstance {
  server: net.Server;
  tunnelPort: number;
  sshPoolKey: string;
}

/* ------------------------------------------------------------------------ */
/*  Cache implementation                                                    */
/* ------------------------------------------------------------------------ */

class TunnelCache {
  /** Cache key format: `${host.id}:${target.port}` (the AGENT's
   *  port on the AGENT's box — NOT the SSH port, and NOT the same as the
   *  SSH pool key which incorporates host.ip + host.username). */
  private cache = new Map<string, TunnelInstance>();

  /**
   * In-flight promises for cache misses so two concurrent requests for the
   * same target coalesce into one tunnel open instead of racing to build
   * two servers on two random ports.
   */
  private inFlight = new Map<string, Promise<TunnelInstance>>();

  async getOrCreate(target: ServeTarget): Promise<TunnelInstance> {
    // Keyed by the caller's host row — never by name or machine id. A tunnel
    // carries its opener's SSH login, so it must not be reused by another
    // user: names collide across users, and a machine group can be joined by
    // anyone who adds a row with the same ip/port.
    const cacheKey = `${target.host.id}:${target.port}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const already = this.inFlight.get(cacheKey);
    if (already) return already;

    const opening = this.openTunnel(target, cacheKey);
    this.inFlight.set(cacheKey, opening);
    try {
      const instance = await opening;
      this.cache.set(cacheKey, instance);
      return instance;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  /**
   * Test-only helper for the future integration test (Plan 04) — exposes
   * the cached size so a test can assert the coalescing invariant. NOT
   * used by production code paths.
   */
  size(): number {
    return this.cache.size;
  }

  private async openTunnel(
    target: ServeTarget,
    cacheKey: string,
  ): Promise<TunnelInstance> {
    const startEpoch = Date.now();
    const host = target.host;
    // Same owner-scoped pool key as the file-URL and workspace routes, so
    // the tunnel shares an SSH connection only with the same user's work.
    const sshPoolKey = hostPoolKey(host);

    try {
      const instance = await withConnection<TunnelInstance>(
        sshPoolKey,
        () => connectUnderHostSlot(host),
        async (sshClient) => this.buildLocalServer(sshClient, target, sshPoolKey, cacheKey),
      );
      sshLogger.info("serve-url tunnel: opened", {
        operation: "serve_url_tunnel_open",
        target: cacheKey,
        duration: Date.now() - startEpoch,
      });
      return instance;
    } catch (err) {
      sshLogger.warn("serve-url tunnel: open failed", {
        operation: "serve_url_tunnel_open_failed",
        target: cacheKey,
        errorClass: err instanceof Error ? err.name : "unknown",
        duration: Date.now() - startEpoch,
      });
      throw err;
    }
  }

  /**
   * Build a local net.Server that pipes each accepted socket through
   * `sshClient.forwardOut` to the agent's port. Pattern matches
   * guacamole/routes.ts:321-368. Difference from that pattern: no
   * setTimeout auto-cleanup (per D-16); on-close cache eviction wired in
   * (per D-15).
   *
   * Stale-client recovery (2026-10-10 polaris): the tunnel outlives the SSH
   * client it was built on. Once the tunnel goes quiet for >10 min (a paused
   * video, or Chrome sitting on a big read-ahead buffer of a long video) the
   * pool's idle sweep closes that client, and the next browser socket used to
   * fail with a 502 — the video element gives up on a mid-stream error and
   * never retries. Now each socket checks the client first and, if it is
   * dead (or forwardOut throws `Not connected`), swaps in a fresh pooled
   * client and forwards on that, so the request succeeds. Only when no fresh
   * client can be had does the socket fail and the server close (D-15).
   */
  private buildLocalServer(
    sshClient: SSHClient,
    target: ServeTarget,
    sshPoolKey: string,
    cacheKey: string,
  ): Promise<TunnelInstance> {
    let current = sshClient;
    // Coalesces concurrent swaps: a page load opens many sockets at once.
    let refreshing: Promise<SSHClient> | null = null;

    const refreshClient = (): Promise<SSHClient> => {
      if (!refreshing) {
        const stale = current;
        refreshing = withConnection<SSHClient>(
          sshPoolKey,
          () => connectUnderHostSlot(target.host),
          async (fresh) => fresh,
        )
          .then((fresh) => {
            current = fresh;
            const bornAt = getClientBornAt(fresh);
            sshLogger.info("serve-url tunnel: swapped stale ssh client", {
              operation: "serve_url_tunnel_client_swap",
              target: cacheKey,
              sshPoolKey,
              sameClient: fresh === stale,
              freshClientAgeMs: bornAt !== null ? Date.now() - bornAt : -1,
            });
            return fresh;
          })
          .finally(() => {
            refreshing = null;
          });
      }
      return refreshing;
    };

    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => {
        // Reach the agent's port at `127.0.0.1:target.port` FROM THE SSH
        // SERVER'S PERSPECTIVE (i.e. localhost of the box we SSH'd into,
        // which is the agent's box). We do NOT reference target.host.ip
        // here — that's the box's tailnet address, not what the agent's
        // process is bound to. Agents bind to 127.0.0.1 by convention.
        sock.on("error", () => {});

        const failSocket = (err: unknown, client: SSHClient) => {
          const e = (err ?? {}) as { code?: string; name?: string; message?: string };
          const bornAt = getClientBornAt(client);
          const underlying = sockOf(client);
          sshLogger.warn("serve-url tunnel: forwardOut sync throw", {
            operation: "serve_url_tunnel_forward_out_sync_error",
            target: cacheKey,
            sshPoolKey,
            sshClientAgeMs: bornAt !== null ? Date.now() - bornAt : -1,
            sockDestroyed: underlying?.destroyed ?? true,
            sockWritable: underlying?.writable ?? false,
            errorClass: err instanceof Error ? err.name : "unknown",
            errCode: typeof e.code === "string" ? e.code : "",
            errName: typeof e.name === "string" ? e.name : "",
            errMessage: typeof e.message === "string" ? e.message : "",
          });
          sock.destroy();
          server.close();
        };

        // ssh2's Client.forwardOut throws SYNCHRONOUSLY with
        // `Error: Not connected` when the client's TCP connection has died.
        // The callback pattern doesn't catch sync throws — without the
        // try/catch it propagates to the top of net.Server's event emitter
        // and crashes Node.
        const forward = (client: SSHClient, isRetry: boolean): void => {
          if (sock.destroyed) return;
          const bornAt = getClientBornAt(client);
          const underlying = sockOf(client);
          const sockDestroyed = underlying?.destroyed ?? true;
          const sockWritable = underlying?.writable ?? false;
          if (!isRetry && (sockDestroyed || !sockWritable)) {
            refreshClient().then(
              (fresh) => forward(fresh, true),
              (err) => failSocket(err, client),
            );
            return;
          }
          // Stamp pool.lastUsed BEFORE forwardOut so the pool's cleanup()
          // sweep (2-min tick, 10-min maxAge) treats an actively-serving
          // tunnel as in use (incident 2026-09-28).
          connectionPool.markUsed(sshPoolKey, client);
          sshLogger.info("serve-url tunnel: forwardOut attempt", {
            operation: "serve_url_tunnel_forward_out_attempt",
            target: cacheKey,
            sshPoolKey,
            sshClientAgeMs: bornAt !== null ? Date.now() - bornAt : -1,
            sockDestroyed,
            sockWritable,
            isRetry,
          });
          try {
            client.forwardOut("127.0.0.1", 0, "127.0.0.1", target.port, (err, stream) => {
              if (err) {
                const e = (err ?? {}) as { code?: string; name?: string; message?: string };
                const u = sockOf(client);
                sshLogger.warn("serve-url tunnel: forwardOut async error", {
                  operation: "serve_url_tunnel_forward_out_async_error",
                  target: cacheKey,
                  sshPoolKey,
                  sshClientAgeMs: bornAt !== null ? Date.now() - bornAt : -1,
                  sockDestroyed: u?.destroyed ?? true,
                  sockWritable: u?.writable ?? false,
                  errCode: typeof e.code === "string" ? e.code : "",
                  errName: typeof e.name === "string" ? e.name : "",
                  errMessage: typeof e.message === "string" ? e.message : "",
                });
                sock.destroy();
                return;
              }
              if (sock.destroyed) {
                stream.destroy();
                return;
              }
              // Never destroy the channel mid-send — see channel-bridge.ts.
              bridgeSocketToChannel(sock, stream, cacheKey);
            });
          } catch (err) {
            if (isRetry) {
              failSocket(err, client);
              return;
            }
            refreshClient().then(
              (fresh) => forward(fresh, true),
              (refreshErr) => failSocket(refreshErr, client),
            );
          }
        };

        forward(current, false);
      });

      // On any local server close (whether triggered by our own code or by
      // upstream tunnel death propagating through forwardOut failures), evict
      // the cache entry so the NEXT request for this target rebuilds. This
      // is the D-15 transparent-recovery hook.
      server.on("close", () => {
        if (this.cache.get(cacheKey)?.server === server) this.cache.delete(cacheKey);
        sshLogger.warn("serve-url tunnel: closed", {
          operation: "serve_url_tunnel_close",
          target: cacheKey,
        });
      });

      server.once("error", (err) => {
        // Listen error (e.g. EADDRINUSE — unlikely because we use port 0):
        // reject the open, cache stays clean.
        reject(err);
      });

      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as net.AddressInfo;
        resolve({
          server,
          tunnelPort: addr.port,
          sshPoolKey,
        });
      });
    });
  }
}

/** The ssh2 client's underlying TCP socket (private field), for liveness. */
function sockOf(
  client: SSHClient,
): { destroyed?: boolean; writable?: boolean } | undefined {
  return (client as unknown as { _sock?: { destroyed?: boolean; writable?: boolean } })._sock;
}

/**
 * Singleton per D-16 (container-lifetime cache; no eviction). Same
 * singleton-export shape as ssh-connection-pool.ts:212's `connectionPool`.
 */
export const tunnelCache = new TunnelCache();
