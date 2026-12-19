/**
 * doors/door-server.ts — what a machine's door leads to.
 *
 * Every door (door-manager.ts) carries its machine's connections to one
 * internal server, listening only inside Takoyaki's own process space. Each
 * connection is tagged with the machine whose door it came through before
 * any of its bytes are read, so everything here knows which machine is
 * asking without the machine saying so:
 *
 *   /_matrix/…         passed to the relay, with any door lines the request
 *                      brought stripped and Takoyaki's own added: the door
 *                      key and the machine (the relay's add-on checks them)
 *   /agent-services/…  the services entry point, as that machine's call
 *
 * Anything else is 404. Shape: shape-relay-account-machine-pinning.
 */
import http from "node:http";
import net from "node:net";
import express from "express";
import type { Router } from "express";
import { systemLogger } from "../utils/logger.js";

export const DOOR_KEY_HEADER = "x-takoyaki-door-key";
export const DOOR_MACHINE_HEADER = "x-takoyaki-machine";

export interface DoorServerDeps {
  /** Where the relay is, from inside Takoyaki (e.g. http://matrix:8008). Null when not set up. */
  relayBase(): Promise<string | null>;
  doorKey(): Promise<string>;
  /** The services entry point; reads the asking machine with `doorMachineOf(req)`. */
  servicesRouter: Router;
}

export interface DoorServer {
  /** Hand a connection that came through `machineId`'s door to the server. */
  take(stream: NodeJS.ReadWriteStream & { destroy?(): void }, machineId: string): void;
  close(): Promise<void>;
  /** Connections being carried now, per machine (for logs and tests). */
  open(): Map<string, number>;
}

/**
 * The machine each carried connection came through, by the port its
 * in-process client end uses. Set before any of the door's bytes are passed
 * on, so no request can arrive ahead of it.
 */
const machineByClientPort = new Map<number, string>();

/** The machine whose door a request came through; null for anything else. */
export function doorMachineOf(req: http.IncomingMessage): string | null {
  const port = req.socket.remotePort;
  return port === undefined ? null : (machineByClientPort.get(port) ?? null);
}

/** Per connection, not passed on (transfer-encoding is handled per message). */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "upgrade"];

/** Headers to pass to the relay: the request's own, minus door lines and hop-by-hop ones. */
export function relayHeaders(
  incoming: http.IncomingHttpHeaders,
  key: string,
  machineId: string,
  relayHost: string,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (lower.startsWith("x-takoyaki-")) continue;
    // expect: this server has already answered "100 Continue" to the machine.
    if (lower === "host" || lower === "transfer-encoding" || lower === "expect" || HOP_BY_HOP.includes(lower)) continue;
    if (value !== undefined) out[lower] = value;
  }
  if (incoming["transfer-encoding"]) out["transfer-encoding"] = incoming["transfer-encoding"];
  out.host = relayHost;
  out[DOOR_KEY_HEADER] = key;
  out[DOOR_MACHINE_HEADER] = machineId;
  return out;
}

function relayUnavailable(res: http.ServerResponse, why: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(502, { "content-type": "application/json" });
  res.end(JSON.stringify({ errcode: "M_UNKNOWN", error: `The relay isn't answering right now (${why}).` }));
}

export async function startDoorServer(deps: DoorServerDeps): Promise<DoorServer> {
  const app = express();
  app.disable("x-powered-by");

  app.use(async (req, res, next) => {
    if (!req.path.startsWith("/_matrix/")) return next();
    const machineId = doorMachineOf(req);
    if (!machineId) return res.status(403).end();
    let base: string | null;
    let key: string;
    try {
      [base, key] = await Promise.all([deps.relayBase(), deps.doorKey()]);
    } catch (err) {
      relayUnavailable(res, err instanceof Error ? err.message : String(err));
      return;
    }
    if (!base) return relayUnavailable(res, "it isn't set up on this instance");
    const target = new URL(base);
    const upstream = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: req.originalUrl,
        headers: relayHeaders(req.headers, key, machineId, target.host),
      },
      (answer) => {
        const headers = { ...answer.headers };
        for (const hop of HOP_BY_HOP) delete headers[hop];
        res.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", (err) => relayUnavailable(res, err.message));
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });

  app.use("/agent-services", deps.servicesRouter);
  app.use((_req, res) => res.status(404).json({ error: "not found" }));

  const server = http.createServer(app);
  // A long wait for new relay messages holds a request open ~30 s; services up to a minute.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  const counts = new Map<string, number>();
  const bump = (machineId: string, by: number): void => {
    const n = (counts.get(machineId) ?? 0) + by;
    if (n <= 0) counts.delete(machineId);
    else counts.set(machineId, n);
  };

  return {
    take(stream, machineId) {
      const local = net.connect({ host: "127.0.0.1", port });
      let counted = false;
      let clientPort: number | undefined;
      local.once("connect", () => {
        clientPort = local.localPort!;
        machineByClientPort.set(clientPort, machineId);
        counted = true;
        bump(machineId, 1);
        stream.pipe(local).pipe(stream);
      });
      const done = (): void => {
        if (counted) {
          counted = false;
          bump(machineId, -1);
        }
        if (clientPort !== undefined && machineByClientPort.get(clientPort) === machineId) {
          machineByClientPort.delete(clientPort);
        }
        local.destroy();
        stream.destroy?.();
      };
      local.on("error", done);
      local.on("close", done);
      stream.on("error", done);
      stream.on("close", done);
      stream.on("end", () => local.end());
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
    open: () => new Map(counts),
  };
}

export function logDoorServer(port: number): void {
  systemLogger.info("doors: door server listening inside Takoyaki", { operation: "door_server_started", port });
}
