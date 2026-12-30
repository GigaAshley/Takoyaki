/**
 * transcribe-clip — one attempt at turning a recording into text, for
 * dictation and for a kept recording's Try again (kept-recordings.ts).
 *
 * Outcomes: `text` ("" = no words), `failed` (our server answered that it
 * couldn't transcribe it), or `unreached` (no answer from our server: a
 * network error, or a proxy's error page while the server restarts — worth
 * sending again).
 */

import { stampedFetch } from "@/lib/stamped-fetch";

const TRANSCRIBE_URL = "/voice/transcribe";

export const UNREACHED_REASON = "Couldn't reach the server";

export type ClipOutcome =
  | { kind: "text"; text: string }
  | { kind: "failed"; reason: string; status: number; body: unknown }
  | { kind: "unreached"; reason: string; status: number | null; errMessage: string };

export interface ClipTarget {
  /** Set both to let the server apply its "slash …" command rewrite. */
  hostId?: number | null;
  tmuxSession?: string | null;
  durationMs?: number | null;
  /** Give up (as not reaching the server) after this long; none = wait for the answer. */
  timeoutMs?: number;
}

export function clipExtension(type: string): string {
  return type.includes("webm") ? "webm" : type.includes("mp4") ? "mp4" : type.includes("wav") ? "wav" : "bin";
}

export async function transcribeClip(audio: Blob, target: ClipTarget = {}): Promise<ClipOutcome> {
  const fd = new FormData();
  fd.append("file", audio, `clip.${clipExtension(audio.type)}`);
  if (target.hostId != null) fd.append("hostId", String(target.hostId));
  if (target.tmuxSession != null) fd.append("tmuxSession", target.tmuxSession);
  if (target.durationMs != null) fd.append("durationMs", String(Math.round(target.durationMs)));

  const controller = target.timeoutMs !== undefined ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), target.timeoutMs) : null;
  let res: Response;
  try {
    res = await stampedFetch(TRANSCRIBE_URL, { method: "POST", body: fd, ...(controller ? { signal: controller.signal } : {}) });
  } catch (err) {
    if (controller?.signal.aborted) {
      return { kind: "unreached", reason: "The server took too long to answer", status: null, errMessage: "timeout" };
    }
    return { kind: "unreached", reason: UNREACHED_REASON, status: null, errMessage: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;
    const fromServer = body !== null && typeof body === "object" && typeof body.error === "string";
    if (!fromServer) return { kind: "unreached", reason: UNREACHED_REASON, status: res.status, errMessage: `status ${res.status}` };
    const message = typeof body.message === "string" && body.message ? body.message : null;
    return {
      kind: "failed",
      reason: message ? capitalize(message) : `The speech service couldn't transcribe it (${res.status})`,
      status: res.status,
      body,
    };
  }
  try {
    const json = (await res.json()) as { text?: string };
    return { kind: "text", text: json.text ?? "" };
  } catch {
    return { kind: "failed", reason: "The server's answer couldn't be read", status: res.status, body: null };
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
