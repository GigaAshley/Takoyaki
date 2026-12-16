/**
 * relay-isolation/backfill.ts — the one-time placement of agents that
 * existed before relay isolation, from where their machines report them.
 *
 * The fill runs for seven days from the cutoff — the first time this code
 * ran on the instance, stored once — so machines that are off at upgrade
 * time (power schedules, weekends) still check in; after that, anything still
 * unplaced waits for an admin. On a new instance the cutoff comes before any
 * agent exists, so there is never anything to fill.
 *
 * Only relay accounts created before the cutoff can be placed this way; anything newer was created by
 * Takoyaki at birth and recorded then, or wasn't created by Takoyaki at all
 * and stays unplaced (it reaches nobody). The first machine to report an
 * account keeps it. A name reported by two machines before it was placed is
 * left unplaced; one reported later by a machine other than its own stays
 * where it is. Both are flagged for admins.
 */
import type { SessionState } from "../fleet-status/wire-protocol.js";
import { getUserAccountStatus } from "../matrix/matrix-admin-client.js";
import { databaseLogger } from "../utils/logger.js";
import {
  getSetting,
  listAgentConflicts,
  listAgentRecords,
  noteAgentConflict,
  recordBackfilledAgent,
  setSetting,
} from "./store.js";

export const SETTING_BACKFILL_CUTOFF = "relay_isolation_backfill_cutoff";
/** How long after the cutoff existing agents can still be placed from their machines. */
export const BACKFILL_WINDOW_S = 7 * 24 * 60 * 60;

export interface BackfillDeps {
  sessions(): readonly Pick<SessionState, "hostId" | "tmuxSession">[];
  machineIdForHostRow(hostId: number): Promise<string | null>;
  serverName(): Promise<string | null>;
  /** People's relay accounts and the admin account: never placed as agents. */
  notAgentAccounts(): Promise<ReadonlySet<string>>;
  accountCreatedAt(mxid: string): Promise<{ ok: true; createdAt: number | null } | { ok: false }>;
  now(): number;
}

/** Accounts already judged too new or missing — not asked about again. */
const notPlaceable = new Set<string>();

export function __resetBackfillForTests(): void {
  notPlaceable.clear();
}

export async function backfillCutoff(now: number): Promise<number> {
  const raw = await getSetting(SETTING_BACKFILL_CUTOFF);
  const parsed = raw === null ? NaN : Number(raw);
  if (Number.isFinite(parsed)) return parsed;
  const cutoff = Math.floor(now / 1000);
  await setSetting(SETTING_BACKFILL_CUTOFF, String(cutoff));
  databaseLogger.info("relay isolation: backfill cutoff set", { operation: "relay_isolation_backfill_cutoff", cutoff });
  return cutoff;
}

/** Returns true when any agent was placed (so the reach list changed). */
export async function runBackfill(deps: BackfillDeps): Promise<boolean> {
  const serverName = await deps.serverName();
  if (!serverName) return false;
  const cutoff = await backfillCutoff(deps.now());
  if (deps.now() / 1000 > cutoff + BACKFILL_WINDOW_S) return false;

  const seen = new Map<string, { name: string; machines: Set<string> }>();
  const machineCache = new Map<string, string | null>();
  for (const s of deps.sessions()) {
    if (!s.tmuxSession) continue;
    let machineId = machineCache.get(s.hostId);
    if (machineId === undefined) {
      const hostNum = Number(s.hostId);
      machineId = Number.isInteger(hostNum) ? await deps.machineIdForHostRow(hostNum) : null;
      machineCache.set(s.hostId, machineId);
    }
    if (!machineId) continue;
    const mxid = `@${s.tmuxSession}:${serverName}`;
    const entry = seen.get(mxid) ?? { name: s.tmuxSession, machines: new Set<string>() };
    entry.machines.add(machineId);
    seen.set(mxid, entry);
  }
  if (seen.size === 0) return false;

  const notAgents = await deps.notAgentAccounts();
  const recorded = new Map((await listAgentRecords()).map((r) => [r.mxid, r.machineId]));
  const conflicted = new Set((await listAgentConflicts()).map((c) => c.mxid));
  let placed = false;

  for (const [mxid, { name, machines }] of seen) {
    if (notAgents.has(mxid)) {
      databaseLogger.warn("relay isolation: a machine reports an agent named after a person's or the admin's account; ignored", {
        operation: "relay_isolation_backfill_person_account",
        mxid,
        machineIds: [...machines],
      });
      continue;
    }
    const own = recorded.get(mxid);
    if (own !== undefined) {
      if ([...machines].some((m) => m !== own)) await noteAgentConflict(mxid, [own, ...machines]);
      continue;
    }
    if (machines.size > 1 || conflicted.has(mxid)) {
      await noteAgentConflict(mxid, [...machines]);
      continue;
    }
    if (notPlaceable.has(mxid)) continue;

    const status = await deps.accountCreatedAt(mxid);
    if (!status.ok) continue; // relay unreachable: try again next pass
    if (status.createdAt === null || status.createdAt >= cutoff) {
      notPlaceable.add(mxid);
      continue;
    }
    const [machineId] = machines;
    if (await recordBackfilledAgent({ mxid, machineId, identityName: name })) placed = true;
  }
  return placed;
}

export const productionBackfillAccountCreatedAt: BackfillDeps["accountCreatedAt"] = async (mxid) => {
  const status = await getUserAccountStatus(mxid);
  if (status.ok === false) return { ok: false };
  if (!status.exists || status.deactivated) return { ok: true, createdAt: null };
  return { ok: true, createdAt: status.creationTs ?? null };
};
