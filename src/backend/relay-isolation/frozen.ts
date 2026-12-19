/**
 * relay-isolation/frozen.ts — whether a relay room is frozen, and who can't
 * reach whom in it, worked out from Takoyaki's own reach list.
 *
 * The relay records nothing about frozen rooms: it checks each post against
 * the list it holds (docker/synapse/takoyaki_reach.py). Takoyaki holds the
 * same list, so it can tell a person a room is frozen before they try to post.
 * It goes by its own latest list. When the relay refuses a post as frozen
 * anyway (the few seconds before it has the latest list), the room stays
 * frozen here until the relay confirms a list after that refusal.
 *
 * Shape: shape-relay-isolation-surfaces (campaign relay-isolation).
 */
import type { ReachList } from "./reach.js";
import type { RelayIsolationStatus } from "./handoff.js";

/** Same answer the relay's add-on gives for a pair, from the same list. */
export function canReach(list: ReachList, a: string, b: string): boolean {
  if (a === b) return true;
  if (list.exempt.includes(a) || list.exempt.includes(b)) return true;
  if (list.open_all && list.agents.includes(a) && list.agents.includes(b)) return true;
  return list.reach[a]?.includes(b) ?? false;
}

export interface Clash {
  a: string;
  b: string;
}

/** Every pair of members that can't reach each other, in member order. */
export function findClashes(list: ReachList, members: readonly string[]): Clash[] {
  const out: Clash[] = [];
  const unique = [...new Set(members)];
  for (let i = 0; i < unique.length; i++) {
    for (let j = i + 1; j < unique.length; j++) {
      if (!canReach(list, unique[i], unique[j])) out.push({ a: unique[i], b: unique[j] });
    }
  }
  return out;
}

export interface FrozenDeps {
  currentList(): ReachList | null;
  status(): RelayIsolationStatus | null;
  now(): number;
}

export interface RoomReach {
  frozen: boolean;
  /** Who can't reach whom. Empty when frozen only on the relay's word. */
  clashes: Clash[];
}

export function createFrozenRooms(deps: FrozenDeps) {
  // roomId → when the relay last refused a post there as frozen.
  const refusedAt = new Map<string, number>();

  function relayCaughtUpSince(at: number): boolean {
    const status = deps.status();
    return status !== null && status.inEffect && status.confirmedAt !== null && status.confirmedAt > at;
  }

  return {
    /** The relay refused a post in this room as frozen. */
    noteRefused(roomId: string): void {
      refusedAt.set(roomId, deps.now());
    },
    roomReach(roomId: string, members: readonly string[]): RoomReach {
      const list = deps.currentList();
      if (list !== null && list.directory_rooms.includes(roomId)) return { frozen: false, clashes: [] };
      const clashes = list === null ? [] : findClashes(list, members);
      const at = refusedAt.get(roomId);
      if (at !== undefined && relayCaughtUpSince(at)) refusedAt.delete(roomId);
      return { frozen: clashes.length > 0 || refusedAt.has(roomId), clashes };
    },
    /** Pairs among these accounts that can't reach each other; null before the first list. */
    clashesAmong(mxids: readonly string[]): Clash[] | null {
      const list = deps.currentList();
      return list === null ? null : findClashes(list, mxids);
    },
    canReach(a: string, b: string): boolean | null {
      const list = deps.currentList();
      return list === null ? null : canReach(list, a, b);
    },
  };
}

export type FrozenRooms = ReturnType<typeof createFrozenRooms>;

export interface ClashEnd {
  mxid: string;
  name: string;
  /** The person looking at the room. */
  you: boolean;
}

export interface NamedClash {
  a: ClashEnd;
  b: ClashEnd;
}

/** Names for each end: a person's username, an agent's account name. */
export function nameClashes(
  clashes: readonly Clash[],
  viewerMxid: string | null,
  humans: ReadonlyMap<string, { displayName: string }>,
): NamedClash[] {
  const end = (mxid: string): ClashEnd => {
    const colon = mxid.indexOf(":");
    const name = humans.get(mxid)?.displayName ?? (mxid.startsWith("@") && colon > 1 ? mxid.slice(1, colon) : mxid);
    return { mxid, name, you: mxid === viewerMxid };
  };
  return clashes.map((c) => ({ a: end(c.a), b: end(c.b) }));
}
