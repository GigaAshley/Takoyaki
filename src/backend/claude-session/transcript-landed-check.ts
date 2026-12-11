// Before the send watchdog re-types a message, it asks: is this message
// already in the agent's transcript? A re-send of a message that did land is
// the double-send bug, so the answer comes from the session file itself, not
// from the tail's signal (which is what went missing in the first place).
//
// A sent message shows up in the transcript as a user turn (agent idle), a
// queue-operation enqueue (agent busy), or a queued_command attachment (the
// queued message handed to the agent). Only lines stamped at or after
// `sinceMs` minus CLOCK_SLACK_MS count, so an earlier identical message
// ("thumbs up" twice) is not taken for this one; the slack covers clock skew
// between this server and the agent's host.

export const LANDED_CHECK_TAIL_BYTES = 1024 * 1024;
export const CLOCK_SLACK_MS = 30_000;

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Text compared on both sides: no zero-width spaces (the compose path inserts
 * them to defuse tag-shaped text), no image markers or image paths (Claude
 * Code may turn a sent path into an inline image), whitespace collapsed.
 */
export function normalizeSentText(text: string): string {
  return text
    .replace(/​/g, "")
    .replace(/\[Image #\d+\]/g, " ")
    .replace(/(?:^|\s)[`'"]?\/\S*\.(?:png|jpe?g|gif|webp)[`'"]?(?=\s|$)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function userTextOf(obj: Record<string, unknown>): string | null {
  if (obj.type === "user") {
    if (obj.isMeta === true) return null;
    const message = obj.message as { content?: unknown } | undefined;
    const content = message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      // A tool result is the agent's own traffic, never a sent message.
      if (content.some((p) => (p as { type?: unknown })?.type === "tool_result")) return null;
      const texts = content
        .filter((p) => (p as { type?: unknown })?.type === "text")
        .map((p) => String((p as { text?: unknown }).text ?? ""));
      return texts.length > 0 ? texts.join("\n") : null;
    }
    return null;
  }
  if (obj.type === "queue-operation" && obj.operation === "enqueue") {
    return typeof obj.content === "string" ? obj.content : null;
  }
  if (obj.type === "attachment") {
    const att = obj.attachment as { type?: unknown; prompt?: unknown } | undefined;
    if (att?.type === "queued_command" && typeof att.prompt === "string") return att.prompt;
  }
  return null;
}

/** Does any line hold `body` as a user turn stamped at or after sinceMs (less the slack)? */
export function transcriptHasMessage(lines: string[], body: string, sinceMs: number): boolean {
  const want = normalizeSentText(body);
  if (want.length === 0) return false;
  const cutoff = sinceMs - CLOCK_SLACK_MS;
  for (const line of lines) {
    if (line.length === 0) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // the first line of a byte tail is usually cut mid-way
    }
    if (!obj || typeof obj !== "object") continue;
    const text = userTextOf(obj);
    if (text === null) continue;
    const ts = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    if (normalizeSentText(text) === want) return true;
  }
  return false;
}

/**
 * Reads the end of the session file on the agent's host and checks it.
 * Returns null when the file can't be read.
 */
export async function checkMessageLanded(deps: {
  exec: (cmd: string) => Promise<string>;
  sessionFile: string;
  body: string;
  sinceMs: number;
}): Promise<boolean | null> {
  let out: string;
  try {
    out = await deps.exec(`tail -c ${LANDED_CHECK_TAIL_BYTES} ${shellQuote(deps.sessionFile)}`);
  } catch {
    return null;
  }
  if (out.length === 0) return null;
  return transcriptHasMessage(out.split("\n"), deps.body, deps.sinceMs);
}
