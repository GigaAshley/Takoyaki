/**
 * agent-services/accounts/store.ts — people's levels, their connections and
 * tokens waiting to be cancelled, in the database.
 *
 * Refresh tokens are FieldCrypto ciphertext under the system ENCRYPTION_KEY
 * (like per-person keys), so agents can use a connection at 3am with the
 * person signed out. Each is bound to its (user, service): a value copied to
 * another row won't decrypt. Nothing here hands a token to a route; the
 * routes only see `ConnectionView`.
 */

import { and, eq } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import {
  agentServiceAccountLevels,
  agentServiceConnections,
  agentServicePendingRevokes,
} from "../../database/db/schema.js";
import { FieldCrypto } from "../../utils/field-crypto.js";
import { SystemCrypto } from "../../utils/system-crypto.js";
import { persist } from "../admin/persist.js";

export type ConnectionStatus = "connected" | "needs_reconnect" | "revoked";

/** A connection without its token: what routes and status may see. */
export interface ConnectionView {
  userId: string;
  service: string;
  provider: string;
  appId: string;
  status: ConnectionStatus;
  region: string;
  accountsServer: string;
  apiDomain: string | null;
  address: string | null;
  accountId: string | null;
  scopes: string[];
  connectedAt: string;
  lastUsedAt: string | null;
  statusAt: string;
}

export interface NewConnection {
  userId: string;
  service: string;
  provider: string;
  appId: string;
  refreshToken: string;
  region: string;
  accountsServer: string;
  apiDomain: string | null;
  address: string | null;
  accountId: string | null;
  scopes: string[];
}

const tokenRecordId = (userId: string, service: string) => `agent-service-connection:${userId}:${service}`;
const REVOKE_RECORD_ID = "agent-service-pending-revoke";
const TOKEN_FIELD = "token";

const systemKey = () => SystemCrypto.getInstance().getEncryptionKey();
const iso = (ms: number) => new Date(ms).toISOString();

const connKey = (userId: string, service: string) =>
  and(eq(agentServiceConnections.userId, userId), eq(agentServiceConnections.service, service));
const levelKey = (userId: string, service: string) =>
  and(eq(agentServiceAccountLevels.userId, userId), eq(agentServiceAccountLevels.service, service));

function view(row: typeof agentServiceConnections.$inferSelect): ConnectionView {
  let scopes: string[] = [];
  try {
    const parsed = JSON.parse(row.scopes) as unknown;
    if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string");
  } catch {
    // An unreadable list grants nothing.
  }
  return {
    userId: row.userId,
    service: row.service,
    provider: row.provider,
    appId: row.appId,
    status: row.status as ConnectionStatus,
    region: row.region,
    accountsServer: row.accountsServer,
    apiDomain: row.apiDomain,
    address: row.address,
    accountId: row.accountId,
    scopes,
    connectedAt: row.connectedAt,
    lastUsedAt: row.lastUsedAt,
    statusAt: row.statusAt,
  };
}

// ── levels ──────────────────────────────────────────────────────────────

/** The person's level for the service, or null (not allowed). */
export async function getLevel(userId: string, service: string): Promise<string | null> {
  const rows = await getDb()
    .select({ level: agentServiceAccountLevels.level })
    .from(agentServiceAccountLevels)
    .where(levelKey(userId, service))
    .limit(1);
  return rows[0]?.level ?? null;
}

/** Every level set for the service, by user id. */
export async function listLevels(service: string): Promise<Map<string, { level: string; updatedAt: string }>> {
  const rows = await getDb()
    .select()
    .from(agentServiceAccountLevels)
    .where(eq(agentServiceAccountLevels.service, service));
  return new Map(rows.map((r) => [r.userId, { level: r.level, updatedAt: r.updatedAt }]));
}

/** Every service the person has a level for. */
export async function listLevelsForUser(userId: string): Promise<Array<{ service: string; level: string }>> {
  return getDb()
    .select({ service: agentServiceAccountLevels.service, level: agentServiceAccountLevels.level })
    .from(agentServiceAccountLevels)
    .where(eq(agentServiceAccountLevels.userId, userId));
}

/** Null clears it (not allowed). */
export async function setLevelRow(userId: string, service: string, level: string | null, by: string | null, now: number): Promise<void> {
  if (level === null) {
    await getDb().delete(agentServiceAccountLevels).where(levelKey(userId, service));
  } else {
    const updatedAt = iso(now);
    await getDb()
      .insert(agentServiceAccountLevels)
      .values({ userId, service, level, updatedAt, updatedBy: by })
      .onConflictDoUpdate({
        target: [agentServiceAccountLevels.userId, agentServiceAccountLevels.service],
        set: { level, updatedAt, updatedBy: by },
      });
  }
  await persist("agent_service_account_level");
}

export async function clearLevelsForUser(userId: string): Promise<void> {
  await getDb().delete(agentServiceAccountLevels).where(eq(agentServiceAccountLevels.userId, userId));
}

// ── connections ─────────────────────────────────────────────────────────

export async function getConnection(userId: string, service: string): Promise<ConnectionView | null> {
  const rows = await getDb().select().from(agentServiceConnections).where(connKey(userId, service)).limit(1);
  return rows[0] ? view(rows[0]) : null;
}

export async function listConnections(filter: { service?: string; userId?: string; provider?: string } = {}): Promise<ConnectionView[]> {
  const conds = [
    filter.service !== undefined ? eq(agentServiceConnections.service, filter.service) : undefined,
    filter.userId !== undefined ? eq(agentServiceConnections.userId, filter.userId) : undefined,
    filter.provider !== undefined ? eq(agentServiceConnections.provider, filter.provider) : undefined,
  ].filter((c) => c !== undefined);
  const q = getDb().select().from(agentServiceConnections);
  const rows = conds.length > 0 ? await q.where(and(...conds)) : await q;
  return rows.map(view);
}

/** The connection's refresh token, or null when it holds none (cancelled). */
export async function getRefreshToken(userId: string, service: string): Promise<string | null> {
  const rows = await getDb()
    .select({ token: agentServiceConnections.token })
    .from(agentServiceConnections)
    .where(connKey(userId, service))
    .limit(1);
  const stored = rows[0]?.token;
  if (!stored) return null;
  const recordId = tokenRecordId(userId, service);
  const embedded = (JSON.parse(stored) as { recordId?: string }).recordId;
  if (embedded !== recordId) throw new Error(`stored connection for ${service} does not belong to this user`);
  return FieldCrypto.decryptField(stored, await systemKey(), recordId, TOKEN_FIELD);
}

/** Store a fresh connection, replacing any earlier one for the same service. */
export async function saveConnection(c: NewConnection, now: number): Promise<void> {
  const token = FieldCrypto.encryptField(c.refreshToken, await systemKey(), tokenRecordId(c.userId, c.service), TOKEN_FIELD);
  const at = iso(now);
  const values = {
    userId: c.userId,
    service: c.service,
    provider: c.provider,
    appId: c.appId,
    status: "connected" as const,
    token,
    region: c.region,
    accountsServer: c.accountsServer,
    apiDomain: c.apiDomain,
    address: c.address,
    accountId: c.accountId,
    scopes: JSON.stringify(c.scopes),
    connectedAt: at,
    lastUsedAt: null,
    statusAt: at,
  };
  const { userId: _u, service: _s, ...set } = values;
  await getDb()
    .insert(agentServiceConnections)
    .values(values)
    .onConflictDoUpdate({ target: [agentServiceConnections.userId, agentServiceConnections.service], set });
  await persist("agent_service_connection_saved");
}

/** Drop the token and mark why. The row stays so the person and agent can be told. */
export async function markConnection(userId: string, service: string, status: Exclude<ConnectionStatus, "connected">, now: number): Promise<void> {
  await getDb()
    .update(agentServiceConnections)
    .set({ status, token: null, statusAt: iso(now) })
    .where(connKey(userId, service));
  await persist("agent_service_connection_marked");
}

export async function deleteConnection(userId: string, service: string): Promise<void> {
  await getDb().delete(agentServiceConnections).where(connKey(userId, service));
  await persist("agent_service_connection_deleted");
}

/** Last used, kept loosely (a debounced save). */
export async function touchConnection(userId: string, service: string, now: number): Promise<void> {
  await getDb()
    .update(agentServiceConnections)
    .set({ lastUsedAt: iso(now) })
    .where(connKey(userId, service));
  await persist("agent_service_connection_used", false);
}

// ── tokens waiting to be cancelled ──────────────────────────────────────

export interface PendingRevoke {
  id: number;
  provider: string;
  accountsServer: string;
  reason: string;
  createdAt: string;
  attempts: number;
  lastError: string | null;
  userId: string | null;
  accountId: string | null;
}

/** Queue a token for cancelling; saved before returning. The queue id. */
export async function addPendingRevoke(
  p: { provider: string; accountsServer: string; token: string; reason: string; userId?: string | null; accountId?: string | null },
  now: number,
): Promise<number> {
  const token = FieldCrypto.encryptField(p.token, await systemKey(), REVOKE_RECORD_ID, TOKEN_FIELD);
  const rows = await getDb()
    .insert(agentServicePendingRevokes)
    .values({ provider: p.provider, accountsServer: p.accountsServer, token, reason: p.reason, createdAt: iso(now), userId: p.userId ?? null, accountId: p.accountId ?? null })
    .returning({ id: agentServicePendingRevokes.id });
  await persist("agent_service_pending_revoke_added");
  return rows[0].id;
}

export async function listPendingRevokeIds(): Promise<number[]> {
  return (await getDb().select({ id: agentServicePendingRevokes.id }).from(agentServicePendingRevokes)).map((r) => r.id);
}

/**
 * One queued token, decrypted; null when it's gone. One that won't decrypt
 * is marked and skipped, so it can't stop the rest of the queue.
 */
export async function getPendingRevoke(id: number): Promise<(PendingRevoke & { token: string }) | null> {
  const rows = await getDb().select().from(agentServicePendingRevokes).where(eq(agentServicePendingRevokes.id, id)).limit(1);
  const r = rows[0];
  if (!r) return null;
  let token: string;
  try {
    token = FieldCrypto.decryptField(r.token, await systemKey(), REVOKE_RECORD_ID, TOKEN_FIELD);
  } catch {
    await failPendingRevoke(id, r.attempts + 1, "stored token unreadable");
    return null;
  }
  return {
    id: r.id,
    provider: r.provider,
    accountsServer: r.accountsServer,
    reason: r.reason,
    createdAt: r.createdAt,
    attempts: r.attempts,
    lastError: r.lastError,
    userId: r.userId ?? null,
    accountId: r.accountId ?? null,
    token,
  };
}

export async function countPendingRevokes(provider: string): Promise<number> {
  const rows = await getDb()
    .select({ id: agentServicePendingRevokes.id })
    .from(agentServicePendingRevokes)
    .where(eq(agentServicePendingRevokes.provider, provider));
  return rows.length;
}

export async function finishPendingRevoke(id: number): Promise<void> {
  await getDb().delete(agentServicePendingRevokes).where(eq(agentServicePendingRevokes.id, id));
  await persist("agent_service_pending_revoke_done");
}

export async function failPendingRevoke(id: number, attempts: number, error: string): Promise<void> {
  await getDb()
    .update(agentServicePendingRevokes)
    .set({ attempts, lastError: error.slice(0, 300) })
    .where(eq(agentServicePendingRevokes.id, id));
  await persist("agent_service_pending_revoke_failed", false);
}
