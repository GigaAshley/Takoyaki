/**
 * Per-person pins: each viewer sees their own.
 *
 * An agent's appearance carries `pinned` (a pin for everyone who can see it —
 * from before pins were per person, or an agent pinning itself) and the
 * gate-only `pinnedBy` (the people who have it pinned for themselves). Every
 * path that sends a session row to a person runs it through here, which turns
 * the two into that person's own `pinned` and drops `pinnedBy`.
 *
 * A null viewer (the name couldn't be looked up) sees only pins for everyone —
 * never someone else's pin.
 */

import type { SessionState } from "./wire-protocol.js";

export function projectPinForViewer(state: SessionState, viewer: string | null): SessionState {
  const a = state.identityAppearance;
  if (!a || a.pinnedBy === undefined) return state;
  const { pinnedBy, ...rest } = a;
  const pinned = a.pinned === true || (viewer !== null && pinnedBy.includes(viewer));
  return { ...state, identityAppearance: { ...rest, pinned } };
}
