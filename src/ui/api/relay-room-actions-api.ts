// relay-room-actions-api.ts — Leave and Rename… for a relay room, as the
// signed-in user (backend: src/backend/database/routes/relay-room-actions.ts).

import axios from "axios";
import { authApi } from "@/main-axios";
import type { Clash } from "@/lib/relay-frozen";

/** Leave the room for real. Throws on failure. */
export async function leaveRelayRoom(roomId: string): Promise<void> {
  await authApi.post(`/relay-room/${encodeURIComponent(roomId)}/leave`, {});
}

/** The room is frozen (relay isolation): nothing can be changed in it. */
export type RenameFrozen = { frozen: Clash[] };

export type RenameRelayRoomResult = "renamed" | "not_allowed" | "stranded" | RenameFrozen;

/**
 * Set the room's name for every member. "not_allowed" when another person
 * controls the room; "stranded" when everyone who had control of it has
 * left, so nobody can rename it; `{frozen}` when the room is frozen. Throws on
 * any other failure.
 */
export async function renameRelayRoom(
  roomId: string,
  name: string,
): Promise<RenameRelayRoomResult> {
  try {
    await authApi.post(`/relay-room/${encodeURIComponent(roomId)}/rename`, { name });
    return "renamed";
  } catch (err) {
    if (axios.isAxiosError(err) && err.response?.status === 403) {
      const code = (err.response.data as { error?: unknown } | undefined)?.error;
      if (code === "not_allowed") return "not_allowed";
      if (code === "stranded") return "stranded";
    }
    if (axios.isAxiosError(err) && err.response?.status === 409) {
      const data = err.response.data as { error?: unknown; clashes?: unknown } | undefined;
      if (data?.error === "frozen") return { frozen: Array.isArray(data.clashes) ? (data.clashes as Clash[]) : [] };
    }
    throw err;
  }
}
