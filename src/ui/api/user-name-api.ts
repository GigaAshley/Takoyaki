/**
 * Person name — the name a person is shown by (the username stays the login).
 *
 *   PUT /users/me/name   → { displayName }   (body: { name })
 *   PUT /users/:id/name  → { displayName }   admin (body: { name })
 *
 * A name can be changed but not cleared; an empty one is refused.
 */

import { authApi, handleApiError } from "@/main-axios";

export const MAX_PERSON_NAME_LENGTH = 100;

/** The name as the server will store it: one line, spaces collapsed, trimmed. */
export function normalizePersonName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/** A name to show for a person: their name, or their username without one. */
export function personLabel(username: string, displayName: string | null | undefined): string {
  return displayName && displayName.trim() ? displayName : username;
}

/** Fired with the new name when the signed-in person's name changes from
 *  somewhere other than their account card (an admin renaming themselves),
 *  so the sidebar footer follows. */
export const MY_NAME_CHANGED_EVENT = "skynet:my-name-changed";

export function announceMyNameChanged(name: string): void {
  window.dispatchEvent(new CustomEvent<string>(MY_NAME_CHANGED_EVENT, { detail: name }));
}

export async function setMyName(name: string): Promise<string> {
  try {
    const response = await authApi.put("/users/me/name", { name });
    return (response.data as { displayName: string }).displayName;
  } catch (error) {
    handleApiError(error, "save your name");
  }
}

export async function setUserName(userId: string, name: string): Promise<string> {
  try {
    const response = await authApi.put(`/users/${encodeURIComponent(userId)}/name`, { name });
    return (response.data as { displayName: string }).displayName;
  } catch (error) {
    handleApiError(error, "save the name");
  }
}
