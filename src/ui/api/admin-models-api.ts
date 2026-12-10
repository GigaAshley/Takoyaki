/**
 * Admin → Models — which outside AI model each feature uses.
 * Backing routes: src/backend/models/routes.ts.
 */

import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";

export interface AdminModelRow {
  id: string;
  group: string;
  groupLabel: string;
  label: string;
  provider: string;
  providerLabel: string;
  /** The model in effect. */
  model: string;
  /** An admin's choice, the server's own settings, or the default. */
  source: "admin" | "server" | "default";
  defaultModel: string;
  inUse: boolean;
  /** null when Try is available; otherwise why not. */
  tryUnavailable: string | null;
  /** The slot's fixed choices when the provider has no list to ask. */
  fixedOptions: string[] | null;
  changedAt: string | null;
}

export type AdminModelOptions =
  | { ok: true; models: string[]; live: boolean }
  | { ok: false; message: string; models: string[] };

export type AdminModelTry = { ok: true; detail: string } | { ok: false; gone: boolean; message: string };

const BASE = "/users/admin/models";
const enc = encodeURIComponent;

/** A 400 carries the reason in words (e.g. not a model name); keep it. */
function withReason(error: unknown, operation: string): never {
  if (axios.isAxiosError(error) && error.response?.status === 400) {
    const message = (error.response.data as { error?: unknown } | undefined)?.error;
    if (typeof message === "string" && message) throw new Error(message);
  }
  handleApiError(error, operation);
}

export async function listAdminModels(): Promise<AdminModelRow[]> {
  try {
    return ((await authApi.get(BASE)).data as { models: AdminModelRow[] }).models;
  } catch (error) {
    handleApiError(error, "list models");
  }
}

export async function getAdminModelOptions(slot: string): Promise<AdminModelOptions> {
  try {
    return (await authApi.get(`${BASE}/${enc(slot)}/options`, { timeout: 70_000 })).data as AdminModelOptions;
  } catch (error) {
    handleApiError(error, "read the provider's models");
  }
}

export async function setAdminModel(slot: string, model: string): Promise<AdminModelRow> {
  try {
    return ((await authApi.put(`${BASE}/${enc(slot)}`, { model })).data as { model: AdminModelRow }).model;
  } catch (error) {
    withReason(error, "save the model");
  }
}

export async function resetAdminModel(slot: string): Promise<AdminModelRow> {
  try {
    return ((await authApi.delete(`${BASE}/${enc(slot)}`)).data as { model: AdminModelRow }).model;
  } catch (error) {
    handleApiError(error, "go back to the default");
  }
}

export async function tryAdminModel(slot: string, model: string): Promise<AdminModelTry> {
  try {
    // A test picture can take most of a minute.
    return (await authApi.post(`${BASE}/${enc(slot)}/try`, { model }, { timeout: 90_000 })).data as AdminModelTry;
  } catch (error) {
    withReason(error, "try the model");
  }
}
