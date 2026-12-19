import { useMemo, useSyncExternalStore } from "react";
import { listHeldSends, type HeldSend } from "@/api/outside-sends-api";

// ─── Outside sends waiting for this person's approval ────────────────────────
//
// Held by the server; the fleet-status channel's `held-sends-changed` frame
// (sent only to this person) says when to read them again, and every
// (re)connect reads them too. A conversation shows its waiting ones as a card
// above the composer, oldest first, and its decided ones as lines among its
// messages.

let sends: readonly HeldSend[] = [];
let serialized = "[]";
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
let again = false;

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Read them again from the server (coalesced: a burst of frames is one or two reads). */
export function refreshHeldSends(): void {
  if (inFlight) {
    again = true;
    return;
  }
  inFlight = (async () => {
    try {
      const next = await listHeldSends();
      const s = JSON.stringify(next);
      if (s !== serialized) {
        serialized = s;
        sends = next;
        for (const l of listeners) l();
      }
    } catch (err) {
      console.warn({
        operation: "held_sends_refresh_failed",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = null;
      if (again) {
        again = false;
        refreshHeldSends();
      }
    }
  })();
}

/** Every send of this person's. */
export function useAllHeldSends(): readonly HeldSend[] {
  return useSyncExternalStore(subscribe, () => sends);
}

/** One conversation's sends (on this person's host row), oldest first. */
export function useHeldSends(
  hostId: number | null | undefined,
  identity: string | null | undefined,
): readonly HeldSend[] {
  const all = useAllHeldSends();
  return useMemo(
    () =>
      hostId == null || !identity
        ? []
        : all.filter(
            (s) =>
              s.hostId === hostId && s.conversation === identity.toLowerCase(),
          ),
    [all, hostId, identity],
  );
}
