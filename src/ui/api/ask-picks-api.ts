import { authApi, handleApiError } from "@/main-axios";
import { stampedFetch } from "@/lib/stamped-fetch";

// shape-ask-tray-refinements: the open question's tray picks, saved on the
// server with the conversation's draft (routes/compose-drafts.ts, /ask-picks).
// `key` names the exact question; null = no picks.
export interface SavedAskPicks {
  key: string;
  drafts: unknown[];
}

export async function getAskPicks(hostId: number, tmuxSession: string | null): Promise<SavedAskPicks | null> {
  try {
    const params: Record<string, string> = { hostId: String(hostId) };
    if (tmuxSession != null) params.tmuxSession = tmuxSession;
    const response = await authApi.get("/compose-drafts/ask-picks", { params });
    const picks = response.data?.picks;
    if (!picks || typeof picks.key !== "string" || !Array.isArray(picks.drafts)) return null;
    return { key: picks.key, drafts: picks.drafts };
  } catch (error) {
    handleApiError(error, "load tray picks");
  }
}

export async function putAskPicks(
  hostId: number,
  tmuxSession: string | null,
  picks: SavedAskPicks | null,
): Promise<void> {
  try {
    await authApi.put("/compose-drafts/ask-picks", { hostId, tmuxSession, picks });
  } catch (error) {
    handleApiError(error, "save tray picks");
  }
}

// A save that survives the page going away (reload, tab closed): fetch with
// keepalive, like the draft's own unload flush. Best-effort, never throws.
export function flushAskPicksKeepalive(hostId: number, tmuxSession: string | null, picks: SavedAskPicks | null): void {
  try {
    const base = authApi.defaults.baseURL ?? "";
    stampedFetch(`${base}/compose-drafts/ask-picks`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hostId, tmuxSession, picks }),
      credentials: "include",
      keepalive: true,
    }).catch(() => {});
  } catch {
    // never throw during unload
  }
}
