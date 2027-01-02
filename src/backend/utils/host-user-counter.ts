/**
 * host-user-counter.ts — Phase 129 Plan 01 Task 3
 *
 * Shared DB helpers for the per-user visibility gate:
 *   - isHostMultiUser(hostId): true iff MORE THAN ONE distinct Skynet user
 *     has access to the host. Used at both create endpoints (POST /roles and
 *     POST /identities/birth) to gate the auto-tag branch — the feature is
 *     designed to stay silent on single-user hosts (shape file § "Auto-tag
 *     conditional": "On single-user hosts, nothing is written and the field
 *     stays absent.").
 *   - getUsernameForUserId(userId): the DB row's username string (case-
 *     preserved) for a JWT-subject userId. Needed on the write side because
 *     JWT gives userId only (auth-manager.ts L949-951 sets req.userId, not
 *     req.user.username) — RESEARCH § Common Pitfall 6.
 *
 * Multi-user detection:
 *   Access = owner (hosts.userId) UNION every other user whose own host entry
 *   points at the same connection (ip, port, ssh-username). Host sharing
 *   (host_access) is switched off and grants nothing, so it is not counted.
 *
 * Structured logging discipline (box-maintainer role file directive):
 *   isHostMultiUser is a gate-seam decision — every check writes a diagnostic
 *   `debug` entry at entry (hostId) and exit (hostId + distinctUsers count +
 *   isMultiUser boolean) so failed auto-tags in prod are traceable in logs.
 */

import { db } from "../database/db/index.js";
import { hosts, users } from "../database/db/schema.js";
import { eq, and, ne, sql } from "drizzle-orm";
import { systemLogger } from "./logger.js";

/**
 * Returns true iff MORE THAN ONE distinct Skynet user has access to the given
 * hostId. See file-header docblock for the full access-shape contract.
 */
export async function isHostMultiUser(hostId: number): Promise<boolean> {
  systemLogger.debug("host-user-counter check", {
    operation: "host_user_counter_check",
    hostId,
  });

  // Query 1: owner lookup. If unknown host, return false to avoid auto-tag
  // on a phantom hostId (Test 1 of Task 3 acceptance). Also grabs the SSH
  // connection tuple (ip, port, username) — needed for Query 2's collision
  // check.
  const ownerRows = await db
    .select({
      userId: hosts.userId,
      ip: hosts.ip,
      port: hosts.port,
      username: hosts.username,
    })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .limit(1);

  if (ownerRows.length === 0) {
    systemLogger.debug("host-user-counter result", {
      operation: "host_user_counter_result",
      hostId,
      distinctUsers: 0,
      isMultiUser: false,
      reason: "unknown_host",
    });
    return false;
  }

  const distinctUsers = new Set<string>();
  distinctUsers.add(ownerRows[0].userId);

  // Query 2: SSH-connection collision. Two users with ssh_data rows pointing
  // at the same (ip, port, username) tuple resolve to the same OS user on the
  // same physical box, i.e. the same `~/fleet/` filesystem — the visibility
  // gate's unit of concern. The address is compared as the machine's people
  // list compares it (machine-people.ts), so the two always agree.
  const { ip, port, username } = ownerRows[0];
  const sameConnRows = await db
    .select({ userId: hosts.userId })
    .from(hosts)
    .where(
      and(
        sql`LOWER(TRIM(${hosts.ip})) = ${ip.trim().toLowerCase()}`,
        eq(hosts.port, port),
        eq(hosts.username, username),
        ne(hosts.id, hostId),
      ),
    );
  for (const row of sameConnRows) {
    distinctUsers.add(row.userId);
  }

  const isMultiUser = distinctUsers.size > 1;
  systemLogger.debug("host-user-counter result", {
    operation: "host_user_counter_result",
    hostId,
    distinctUsers: distinctUsers.size,
    isMultiUser,
  });
  return isMultiUser;
}

/**
 * Returns the case-preserved username string for a given JWT userId, or
 * null when the row is absent (defensive path — a JWT-authenticated userId
 * that lacks a users row is a shape-violation, but this MUST NOT throw).
 * Case-preserved per Pitfall 7 lock.
 */
export async function getUsernameForUserId(
  userId: string,
): Promise<string | null> {
  const rows = await db
    .select({ username: users.username })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.username ?? null;
}
