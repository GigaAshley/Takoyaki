/**
 * Preferences → Services — frontend client for connected accounts: the
 * services an admin has given this person a level for, and connecting their
 * own account to each.
 *
 *   GET    /users/me/services                      → { services }
 *   POST   /users/me/services/:service/connect     → { url } ("confirm it's you" first)
 *   DELETE /users/me/services/:service/connection  → { ok, removed }
 *
 * Backing routes: src/backend/agent-services/accounts/routes.ts.
 */

import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";

export type MyServiceState = "not_connected" | "connected" | "needs_reconnect" | "reconnect_for_more" | "revoked";

export interface MyService {
  service: string;
  title: string;
  provider: string;
  providerTitle: string;
  level: string;
  levelLabel: string;
  /** False until an admin has finished setting it up. */
  ready: boolean;
  state: MyServiceState;
  address: string | null;
  connectedAt: string | null;
}

const enc = encodeURIComponent;

/** The server's own words for a refusal (403/409/429), which the shared handler replaces. */
function refusal(error: unknown, operation: string): never {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    const message = (error.response?.data as { error?: unknown } | undefined)?.error;
    if ((status === 403 || status === 409 || status === 429) && typeof message === "string" && message) {
      throw new Error(message);
    }
  }
  handleApiError(error, operation);
}

export async function listMyServices(): Promise<MyService[]> {
  try {
    return ((await authApi.get("/users/me/services")).data as { services: MyService[] }).services;
  } catch (error) {
    handleApiError(error, "list services");
  }
}

/** The provider's approval page to send the person to. */
export async function startConnect(service: string): Promise<string> {
  try {
    return ((await authApi.post(`/users/me/services/${enc(service)}/connect`)).data as { url: string }).url;
  } catch (error) {
    refusal(error, "start connecting");
  }
}

export async function disconnectService(service: string): Promise<void> {
  try {
    await authApi.delete(`/users/me/services/${enc(service)}/connection`);
  } catch (error) {
    handleApiError(error, "disconnect");
  }
}
