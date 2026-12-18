/**
 * quiet-turn-scan.ts — did the turn that just finished end in NO_REPLY?
 *
 * An agent stays quiet on a turn the user didn't start by answering exactly
 * NO_REPLY (id skill § Staying quiet). The conversation hides that answer,
 * and a turn whose final answer it is must not light the unread mark either,
 * even if the turn also left a visible note along the way.
 *
 * The turn's final answer is the newest agent message in the transcript tail
 * written no later than the finish (the Stop-file mtime; the transcript's
 * timestamps come from the same machine's clock). Only messages that carry
 * text or a tool call count: thinking-only entries, the harness's synthetic
 * turns and sub-agent (sidechain) entries are passed over. A message written
 * after the finish belongs to the next turn and is ignored, so a tail fetched
 * a moment after a new turn began still judges the turn that finished.
 *
 * Fail-open: no matching message, an unreadable tail, or anything else that
 * isn't a clear NO_REPLY counts as a normal finish (the mark lights).
 */
import { extractText, isNoReplyText } from "../claude-session/session-file-parser.js";

// The finish is a file mtime and the message stamp is written just before
// it; allow for the two being taken a little apart.
const FINISH_SLACK_MS = 2_000;

function countsAsAnswer(content: unknown): boolean {
  if (typeof content === "string") return content.trim() !== "";
  if (!Array.isArray(content)) return false;
  return content.some((b) => {
    if (b === null || typeof b !== "object") return false;
    const block = b as Record<string, unknown>;
    if (block.type === "tool_use") return true;
    return block.type === "text" && typeof block.text === "string" && block.text.trim() !== "";
  });
}

/** True when the newest agent answer at or before `finishedAt` is exactly NO_REPLY. */
export function turnEndedQuiet(tailContents: string, finishedAt: number): boolean {
  let last: unknown = undefined;
  for (const line of tailContents.split("\n")) {
    if (line.trim() === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) continue;
    const rec = obj as Record<string, unknown>;
    if (rec.type !== "assistant" || rec.isSidechain === true) continue;
    const msg = rec.message as Record<string, unknown> | undefined;
    if (msg === undefined || msg === null || typeof msg !== "object") continue;
    if (msg.model === "<synthetic>") continue;
    if (typeof rec.timestamp !== "string") continue;
    const at = Date.parse(rec.timestamp);
    if (!Number.isFinite(at) || at > finishedAt + FINISH_SLACK_MS) continue;
    if (!countsAsAnswer(msg.content)) continue;
    last = msg.content;
  }
  return last !== undefined && isNoReplyText(extractText(last));
}
