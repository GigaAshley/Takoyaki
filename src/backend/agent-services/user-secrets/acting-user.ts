/**
 * agent-services/user-secrets/acting-user.ts — which Skynet user a request
 * acts for.
 *
 * A request arrives from a machine, not a person. The people who can be
 * behind it are the machine's registrants: every user with a host entry tied
 * to the same machine by its SSH key (host-trust/; host rows are per-user, so
 * a shared box has one row per person an admin gave it to). Rules:
 *
 *   - `as_user` given (fleet-service --as <username>): that user, if they
 *     registered this host. Agents on a shared host may act for any of its
 *     registrants, the same trust agent-phone uses for who it may call.
 *   - otherwise, if exactly one user registered the host: that user.
 *   - otherwise: `ambiguous_user`, naming the registrants so the agent can
 *     retry with --as.
 */

import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { getDb } from "../../database/db/index.js";
import { hosts, users } from "../../database/db/schema.js";
import type { ActingUserResolution } from "../engine/engine.js";
import type { ActingUser } from "../engine/types.js";

/**
 * Host rows for the same machine as `origin`: tied to the same SSH key
 * (host-trust/). A machine's requests run as one of its rows
 * (http/production.ts), so every row of the machine counts. An entry
 * Takoyaki hasn't connected through yet belongs to no machine, so nobody
 * counts for it until it has.
 */
export function sameMachineAs(origin: { id: number; keyMachineId: number | null }): SQL {
  return origin.keyMachineId === null ? sql`0` : eq(hosts.keyMachineId, origin.keyMachineId);
}

/** Every user who registered the machine behind host row `hostIdNum`. */
export async function listHostRegistrants(
  hostIdNum: number,
): Promise<ActingUser[]> {
  const db = getDb();
  const origin = (
    await db
      .select({ id: hosts.id, keyMachineId: hosts.keyMachineId })
      .from(hosts)
      .where(eq(hosts.id, hostIdNum))
      .limit(1)
  )[0];
  if (!origin) return [];

  const sameMachine = await db
    .select({ userId: hosts.userId })
    .from(hosts)
    .where(sameMachineAs(origin));
  const userIds = [...new Set(sameMachine.map((h) => h.userId))];
  if (userIds.length === 0) return [];

  const rows = await db
    .select({ id: users.id, username: users.username })
    .from(users)
    .where(inArray(users.id, userIds));
  return rows.sort((a, b) => a.username.localeCompare(b.username));
}

export async function resolveActingUser(
  hostIdNum: number,
  asUser: string | undefined,
): Promise<ActingUserResolution> {
  const registrants = await listHostRegistrants(hostIdNum);

  if (asUser !== undefined) {
    const match = registrants.find((u) => u.username === asUser);
    if (match) return { ok: true, user: match };
    const exists = await getDb()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, asUser))
      .limit(1);
    return exists.length === 0
      ? {
          ok: false,
          code: "unknown_user",
          message: `no user named "${asUser}"`,
        }
      : {
          ok: false,
          code: "not_permitted",
          message: `user "${asUser}" has not registered this host`,
        };
  }

  if (registrants.length === 1) return { ok: true, user: registrants[0] };
  if (registrants.length === 0) {
    return {
      ok: false,
      code: "not_permitted",
      message: "no user has registered this host",
    };
  }
  return {
    ok: false,
    code: "ambiguous_user",
    message: `this host is registered by several users (${registrants
      .map((u) => u.username)
      .join(", ")}); say which one with --as <username>`,
  };
}
