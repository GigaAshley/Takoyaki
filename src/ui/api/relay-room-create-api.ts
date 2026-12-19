// Phase 91 Plan 04 — relay-room-create-api.ts
//
// Frontend api client for the relay-room create endpoint.
// Follows the authApi wrapper + handleApiError convention from
// user-management-api.ts.

import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";
import { clashSentence, type Clash } from "@/lib/relay-frozen";
import type {
  CreateRelayRoomRequest,
  CreateRelayRoomResponse,
} from "@/features/pretty-conversations/participant-types";

/**
 * Create a relay-mediated group conversation room.
 *
 * POSTs to the relay-room create backend route (Phase 91 Plan 03).
 * JWT cookie is attached via authApi (authenticated axios instance).
 *
 * @param req - The room name and picked participant mxids.
 * @returns Typed CreateRelayRoomResponse on success.
 * @throws On any error — handled via handleApiError("create relay room").
 */
export async function createRelayRoom(
  req: CreateRelayRoomRequest,
): Promise<CreateRelayRoomResponse> {
  try {
    const response = await authApi.post("/relay-room/create", req);
    return response.data as CreateRelayRoomResponse;
  } catch (error) {
    // Relay isolation: some of the picked can't reach each other.
    if (axios.isAxiosError(error) && error.response?.status === 409) {
      const data = error.response.data as { error?: unknown; clashes?: unknown } | undefined;
      if (data?.error === "unreachable") {
        const clashes = Array.isArray(data.clashes) ? (data.clashes as Clash[]) : [];
        throw new Error(
          clashes.length > 0
            ? `${clashSentence(clashes)} Remove one of them to create the room.`
            : "Someone you picked can't be reached under the current relay rules, so no room was made. Try again in a moment, or remove them.",
        );
      }
    }
    handleApiError(error, "create relay room");
  }
}

/**
 * For the new-room picker (relay isolation): each candidate that can't
 * reach you or someone already picked, with whom. Empty when unknown.
 */
export async function checkRelayRoomReach(
  picked: readonly string[],
  candidates: readonly string[],
  signal?: AbortSignal,
): Promise<Record<string, string[]>> {
  const response = await authApi.post("/relay-room/reach-check", { picked, candidates }, { signal });
  const blockedBy = (response.data as { blockedBy?: unknown } | undefined)?.blockedBy;
  return blockedBy && typeof blockedBy === "object" ? (blockedBy as Record<string, string[]>) : {};
}
