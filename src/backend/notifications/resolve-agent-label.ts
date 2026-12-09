/**
 * `resolveAgentLabel` — what a notification calls the agent that sent it.
 *
 * The app names agents by what they're working on, never by their identity
 * name: the identity's task line, else its `displayName`, else "A
 * conversation" (as lib/agent-label does in the browser). Read from the box
 * the identity actually lives on (`agentHostId`, already resolved by the
 * push-trigger loop). Sources, cheapest first:
 *
 *   1. The user's fleet-status orchestrator cache — sweep-fresh cosmetics,
 *      no I/O. Only populated while the user has Skynet open.
 *   2. This box's disk, when the host is local.
 *   3. A one-shot SSH read of the identity file on the peer box.
 *
 * Results from 2 and 3 are cached per (userId, hostId, identity) so a chatty
 * agent costs one read per LABEL_TTL_MS, not one per message. Any failure →
 * "A conversation". Never throws.
 */

import {
  readIdentityFile,
  extractCosmeticsFromFrontmatter,
  isLocalHostId,
  IDENTITY_KEY_RE,
} from "../claude-session/identity-artifact-reader.js";
import type { RawCosmetics } from "../fleet-status/identity-appearance.js";
import { getOrchestrator } from "../fleet-status/orchestrator-holder.js";
import { systemLogger } from "../utils/logger.js";
import { withRemoteHost, type OneShotConn } from "./remote-host-exec.js";

export interface AgentLabel {
  /** The agent's task line, else its display name, else "A conversation". */
  name: string;
}

/** Keeps a long task line from swamping the notification. */
const NAME_MAX_LEN = 80;
const FALLBACK = "A conversation";

// Short: task lines change often (a new agent's "Untitled conversation" is replaced within minutes).
export const LABEL_TTL_MS = 60_000;
const REMOTE_READ_TIMEOUT_MS = 5000;

const MXID_PATTERN = /^@([^:]+):(.+)$/;

/** The identity's cosmetics (task line, display name). */
export interface AgentCosmetics {
  identity: RawCosmetics | null;
}

export interface AgentLabelDeps {
  /** Sweep cache lookup; null on miss. */
  readCached(userId: string, hostId: number, identityKey: string): AgentCosmetics | null;
  /** Read the identity file from the host. Null when unreachable. May throw. */
  readFiles(userId: string, hostId: number, identityKey: string): Promise<AgentCosmetics | null>;
  now(): number;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function cap(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

export function buildAgentLabel(identityKey: string, c: AgentCosmetics): AgentLabel {
  const shown = nonEmpty(c.identity?.displayName);
  const name =
    nonEmpty(c.identity?.task) ??
    (shown !== null && shown !== identityKey ? shown : null) ??
    FALLBACK;
  return { name: cap(name, NAME_MAX_LEN) };
}

export function createAgentLabelResolver(
  deps: AgentLabelDeps,
): (mxid: string, userId: string, hostId: number) => Promise<AgentLabel> {
  const cache = new Map<string, { label: AgentLabel; expiresAt: number }>();

  return async function resolveAgentLabel(mxid, userId, hostId) {
    const fallback: AgentLabel = { name: FALLBACK };
    if (!MXID_PATTERN.test(mxid)) return fallback;
    const identityKey = mxid.replace(/^@/, "").split(":")[0].toLowerCase();
    if (!IDENTITY_KEY_RE.test(identityKey)) return fallback;

    try {
      const cached = deps.readCached(userId, hostId, identityKey);
      if (cached !== null) return buildAgentLabel(identityKey, cached);

      const key = `${userId}::${hostId}::${identityKey}`;
      const hit = cache.get(key);
      if (hit !== undefined && hit.expiresAt > deps.now()) return hit.label;

      const read = await deps.readFiles(userId, hostId, identityKey);
      if (read === null) return fallback;
      const label = buildAgentLabel(identityKey, read);
      cache.set(key, { label, expiresAt: deps.now() + LABEL_TTL_MS });
      return label;
    } catch (err) {
      systemLogger.warn("resolveAgentLabel failed — using the fallback label", {
        operation: "resolve_agent_label_failed",
        mxid,
        hostId,
        error: err instanceof Error ? err.message : "unknown",
      });
      return fallback;
    }
  };
}

// ---------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------

function readCachedFromOrchestrator(
  userId: string,
  hostId: number,
  identityKey: string,
): AgentCosmetics | null {
  const entry = getOrchestrator(userId)?.getCachedIdentityCosmetics(String(hostId), identityKey);
  if (!entry) return null;
  return { identity: entry.identityCosmetics };
}

async function readCosmetics(conn: OneShotConn | null, identityKey: string): Promise<AgentCosmetics> {
  const { markdown } = await readIdentityFile(conn, identityKey);
  return { identity: markdown ? extractCosmeticsFromFrontmatter(markdown) : null };
}

async function readFilesFromHost(
  userId: string,
  hostId: number,
  identityKey: string,
): Promise<AgentCosmetics | null> {
  if (isLocalHostId(hostId)) return readCosmetics(null, identityKey);
  return withRemoteHost(hostId, userId, REMOTE_READ_TIMEOUT_MS, (conn) =>
    readCosmetics(conn, identityKey),
  );
}

/** Resolve the notification label for `mxid`, living on `hostId` as seen by `userId`. */
export const resolveAgentLabel = createAgentLabelResolver({
  readCached: readCachedFromOrchestrator,
  readFiles: readFilesFromHost,
  now: () => Date.now(),
});
