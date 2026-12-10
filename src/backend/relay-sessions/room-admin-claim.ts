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
  /** A member's level. Room creators in room version 12+ are unlimited. */
  level: (mxid: string) => number;
}

/** Room version 12+ gives its creators unlimited power, outside the users list. */
function unlimitedCreators(events: readonly RoomStateEvent[]): Set<string> {
  const create = events.find((e) => e.type === "m.room.create" && (e.state_key ?? "") === "");
  const version = Number.parseInt(String(create?.content?.room_version ?? "1"), 10);
  if (!create || !Number.isFinite(version) || version < 12) return new Set();
  const extra = create.content?.additional_creators;
  return new Set([
    ...(typeof create.sender === "string" ? [create.sender] : []),
    ...(Array.isArray(extra) ? extra.filter((m): m is string => typeof m === "string") : []),
  ]);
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
  const creators = unlimitedCreators(events);
  return {
    content,
    usersMap,
    eventsMap,
    usersDefault,
    editLevel: num(eventsMap["m.room.power_levels"], stateDefault),
    nameLevel: num(eventsMap["m.room.name"], stateDefault),
    inviteLevel: num(content.invite, 0),
    level: (m) => (creators.has(m) ? Number.POSITIVE_INFINITY : num(usersMap[m], usersDefault)),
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

export interface ClaimStep {
  /** The member who makes the change. */
  granter: string;
  /** The room's new power levels, as that member can set them. */
  content: Record<string, unknown>;
}

export type ClaimPlan =
  | { kind: "already" }
  | { kind: "empty" }
  | { kind: "stranded"; reason: "no_power_levels" | "nobody_controls_room" }
  /** One way to make the change per member who could, strongest first. */
  | { kind: "claim"; steps: ClaimStep[] };

/**
 * Decide what claiming a room for the admin takes. Each member present who
 * can edit the room's power levels is a possible granter, strongest first;
 * through each, the admin is raised to that member's level (a member can't
 * hand out more than it holds — and an unlimited creator hands out 100),
 * and inviting is opened to everyone in the room when that member may
 * change it. A change that would leave the levels as they are is no change:
 * the room counts as already handled.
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

  const steps: ClaimStep[] = [];
  for (const granter of controllers) {
    const granterLevel = Math.min(pl.level(granter), 100);
    const newAdminLevel = Math.max(adminLevel, granterLevel);
    const openInvite = !inviteOpen && pl.level(granter) >= pl.inviteLevel;
    if (newAdminLevel === adminLevel && !openInvite) continue;
    const content: Record<string, unknown> = {
      ...pl.content,
      users: { ...pl.usersMap, [adminMxid]: newAdminLevel },
    };
    if (openInvite) content.invite = pl.usersDefault;
    steps.push({ granter, content });
  }
  if (steps.length === 0) return { kind: "already" };
  return { kind: "claim", steps };
}

// ---------------------------------------------------------------------------
// One change to a room's levels at a time
// ---------------------------------------------------------------------------

const roomLocks = new Map<string, Promise<unknown>>();

/**
 * Run `fn` with the room to itself: claims and rename grants each read the
 * room's whole permission list and write it back, so two at once on the same
 * room would undo each other.
 */
export function withRoomLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const prior = roomLocks.get(roomId) ?? Promise.resolve();
  const run = prior.then(fn, fn);
  const tail = run.catch(() => undefined);
  roomLocks.set(roomId, tail);
  void tail.then(() => {
    if (roomLocks.get(roomId) === tail) roomLocks.delete(roomId);
  });
  return run;
}

// ---------------------------------------------------------------------------
// Members the homeserver is holding back
// ---------------------------------------------------------------------------

/** Default wait after a 429 without a retry-after. */
const THROTTLE_DEFAULT_MS = 60_000;

/**
 * Members the homeserver has told to slow down (each member's changes count
 * against their own send limit), and until when. A room whose only possible
 * granters are held back is left for a later pass, not called stranded.
 */
export class GranterThrottle {
  private until = new Map<string, number>();
  constructor(private now: () => number = () => Date.now()) {}
  isHeld(mxid: string): boolean {
    const t = this.until.get(mxid);
    return t !== undefined && t > this.now();
  }
  hold(mxid: string, ms: number | undefined): void {
    this.until.set(mxid, this.now() + (ms ?? THROTTLE_DEFAULT_MS));
  }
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

/** One process-wide view of who's being held back, shared by every pass. */
const sharedThrottle = new GranterThrottle();

/**
 * Claim one room for the admin account, with the room to itself. "failed"
 * means try again later (outage, timeout, members held back by the
 * homeserver); "stranded" means nobody present can make the change, or the
 * room can't be read at all. Never throws.
 */
export function claimRoom(
  roomId: string,
  deps: ClaimDeps = defaultClaimDeps,
  throttle: GranterThrottle = sharedThrottle,
): Promise<ClaimOutcome> {
  return withRoomLock(roomId, () => claimRoomUnlocked(roomId, deps, throttle));
}

/** claimRoom for a caller that already holds the room's lock. */
export async function claimRoomUnlocked(
  roomId: string,
  deps: ClaimDeps = defaultClaimDeps,
  throttle: GranterThrottle = sharedThrottle,
): Promise<ClaimOutcome> {
  try {
    const adminMxid = await deps.getAdminMxid();
    if (adminMxid === null) return "failed";
    const state = await deps.getRoomStateAdmin(roomId);
    if (state.ok === false) {
      // A room the homeserver won't show (purged, blocked) is no retry
      // every minute — it's looked at again with the stranded ones.
      const permanent = state.status >= 400 && state.status < 500 && state.status !== 408 && state.status !== 429;
      databaseLogger.debug("room admin claim: state read failed", {
        operation: "room_admin_claim_state_failed",
        roomId,
        status: state.status,
        error: state.error,
      });
      if (!permanent) return "failed";
      databaseLogger.info("room admin claim: room is stranded, nobody can claim it", {
        operation: "room_admin_claim_stranded",
        roomId,
        reason: "state_unreadable",
      });
      return "stranded";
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

    let retryLater = false;
    for (const { granter, content } of plan.steps) {
      if (throttle.isHeld(granter)) {
        retryLater = true;
        continue;
      }
      const r = await deps.putPowerLevelsAs(granter, roomId, content);
      if (r.ok === true) {
        databaseLogger.info("room admin claim: room claimed", {
          operation: "room_admin_claimed",
          roomId,
          granterMxid: granter,
        });
        return "claimed";
      }
      // Held back, timed out or an outage: the room's fate is still open.
      // A plain refusal (shut-down account, no longer allowed) moves on to
      // the next member.
      if (r.status === 429) throttle.hold(granter, r.retryAfterMs);
      if (r.status === 429 || r.status === 408 || r.status >= 500) retryLater = true;
      databaseLogger.debug("room admin claim: member couldn't make the change", {
        operation: "room_admin_claim_granter_failed",
        roomId,
        granterMxid: granter,
        status: r.status,
        error: r.error,
      });
    }
    if (retryLater) return "failed";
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

/**
 * Whether a room needs looking at in this pass. `joined` is the member count
 * from the room list (null when unknown): an empty room that has people in
 * it again is looked at again.
 */
export function needsClaim(record: ClaimRecord | undefined, now: number, joined: number | null = null): boolean {
  if (record === undefined) return true;
  if (record.outcome === "stranded") return now - record.checkedAt >= STRANDED_RECHECK_MS;
  if (record.outcome === "empty") return joined !== null && joined > 0;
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
        const joined = typeof room.joined_members === "number" ? room.joined_members : null;
        if (!needsClaim(records.get(roomId), now, joined)) continue;
        todo.push({ roomId, joined });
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
