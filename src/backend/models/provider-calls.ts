/**
 * models/provider-calls.ts — what Admin → Models asks providers: which
 * models they offer right now (the picker's list), and whether a model
 * actually works (Try: one tiny real request).
 *
 * Keys: a slot uses the key its feature uses. Role and agent pictures and
 * the app's voice features read the server's environment; the agents'
 * picture and speech services keep their own keys (Admin → Services). A
 * provider's list can be read with any key for that provider.
 */

import { getKeyStore } from "../agent-services/admin/key-store.js";
import { effectiveSettings } from "../agent-services/admin/settings-store.js";
import { STT_SETTINGS } from "../agent-services/services/stt/setup.js";
import { synthesizeToPcm } from "../voice/polly-adapter.js";
import { transcribeNovaSonic } from "../voice/nova-sonic-adapter.js";
import { speakOnceWithModel } from "../voice/tts-http-providers.js";
import { transcribeWithModel } from "../voice/stt-http-providers.js";
import { TtsHttpError } from "../voice/tts-errors.js";
import { SttHttpError } from "../voice/stt-errors.js";
import { systemLogger } from "../utils/logger.js";
import { findSlot, type ModelProvider, type ModelSlot } from "./catalog.js";
import { ModelGoneError, isAwsModelGoneError, isModelGoneResponse } from "./gone.js";

/** Whole-request bound for a list or a Try (an image render takes up to ~30s). */
const CALL_TIMEOUT_MS = 60_000;

const ENV_KEY: Partial<Record<ModelProvider, string>> = {
  openai: "OPENAI_API_KEY",
  elevenlabs: "ELEVENLABS_API_KEY",
  gemini: "GEMINI_API_KEY",
  mistral: "MISTRAL_API_KEY",
  groq: "GROQ_API_KEY",
};

const env = (name: string): string | null => process.env[name]?.trim() || null;

async function serviceKey(service: string, name: string): Promise<string | null> {
  try {
    return (await getKeyStore().get(service, name))?.trim() || null;
  } catch {
    return null;
  }
}

/** The key a slot's feature uses, or null. Amazon and Twilio slots have none. */
export async function slotKey(slot: ModelSlot): Promise<string | null> {
  const name = ENV_KEY[slot.provider];
  if (!name) return null;
  if (slot.id === "image-service") return serviceKey("image-gen", name);
  if (slot.group === "speech-to-text") return env(name) ?? (await serviceKey("stt", name));
  return env(name);
}

/** Any key for the provider, for reading its model list. */
async function anyProviderKey(provider: ModelProvider): Promise<string | null> {
  const name = ENV_KEY[provider];
  if (!name) return null;
  return (
    env(name) ??
    (provider === "openai" ? await serviceKey("image-gen", name) : null) ??
    (await serviceKey("stt", name))
  );
}

/** Whether a slot can be tried here: its provider is reachable with what this instance has. */
export async function canTry(slot: ModelSlot): Promise<{ ok: true } | { ok: false; why: string }> {
  if (slot.noTry) return { ok: false, why: slot.noTry };
  if (slot.provider === "polly" || slot.provider === "bedrock") return { ok: true };
  return (await slotKey(slot)) ? { ok: true } : { ok: false, why: "No key for this provider is set up here." };
}

/**
 * Whether this instance uses the slot's feature with that provider: the
 * voice provider or its backup (server settings, Polly / Nova Sonic when
 * unset), the agents' speech service's provider or backup, a key for the
 * picture features, Twilio set up for phone calls.
 */
export async function slotInUse(slot: ModelSlot): Promise<boolean> {
  const pick = (name: string, fallback: string) => (process.env[name]?.trim().toLowerCase() || fallback);
  switch (slot.group) {
    case "pictures":
      return (await slotKey(slot)) !== null;
    case "read-aloud": {
      const id = slot.id.replace(/^tts-/, "");
      return pick("TTS_PROVIDER", "polly") === id || pick("TTS_FALLBACK_PROVIDER", "none") === id;
    }
    case "speech-to-text": {
      const id = slot.id.replace(/^stt-/, "");
      if (pick("STT_PROVIDER", "bedrock") === id || pick("STT_FALLBACK_PROVIDER", "none") === id) return true;
      try {
        const s = await effectiveSettings("stt", STT_SETTINGS);
        return s.provider === id || s.backup === id;
      } catch {
        return false;
      }
    }
    case "phone":
      return (await serviceKey("agent-phone", "TWILIO_ACCOUNT_SID")) !== null;
  }
}

// --- Live model lists ---------------------------------------------------------

export type ModelListResult =
  | { ok: true; models: string[]; live: boolean }
  | { ok: false; message: string; models: string[] };

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${res.status}: ${providerMessage(text)}`);
  return JSON.parse(text) as unknown;
}

const ids = (list: unknown, field: string): string[] =>
  Array.isArray(list) ? list.map((m) => (m as Record<string, unknown>)[field]).filter((v): v is string => typeof v === "string") : [];

/**
 * ElevenLabs has no list of its speech-to-text models; asked to use a model
 * that doesn't exist, it answers with the ones it has. That answer is the list.
 */
async function elevenLabsSttModels(key: string): Promise<string[]> {
  const form = new FormData();
  form.append("model_id", "list-models");
  form.append("file", new Blob([new Uint8Array(silentWav(0.1))], { type: "audio/wav" }), "probe.wav");
  const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": key },
    body: form,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  const text = await res.text();
  const listed = /Available models:(.*)/i.exec(text)?.[1] ?? "";
  const models = [...listed.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (models.length === 0) throw new Error(`${res.status}: ${providerMessage(text)}`);
  return models;
}

async function liveModels(slot: ModelSlot, key: string): Promise<string[]> {
  switch (slot.provider) {
    case "openai":
      return ids(((await getJson("https://api.openai.com/v1/models", { Authorization: `Bearer ${key}` })) as { data?: unknown }).data, "id");
    case "groq":
      return ids(((await getJson("https://api.groq.com/openai/v1/models", { Authorization: `Bearer ${key}` })) as { data?: unknown }).data, "id");
    case "mistral": {
      const data = ((await getJson("https://api.mistral.ai/v1/models", { Authorization: `Bearer ${key}` })) as { data?: unknown }).data;
      const out = new Set<string>();
      for (const m of Array.isArray(data) ? data : []) {
        const r = m as { id?: unknown; aliases?: unknown };
        if (typeof r.id === "string") out.add(r.id);
        if (Array.isArray(r.aliases)) for (const a of r.aliases) if (typeof a === "string") out.add(a);
      }
      return [...out];
    }
    case "gemini": {
      const json = (await getJson("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", {
        "x-goog-api-key": key,
      })) as { models?: unknown };
      return ids(json.models, "name").map((n) => n.replace(/^models\//, ""));
    }
    case "elevenlabs":
      if (slot.group === "speech-to-text") return elevenLabsSttModels(key);
      return ids(await getJson("https://api.elevenlabs.io/v1/models", { "xi-api-key": key }), "model_id");
    default:
      return [];
  }
}

/** The models a slot can pick from: the provider's live list, or its fixed set. */
export async function listSlotModels(slotId: string): Promise<ModelListResult> {
  const slot = findSlot(slotId);
  if (!slot) return { ok: false, message: "No such model", models: [] };
  if (slot.fixedOptions) return { ok: true, models: [...slot.fixedOptions], live: false };
  const key = await anyProviderKey(slot.provider);
  if (!key) return { ok: false, message: "No key for this provider is set up here, so its list can't be read.", models: [] };
  try {
    const models = [...new Set(await liveModels(slot, key))].sort((a, b) => a.localeCompare(b));
    return { ok: true, models, live: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    systemLogger.warn("Admin models: couldn't read a provider's model list", {
      operation: "admin_models_list_failed",
      slot: slot.id,
      provider: slot.provider,
      error: message.slice(0, 300),
    });
    return { ok: false, message: `The provider's list couldn't be read (${message.slice(0, 200)}).`, models: [] };
  }
}

// --- Try ----------------------------------------------------------------------

export type TryResult = { ok: true; detail: string } | { ok: false; gone: boolean; message: string };

/** The provider's own words from an error body (JSON message fields), else the body. */
export function providerMessage(body: string): string {
  try {
    const j = JSON.parse(body) as Record<string, unknown>;
    const pick = (v: unknown): string | null => {
      if (typeof v === "string") return v;
      if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        return pick(o.message) ?? pick(o.detail) ?? pick(o.error);
      }
      return null;
    };
    const m = pick(j.error) ?? pick(j.detail) ?? pick(j.message);
    if (m) return m.slice(0, 300);
  } catch {
    // not JSON
  }
  return body.replace(/\s+/g, " ").trim().slice(0, 300);
}

/** Mono 16 kHz 16-bit WAV of silence, `seconds` long. */
function silentWav(seconds: number): Buffer {
  const samples = Math.round(16000 * seconds);
  const b = Buffer.alloc(44 + samples * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples * 2, 40);
  return b;
}

async function postJson(url: string, key: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  return { status: res.status, text: await res.text() };
}

const failedHttp = (model: string, status: number, body: string): TryResult => ({
  ok: false,
  gone: isModelGoneResponse(model, status, body),
  message: `${status}: ${providerMessage(body)}`,
});

async function runTry(slot: ModelSlot, model: string, key: string | null): Promise<TryResult> {
  try {
    switch (slot.id) {
      case "avatar-image":
      case "image-service": {
        const r = await postJson("https://api.openai.com/v1/images/generations", key!, {
          model,
          prompt: "A small plain blue circle on a white background.",
          n: 1,
          size: "1024x1024",
          quality: "low",
        });
        return r.status < 300 ? { ok: true, detail: "Made a test picture." } : failedHttp(model, r.status, r.text);
      }
      case "avatar-drafter": {
        const r = await postJson("https://api.openai.com/v1/chat/completions", key!, {
          model,
          messages: [{ role: "user", content: "Reply with the word OK." }],
          max_completion_tokens: 16,
        });
        return r.status < 300 ? { ok: true, detail: "Got a written answer." } : failedHttp(model, r.status, r.text);
      }
      case "tts-elevenlabs":
      case "tts-gemini":
        await speakOnceWithModel(slot.provider as "elevenlabs" | "gemini", model, "Hello.");
        return { ok: true, detail: "Spoke a test word." };
      case "tts-polly":
        (await synthesizeToPcm("Hello.", "Joanna", model)).destroy();
        return { ok: true, detail: "Spoke a test word." };
      case "stt-elevenlabs":
      case "stt-mistral":
      case "stt-groq":
      case "stt-openai":
        await transcribeWithModel(slot.provider as "elevenlabs" | "mistral" | "groq" | "openai", model, {
          audio: silentWav(1),
          mimetype: "audio/wav",
          ext: "wav",
          env: { ...process.env, [ENV_KEY[slot.provider]!]: key ?? "" },
        });
        return { ok: true, detail: "Transcribed a test clip." };
      case "stt-bedrock":
        await transcribeNovaSonic(Buffer.alloc(16000 * 2 * 3), undefined, model);
        return { ok: true, detail: "Transcribed a test clip." };
      default:
        return { ok: false, gone: false, message: slot.noTry ?? "This model can't be tried here." };
    }
  } catch (err) {
    // A gone model arrives already classified, its provider's answer as the cause.
    const cause = err instanceof ModelGoneError ? (err as { cause?: unknown }).cause : undefined;
    if (cause instanceof TtsHttpError || cause instanceof SttHttpError) {
      return { ok: false, gone: true, message: `${cause.status}: ${providerMessage(cause.body)}` };
    }
    if (err instanceof ModelGoneError) return { ok: false, gone: true, message: err.message };
    if (err instanceof TtsHttpError || err instanceof SttHttpError) return failedHttp(model, err.status, err.body);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, gone: isAwsModelGoneError(err), message: message.slice(0, 300) };
  }
}

/** One tiny real request with `model` for the slot. Costs at most a cent or two (a low-quality picture). */
export async function trySlotModel(slotId: string, model: string): Promise<TryResult> {
  const slot = findSlot(slotId);
  if (!slot) return { ok: false, gone: false, message: "No such model" };
  const can = await canTry(slot);
  if (can.ok === false) return { ok: false, gone: false, message: can.why };
  const started = Date.now();
  const result = await runTry(slot, model, await slotKey(slot));
  systemLogger.info("Admin models: tried a model", {
    operation: "admin_models_try",
    slot: slot.id,
    model,
    ok: result.ok,
    gone: result.ok === false && result.gone,
    ms: Date.now() - started,
    ...(result.ok === false ? { message: result.message } : {}),
  });
  return result;
}
