/**
 * Per-person pins: each viewer sees their own.
 *
 * An agent's appearance carries `pinned` (a pin for everyone who can see it —
 * from before pins were per person, or an agent pinning itself) and the
 * gate-only `pinnedBy` (the people who have it pinned for themselves). Every
 * path that sends a session row to a person runs it through here, which turns
 * the two into that person's own `pinned` and drops `pinnedBy`.
 *
 * A null viewer (the name couldn't be looked up) is never shown someone else's
 * pin: a pin for everyone shows, and when only people hold pins the row goes
 * without a pin value, which the sidebar reads as "no news" and keeps what it
 * had (a `false` would drop the viewer's own pin until the next change).
 */

import type { SessionState } from "./wire-protocol.js";

export function projectPinForViewer(state: SessionState, viewer: string | null): SessionState {
  const a = state.identityAppearance;
  if (!a || a.pinnedBy === undefined) return state;
  const { pinnedBy, ...rest } = a;
  if (viewer === null && a.pinned !== true && pinnedBy.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { pinned: _p, ...noPin } = rest;
    return { ...state, identityAppearance: noPin as typeof rest };
  }
  const pinned = a.pinned === true || (viewer !== null && pinnedBy.includes(viewer));
  return { ...state, identityAppearance: { ...rest, pinned } };
}
