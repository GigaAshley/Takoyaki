/**
 * The conversation's prompt cache, read from the tail of its JSONL — when
 * the last model call was sent and which cache lifetime (5 minutes or an
 * hour) it runs on. Feeds the task pill's cache timer.
 *
 * Mirror of _scan_prompt_cache in substrate/scripts/pv-context-pct-sweep.py
 * (the per-host batch sweep) — keep the two in step.
 *
 * - The call time is when its request went out: the timestamp of the line
 *   just before the answer's first line (the user message or tool result that
 *   triggered it). An answer can take minutes to write and the cache is
 *   refreshed when the request arrives, not when the answer ends. One answer
 *   is written as several lines that can have tool results between them
 *   (tools run while it streams), so its first line is the earliest line in
 *   the tail with its message id. A gap longer than
 *   PROMPT_CACHE_MAX_REQUEST_LEAD_MS means the line before isn't the
 *   trigger, so the answer's own timestamp stands.
 * - A user message or tool result logged after the last answer means the
 *   next request has already gone out: the call time is that line's.
 *   (Interrupt notices and meta lines don't send one.)
 * - The lifetime comes from the newest call that wrote to the cache; a call
 *   that only read it doesn't say.
 * - Side-chain and synthetic answers (no real model call) are skipped.
 */

export interface PromptCacheReading {
  /** Epoch ms the last model call was sent. */
  lastCallAt: number;
  /** The cache lifetime it runs on, in seconds. */
  ttlSeconds: 300 | 3600;
}

export const PROMPT_CACHE_MAX_REQUEST_LEAD_MS = 15 * 60 * 1000;

type Entry = Record<string, unknown>;

function realCall(e: Entry): { message: Entry; usage: Entry } | null {
  if (e.type !== "assistant" || e.isSidechain === true) return null;
  const message = e.message;
  if (typeof message !== "object" || message === null) return null;
  const m = message as Entry;
  if (m.model === "<synthetic>") return null;
  if (typeof m.usage !== "object" || m.usage === null) return null;
  return { message: m, usage: m.usage as Entry };
}

function cacheTtl(usage: Entry): 300 | 3600 | null {
  const cc = usage.cache_creation;
  if (typeof cc !== "object" || cc === null) return null;
  const c = cc as Entry;
  if ((Number(c.ephemeral_1h_input_tokens) || 0) > 0) return 3600;
  if ((Number(c.ephemeral_5m_input_tokens) || 0) > 0) return 300;
  return null;
}

/** A user line that sends a request: a real message or a tool result. */
function sendsRequest(e: Entry): boolean {
  if (e.type !== "user" || e.isSidechain === true || e.isMeta === true) return false;
  const m = e.message;
  if (typeof m !== "object" || m === null) return false;
  const content = (m as Entry).content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((c) => (typeof c === "object" && c !== null ? String((c as Entry).text ?? "") : "")).join("")
        : "";
  return !text.startsWith("[Request interrupted");
}

function tsMs(v: unknown): number | null {
  if (typeof v !== "string" || !v.endsWith("Z")) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** NEVER throws — null when the tail holds no call or no lifetime. */
export function scanPromptCache(tailOutput: string): PromptCacheReading | null {
  const entries: Entry[] = [];
  for (const line of tailOutput.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        entries.push(parsed as Entry);
      }
    } catch {
      // Malformed (or cut-off first) line — skip.
    }
  }

  let lastIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (realCall(entries[i])) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) return null;

  let ttl: 300 | 3600 | null = null;
  for (let i = lastIdx; i >= 0 && ttl === null; i--) {
    const call = realCall(entries[i]);
    if (call) ttl = cacheTtl(call.usage);
  }
  if (ttl === null) return null;

  // A request sent after the last answer (its trigger is already logged).
  for (let i = entries.length - 1; i > lastIdx; i--) {
    if (!sendsRequest(entries[i])) continue;
    const ts = tsMs(entries[i].timestamp);
    if (ts !== null) return { lastCallAt: ts, ttlSeconds: ttl };
  }

  const lastMsgId = realCall(entries[lastIdx])!.message.id;
  let firstIdx = lastIdx;
  if (lastMsgId) {
    for (let i = 0; i < lastIdx; i++) {
      const e = entries[i];
      const m = e.type === "assistant" ? e.message : null;
      if (typeof m === "object" && m !== null && (m as Entry).id === lastMsgId) {
        firstIdx = i;
        break;
      }
    }
  }
  const answerAt = tsMs(entries[firstIdx].timestamp) ?? tsMs(entries[lastIdx].timestamp);
  if (answerAt === null) return null;
  let sentAt = answerAt;
  for (let i = firstIdx - 1; i >= 0; i--) {
    const ts = tsMs(entries[i].timestamp);
    if (ts === null) continue;
    if (ts <= answerAt && ts >= answerAt - PROMPT_CACHE_MAX_REQUEST_LEAD_MS) sentAt = ts;
    break;
  }
  return { lastCallAt: sentAt, ttlSeconds: ttl };
}

/** Wire shape (sweep line `prompt_cache`) → reading; null when malformed. */
export function promptCacheFromWire(v: unknown): PromptCacheReading | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Entry;
  const at = o.last_call_at;
  const ttl = o.ttl_s;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  if (ttl !== 300 && ttl !== 3600) return null;
  return { lastCallAt: at, ttlSeconds: ttl };
}
