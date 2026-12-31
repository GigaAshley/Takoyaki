/**
 * stt — speech to text. The agent sends an audio file and gets the
 * transcript back.
 *
 * It has its own setup, set in Admin → Services (setup.ts): a provider
 * (Amazon, ElevenLabs, Mistral, Groq or OpenAI), an optional backup tried when it
 * fails or is slow, a language, and the keys those providers need. It runs
 * through the voice STT code (src/backend/voice/stt-provider.ts) but never
 * uses voice's provider or keys. agent-phone transcribes replies with this
 * same setup.
 *
 * Agent side: bin/stt (wrapper over fleet-service) and skill/SKILL.md, both
 * in this folder.
 *
 * Limits: 4 requests in flight, a fleet-wide requests-per-minute cap from
 * SKYNET_STT_RPM (default 30), 25 MB per file (same cap as voice input), and
 * a 2-minute queue TTL. The helper waits 9 minutes, under Claude Code's
 * 10-minute Bash-tool limit.
 */

import { z } from "zod";
import { defineService, fail, ok } from "../../engine/types.js";
import {
  transcribeWithFallback,
  type SttInput,
  type SttOutcome,
  type SttProvider,
} from "../../../voice/stt-provider.js";
import { SttNotConfiguredError } from "../../../voice/stt-errors.js";
import { STT_SECRETS, STT_SETTINGS, sttEnv } from "./setup.js";
import { ModelGoneError, providerReply } from "../../../models/gone.js";

/** Same cap as POST /voice/transcribe uploads. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/**
 * Per-attempt timeout for the HTTP providers. Up to 3 attempts per provider;
 * with STT_FALLBACK_PROVIDER set the backup gets 3 more, so a slow-failing
 * pair can outlast the helper's 9-minute wait. Errors that fail fast (key,
 * credit, quota) switch to the backup at once.
 */
export const STT_ATTEMPT_TIMEOUT_MS = 2 * 60 * 1000;

const MIME_BY_EXT: Record<string, string> = {
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  mp4: "audio/mp4",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  webm: "audio/webm",
};

/** Formats every provider accepts (Bedrock transcodes them with ffmpeg). */
export const AUDIO_EXTENSIONS = Object.keys(MIME_BY_EXT);

/** No options: provider and language are the service's settings. */
export const sttInput = z.strictObject({});

/** SKYNET_STT_RPM, default 30, floor 1. */
export function sttRpmFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = parseInt(env.SKYNET_STT_RPM ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
}

export interface SttServiceDeps {
  /** The setup's provider, then its backup on failure. */
  transcribe?: (input: SttInput, reqId: string, env: NodeJS.ProcessEnv) => Promise<SttOutcome>;
}

export function createSttService({
  transcribe = (input, reqId, env) =>
    transcribeWithFallback(input, { reqId, caller: "stt-service", env }),
}: SttServiceDeps = {}) {
  return defineService({
    name: "stt",
    title: "Speech to text",
    description: "Transcribe an audio file",
    input: sttInput,
    settings: STT_SETTINGS,
    secrets: STT_SECRETS,
    faultCodes: ["provider_rejected", "provider_unavailable", "model_gone"],
    attachments: {
      audio: {
        extensions: AUDIO_EXTENSIONS,
        maxBytes: MAX_AUDIO_BYTES,
        required: true,
      },
    },
    ttlMs: 2 * 60 * 1000,
    concurrency: 4,
    rateLimitPerMinute: () => sttRpmFromEnv(),

    async handle(_input, ctx) {
      const audio = ctx.attachments.audio;
      // The provider whose error we hold: the backup's when one ran.
      let provider: SttProvider | undefined;
      const start = ctx.now();
      try {
        const outcome = await transcribe(
          {
            audio: audio.bytes,
            mimetype: MIME_BY_EXT[audio.ext] ?? "application/octet-stream",
            ext: audio.ext,
            timeoutMs: STT_ATTEMPT_TIMEOUT_MS,
          },
          ctx.requestId.slice(0, 8),
          sttEnv(ctx.settings, ctx.secrets),
        );
        provider = outcome.provider;
        if (outcome.kind === "failed") throw outcome.err;
        return ok({
          text: outcome.text,
          provider: outcome.provider.id,
          audio_bytes: audio.bytes.byteLength,
          transcription_time_ms: ctx.now() - start,
        });
      } catch (err) {
        // Provider errors can carry response bodies; keep them in the
        // backend log and give the agent a code plus a fixed message.
        ctx.log.warn("stt: transcription failed", {
          provider: provider?.id,
          errName: err instanceof Error ? err.name : "unknown",
          errMessage: err instanceof Error ? err.message : String(err),
          ...(err instanceof ModelGoneError ? { model: err.model, providerReply: providerReply(err) } : {}),
        });
        if (err instanceof ModelGoneError) return fail("model_gone", err.message);
        if (
          err instanceof SttNotConfiguredError ||
          provider?.isUnavailable(err)
        ) {
          return fail(
            "provider_rejected",
            "the speech-to-text provider rejected the backend's key or is out of credit",
          );
        }
        if (provider?.isRetriable(err)) {
          return fail(
            "provider_unavailable",
            "the speech-to-text provider is busy or unreachable",
          );
        }
        return fail(
          "transcription_failed",
          "the speech-to-text provider could not transcribe this file",
        );
      }
    },
  });
}

export default createSttService();
