/**
 * What a provider's audio stream last received, for stall log lines. A stall
 * only says the stream went quiet; the tail says whether the provider had
 * already finished (e.g. Gemini's `step.stop`) or stopped mid-message.
 * Providers that can tell register a describer; others log `n/a`.
 */
import type { Readable } from "node:stream";

const tails = new WeakMap<Readable, () => string>();

export function setStreamTail(stream: Readable, describe: () => string): void {
  tails.set(stream, describe);
}

export function describeStreamTail(stream: Readable): string {
  return tails.get(stream)?.() ?? "n/a";
}
