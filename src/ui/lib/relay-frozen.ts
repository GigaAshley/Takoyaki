/**
 * Frozen relay rooms (relay isolation): a room where some members can't
 * reach each other. Nobody can post in it; its history stays readable,
 * leaving still works, and it comes back by itself when the rules allow it.
 * Shared wording for the room's notice, the list's mark and the new-room flow.
 */

export interface ClashEnd {
  mxid: string;
  name: string;
  /** The person looking. */
  you: boolean;
}

export interface Clash {
  a: ClashEnd;
  b: ClashEnd;
}

export interface RoomReach {
  frozen: boolean;
  /** Who can't reach whom. Empty when only the relay has said it's frozen. */
  clashes: Clash[];
}

const SHOWN_PAIRS = 3;

function who(end: ClashEnd, first: boolean): string {
  if (!end.you) return end.name;
  return first ? "You" : "you";
}

function pair(c: Clash, first: boolean): string {
  // "You" reads best first.
  const [x, y] = c.b.you && !c.a.you ? [c.b, c.a] : [c.a, c.b];
  return `${who(x, first)} and ${who(y, false)}`;
}

/** "ripley and Bob can't reach each other." and longer forms. */
export function clashSentence(clashes: readonly Clash[]): string {
  if (clashes.length === 0) return "Some of its members can't reach each other under the current relay rules.";
  if (clashes.length === 1) return `${pair(clashes[0], true)} can't reach each other.`;
  const shown = clashes.slice(0, SHOWN_PAIRS).map((c) => pair(c, false));
  const more = clashes.length - shown.length;
  return `These members can't reach each other: ${shown.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** The full line shown where the room's compose box would be. */
export function frozenNotice(clashes: readonly Clash[]): string {
  return (
    `This room is frozen. ${clashSentence(clashes)} Its history is still here. ` +
    "It comes back by itself when an admin opens a connection or restores access, " +
    "or when someone leaves and that removes the clash."
  );
}

/** The mark's hover and press-and-hold text in the conversation list. */
export function frozenMarkLabel(clashes: readonly Clash[]): string {
  return `Frozen: ${clashSentence(clashes)}`;
}
