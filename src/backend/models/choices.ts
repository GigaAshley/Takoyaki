/**
 * models/choices.ts — which model each slot uses right now.
 *
 * An admin's choice (Admin → Models) wins; else a server setting that names
 * one, where the slot has one (TTS_MODEL / STT_MODEL for the selected voice
 * provider); else the slot's default from catalog.ts. A slot nobody chose
 * follows the default, so a new default in a later version reaches it.
 *
 * Choices are kept in the agent-services settings table under the service
 * name "models" (one row per slot) and mirrored in memory, so the code that
 * calls a provider reads them synchronously. loadModelChoices() fills the
 * mirror at startup; a change made here updates it at once — no restart.
 */

import { getDb } from "../database/db/index.js";
import { agentServiceSettings } from "../database/db/schema.js";
import { eq } from "drizzle-orm";
import { clearSetting, setSetting } from "../agent-services/admin/settings-store.js";
import { systemLogger } from "../utils/logger.js";
import { findSlot, slotDefault } from "./catalog.js";

/** Settings-table service name the choices are stored under. */
export const MODEL_CHOICES_SERVICE = "models";

/** Longest model name accepted. */
export const MAX_MODEL_NAME_LENGTH = 200;

/**
 * What a model name may contain: every provider's ids fit (letters, digits,
 * and . _ - : / @ +). Keeps a name from carrying markup into a phone call's
 * script or anything else it's sent in.
 */
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/;

export function isValidModelName(name: string): boolean {
  return name.length <= MAX_MODEL_NAME_LENGTH && MODEL_NAME_PATTERN.test(name);
}

export interface ModelChoice {
  model: string;
  updatedAt: string;
  updatedBy: string | null;
}

const chosen = new Map<string, ModelChoice>();

/** Fill the in-memory mirror from the database. Never throws. */
export async function loadModelChoices(): Promise<void> {
  try {
    const rows = await getDb()
      .select()
      .from(agentServiceSettings)
      .where(eq(agentServiceSettings.service, MODEL_CHOICES_SERVICE));
    chosen.clear();
    for (const r of rows) {
      if (!findSlot(r.name) || !isValidModelName(r.value)) continue;
      chosen.set(r.name, { model: r.value, updatedAt: r.updatedAt, updatedBy: r.updatedBy ?? null });
    }
    systemLogger.info("Model choices loaded", { operation: "model_choices_loaded", count: chosen.size });
  } catch (err) {
    systemLogger.warn("Model choices couldn't be loaded — every slot uses its default", {
      operation: "model_choices_load_failed",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** The admin's choice for a slot, or null when it follows the default. */
export function chosenModel(slotId: string): ModelChoice | null {
  return chosen.get(slotId) ?? null;
}

/**
 * The model a slot uses now. `serverSetting` is a model named by the
 * server's own settings for this slot (or undefined), which only counts
 * when no admin choice exists.
 */
export function modelFor(slotId: string, serverSetting?: string): string {
  return chosen.get(slotId)?.model ?? (serverSetting?.trim() || slotDefault(slotId));
}

/** Whether a slot's model comes from an admin, the server's settings, or the default. */
export function modelSource(slotId: string, serverSetting?: string): "admin" | "server" | "default" {
  if (chosen.has(slotId)) return "admin";
  return serverSetting?.trim() ? "server" : "default";
}

export async function setModelChoice(slotId: string, model: string, by: string | null): Promise<void> {
  if (!findSlot(slotId)) throw new Error(`unknown model slot ${slotId}`);
  if (!isValidModelName(model)) throw new Error(`not a model name: ${model}`);
  await setSetting(MODEL_CHOICES_SERVICE, slotId, model, by);
  chosen.set(slotId, { model, updatedAt: new Date().toISOString(), updatedBy: by });
}

/** Back to the default (or the server's setting). */
export async function clearModelChoice(slotId: string): Promise<void> {
  await clearSetting(MODEL_CHOICES_SERVICE, slotId);
  chosen.delete(slotId);
}

/** Tests: forget every choice without touching the database. */
export function resetModelChoicesForTests(entries: Record<string, string> = {}): void {
  chosen.clear();
  for (const [slot, model] of Object.entries(entries)) {
    chosen.set(slot, { model, updatedAt: new Date(0).toISOString(), updatedBy: null });
  }
}
