/**
 * models/routes.ts — Admin → Models. Mounted on the /users router; every
 * route is admin-only.
 *
 *   GET    /users/admin/models                 every slot and what it's set to
 *   GET    /users/admin/models/:slot/options   the provider's current models (or the slot's fixed set)
 *   PUT    /users/admin/models/:slot           { model } — the admin's choice
 *   DELETE /users/admin/models/:slot           back to the default
 *   POST   /users/admin/models/:slot/try       { model } — one tiny real request
 *
 * A choice applies at once (choices.ts keeps it in memory); nothing restarts.
 */

import type { Request, RequestHandler, Response, Router } from "express";
import type { AuthenticatedRequest } from "../../types/index.js";
import { systemLogger } from "../utils/logger.js";
import { GROUP_LABELS, MODEL_SLOTS, PROVIDER_LABELS, findSlot, type ModelSlot } from "./catalog.js";
import {
  chosenModel,
  clearModelChoice,
  isValidModelName,
  modelFor,
  modelSource,
  setModelChoice,
} from "./choices.js";
import { canTry, listSlotModels, slotInUse, trySlotModel } from "./provider-calls.js";

/**
 * The model the server's own settings name for a slot, if any: TTS_MODEL /
 * STT_MODEL, which belong to the selected voice provider only.
 */
export function serverSettingFor(slot: ModelSlot): string | undefined {
  // Only the hosted HTTP voice providers read TTS_MODEL / STT_MODEL; Amazon
  // Polly and Nova Sonic never do.
  if (slot.provider === "polly" || slot.provider === "bedrock") return undefined;
  const selected = (name: string, fallback: string) => (process.env[name]?.trim().toLowerCase() || fallback);
  if (slot.group === "read-aloud" && selected("TTS_PROVIDER", "polly") === slot.id.replace(/^tts-/, "")) {
    return process.env.TTS_MODEL?.trim() || undefined;
  }
  if (slot.group === "speech-to-text" && selected("STT_PROVIDER", "bedrock") === slot.id.replace(/^stt-/, "")) {
    return process.env.STT_MODEL?.trim() || undefined;
  }
  return undefined;
}

export interface ModelRow {
  id: string;
  group: string;
  groupLabel: string;
  label: string;
  provider: string;
  providerLabel: string;
  /** The model in effect. */
  model: string;
  /** Where it comes from: an admin's choice, the server's settings, or the default. */
  source: "admin" | "server" | "default";
  defaultModel: string;
  inUse: boolean;
  /** null when Try is available; otherwise why not. */
  tryUnavailable: string | null;
  /** The slot's fixed set of choices (no live list), if it has one. */
  fixedOptions: string[] | null;
  changedAt: string | null;
}

export async function modelRow(slot: ModelSlot): Promise<ModelRow> {
  const server = serverSettingFor(slot);
  const can = await canTry(slot);
  return {
    id: slot.id,
    group: slot.group,
    groupLabel: GROUP_LABELS[slot.group],
    label: slot.label,
    provider: slot.provider,
    providerLabel: PROVIDER_LABELS[slot.provider],
    model: modelFor(slot.id, server),
    source: modelSource(slot.id, server),
    defaultModel: slot.default,
    inUse: await slotInUse(slot),
    tryUnavailable: can.ok === false ? can.why : null,
    fixedOptions: slot.fixedOptions ? [...slot.fixedOptions] : null,
    changedAt: chosenModel(slot.id)?.updatedAt ?? null,
  };
}

export function registerModelsAdminRoutes(router: Router, requireAdmin: RequestHandler): void {
  const actor = (req: Request) => (req as AuthenticatedRequest).userId;
  const slotOf = (req: Request, res: Response): ModelSlot | null => {
    const raw = req.params.slot;
    const slot = findSlot(Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? ""));
    if (!slot) res.status(404).json({ error: "No such model" });
    return slot ?? null;
  };
  const readModel = (req: Request, res: Response): string | null => {
    const value = (req.body as { model?: unknown } | undefined)?.model;
    const model = typeof value === "string" ? value.trim() : "";
    if (!isValidModelName(model)) {
      res.status(400).json({ error: "That isn't a model name: use the provider's name for it, like gpt-image-2.6-flare." });
      return null;
    }
    return model;
  };
  const failed = (res: Response, err: unknown, what: string) => {
    systemLogger.error(`Admin models: failed to ${what}`, err, { operation: "admin_models_failed", what });
    res.status(500).json({ error: `Failed to ${what}` });
  };

  router.get("/admin/models", requireAdmin, async (_req, res) => {
    try {
      res.json({ models: await Promise.all(MODEL_SLOTS.map(modelRow)) });
    } catch (err) {
      failed(res, err, "list the models");
    }
  });

  router.get("/admin/models/:slot/options", requireAdmin, async (req, res) => {
    try {
      const slot = slotOf(req, res);
      if (!slot) return;
      res.json(await listSlotModels(slot.id));
    } catch (err) {
      failed(res, err, "read the provider's models");
    }
  });

  router.put("/admin/models/:slot", requireAdmin, async (req, res) => {
    try {
      const slot = slotOf(req, res);
      if (!slot) return;
      const model = readModel(req, res);
      if (model === null) return;
      const before = modelFor(slot.id, serverSettingFor(slot));
      await setModelChoice(slot.id, model, actor(req));
      systemLogger.info("Admin models: model chosen", {
        operation: "admin_models_set",
        slot: slot.id,
        from: before,
        to: model,
        actorId: actor(req),
      });
      res.json({ model: await modelRow(slot) });
    } catch (err) {
      failed(res, err, "save the model");
    }
  });

  router.delete("/admin/models/:slot", requireAdmin, async (req, res) => {
    try {
      const slot = slotOf(req, res);
      if (!slot) return;
      const before = modelFor(slot.id, serverSettingFor(slot));
      await clearModelChoice(slot.id);
      systemLogger.info("Admin models: back to default", {
        operation: "admin_models_cleared",
        slot: slot.id,
        from: before,
        to: modelFor(slot.id, serverSettingFor(slot)),
        actorId: actor(req),
      });
      res.json({ model: await modelRow(slot) });
    } catch (err) {
      failed(res, err, "go back to the default");
    }
  });

  router.post("/admin/models/:slot/try", requireAdmin, async (req, res) => {
    try {
      const slot = slotOf(req, res);
      if (!slot) return;
      const model = readModel(req, res);
      if (model === null) return;
      res.json(await trySlotModel(slot.id, model));
    } catch (err) {
      failed(res, err, "try the model");
    }
  });
}
