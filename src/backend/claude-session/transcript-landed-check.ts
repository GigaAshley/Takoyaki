// Before the send watchdog re-types a message, it asks: is this message
// already in the agent's transcript? A re-send of a message that did land is
// the double-send bug, so the answer comes from the session file itself, not
// from the tail's signal (which is what went missing in the first place).
//
// The send notes the session file's size before its Enter (sessionFileSize);
// the check reads only what was written after that, so an earlier identical
// message ("yes" twice) can never be taken for this one, whatever the clocks.
//
// A sent message shows up as a user turn (agent idle), a queue-operation
// enqueue (agent busy), or a queued_command attachment (the queued message
// handed to the agent).
//
// Answers: true — it's there; false — the file was read and it isn't;
// null — couldn't tell (file unreadable, or a message Claude Code rewrites
// before writing it down). The watchdog re-types only on false.

export const LANDED_CHECK_MAX_BYTES = 4 * 1024 * 1024;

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
    .replace(/(?:^|\s)[`'"]?\/\S*\.(?:png|jpe?g|gif|webp)[`'"]?(?=[\s.,;:!?)]|$)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Slash commands and `!` shell input are written to the transcript in another
 * form, and a body that is only image paths leaves nothing to compare — the
 * check can't recognise those, so it answers null rather than "not there".
 */
export function isCheckableBody(body: string): boolean {
  const trimmed = body.replace(/​/g, "").trimStart();
  if (trimmed.startsWith("/") && !/^\/\S*\.(?:png|jpe?g|gif|webp)\b/i.test(trimmed)) return false;
  if (trimmed.startsWith("!")) return false;
  return normalizeSentText(body).length > 0;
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

/** Does any of these transcript lines hold `body` as a sent message? */
export function transcriptHasMessage(lines: string[], body: string): boolean {
  const want = normalizeSentText(body);
  if (want.length === 0) return false;
  for (const line of lines) {
    if (line.length === 0) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const text = userTextOf(obj);
    if (text !== null && normalizeSentText(text) === want) return true;
  }
  return false;
}

/** The session file's size in bytes on the agent's host, or null. */
export async function sessionFileSize(
  exec: (cmd: string) => Promise<string>,
  sessionFile: string,
): Promise<number | null> {
  try {
    const out = (await exec(`wc -c < ${shellQuote(sessionFile)}`)).trim();
    if (!/^\d+$/.test(out)) return null;
    return Number(out);
  } catch {
    return null;
  }
}

/** Reads what the session file gained since `fromByte` and checks it. */
export async function checkMessageLanded(deps: {
  exec: (cmd: string) => Promise<string>;
  sessionFile: string;
  body: string;
  fromByte: number | null;
}): Promise<boolean | null> {
  if (deps.fromByte === null || !isCheckableBody(deps.body)) return null;
  const file = shellQuote(deps.sessionFile);
  let out: string;
  try {
    // The trailing marker tells an unreadable file apart from one that
    // simply gained nothing.
    out = await deps.exec(
      `test -r ${file} && { tail -c +${deps.fromByte + 1} ${file} | head -c ${LANDED_CHECK_MAX_BYTES}; echo; echo __landed_check_ok__; }`,
    );
  } catch {
    return null;
  }
  const lines = out.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.pop() !== "__landed_check_ok__") return null;
  return transcriptHasMessage(lines, deps.body);
}
