/**
 * Hosted STT providers reached over plain HTTPS multipart upload:
 *
 *   elevenlabs  POST https://api.elevenlabs.io/v1/speech-to-text      (Scribe v2)
 *   mistral     POST https://api.mistral.ai/v1/audio/transcriptions   (Voxtral)
 *   groq        POST https://api.groq.com/openai/v1/audio/transcriptions (Whisper)
 *   openai      POST https://api.openai.com/v1/audio/transcriptions   (gpt-transcribe)
 *
 * All four accept the browser's WebM/Opus (and Safari's MP4) as-is, so no
 * transcode or silence padding — the whole clip goes up in one request and
 * comes back in roughly a second, versus Nova Sonic's 5x-real-time feed.
 *
 * Uses Node's global fetch/FormData/Blob (Node ≥ 18); no SDK dependencies.
 * API keys are read at call time so rotating skynet.env + restart is enough.
 *
 * NOTE: unlike the Bedrock provider, these send audio to a third party. Do
 * not enable them on an instance whose audio must stay under an AWS BAA.
 */

import { SttHttpError, SttNetworkError, SttNotConfiguredError } from "./stt-errors.js";
import type { SttInput, SttProvider, SttProviderId } from "./stt-provider.js";
import { modelFor } from "../models/choices.js";
import { ModelGoneError, isModelGoneResponse } from "../models/gone.js";
import { databaseLogger } from "../utils/logger.js";
import { removeInventedLines } from "./whisper-invented-lines.js";

/**
 * Default per-request timeout. The longest dictated clip is ~2 min and batch
 * APIs answer in seconds; callers with longer audio pass `input.timeoutMs`.
 */
const REQUEST_TIMEOUT_MS = 60_000;
/** Cap on provider error-body text copied into logs. */
const ERROR_BODY_MAX = 500;

interface HttpProviderSpec {
  id: SttProviderId;
  url: string;
  apiKeyEnv: string;
  /** Admin → Models slot holding this provider's model. */
  modelSlot: string;
  /** Auth header(s) for the given key. */
  authHeaders(apiKey: string): Record<string, string>;
  /** Provider-specific form fields besides the file. */
  formFields(model: string, language: string | undefined): Record<string, string>;
  /** Every model is Whisper: take out the lines Whisper makes up on quiet audio (any model named whisper gets this too). */
  inventsLines?: boolean;
}

function readApiKey(spec: HttpProviderSpec, env: NodeJS.ProcessEnv): string {
  const key = env[spec.apiKeyEnv]?.trim();
  if (!key) {
    throw new SttNotConfiguredError(`${spec.id} STT needs ${spec.apiKeyEnv}, which is not set`);
  }
  return key;
}

async function transcribeOverHttp(spec: HttpProviderSpec, input: SttInput, modelOverride?: string): Promise<string> {
  // The caller's setup (the stt agent service passes its own), else the
  // server's settings, which voice uses.
  const env = input.env ?? process.env;
  const apiKey = readApiKey(spec, env);
  // The admin's choice in Admin → Models wins. Else STT_MODEL, which names
  // a model of the SELECTED provider only; a backup (STT_FALLBACK_PROVIDER)
  // never takes it.
  const selected = (env.STT_PROVIDER ?? "").trim().toLowerCase() === spec.id;
  const model = modelOverride ?? modelFor(spec.modelSlot, selected ? env.STT_MODEL : undefined);
  const language =
    input.language?.trim() || env.STT_LANGUAGE?.trim() || undefined;

  const form = new FormData();
  for (const [k, v] of Object.entries(spec.formFields(model, language))) {
    form.append(k, v);
  }
  // Providers sniff the container from the filename extension, so keep it
  // accurate (webm/mp4/ogg/...). Blob type carries the full mimetype.
  // Uint8Array copy: Blob's typings reject Buffer's ArrayBufferLike backing.
  const blob = new Blob([new Uint8Array(input.audio)], { type: input.mimetype });
  form.append("file", blob, `audio.${input.ext}`);

  let res: Response;
  try {
    res = await fetch(spec.url, {
      method: "POST",
      headers: spec.authHeaders(apiKey),
      body: form,
      signal: input.signal
        ? AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(input.timeoutMs ?? REQUEST_TIMEOUT_MS),
    });
  } catch (err: unknown) {
    // fetch rejects with TypeError("fetch failed") on DNS/socket errors,
    // with TimeoutError when AbortSignal.timeout fires, and with AbortError
    // when the caller cancels (input.signal).
    throw new SttNetworkError(spec.id, err);
  }

  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, ERROR_BODY_MAX);
    const httpErr = new SttHttpError(spec.id, res.status, body);
    // The provider no longer offers this model: say so, and where to change it.
    if (isModelGoneResponse(model, res.status, body)) throw new ModelGoneError(spec.modelSlot, model, httpErr);
    throw httpErr;
  }

  const json = (await res.json()) as { text?: unknown };
  if (typeof json.text !== "string") {
    throw new Error(`${spec.id} STT response missing "text" field`);
  }
  const text = json.text.trim();
  if (!spec.inventsLines && !/whisper/i.test(model)) return text;
  const cleaned = removeInventedLines(text);
  if (cleaned.removed > 0) {
    databaseLogger.info(
      `[voice-server] stt-invented-lines-removed provider=${spec.id} removed=${cleaned.removed} textLen=${text.length} keptLen=${cleaned.text.length}`,
      { operation: "voice_stt_invented_lines_removed", provider: spec.id, removed: cleaned.removed },
    );
  }
  return cleaned.text;
}

/**
 * A 429 that means "out of credit", not "slow down" (ElevenLabs
 * quota_exceeded, OpenAI-style insufficient_quota). Retrying can't help, so
 * it's treated as unavailable — same rule as the TTS providers.
 */
function isQuotaExhausted(err: SttHttpError): boolean {
  return err.status === 429 && /insufficient_quota|quota_exceeded/i.test(err.body);
}

/** 429 / 5xx, request timeout, or a network-level fetch failure. */
function isRetriableHttpError(err: unknown): boolean {
  if (err instanceof SttNetworkError) return true;
  if (!(err instanceof SttHttpError) || isQuotaExhausted(err)) return false;
  return err.status === 429 || err.status >= 500;
}

/** Missing key / unknown provider, or the provider rejecting our key / account (incl. no credit). */
function isUnavailableHttpError(err: unknown): boolean {
  if (err instanceof SttNotConfiguredError) return true;
  if (!(err instanceof SttHttpError)) return false;
  return err.status === 401 || err.status === 402 || err.status === 403 || isQuotaExhausted(err);
}

function makeHttpProvider(spec: HttpProviderSpec): SttProvider {
  return {
    id: spec.id,
    transcribe: (input) => transcribeOverHttp(spec, input),
    isRetriable: isRetriableHttpError,
    isUnavailable: isUnavailableHttpError,
  };
}

const elevenLabsSpec: HttpProviderSpec = {
  id: "elevenlabs",
  url: "https://api.elevenlabs.io/v1/speech-to-text",
  apiKeyEnv: "ELEVENLABS_API_KEY",
  modelSlot: "stt-elevenlabs",
  authHeaders: (apiKey) => ({ "xi-api-key": apiKey }),
  formFields: (model, language) => ({
    model_id: model,
    // Default is to inline "(laughter)"/"(music)" cues — noise in a prompt.
    tag_audio_events: "false",
    ...(language ? { language_code: language } : {}),
  }),
};
export const elevenLabsSttProvider = makeHttpProvider(elevenLabsSpec);

const mistralSpec: HttpProviderSpec = {
  id: "mistral",
  url: "https://api.mistral.ai/v1/audio/transcriptions",
  apiKeyEnv: "MISTRAL_API_KEY",
  modelSlot: "stt-mistral",
  authHeaders: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  formFields: (model, language) => ({
    model,
    ...(language ? { language } : {}),
  }),
};
export const mistralSttProvider = makeHttpProvider(mistralSpec);

const groqSpec: HttpProviderSpec = {
  id: "groq",
  url: "https://api.groq.com/openai/v1/audio/transcriptions",
  apiKeyEnv: "GROQ_API_KEY",
  modelSlot: "stt-groq",
  authHeaders: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  formFields: (model, language) => ({
    model,
    response_format: "json",
    temperature: "0",
    ...(language ? { language } : {}),
  }),
  inventsLines: true,
};
export const groqSttProvider = makeHttpProvider(groqSpec);

const openAiSpec: HttpProviderSpec = {
  id: "openai",
  url: "https://api.openai.com/v1/audio/transcriptions",
  apiKeyEnv: "OPENAI_API_KEY",
  modelSlot: "stt-openai",
  authHeaders: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  formFields: (model, language) => ({
    model,
    response_format: "json",
    ...(language ? { language } : {}),
  }),
};
export const openAiSttProvider = makeHttpProvider(openAiSpec);

const HTTP_SPECS = { elevenlabs: elevenLabsSpec, mistral: mistralSpec, groq: groqSpec, openai: openAiSpec } as const;

/** One transcription with a named model, for Admin → Models' Try. */
export function transcribeWithModel(
  provider: keyof typeof HTTP_SPECS,
  model: string,
  input: SttInput,
): Promise<string> {
  return transcribeOverHttp(HTTP_SPECS[provider], input, model);
}
