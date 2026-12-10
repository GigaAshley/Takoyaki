/**
 * room-admin-claim.ts — keep every room on the chat server claimable by the
 * instance's own admin account, so no room is ever stranded with nobody in
 * control.
 *
 * Control of a Matrix room belongs to the accounts on its power-levels list.
 * When the last of them leaves, or is shut down (archiving an agent
 * deactivates its account), nobody can rename the room or manage it again —
 * not even the homeserver's admin API, which can only act through a member
 * who already has control. So while someone in a room still has control,
 * the instance's admin account is added to that list at the same level,
 * WITHOUT joining the room: it is never a member, never shown, and never
 * counted. When a power nobody present holds is needed later (rename, see
 * relay-room-actions.ts), a member invites the admin in, it acts, and it
 * leaves.
 *
 * Claiming:
 *   - A pass over every room the homeserver knows runs on boot and then once
 *     a minute. Each room is claimed once and remembered; rooms nobody can
 *     claim (stranded) are logged and looked at again a day later, in case
 *     they were rescued by hand.
 *   - The change is made AS a member who already has control (a short-lived
 *     token minted for them), never around them.
 *   - While claiming, the level needed to invite is brought down to the
 *     room's default, since inviting the admin back in is how it re-enters.
 *   - The registry rooms (admin_rooms) are the admin's own and are skipped.
 *
 * Every room this instance's own server can act in is covered, however it
 * was made: the app's New room, agents' rooms and DMs, other chat apps.
 */

import { db } from "../database/db/index.js";
import { DatabaseSaveTrigger } from "../utils/database-save-trigger.js";
import { databaseLogger } from "../utils/logger.js";
import { listRooms } from "../matrix/matrix-admin-client.js";
import {
  getInstanceAdminMxid,
  getRoomStateAdmin,
  putPowerLevelsAs,
  type RoomStateEvent,
} from "../matrix/matrix-room-actions-client.js";
import { joinedMembersInJoinOrder } from "./relay-room-faces.js";
import { listAdminRooms } from "./admin-rooms-ignore-list.js";

/** How often the claim pass runs. */
export const CLAIM_PASS_INTERVAL_MS = 60_000;
/** How long a stranded room is left before it is looked at again. */
export const STRANDED_RECHECK_MS = 24 * 60 * 60 * 1000;
/** Rooms claimed at once within a pass. */
const CLAIM_CONCURRENCY = 4;
/** Rooms fetched per page of the homeserver's room list. */
const ROOM_LIST_PAGE = 500;

// ---------------------------------------------------------------------------
// Power-level reading (shared with rename)
// ---------------------------------------------------------------------------

function num(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function asMap(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** The parts of a room's power levels the claim and rename decisions use. */
export interface RoomLevels {
  content: Record<string, unknown>;
  usersMap: Record<string, unknown>;
  eventsMap: Record<string, unknown>;
  usersDefault: number;
  /** Level needed to change the power levels themselves. */
  editLevel: number;
  /** Level needed to change the room's name. */
  nameLevel: number;
  /** Level needed to invite someone. */
  inviteLevel: number;
  level: (mxid: string) => number;
}

export function readRoomLevels(events: readonly RoomStateEvent[]): RoomLevels | null {
  const plEvent = events.find(
    (e) => e.type === "m.room.power_levels" && (e.state_key ?? "") === "",
  );
  if (!plEvent || !plEvent.content) return null;
  const content = plEvent.content;
  const usersMap = asMap(content.users);
  const eventsMap = asMap(content.events);
  const stateDefault = num(content.state_default, 50);
  const usersDefault = num(content.users_default, 0);
  return {
    content,
    usersMap,
    eventsMap,
    usersDefault,
    editLevel: num(eventsMap["m.room.power_levels"], stateDefault),
    nameLevel: num(eventsMap["m.room.name"], stateDefault),
    inviteLevel: num(content.invite, 0),
    level: (m) => num(usersMap[m], usersDefault),
  };
}

/** Whether `mxid` lives on the same homeserver as the admin account. */
export function sameServer(mxid: string, adminMxid: string): boolean {
  const domain = adminMxid.slice(adminMxid.indexOf(":") + 1);
  return mxid.slice(mxid.indexOf(":") + 1) === domain;
}

// ---------------------------------------------------------------------------
// Pure decision
// ---------------------------------------------------------------------------

export type ClaimPlan =
  | { kind: "already" }
  | { kind: "empty" }
  | { kind: "stranded"; reason: "no_power_levels" | "nobody_controls_room" }
  | {
      kind: "claim";
      /** Members who could make the change, strongest first. */
      granterCandidates: string[];
      content: Record<string, unknown>;
    };

/**
 * Decide what claiming a room for the admin takes. The admin is raised to
 * the level of the strongest member present who can edit the room's power
 * levels (a member can't hand out more than it holds), and inviting is
 * opened to everyone in the room when that member is allowed to change it.
 */
export function planClaim(events: readonly RoomStateEvent[], adminMxid: string): ClaimPlan {
  const joined = joinedMembersInJoinOrder(events).filter((m) => m !== adminMxid);
  if (joined.length === 0) return { kind: "empty" };
  const pl = readRoomLevels(events);
  if (pl === null) return { kind: "stranded", reason: "no_power_levels" };

  const adminLevel = pl.level(adminMxid);
  const inviteOpen = pl.inviteLevel <= pl.usersDefault;
  if (adminLevel >= pl.editLevel && adminLevel >= pl.nameLevel && inviteOpen) {
    return { kind: "already" };
  }

  const controllers = joined
    .filter((m) => sameServer(m, adminMxid) && pl.level(m) >= pl.editLevel)
    .sort((a, b) => pl.level(b) - pl.level(a));
  if (controllers.length === 0) return { kind: "stranded", reason: "nobody_controls_room" };

  const top = pl.level(controllers[0]);
  const granterCandidates = controllers.filter((m) => pl.level(m) === top);
  const content: Record<string, unknown> = {
    ...pl.content,
    users: { ...pl.usersMap, [adminMxid]: Math.max(adminLevel, top) },
  };
  if (!inviteOpen && top >= pl.inviteLevel) content.invite = pl.usersDefault;
  return { kind: "claim", granterCandidates, content };
}

// ---------------------------------------------------------------------------
// Claiming one room
// ---------------------------------------------------------------------------

export type ClaimOutcome = "claimed" | "already" | "empty" | "stranded" | "failed";

export interface ClaimDeps {
  getAdminMxid: typeof getInstanceAdminMxid;
  getRoomStateAdmin: typeof getRoomStateAdmin;
  putPowerLevelsAs: typeof putPowerLevelsAs;
}

const defaultClaimDeps: ClaimDeps = {
  getAdminMxid: getInstanceAdminMxid,
  getRoomStateAdmin,
  putPowerLevelsAs,
};

/**
 * Claim one room for the admin account. "failed" means try again later
 * (outage, timeout); "stranded" means nobody present can make the change.
 * Never throws.
 */
export async function claimRoom(
  roomId: string,
  deps: ClaimDeps = defaultClaimDeps,
): Promise<ClaimOutcome> {
  try {
    const adminMxid = await deps.getAdminMxid();
    if (adminMxid === null) return "failed";
    const state = await deps.getRoomStateAdmin(roomId);
    if (state.ok === false) {
      databaseLogger.debug("room admin claim: state read failed", {
        operation: "room_admin_claim_state_failed",
        roomId,
        status: state.status,
        error: state.error,
      });
      return "failed";
    }
    const plan = planClaim(state.events, adminMxid);
    if (plan.kind === "already" || plan.kind === "empty") return plan.kind;
    if (plan.kind === "stranded") {
      databaseLogger.info("room admin claim: room is stranded, nobody can claim it", {
        operation: "room_admin_claim_stranded",
        roomId,
        reason: plan.reason,
      });
      return "stranded";
    }

    let transient = false;
    for (const granter of plan.granterCandidates) {
      const r = await deps.putPowerLevelsAs(granter, roomId, plan.content);
      if (r.ok === true) {
        databaseLogger.info("room admin claim: room claimed", {
          operation: "room_admin_claimed",
          roomId,
          granterMxid: granter,
        });
        return "claimed";
      }
      // A refusal (deactivated account, no longer allowed) moves on to the
      // next member; an outage means the room's state is still unknown.
      if (r.status >= 500) transient = true;
      databaseLogger.debug("room admin claim: member couldn't make the change", {
        operation: "room_admin_claim_granter_failed",
        roomId,
        granterMxid: granter,
        status: r.status,
        error: r.error,
      });
    }
    if (transient) return "failed";
    databaseLogger.info("room admin claim: room is stranded, nobody can claim it", {
      operation: "room_admin_claim_stranded",
      roomId,
      reason: "no_member_could_claim",
    });
    return "stranded";
  } catch (err) {
    databaseLogger.warn("room admin claim threw", {
      operation: "room_admin_claim_threw",
      roomId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return "failed";
  }
}

// ---------------------------------------------------------------------------
// What's been handled
// ---------------------------------------------------------------------------

export interface ClaimRecord {
  outcome: Exclude<ClaimOutcome, "failed">;
  checkedAt: number;
}

export function loadClaimRecords(): Map<string, ClaimRecord> {
  const rows = db.$client
    .prepare("SELECT room_id AS roomId, outcome, checked_at AS checkedAt FROM room_admin_claims")
    .all() as { roomId: string; outcome: ClaimRecord["outcome"]; checkedAt: string }[];
  return new Map(rows.map((r) => [r.roomId, { outcome: r.outcome, checkedAt: Date.parse(r.checkedAt) }]));
}

export function recordClaim(roomId: string, outcome: ClaimRecord["outcome"]): void {
  db.$client
    .prepare(
      `INSERT INTO room_admin_claims (room_id, outcome, checked_at) VALUES (?, ?, ?)
       ON CONFLICT(room_id) DO UPDATE SET outcome = excluded.outcome, checked_at = excluded.checked_at`,
    )
    .run(roomId, outcome, new Date().toISOString());
  void DatabaseSaveTrigger.triggerSave("room-admin-claim");
}

/** Whether a room needs looking at in this pass. */
export function needsClaim(record: ClaimRecord | undefined, now: number): boolean {
  if (record === undefined) return true;
  if (record.outcome === "stranded") return now - record.checkedAt >= STRANDED_RECHECK_MS;
  return false;
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

export interface ClaimPassDeps {
  listRooms: typeof listRooms;
  listAdminRooms: typeof listAdminRooms;
  loadClaimRecords: typeof loadClaimRecords;
  recordClaim: typeof recordClaim;
  claimRoom: (roomId: string) => Promise<ClaimOutcome>;
  now: () => number;
}

const defaultPassDeps: ClaimPassDeps = {
  listRooms,
  listAdminRooms,
  loadClaimRecords,
  recordClaim,
  claimRoom: (roomId) => claimRoom(roomId),
  now: () => Date.now(),
};

export type ClaimPassTally = Record<ClaimOutcome, number>;

/** One pass over every room the homeserver knows. Never throws. */
export async function runClaimPass(
  deps: ClaimPassDeps = defaultPassDeps,
): Promise<ClaimPassTally | null> {
  const tally: ClaimPassTally = { claimed: 0, already: 0, empty: 0, stranded: 0, failed: 0 };
  try {
    const records = deps.loadClaimRecords();
    const skip = new Set(await deps.listAdminRooms());
    const now = deps.now();
    const todo: { roomId: string; joined: number | null }[] = [];
    let from: number | undefined = 0;
    while (from !== undefined) {
      const page = await deps.listRooms(ROOM_LIST_PAGE, from);
      if (page.ok === false) {
        databaseLogger.debug("room admin claim pass: room list failed", {
          operation: "room_admin_claim_list_failed",
          status: page.status,
          error: page.error,
        });
        return null;
      }
      for (const raw of page.rooms) {
        const room = asMap(raw);
        const roomId = room.room_id;
        if (typeof roomId !== "string" || skip.has(roomId)) continue;
        if (!needsClaim(records.get(roomId), now)) continue;
        todo.push({ roomId, joined: typeof room.joined_members === "number" ? room.joined_members : null });
      }
      from = page.nextBatch;
    }

    let next = 0;
    const worker = async () => {
      while (next < todo.length) {
        const { roomId, joined } = todo[next++];
        const outcome = joined === 0 ? "empty" : await deps.claimRoom(roomId);
        tally[outcome]++;
        if (outcome !== "failed") deps.recordClaim(roomId, outcome);
      }
    };
    await Promise.all(Array.from({ length: CLAIM_CONCURRENCY }, worker));

    if (todo.length > 0) {
      databaseLogger.info("room admin claim pass done", {
        operation: "room_admin_claim_pass",
        ...tally,
      });
    }
    return tally;
  } catch (err) {
    databaseLogger.warn("room admin claim pass threw", {
      operation: "room_admin_claim_pass_threw",
      error: err instanceof Error ? err.message : "unknown",
    });
    return null;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let inFlight = false;

/** Start the claim pass: once now, then every minute. Idempotent. */
export function startRoomAdminClaimLoop(): void {
  if (timer !== null) return;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runClaimPass();
    } finally {
      inFlight = false;
    }
  };
  void tick();
  timer = setInterval(() => void tick(), CLAIM_PASS_INTERVAL_MS);
  timer.unref?.();
}
