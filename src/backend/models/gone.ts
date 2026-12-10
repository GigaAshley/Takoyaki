/**
 * models/gone.ts — telling "the provider no longer offers this model" apart
 * from every other failure, and saying so in plain words.
 *
 * Providers answer an unknown or retired model with a 400 or 404 whose body
 * names the model and says it doesn't exist (OpenAI, Groq, Gemini, Mistral,
 * ElevenLabs — ElevenLabs' speech endpoint words it as an invalid voice ID,
 * but still quotes the model). Requiring the model's own name in the body
 * keeps a bad voice, a bad key or a bad request from being mistaken for it.
 * Amazon's SDK errors don't quote the model, so they're matched by kind.
 */

import { PROVIDER_LABELS, findSlot } from "./catalog.js";

const GONE_WORDS =
  /does not exist|not found|no longer supported|decommissioned|deprecated|invalid model|not a valid model|unsupported_model|invalid id|model_not_found/i;

/** A provider's HTTP answer meaning the model itself is unknown or retired. */
export function isModelGoneResponse(model: string, status: number, body: string): boolean {
  if (status !== 400 && status !== 404 && status !== 410) return false;
  if (!model) return false;
  // The model named as such — quoted, or after "model:" — so a short name
  // like "v2" can't match some other part of the answer.
  const m = model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`[\`'"]${m}\\\\?[\`'"]|model:?\\s+${m}(?![\\w.:/-])`, "i");
  return named.test(body) && GONE_WORDS.test(body);
}

/**
 * An AWS SDK error meaning the model (Bedrock) or engine (Polly) isn't
 * offered. Not EngineNotSupportedException: that's one voice lacking an
 * engine, a voice problem rather than a retired engine.
 */
export function isAwsModelGoneError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "ResourceNotFoundException") return /model/i.test(err.message);
  if (err.name === "ValidationException") return /model identifier|engine/i.test(err.message);
  return false;
}

/** What people see when a slot's model is gone. */
export function modelGoneMessage(slotId: string): string {
  const slot = findSlot(slotId);
  if (!slot) return "This isn't working right now: the provider no longer offers the model it's set to. An admin can change it under Models.";
  return `${slot.goneWhat} right now: ${PROVIDER_LABELS[slot.provider]} no longer offers the model this is set to. An admin can change it under Models.`;
}

/**
 * Thrown (or returned) where a failure is known to be a gone model, so the
 * layers above can answer with the plain message and the slot to fix.
 */
export class ModelGoneError extends Error {
  readonly slotId: string;
  readonly model: string;
  constructor(slotId: string, model: string, cause?: unknown) {
    super(modelGoneMessage(slotId));
    this.name = "ModelGoneError";
    this.slotId = slotId;
    this.model = model;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** The JSON a route answers with for a gone model. */
export function modelGoneBody(slotId: string): { reason: "model_gone"; slot: string; message: string } {
  return { reason: "model_gone", slot: slotId, message: modelGoneMessage(slotId) };
}

/** The provider's own answer behind a gone model, for logs. */
export function providerReply(err: ModelGoneError): string {
  const cause = (err as { cause?: unknown }).cause;
  const body = (cause as { body?: unknown } | undefined)?.body;
  const text = typeof body === "string" ? body : cause instanceof Error ? cause.message : "";
  return text.replace(/\s+/g, " ").slice(0, 300);
}
