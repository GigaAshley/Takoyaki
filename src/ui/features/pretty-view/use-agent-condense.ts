// An agent's memory: the reading for the agent window's Memory button, whether
// a compaction is under way, and Compact conversation itself (that button's
// pop-over and the task pill's menu). Compact asks first, then posts to
// /identities/:key/condense with no guidance (nothing typed in the compose box
// goes along). An accepted request marks the session in the shared
// compact-request store, so the pop-over, the menu item and the conversation's
// working orb read as compacting before the fleet-status poll sees it. A
// failed request says why in a toast.

import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { authApi } from "@/main-axios";
import { markCompactRequested, useSessionCompacting } from "@/state/compact-request-store";
import { useSessionContextPct } from "@/api/fleet-status-client";
import { kitConfirm } from "@/components/kit";
import { condenseConfirm, condenseFailureMessage } from "./MemoryGauge";

export interface AgentCondense {
  /** 0–100, or null while unknown. */
  pct: number | null;
  condensing: boolean;
  /** A request is on its way — a second press does nothing. */
  inFlight: boolean;
  condense: () => Promise<void>;
}

// Shared by every surface showing the same agent (the pill's menu, the agent
// window), so one surface's request in flight greys out the other's Compact.
const inFlightKeys = new Set<string>();
const inFlightListeners = new Set<() => void>();
function setKeyInFlight(key: string, on: boolean): void {
  if (on) inFlightKeys.add(key);
  else inFlightKeys.delete(key);
  for (const l of inFlightListeners) l();
}
function subscribeInFlight(l: () => void): () => void {
  inFlightListeners.add(l);
  return () => inFlightListeners.delete(l);
}

// The last reading seen per session. A fleet-status frame can come without
// one mid-turn; the agent window's button mounts fresh each time the window
// opens, so the hold lives here rather than in the button.
const heldPct = new Map<string, number>();

/** TEST ONLY — clear the shared in-flight and held-reading state. */
export function __resetAgentCondenseForTests(): void {
  inFlightKeys.clear();
  heldPct.clear();
}

export function useAgentCondense(
  hostId: number,
  identityKey: string,
  tmuxSession: string | null,
): AgentCondense {
  const livePct = useSessionContextPct(hostId, tmuxSession ?? "");
  const sessionKey = `${hostId}:${tmuxSession ?? ""}`;
  if (livePct != null) heldPct.set(sessionKey, livePct);
  const pct = livePct ?? heldPct.get(sessionKey) ?? null;
  const compacting = useSessionCompacting(sessionKey);
  const inFlight = useSyncExternalStore(
    subscribeInFlight,
    () => inFlightKeys.has(sessionKey),
    () => inFlightKeys.has(sessionKey),
  );

  const condense = useCallback(async () => {
    if (inFlightKeys.has(sessionKey)) return;
    if (!(await kitConfirm(condenseConfirm()))) return;
    // Re-checked after the confirm: another surface may have sent one meanwhile.
    if (inFlightKeys.has(sessionKey)) return;
    setKeyInFlight(sessionKey, true);
    console.info(`[task-pill-condense] request hostId=${hostId} identityKey=${identityKey}`);
    try {
      const response = await authApi.post(`/identities/${encodeURIComponent(identityKey)}/condense`, { hostId });
      const data = response?.data as { ok?: unknown; pending?: unknown } | undefined;
      // Still waiting its turn at the machine's front door: it will be carried out.
      const ok = data?.ok === true || data?.pending === true;
      if (ok) {
        markCompactRequested(sessionKey);
      } else {
        console.warn("[task-pill-condense] answered without ok", { hostId, identityKey, status: response?.status ?? null });
        toast.error(condenseFailureMessage({ response: { status: response?.status ?? 500 } }));
      }
    } catch (err: unknown) {
      // Structured warn — never the raw error object.
      console.warn("[task-pill-condense] request failed", {
        hostId,
        identityKey,
        status: (err as { response?: { status?: unknown } } | null)?.response?.status ?? null,
        message: err instanceof Error ? err.message : String(err),
      });
      toast.error(condenseFailureMessage(err));
    } finally {
      setKeyInFlight(sessionKey, false);
    }
  }, [hostId, identityKey, sessionKey]);

  return { pct, condensing: compacting, inFlight, condense };
}
