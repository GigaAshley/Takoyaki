/**
 * relay-room-actions.ts — what a relay room's Leave and Rename… menu items
 * do.
 *
 * Leave: the user really leaves the Matrix room (sent with their own
 * token), then their sidebar row is marked inactive right away instead of
 * waiting for the observation loop's next tick.
 *
 * Rename: sets the room's real name (m.room.name) as the user, so every
 * member sees it. When the name change is refused, the instance's admin
 * account — on every room's control list but never a member (see
 * room-admin-claim.ts) — is invited in by the user, grants them the right
 * to rename (and nothing more, see planRenameGrant), and leaves; the rename
 * is then tried again as the user. If another PERSON in the room controls
 * it, nothing is granted: that person decides the room's name. If the admin
 * isn't on the room's list yet, the room is claimed first; if nobody left
 * in the room can let it on, the room is stranded and can't be renamed.
 *
 * Every Matrix call goes through matrix-room-actions-client; the decision of
 * what to grant is a pure function so it tests without I/O. (The sidebar's
 * stacked faces live in relay-room-faces.ts.)
 */

import { databaseLogger } from "../utils/logger.js";
import { invalidateRoomMembers, joinedMembersInJoinOrder, membersForReach } from "./relay-room-faces.js";
import { frozenRooms } from "../relay-isolation/index.js";
import {
  claimRoomUnlocked,
  readRoomLevels,
  sameServer,
  withRoomLock,
  type ClaimOutcome,
} from "./room-admin-claim.js";
import {
  adminJoinRoom,
  adminLeaveRoom,
  getInstanceAdminMxid,
  getRoomStateAdmin,
  inviteAsUser,
  leaveRoomAsUser,
  putPowerLevelsAsAdmin,
  setRoomNameAsUser,
  type RoomStateEvent,
} from "../matrix/matrix-room-actions-client.js";
import {
  markRelayRoomSessionInactive,
  materializeRelayRoomSession,
} from "./relay-room-sessions-store.js";

/** Longest room name accepted (Matrix has no limit; this keeps rows sane). */
export const MAX_ROOM_NAME_LENGTH = 255;

// ---------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------

export type RenameGrantPlan =
  | {
      kind: "grant";
      /** The room's new power levels, set by the admin account. */
      content: Record<string, unknown>;
    }
  /** The admin isn't on the room's control list (yet). */
  | { kind: "needs_claim" }
  | { kind: "refuse"; reason: string };

/**
 * Decide whether the admin account can give the user the right to rename,
 * and what the room's permission levels become.
 *
 * The grant is the right to rename and nothing more: when the level renaming
 * needs would also let the user remove or ban members (as it does in a
 * standard private room, where both sit at the same level), the user is
 * raised just one step above the room's default instead and the room's
 * name-change requirement is lowered to meet them.
 *
 * Refused when the user isn't joined, or when another person in the room
 * controls it — the admin never goes around a person. `isHuman` says
 * whether an mxid belongs to a person (a user of this instance); members of
 * other chat servers are treated as people too.
 */
export function planRenameGrant(
  events: readonly RoomStateEvent[],
  userMxid: string,
  isHuman: (mxid: string) => boolean,
  adminMxid: string,
): RenameGrantPlan {
  const joined = joinedMembersInJoinOrder(events).filter((m) => m !== adminMxid);
  if (!joined.includes(userMxid)) return { kind: "refuse", reason: "user_not_joined" };

  const pl = readRoomLevels(events);
  if (pl === null) return { kind: "refuse", reason: "no_power_levels" };
  const needed = pl.nameLevel;
  const current = pl.level(userMxid);
  if (current >= needed) return { kind: "refuse", reason: "already_allowed" };

  // Someone on another chat server can't be told apart from a person, so
  // they're treated as one: the admin never goes around them either.
  const others = joined.filter((m) => m !== userMxid);
  const personLike = (m: string) => isHuman(m) || !sameServer(m, adminMxid);
  if (others.some((m) => personLike(m) && pl.level(m) >= pl.editLevel)) {
    return { kind: "refuse", reason: "person_controls_room" };
  }

  // The user's new level, and the name-change requirement after the grant.
  // One step above the default only ever adds powers that sit exactly there.
  const oneStep = pl.usersDefault + 1;
  const target = needed <= oneStep ? needed : Math.max(current, oneStep);
  const nameLevel = Math.min(needed, target);

  // The admin must be able to edit levels, can't hand out more than it
  // holds, must reach the requirement it is changing, and must outrank the
  // user it raises.
  const adminLevel = pl.level(adminMxid);
  if (adminLevel < pl.editLevel || adminLevel < Math.max(needed, target) || adminLevel <= current) {
    return { kind: "needs_claim" };
  }

  const content: Record<string, unknown> = {
    ...pl.content,
    users: { ...pl.usersMap, [userMxid]: target },
  };
  if (nameLevel !== needed) {
    content.events = { ...pl.eventsMap, "m.room.name": nameLevel };
  }
  return { kind: "grant", content };
}

/** The admin account's membership in a room, from its state. */
function membershipOf(events: readonly RoomStateEvent[], mxid: string): string | null {
  const ev = events.find((e) => e.type === "m.room.member" && e.state_key === mxid);
  const m = ev?.content?.membership;
  return typeof m === "string" ? m : null;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export type LeaveResult = { ok: true } | { ok: false; status: number; error: string };

export interface RoomActionDeps {
  leaveRoomAsUser: typeof leaveRoomAsUser;
  setRoomNameAsUser: typeof setRoomNameAsUser;
  getRoomStateAdmin: typeof getRoomStateAdmin;
  markRelayRoomSessionInactive: typeof markRelayRoomSessionInactive;
  materializeRelayRoomSession: typeof materializeRelayRoomSession;
  getAdminMxid: typeof getInstanceAdminMxid;
  inviteAsUser: typeof inviteAsUser;
  adminJoinRoom: typeof adminJoinRoom;
  adminLeaveRoom: typeof adminLeaveRoom;
  putPowerLevelsAsAdmin: typeof putPowerLevelsAsAdmin;
  /** Claim the room; called while the rename already holds the room's lock. */
  claimRoom: (roomId: string) => Promise<ClaimOutcome>;
  /** Pause between attempts to take the admin back out. */
  sleep: (ms: number) => Promise<void>;
  /** Whether the room is frozen under Takoyaki's latest reach list. */
  isFrozen: (roomId: string) => Promise<boolean>;
}

const defaultDeps: RoomActionDeps = {
  leaveRoomAsUser,
  setRoomNameAsUser,
  getRoomStateAdmin,
  markRelayRoomSessionInactive,
  materializeRelayRoomSession,
  getAdminMxid: getInstanceAdminMxid,
  inviteAsUser,
  adminJoinRoom,
  adminLeaveRoom,
  putPowerLevelsAsAdmin,
  claimRoom: (roomId) => claimRoomUnlocked(roomId),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  isFrozen: async (roomId) => {
    return frozenRooms.roomReach(roomId, await membersForReach(roomId)).frozen;
  },
};

export async function leaveRelayRoom(
  userId: string,
  userMxid: string,
  roomId: string,
  deps: RoomActionDeps = defaultDeps,
): Promise<LeaveResult> {
  const r = await deps.leaveRoomAsUser(userMxid, roomId);
  if (r.ok === false) {
    databaseLogger.warn("relay room leave failed", {
      operation: "relay_room_leave_failed",
      userId,
      roomId,
      status: r.status,
      error: r.error,
    });
    return r;
  }
  await deps.markRelayRoomSessionInactive(userId, roomId);
  invalidateRoomMembers(roomId);
  databaseLogger.info("relay room left", { operation: "relay_room_left", userId, roomId });
  return { ok: true };
}

export type RenameResult =
  | { ok: true; granted: boolean }
  /** Another person in the room controls it. */
  | { ok: false; reason: "not_allowed" }
  /** Everyone who had control of the room has left; nobody can rename it. */
  | { ok: false; reason: "stranded" }
  /** The room is frozen: some members can't reach each other (relay isolation). */
  | { ok: false; reason: "frozen" }
  | { ok: false; reason: "failed"; status: number; error: string };

type Failure = { ok: false; reason: "failed"; status: number; error: string };

function failed(status: number, error: string): Failure {
  return { ok: false, reason: "failed", status, error };
}

export async function renameRelayRoom(
  userId: string,
  userMxid: string,
  roomId: string,
  name: string,
  isHuman: (mxid: string) => boolean,
  deps: RoomActionDeps = defaultDeps,
): Promise<RenameResult> {
  if (await deps.isFrozen(roomId)) return { ok: false, reason: "frozen" };
  const first = await deps.setRoomNameAsUser(userMxid, roomId, name);
  if (first.ok === true) {
    await deps.materializeRelayRoomSession(userId, roomId, name);
    databaseLogger.info("relay room renamed", {
      operation: "relay_room_renamed",
      userId,
      roomId,
      granted: false,
    });
    return { ok: true, granted: false };
  }
  if (first.error === "frozen") {
    // The relay knew before Takoyaki's list did: the open room shows it too.
    frozenRooms.noteRefused(roomId);
    return { ok: false, reason: "frozen" };
  }
  if (first.status !== 403) {
    databaseLogger.warn("relay room rename failed", {
      operation: "relay_room_rename_failed",
      userId,
      roomId,
      status: first.status,
      error: first.error,
    });
    return failed(first.status, first.error);
  }

  const adminMxid = await deps.getAdminMxid();
  if (adminMxid === null) return failed(500, "matrix_admin_creds_missing");

  return withRoomLock(roomId, () =>
    grantAndRename(userId, userMxid, roomId, name, isHuman, adminMxid, deps),
  );
}

async function grantAndRename(
  userId: string,
  userMxid: string,
  roomId: string,
  name: string,
  isHuman: (mxid: string) => boolean,
  adminMxid: string,
  deps: RoomActionDeps,
): Promise<RenameResult> {
  // Plan the grant; if the admin isn't on the room's list yet, claim the
  // room (as a member who has control) and plan again.
  let claimed: ClaimOutcome | null = null;
  let events: RoomStateEvent[] = [];
  let plan: RenameGrantPlan | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await deps.getRoomStateAdmin(roomId);
    if (state.ok === false) {
      databaseLogger.warn("relay room rename: state read failed", {
        operation: "relay_room_rename_state_failed",
        userId,
        roomId,
        status: state.status,
        error: state.error,
      });
      return failed(state.status, state.error);
    }
    events = state.events;
    plan = planRenameGrant(events, userMxid, isHuman, adminMxid);
    if (plan.kind !== "needs_claim" || attempt === 1) break;
    claimed = await deps.claimRoom(roomId);
    if (claimed === "failed") return failed(502, "room_claim_failed");
    if (claimed === "stranded" || claimed === "empty") break;
  }
  if (plan === null || plan.kind === "refuse") {
    databaseLogger.info("relay room rename refused", {
      operation: "relay_room_rename_refused",
      userId,
      roomId,
      reason: plan?.kind === "refuse" ? plan.reason : "unknown",
    });
    return { ok: false, reason: "not_allowed" };
  }
  if (plan.kind === "needs_claim") {
    // Stranded only when nobody left could let the admin on. If the admin
    // is on the list but the room's strongest member present couldn't
    // give it enough to grant this, renaming is up to that member.
    const stranded = claimed === "stranded" || claimed === "empty";
    databaseLogger.info("relay room rename refused", {
      operation: "relay_room_rename_refused",
      userId,
      roomId,
      reason: stranded ? "stranded" : "admin_level_too_low",
    });
    return stranded ? { ok: false, reason: "stranded" } : { ok: false, reason: "not_allowed" };
  }

  const grant = await grantThroughAdmin(roomId, userMxid, adminMxid, events, plan.content, deps);
  if (grant.ok === false) {
    databaseLogger.warn("relay room rename: grant failed", {
      operation: "relay_room_rename_grant_failed",
      userId,
      roomId,
      step: grant.step,
      status: grant.status,
      error: grant.error,
    });
    return failed(grant.status, grant.error);
  }
  databaseLogger.info("relay room rename right granted", {
    operation: "relay_room_rename_granted",
    userId,
    roomId,
  });

  const second = await deps.setRoomNameAsUser(userMxid, roomId, name);
  if (second.ok === false) {
    databaseLogger.warn("relay room rename failed after grant", {
      operation: "relay_room_rename_failed_after_grant",
      userId,
      roomId,
      status: second.status,
      error: second.error,
    });
    return failed(second.status, second.error);
  }
  await deps.materializeRelayRoomSession(userId, roomId, name);
  databaseLogger.info("relay room renamed", {
    operation: "relay_room_renamed",
    userId,
    roomId,
    granted: true,
  });
  return { ok: true, granted: true };
}

/** Attempts at taking the admin back out, and the pause between them. */
const ADMIN_LEAVE_ATTEMPTS = 3;
const ADMIN_LEAVE_RETRY_MS = 2_000;

/**
 * The user invites the admin in, the admin joins, sets the new levels, and
 * leaves again — even when a step fails part-way — so a visit never leaves
 * it behind as a member or with an invite hanging open. If the admin was
 * already a member before this rename, its membership is left as it was.
 */
async function grantThroughAdmin(
  roomId: string,
  userMxid: string,
  adminMxid: string,
  events: readonly RoomStateEvent[],
  content: Record<string, unknown>,
  deps: RoomActionDeps,
): Promise<{ ok: true } | { ok: false; step: string; status: number; error: string }> {
  const membership = membershipOf(events, adminMxid);
  if (membership === "join") {
    const put = await deps.putPowerLevelsAsAdmin(roomId, content);
    return put.ok === false ? { ...put, step: "grant" } : { ok: true };
  }
  if (membership !== "invite") {
    const invited = await deps.inviteAsUser(userMxid, roomId, adminMxid);
    if (invited.ok === false) return { ...invited, step: "invite" };
  }
  try {
    const joined = await deps.adminJoinRoom(roomId);
    if (joined.ok === false) return { ...joined, step: "join" };
    const put = await deps.putPowerLevelsAsAdmin(roomId, content);
    if (put.ok === false) return { ...put, step: "grant" };
    return { ok: true };
  } finally {
    for (let attempt = 1; attempt <= ADMIN_LEAVE_ATTEMPTS; attempt++) {
      const left = await deps.adminLeaveRoom(roomId);
      if (left.ok === true) break;
      databaseLogger.warn("relay room rename: admin couldn't leave the room", {
        operation: "relay_room_rename_admin_leave_failed",
        roomId,
        attempt,
        status: left.status,
        error: left.error,
      });
      if (attempt < ADMIN_LEAVE_ATTEMPTS) await deps.sleep(ADMIN_LEAVE_RETRY_MS);
    }
  }
}
