/**
 * "The provider no longer offers this model" — how the app shows it.
 *
 * The server answers a failure caused by a gone model with
 * `{ reason: "model_gone", slot, message }` (src/backend/models/gone.ts).
 * Everyone sees the message; an admin also gets a way straight to that
 * model's row in Admin → Models.
 */

import { toast } from "sonner";

export interface ModelGone {
  slot: string;
  message: string;
}

/** The gone-model details in a server answer's body, or null. */
export function modelGoneFrom(body: unknown): ModelGone | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { reason?: unknown; slot?: unknown; message?: unknown };
  if (b.reason !== "model_gone" || typeof b.slot !== "string" || typeof b.message !== "string") return null;
  return { slot: b.slot, message: b.message };
}

/** An Error carrying the gone-model details, so callers can show the link. */
export class ModelGoneError extends Error {
  readonly slot: string;
  constructor(gone: ModelGone) {
    super(gone.message);
    this.name = "ModelGoneError";
    this.slot = gone.slot;
  }
}

let viewerAdmin = false;

/** Kept current by the app shell once it knows who's signed in. */
export function setViewerIsAdmin(isAdmin: boolean): void {
  viewerAdmin = isAdmin;
}

export function viewerIsAdmin(): boolean {
  return viewerAdmin;
}

/** Window event the conversation list answers by opening Admin → Models on `slot`. */
export const OPEN_ADMIN_MODELS_EVENT = "app:open-admin-models";

export function openAdminModels(slot: string): void {
  window.dispatchEvent(new CustomEvent<{ slot: string }>(OPEN_ADMIN_MODELS_EVENT, { detail: { slot } }));
}

/** A notice saying what isn't working and why; admins get "Change model". */
export function notifyModelGone(title: string, gone: ModelGone): void {
  toast.error(title, {
    description: gone.message,
    duration: 12_000,
    ...(viewerIsAdmin() ? { action: { label: "Change model", onClick: () => openAdminModels(gone.slot) } } : {}),
  });
}

/**
 * Where the message already shows inline (dictation, the new-role picture):
 * admins also get the notice with its "Change model" action.
 */
export function offerAdminModelFix(title: string, gone: ModelGone): void {
  if (viewerIsAdmin()) notifyModelGone(title, gone);
}
