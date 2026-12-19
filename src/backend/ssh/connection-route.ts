/**
 * connection-route.ts — where a person's connection goes, decided server-side.
 *
 * A connection made through a host entry is checked against that entry's
 * machine key, and the first key it sees ties the entry to a machine
 * (host-trust/). So whenever a connection names an entry, the address and the
 * way there (ip, SSH port, jump hosts, SOCKS5, port knocks, Cloudflare tunnel)
 * are the entry's stored ones, and the entry must be the caller's own — host
 * sharing is off, and admins don't borrow other people's logins either.
 * Without an entry (quick connect) the client's address is used and the key
 * check gets no entry, so the connection ties nothing.
 *
 * Credentials the person types (password, key, TOTP) are not route and may
 * still come from the client.
 */
import { getSqlite } from "../database/db/index.js";
import type { ProxyNode, SSHHost, TunnelConfig } from "../../types/index.js";
import { resolveHostById } from "./host-resolver.js";

export const NOT_YOUR_HOST_MESSAGE =
  "That host isn't one of yours, so you can't connect through it.";

export class NotYourHostError extends Error {
  readonly status = 403;
  constructor(message: string = NOT_YOUR_HOST_MESSAGE) {
    super(message);
    this.name = "NotYourHostError";
  }
}

type PortKnock = { port: number; protocol?: "tcp" | "udp"; delay?: number };

/** The route fields a client may send. Only honoured when no entry is named. */
export interface ClientRoute {
  id?: unknown;
  ip?: string;
  port?: number;
  jumpHosts?: Array<{ hostId: number }>;
  useSocks5?: boolean;
  socks5Host?: string;
  socks5Port?: number;
  socks5Username?: string;
  socks5Password?: string;
  socks5ProxyChain?: unknown;
  portKnockSequence?: PortKnock[];
}

export interface ConnectionRoute {
  /** The entry the key check runs against; null when there is none. */
  hostId: number | null;
  ip: string;
  port: number;
  jumpHosts: Array<{ hostId: number }>;
  useSocks5: boolean;
  socks5Host?: string;
  socks5Port?: number;
  socks5Username?: string;
  socks5Password?: string;
  socks5ProxyChain?: ProxyNode[];
  portKnockSequence?: PortKnock[];
  /** The caller's stored entry, credentials resolved; null for quick connect. */
  entry: SSHHost | null;
}

/** The port SSH listens on for an entry (an RDP/VNC entry's `port` isn't it). */
export function sshPortOf(entry: { sshPort?: number | null; port?: number | null }): number {
  return entry.sshPort ?? entry.port ?? 22;
}

function stripBrackets(ip: string | undefined): string {
  if (typeof ip !== "string") return "";
  return ip.replace(/^\[|\]$/g, "").trim() || ip;
}

function parseList<T>(value: unknown): T[] | undefined {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string" && value) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as T[]) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** A host id the client named, or null for none. */
export function namedHostId(id: unknown): number | null {
  if (id === undefined || id === null || id === "" || id === 0) return null;
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : NaN;
}

/**
 * The caller's own entry `hostId`, credentials resolved. Throws
 * NotYourHostError when it isn't theirs (or doesn't exist).
 */
export async function loadOwnEntry(hostId: number, userId: string): Promise<SSHHost> {
  if (!userId || !Number.isInteger(hostId) || hostId <= 0) throw new NotYourHostError();
  const entry = await resolveHostById(hostId, userId);
  if (!entry || (entry.userId !== undefined && entry.userId !== userId)) throw new NotYourHostError();
  return entry;
}

/** The route the entry stores. */
export function routeOfEntry(entry: SSHHost): ConnectionRoute {
  const chain = parseList<ProxyNode>(entry.socks5ProxyChain);
  return {
    hostId: entry.id,
    ip: stripBrackets(entry.ip),
    port: sshPortOf(entry),
    jumpHosts: parseList<{ hostId: number }>(entry.jumpHosts) ?? [],
    useSocks5: !!entry.useSocks5,
    socks5Host: entry.socks5Host || undefined,
    socks5Port: entry.socks5Port || undefined,
    socks5Username: entry.socks5Username || undefined,
    socks5Password: entry.socks5Password || undefined,
    socks5ProxyChain: chain,
    portKnockSequence: parseList<PortKnock>(entry.portKnockSequence),
    entry,
  };
}

/**
 * Where a terminal/files connection goes. With an entry named, the caller
 * must own it and everything about the route is the stored one; without, the
 * client's route is used and the key check gets no entry.
 */
export async function resolveConnectionRoute(client: ClientRoute, userId: string): Promise<ConnectionRoute> {
  const hostId = namedHostId(client.id);
  if (hostId !== null) {
    return routeOfEntry(await loadOwnEntry(hostId, userId));
  }
  return {
    hostId: null,
    ip: stripBrackets(client.ip),
    port: client.port as number,
    jumpHosts: Array.isArray(client.jumpHosts) ? client.jumpHosts : [],
    useSocks5: !!client.useSocks5,
    socks5Host: client.socks5Host,
    socks5Port: client.socks5Port,
    socks5Username: client.socks5Username,
    socks5Password: client.socks5Password,
    socks5ProxyChain: client.socks5ProxyChain as ProxyNode[] | undefined,
    portKnockSequence: client.portKnockSequence,
    entry: null,
  };
}

/** Cloudflare-tunnel settings route the connection too; only the stored ones count. */
const CF_ROUTE_KEYS = ["cfAccessClientId", "cfAccessClientSecret", "cfTunnelHostname"] as const;

export function withStoredCloudflareRoute(
  clientConfig: Record<string, unknown> | undefined,
  storedConfig: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!clientConfig) return storedConfig;
  const merged: Record<string, unknown> = { ...clientConfig };
  for (const k of CF_ROUTE_KEYS) {
    if (storedConfig && storedConfig[k] !== undefined) merged[k] = storedConfig[k];
    else delete merged[k];
  }
  return merged;
}

/**
 * One of the caller's own entries by tunnel-endpoint name: its name, or
 * `username@ip`. Nobody else's entries are searched.
 */
export async function findOwnEntryByName(name: string | undefined, userId: string): Promise<SSHHost | null> {
  if (!name || !userId) return null;
  const rows = getSqlite()
    .prepare("SELECT id, name, username, ip FROM ssh_data WHERE user_id = ? ORDER BY id")
    .all(userId) as Array<{ id: number; name: string | null; username: string | null; ip: string }>;
  const match =
    rows.find((r) => r.name === name) ?? rows.find((r) => `${r.username}@${r.ip}` === name);
  if (!match) return null;
  const entry = await resolveHostById(match.id, userId);
  return entry && entry.userId === userId ? entry : null;
}

function isSingleHost(c: TunnelConfig): boolean {
  if (!c.endpointHost && !c.endpointIP) return true;
  if (c.endpointHost === "127.0.0.1" || c.endpointHost === "localhost") return true;
  return !!c.endpointIP && c.endpointIP === c.sourceIP && c.endpointSSHPort === c.sourceSSHPort;
}

/**
 * Fills a client's tunnel request with the server's view of both ends.
 *
 * - Who: the tunnel runs as the caller (requesting/source user ids are theirs).
 * - Source: with `sourceHostId`, the caller must own it and the address,
 *   account and SOCKS5 route are the stored ones.
 * - Endpoint: looked up by name among the caller's own entries only; when
 *   found, its stored address and credentials are used and the key check
 *   runs against it. A client-supplied endpoint address that isn't one of
 *   theirs still connects (like quick connect) with the key check getting no
 *   entry, so it ties nothing. Client-sent endpoint entry/user/credential ids
 *   are never used.
 */
export async function resolveTunnelRoute(input: TunnelConfig, userId: string): Promise<TunnelConfig> {
  const c: TunnelConfig = { ...input };
  c.requestingUserId = userId;
  c.sourceUserId = userId;
  c.endpointHostId = null;
  c.endpointUserId = undefined;
  c.endpointCredentialId = undefined;

  if (c.sourceHostId) {
    const route = routeOfEntry(await loadOwnEntry(Number(c.sourceHostId), userId));
    const entry = route.entry!;
    c.sourceIP = route.ip;
    c.sourceSSHPort = route.port;
    c.sourceUsername = entry.username;
    c.sourceAuthMethod = entry.authType;
    c.sourceKeyType = entry.keyType;
    c.sourceCredentialId = entry.credentialId;
    c.useSocks5 = route.useSocks5;
    c.socks5Host = route.socks5Host;
    c.socks5Port = route.socks5Port;
    c.socks5Username = route.socks5Username;
    c.socks5Password = route.socks5Password;
    c.socks5ProxyChain = route.socks5ProxyChain;
  }

  if (isSingleHost(c)) return c;

  const endpoint = await findOwnEntryByName(c.endpointHost, userId);
  if (endpoint) {
    c.endpointHostId = endpoint.id;
    c.endpointUserId = userId;
    c.endpointIP = stripBrackets(endpoint.ip);
    c.endpointSSHPort = sshPortOf(endpoint);
    c.endpointUsername = endpoint.username;
    c.endpointAuthMethod = endpoint.authType;
    c.endpointKeyType = endpoint.keyType;
    if (endpoint.password || endpoint.key) {
      c.endpointPassword = endpoint.password;
      c.endpointSSHKey = endpoint.key;
      c.endpointKeyPassword = endpoint.keyPassword;
    }
    return c;
  }

  if (c.endpointIP && c.endpointUsername) {
    // Not one of theirs: a raw address with whatever they typed. Checked with
    // no entry behind it, so it grants nothing.
    c.endpointUserId = userId;
    return c;
  }

  throw new Error(`Endpoint host '${c.endpointHost}' isn't one of your hosts`);
}
