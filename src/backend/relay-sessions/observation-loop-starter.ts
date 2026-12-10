/**
 * observation-loop-starter.ts — Phase 89-03 Task 4.
 *
 * D-04 boot-time observation-loop bootstrap. Sequence at boot:
 *
 *   1. ensureRegistryRoomsExist — idempotent creation of the two registry
 *      rooms (agents + humans) if not already present. If admin creds are
 *      missing (fresh install before ingest), bail early WITHOUT starting
 *      the loop; the caller (starter.ts) fires this best-effort and next
 *      boot retries. Idempotent room-creation is fine to auto-run because
 *      it only writes DDL-shaped facts about Skynet's OWN administrative
 *      state — it does NOT reach into pre-existing user/agent accounts.
 *
 *   2. Enumerate users with a populated `mxid` from the users table. Fresh
 *      installs may have zero — logged at info, scheduler starts empty (a
 *      no-op until users are added; hot-reload is a future slice).
 *
 *   3. Wire ObservationTickDeps with the concrete implementations from
 *      Plan 01 (relay-room-sessions-store + admin-rooms-ignore-list),
 *      Plan 02 (registry-rooms), and Task 1 (matrix-admin-client
 *      primitives). Kick off the per-user scheduler via createObservationLoop.
 *
 * ## Backfill is fully manual (SSH-based dance if ever needed)
 *
 * Per user 2026-09-10: there is no in-process backfill path. If pre-
 * existing users/agents ever need to be added to the registry rooms, the
 * instance-deployer does it manually via SSH — no HTTP endpoint, no
 * importable utility. The D-11 mint hooks (registry-rooms.ts) cover ALL
 * new accounts from create onward. Between deploy and any manual
 * backfill, pre-existing accounts are NOT in the registry rooms and the
 * classifier's D-09 fallthrough conservatively materializes their
 * two-party DMs.
 *
 * ## Best-effort per D-07
 *
 * Every step is wrapped so a downstream failure logs + continues rather than
 * throwing back to the caller. The starter.ts call site fires this
 * fire-and-forget with a two-layer catch (module-load + runtime), matching
 * the Phase 79/83 reconcile-loop idiom exactly. Server startup MUST NOT
 * abort because the observation-loop bootstrap failed.
 *
 * ## Loop reference (deferred hot-reload)
 *
 * The scheduler returned by createObservationLoop is stored in a module-level
 * variable so a future hot-reload / stop() surface can reach it. v1 does NOT
 * expose stop; the reference exists purely for future use.
 */

import { db } from "../database/db/index.js";
import { databaseLogger } from "../utils/logger.js";
import { assertReasonErr } from "../matrix/matrix-admin-narrow.js";
import {
  ensureRegistryRoomsExist,
  getAgentsRegistryRoomId,
} from "./registry-rooms.js";
import {
  createObservationLoop,
  type ObservationLoopScheduler,
} from "./observation-loop.js";
import {
  materializeRelayRoomSession,
  markRelayRoomSessionInactive,
  reactivateRelayRoomSession,
  refreshRelayRoomLastActivity,
  listActiveRelayRoomSessions,
} from "./relay-room-sessions-store.js";
import { getRegistry } from "../fleet-status/registry-holder.js";
import { FRAME_SCHEMA_VERSION } from "../fleet-status/wire-protocol.js";
import { listAdminRooms } from "./admin-rooms-ignore-list.js";
import { lookupHumansFromUsersTable } from "../relay-room-stream/participants-classifier.js";
import { startRoomAdminClaimLoop } from "./room-admin-claim.js";
import {
  getUserJoinedRooms,
  getRoomLatestEventTs,
  getRoomJoinedMembers,
  getRoomName,
} from "../matrix/matrix-admin-client.js";

/** Discriminated-union result of startObservationLoopOnBoot. */
export type StartObservationLoopResult =
  | { ok: true; usersScheduled: number }
  | { ok: false; reason: string };

/**
 * Module-level reference to the scheduler so a future hot-reload can reach
 * it. v1 has no stop surface — the reference exists purely for future use.
 * Package-private (not exported).
 */
let loopScheduler: ObservationLoopScheduler | null = null;

/**
 * Run the D-04 boot-time observation-loop bootstrap. See module docblock
 * for the full sequence. Best-effort per D-07 at every step; returns a
 * result but never throws.
 */
export async function startObservationLoopOnBoot(): Promise<StartObservationLoopResult> {
  databaseLogger.info("[phase-89] observation-loop bootstrap start", {
    operation: "relay_observation_bootstrap_start",
  });

  // Step 1: ensure the two registry rooms exist. This is a hard prerequisite
  // for the classifier's D-09 authority signal — without registry rooms,
  // agentsInRegistry would always be empty and we'd materialize every
  // two-party room including harness-covered DMs. Rather than run in a
  // degraded state, bail cleanly if creds aren't ingested yet; next boot
  // (or manual re-invoke after creds are ingested) will retry.
  const ensured = await ensureRegistryRoomsExist();
  if (!ensured.ok) {
    assertReasonErr(ensured);
    databaseLogger.warn(
      "[phase-89] observation-loop bootstrap aborted — ensureRegistryRoomsExist failed",
      {
        operation: "relay_observation_bootstrap_ensure_failed",
        reason: ensured.reason,
      },
    );
    return { ok: false, reason: ensured.reason };
  }

  // (No in-process backfill step — see module docblock; if pre-existing
  // accounts ever need adding, the instance-deployer does it manually via
  // SSH.)

  // Step 2: enumerate users with a populated mxid. Phase 88 D-06 guarantees
  // every user has mxid populated at create time, but defensively filter
  // NULL + empty-string (pre-Phase-88 rows may not have been migrated).
  let users: Array<{ userId: string; userMxid: string }> = [];
  try {
    users = db.$client
      .prepare(
        "SELECT id AS userId, mxid AS userMxid FROM users WHERE mxid IS NOT NULL AND mxid != ''",
      )
      .all() as Array<{ userId: string; userMxid: string }>;
  } catch (err) {
    databaseLogger.warn(
      "[phase-89] observation-loop bootstrap — user enumeration failed, starting empty",
      {
        operation: "relay_observation_bootstrap_enumerate_failed",
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    users = [];
  }
  if (users.length === 0) {
    databaseLogger.info(
      "[phase-89] observation-loop bootstrap — zero users with mxid; starting empty scheduler (no-op until users are added)",
      {
        operation: "relay_observation_bootstrap_zero_users",
      },
    );
  }

  // Step 3: wire the ObservationTickDeps with concrete implementations from
  // Plans 01 + 02 + Task 1. All imports at module top so the wiring is a
  // straightforward object literal.
  const loop = createObservationLoop({
    getUserJoinedRooms,
    getRoomLatestEventTs,
    getRoomJoinedMembers,
    getRoomName,
    materializeRelayRoomSession,
    markRelayRoomSessionInactive,
    reactivateRelayRoomSession,
    refreshRelayRoomLastActivity,
    listActiveRelayRoomSessions,
    listAdminRooms,
    listHumanMxids: async () => new Set((await lookupHumansFromUsersTable()).keys()),
    getAgentsRegistryRoomId,
    notifyRelayRoomsChanged: (userId) => {
      getRegistry()?.publishToUser(userId, {
        schemaVersion: FRAME_SCHEMA_VERSION,
        type: "relay-rooms-changed",
      });
    },
  });
  loop.start(users);
  loopScheduler = loop;

  // Keep every room on the chat server claimable by the instance's admin
  // account (room-admin-claim.ts). Same gate as the loop: admin creds exist.
  startRoomAdminClaimLoop();

  databaseLogger.info("[phase-89] observation-loop bootstrap complete", {
    operation: "relay_observation_bootstrap_complete",
    usersScheduled: users.length,
  });

  return { ok: true, usersScheduled: users.length };
}
