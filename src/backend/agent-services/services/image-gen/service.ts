/**
 * image-gen — generate images from a prompt (optionally editing a reference
 * image) with OpenAI's image model chosen under Admin → Models, and hand
 * the PNGs back to the agent.
 *
 * Agent side: bin/image-gen (wrapper over fleet-service) and
 * skill/SKILL.md, both in this folder.
 *
 * Limits: 5 requests in flight, a fleet-wide requests-per-minute cap from
 * SKYNET_IMAGE_GEN_RPM (default 30), and a 5-minute TTL matching the
 * helper's own wait.
 */

import { z } from "zod";
import { defineService, fail, ok } from "../../engine/types.js";
import { callOpenAiImageGen, imageGenModel } from "./adapter.js";

/** OpenAI's own prompt cap for the gpt-image models. */
export const PROMPT_MAX_LENGTH = 4000;

/** OpenAI's per-image limit on /images/edits. */
export const MAX_REF_BYTES = 20 * 1024 * 1024;

const DEFAULT_SIZE = "1024x1024";

export const imageGenInput = z.strictObject({
  prompt: z
    .string()
    .max(PROMPT_MAX_LENGTH, `must be at most ${PROMPT_MAX_LENGTH} characters`)
    .refine((s) => s.trim().length > 0, "must not be empty"),
  size: z.string().optional(),
  quality: z.string().optional(),
  n: z.number().int().min(1).max(10).optional(),
});

/** SKYNET_IMAGE_GEN_RPM, default 30, floor 1. */
export function imageGenRpmFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = parseInt(env.SKYNET_IMAGE_GEN_RPM ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
}

export function createImageGenService(
  callOpenAi: typeof callOpenAiImageGen = callOpenAiImageGen,
) {
  return defineService({
    name: "image-gen",
    title: "Image generation",
    description: "Generate images from a prompt with OpenAI (model set under Admin → Models)",
    input: imageGenInput,
    attachments: {
      ref: {
        extensions: ["png", "jpg", "jpeg", "webp"],
        maxBytes: MAX_REF_BYTES,
      },
    },
    secrets: {
      OPENAI_API_KEY: {
        label: "OpenAI API key",
        description: "platform.openai.com → API keys",
      },
    },
    // A rejected key comes back from the adapter as "unknown" (401).
    // A retired model is the instance's fault too: an admin fixes it in Models.
    faultCodes: ["provider_unavailable", "rate_limited", "model_gone", "unknown"],
    ttlMs: 5 * 60 * 1000,
    concurrency: 5,
    rateLimitPerMinute: () => imageGenRpmFromEnv(),
    maxQueueDepth: 10_000,

    async handle(input, ctx) {
      const ref = ctx.attachments.ref;
      const result = await callOpenAi(
        { ...input, ...(ref ? { ref: ref.filename } : {}) },
        ref?.bytes,
        ctx.secrets.OPENAI_API_KEY,
      );
      if (result.ok === false) return fail(result.reason, result.message);
      return ok(
        {
          size: input.size ?? DEFAULT_SIZE,
          model: imageGenModel(),
          n: result.images.length,
          generation_time_ms: result.generation_time_ms,
        },
        result.images.map((bytes) => ({ ext: "png", bytes })),
      );
    },
  });
}

export default createImageGenService();
