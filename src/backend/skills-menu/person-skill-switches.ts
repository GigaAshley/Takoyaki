// The app's own skills meant for people (`for-people: true`) show in each
// person's Skills menu unless that person switched them off. The switch is a
// preference on the person's account — never a change to the skill file,
// which the distributor owns — so it reaches every machine they use and no
// update can undo it. Stored as a JSON list of skill names; no record = all on.

import { eq } from "drizzle-orm";
import { db, DatabaseSaveTrigger } from "../database/db/index.js";
import { userPreferences, users } from "../database/db/schema.js";
import { databaseLogger } from "../utils/logger.js";

export const SKILLS_SWITCHED_OFF_MAX = 500;

export function parseSwitchedOff(raw: string | null | undefined): string[] {
  if (raw == null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

export class TooManySwitchedOffError extends Error {
  constructor() {
    super(`at most ${SKILLS_SWITCHED_OFF_MAX} skills can be switched off`);
    this.name = "TooManySwitchedOffError";
  }
}

/**
 * The new stored list after switching `skill` on or off, or null when
 * unchanged. Throws TooManySwitchedOffError rather than quietly switching an
 * older one back on.
 */
export function applySwitch(raw: string | null | undefined, skill: string, on: boolean): string | null {
  const current = parseSwitchedOff(raw);
  const has = current.includes(skill);
  if (on ? !has : has) return null;
  if (!on && current.length >= SKILLS_SWITCHED_OFF_MAX) throw new TooManySwitchedOffError();
  const next = on ? current.filter((n) => n !== skill) : [...current, skill];
  return JSON.stringify(next);
}

function readRow(userId: string): { exists: boolean; raw: string | null } {
  const row = db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).all()[0];
  return { exists: row !== undefined, raw: row?.skillsSwitchedOff ?? null };
}

export async function skillsSwitchedOff(userId: string): Promise<Set<string>> {
  return new Set(parseSwitchedOff(readRow(userId).raw));
}

export async function userHasPhone(userId: string): Promise<boolean> {
  const row = db.select().from(users).where(eq(users.id, userId)).all()[0];
  return typeof row?.phoneE164 === "string" && row.phoneE164.length > 0;
}

/** Switch one of the app's own skills on or off in this person's menu. */
export async function setSkillSwitch(userId: string, skill: string, on: boolean): Promise<void> {
  const { exists, raw } = readRow(userId);
  const next = applySwitch(raw, skill, on);
  if (next === null) return;
  const updatedAt = new Date().toISOString();
  if (exists) {
    db.update(userPreferences).set({ skillsSwitchedOff: next, updatedAt }).where(eq(userPreferences.userId, userId)).run();
  } else {
    db.insert(userPreferences).values({ userId, skillsSwitchedOff: next, updatedAt }).run();
  }
  try {
    await DatabaseSaveTrigger.forceSave("skill-switch");
  } catch (err) {
    databaseLogger.warn("Force-save after skill switch failed", {
      operation: "skill_switch_save_failed",
      userId,
      error: err instanceof Error ? err.message : "Unknown error",
    });
  }
}
