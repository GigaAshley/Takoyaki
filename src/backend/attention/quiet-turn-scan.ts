/**
 * quiet-turn-scan.ts — did the turn that just finished end in NO_REPLY?
 *
 * An agent stays quiet on a turn the user didn't start by answering exactly
 * NO_REPLY (id skill § Staying quiet). The conversation hides that answer,
 * and a turn whose final answer it is must not light the unread mark either,
 * even if the turn also left a visible note along the way.
 *
 * The transcript tail is split into turns at each prompt start (a wake-up, a
 * relay message or the user's own message). The turn that finished is the
 * last one that began at or before the finish (the Stop-file mtime; the
 * transcript's timestamps come from the same machine's clock), and its final
 * answer is its newest agent message written by then. Only messages that
 * carry text, an image or a tool call count: thinking-only entries,
 * sub-agent (sidechain) entries and the harness's "No response requested."
 * are passed over, while any other synthetic message (an API error) is a
 * real, visible answer.
 *
 * When the finishing turn is quiet, earlier turns in the tail that finished
 * after `sinceFinish` with a real answer are reported too, so a real reply
 * the poll never saw on its own (it finished just before a quiet turn) still
 * lights the mark.
 */
import { isPromptStart } from "../claude-session/interrupt-cancel-tracker.js";
import { extractText, isNoReplyText } from "../claude-session/session-file-parser.js";

// The finish is a file mtime (whole seconds on the legacy poll path) and the
// final answer is stamped just before it; allow for the two being apart.
const FINISH_SLACK_MS = 2_000;

export type QuietTurnVerdict =
  /** The turn's final answer is a real one: record the finish. */
  | { kind: "real" }
  /** The turn's final answer is NO_REPLY. `earlierRealAt` is the newest real
   *  answer of an earlier turn finished after `sinceFinish`, or null. */
  | { kind: "quiet"; earlierRealAt: number | null }
  /** The tail doesn't (yet) hold an answer for the finishing turn. */
  | { kind: "undetermined" };

interface Answer {
  at: number;
  quiet: boolean;
}

function countsAsAnswer(content: unknown): boolean {
  if (typeof content === "string") return content.trim() !== "";
  if (!Array.isArray(content)) return false;
  return content.some((b) => {
    if (b === null || typeof b !== "object") return false;
    const block = b as Record<string, unknown>;
    if (block.type === "tool_use" || block.type === "image") return true;
    return block.type === "text" && typeof block.text === "string" && block.text.trim() !== "";
  });
}

function answerOf(rec: Record<string, unknown>): Answer | null {
  if (rec.type !== "assistant" || rec.isSidechain === true) return null;
  const msg = rec.message as Record<string, unknown> | undefined;
  if (msg === undefined || msg === null || typeof msg !== "object") return null;
  if (typeof rec.timestamp !== "string") return null;
  const at = Date.parse(rec.timestamp);
  if (!Number.isFinite(at)) return null;
  if (!countsAsAnswer(msg.content)) return null;
  const text = extractText(msg.content);
  if (msg.model === "<synthetic>" && text.trim() === "No response requested.") return null;
  return { at, quiet: isNoReplyText(text) };
}

/**
 * Judge the turn that finished at `finishedAt`. `sinceFinish` is the newest
 * finish already recorded (null when none), used to find earlier real turns.
 */
export function judgeFinishedTurn(
  tailContents: string,
  finishedAt: number,
  sinceFinish: number | null,
): QuietTurnVerdict {
  // Each turn's final answer so far; index 0 is whatever precedes the first
  // prompt start in the tail.
  const turns: Array<Answer | null> = [null];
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
    if (isPromptStart(rec)) {
      const at = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
      // A prompt after the finish starts the next turn; nothing past it matters.
      if (Number.isFinite(at) && at > finishedAt) break;
      turns.push(null);
      continue;
    }
    const answer = answerOf(rec);
    if (answer === null || answer.at > finishedAt + FINISH_SLACK_MS) continue;
    turns[turns.length - 1] = answer;
  }

  const final = turns[turns.length - 1];
  if (final === null) return { kind: "undetermined" };
  if (!final.quiet) return { kind: "real" };

  let earlierRealAt: number | null = null;
  for (let i = turns.length - 2; i >= 0; i--) {
    const t = turns[i];
    if (t === null) continue;
    // An answer is stamped just before its own finish, which may be stored in
    // whole seconds: within the slack of the stored finish, it is that turn.
    if (sinceFinish !== null && t.at <= sinceFinish + FINISH_SLACK_MS) break;
    if (!t.quiet) {
      earlierRealAt = t.at;
      break;
    }
  }
  return { kind: "quiet", earlierRealAt };
}
