import { buildSkynetFileUrl } from "../file-url";

/** Host segment of a held send's file address (matches the backend's). */
export const HELD_SEND_FILE_HOST = ".held-send";

export function heldFileUrl(id: string, slot: string, name: string): string {
  const safe = name.replace(/[/\\]/g, "_") || "file";
  return buildSkynetFileUrl(HELD_SEND_FILE_HOST, `/${id}/${slot}/${safe}`);
}
