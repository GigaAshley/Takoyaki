/**
 * Outside sends waiting for the person's approval — frontend client.
 *
 * Backing routes: src/backend/agent-services/outside-sends/routes.ts. The
 * card's contents come only from these routes, never from anything an agent
 * wrote in the conversation.
 */

import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";

export interface HeldFile {
  slot: string;
  name: string;
  ext: string;
  size: number;
}

export interface ShownSend {
  what: string;
  from?: string;
  recipients: Array<{ kind: string; address: string; outside: boolean }>;
  parts: Array<{ label: string; text: string }>;
  files: HeldFile[];
  otherFiles?: Array<{ name: string }>;
}

export type HeldState = "waiting" | "sending" | "sent" | "not_sent" | "refused";

export interface HeldSend {
  id: string;
  /** The person's own host row for the conversation's machine (null: none). */
  hostId: number | null;
  /** The agent whose conversation it shows in. */
  conversation: string;
  state: HeldState;
  /** The line the conversation keeps once decided. */
  summary: string;
  createdAt: string;
  decidedAt: string | null;
  /** The card, while it waits. */
  shown: ShownSend | null;
}

function serverError(e: unknown, op: string): never {
  if (axios.isAxiosError(e) && typeof e.response?.data?.error === "string")
    throw new Error(e.response.data.error);
  handleApiError(e, op);
}

export async function listHeldSends(): Promise<HeldSend[]> {
  try {
    const r = await authApi.get("/users/outside-sends");
    return (r.data?.sends ?? []) as HeldSend[];
  } catch (e) {
    serverError(e, "read sends waiting for approval");
  }
}

/** Send or Don't send. Send asks the person to confirm it's them when their sign-in isn't recent. */
export async function decideHeldSend(
  id: string,
  send: boolean,
): Promise<{ state: HeldState; summary: string }> {
  try {
    const r = await authApi.post(
      `/users/outside-sends/${encodeURIComponent(id)}/${send ? "send" : "discard"}`,
    );
    return r.data as { state: HeldState; summary: string };
  } catch (e) {
    serverError(e, send ? "send" : "discard");
  }
}

export async function getHoldingOutsideSends(): Promise<boolean> {
  try {
    const r = await authApi.get("/users/admin/outside-sends");
    return r.data?.holding === true;
  } catch (e) {
    serverError(e, "read the approval setting");
  }
}

export async function setHoldingOutsideSends(
  holding: boolean,
): Promise<boolean> {
  try {
    const r = await authApi.put("/users/admin/outside-sends", { holding });
    return r.data?.holding === true;
  } catch (e) {
    serverError(e, "change the approval setting");
  }
}
