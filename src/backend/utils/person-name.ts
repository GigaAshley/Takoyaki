/**
 * person-name — each person's own name, shown wherever the app presents them.
 *
 * The username is what a person logs in with; the name is how they're shown.
 * Everything keyed on a person (access, sharing, files, the people list's
 * matching) stays on the username — only labels use the name. An account
 * with no name (null) shows its username everywhere, exactly as before names
 * existed.
 *
 * A name is set by the person (account card), by an admin, when an account
 * is created (required there), or from a sign-on provider at first login.
 * Once set it can be changed but not cleared.
 *
 * The person's relay display name follows the name. A relay that can't be
 * reached never blocks saving: the name saves in the app, and the relay is
 * brought into line on the next save or at the next startup
 * (reconcileRelayDisplayNames).
 */

import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "../database/db/index.js";
import { users } from "../database/db/schema.js";
import { setUserDisplayName } from "../matrix/matrix-admin-client.js";
import { authLogger } from "./logger.js";
import { DatabaseSaveTrigger } from "./database-save-trigger.js";

export const MAX_PERSON_NAME_LENGTH = 100;

/**
 * The name as it's stored — one plain line (control characters become
 * spaces, runs of spaces collapse), trimmed — or null when `value` isn't a
 * usable name (not a string, empty after trimming, or too long).
 */
export function normalizePersonName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length === 0 || name.length > MAX_PERSON_NAME_LENGTH) return null;
  return name;
}

/** What to show for a person: their name, or their username without one. */
export function personLabel(username: string, displayName: string | null | undefined): string {
  return displayName && displayName.trim() ? displayName : username;
}

/**
 * Labels for a set of people, keyed by username: a person's name, with the
 * username added ("Sam Lee (slee)") when someone else in the set shows the
 * same name, so two people are never indistinguishable. People without a
 * name are left out — callers show the username for them.
 */
export function personLabels(
  people: ReadonlyArray<{ username: string; displayName?: string | null }>,
): Record<string, string> {
  const shown = new Map<string, number>();
  for (const p of people) {
    const label = personLabel(p.username, p.displayName).toLowerCase();
    shown.set(label, (shown.get(label) ?? 0) + 1);
  }
  const out: Record<string, string> = {};
  for (const p of people) {
    if (!p.displayName || !p.displayName.trim()) continue;
    const clash = (shown.get(p.displayName.toLowerCase()) ?? 0) > 1;
    out[p.username] = clash ? `${p.displayName} (${p.username})` : p.displayName;
  }
  return out;
}

// One relay update at a time per person, so two quick saves can't land on
// the relay out of order; each update reads the name as saved when it runs.
const relaySyncs = new Map<string, Promise<unknown>>();

function queueRelaySync(userId: string): void {
  const next = (relaySyncs.get(userId) ?? Promise.resolve()).then(() => syncRelayDisplayName(userId));
  relaySyncs.set(userId, next);
  void next.finally(() => {
    if (relaySyncs.get(userId) === next) relaySyncs.delete(userId);
  });
}

/** Make the person's relay display name match their name. Never throws. */
export async function syncRelayDisplayName(userId: string): Promise<boolean> {
  try {
    const row = await db
      .select({ mxid: users.mxid, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    const person = row[0];
    if (!person?.mxid || !person.displayName) return false;
    const result = await setUserDisplayName(person.mxid, person.displayName);
    if (result.ok === false) {
      authLogger.warn("Couldn't update the relay display name to the person's name", {
        operation: "person_name_relay_sync_failed",
        userId,
        mxid: person.mxid,
        status: result.status,
        error: result.error,
      });
      return false;
    }
    authLogger.info("Relay display name follows the person's name", {
      operation: "person_name_relay_synced",
      userId,
      mxid: person.mxid,
    });
    return true;
  } catch (err) {
    authLogger.warn("Relay display name sync threw", {
      operation: "person_name_relay_sync_failed",
      userId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return false;
  }
}

/**
 * At startup: bring every named person's relay display name into line, so a
 * name saved while the relay was down still reaches it. Sequential and
 * best-effort; never throws.
 */
export async function reconcileRelayDisplayNames(): Promise<void> {
  let rows: Array<{ id: string }>;
  try {
    rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(isNotNull(users.mxid), isNotNull(users.displayName)));
  } catch (err) {
    authLogger.warn("Couldn't list named people for the relay display name check", {
      operation: "person_name_relay_reconcile_failed",
      error: err instanceof Error ? err.message : "unknown",
    });
    return;
  }
  let synced = 0;
  for (const r of rows) {
    if (await syncRelayDisplayName(r.id)) synced++;
  }
  authLogger.info("Relay display names checked against people's names", {
    operation: "person_name_relay_reconciled",
    people: rows.length,
    synced,
  });
}

export type SetPersonNameResult =
  | { status: "no_such_person" }
  | { status: "invalid" }
  | { status: "set"; displayName: string; changed: boolean };

/**
 * Set a person's name. An unusable name (empty, too long) is refused — a
 * name can be changed but never cleared. A change is saved to disk at once
 * and sent on to the relay in the background; a relay failure never fails
 * the save.
 */
export async function setPersonName(userId: string, value: unknown, reason: string): Promise<SetPersonNameResult> {
  const name = normalizePersonName(value);
  if (name === null) return { status: "invalid" };
  const row = await db
    .select({ displayName: users.displayName })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (row.length === 0) return { status: "no_such_person" };
  if (row[0].displayName === name) {
    // Nothing to save, but a relay update that failed earlier gets another go.
    queueRelaySync(userId);
    return { status: "set", displayName: name, changed: false };
  }
  await db.update(users).set({ displayName: name }).where(eq(users.id, userId));
  try {
    await DatabaseSaveTrigger.forceSave(reason);
  } catch (saveError) {
    authLogger.error("Failed to persist person name change to disk", saveError, {
      operation: "person_name_save_failed",
      userId,
    });
  }
  authLogger.info("Person name changed", { operation: reason, userId, hadName: row[0].displayName !== null });
  queueRelaySync(userId);
  return { status: "set", displayName: name, changed: true };
}
