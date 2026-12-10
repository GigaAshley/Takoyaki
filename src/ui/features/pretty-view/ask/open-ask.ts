// Which question the tray holds, worked out from the conversation itself, so
// every device showing the conversation agrees. The tray holds the latest ask
// the agent wrote since the user's last message; anything the user sends (an
// answer or words) closes it, except a skill command, which is a command to the
// agent rather than a reply. Agent replies, wake-ups and other agents'
// messages never do. Earlier asks written since the user's last message were
// replaced by the newer one — the next message the user sends says so.
import { lastAskIn, type Ask } from "./ask-format";
import { isSkillCommand, outcomeOfReply, type AskOutcome } from "./answer-format";

export const MAX_REPLACED_NOTICES = 3;

export interface OpenAsk {
  ask: Ask;
  /** The agent message the ask came from. */
  eventId: string;
  /** Older unanswered asks the open one replaced, oldest first. */
  replaced: Ask[];
}

interface MessageLike {
  type: string;
  role?: string;
  content?: unknown;
  /** The caption of a reply that arrived as pictures. */
  text?: unknown;
  eventId: string;
}

/** What a reply said: a message's words, or the caption of one that arrived as pictures. */
function replyText(e: MessageLike): string {
  if (typeof e.content === "string") return e.content;
  return typeof e.text === "string" ? e.text : "";
}

/** A skill command as the transcript records it, or as typed. */
export function isSkillCommandContent(content: string): boolean {
  return content.trimStart().startsWith("<command-") || isSkillCommand(content);
}

/** Something the user sent that answers an open question: anything but a skill command. */
function isUserReply(e: MessageLike): boolean {
  if (e.role !== "user") return false;
  if (e.type === "image") return true;
  if (e.type !== "message") return false;
  return !(typeof e.content === "string" && isSkillCommandContent(e.content));
}

export function deriveOpenAsk(
  events: readonly MessageLike[],
  /** A user message is on its way (optimistic bubble): the tray is already closed. */
  userSendInFlight: boolean,
): OpenAsk | null {
  if (userSendInFlight) return null;
  const found: Array<{ ask: Ask; eventId: string }> = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    // Anything the user sent — a message, or one that arrived as pictures
    // (an attachment send) — is their reply.
    if (isUserReply(e)) break;
    if (e.type !== "message" || e.role !== "assistant" || typeof e.content !== "string") continue;
    const ask = lastAskIn(e.content);
    if (ask) found.push({ ask, eventId: e.eventId });
  }
  if (found.length === 0) return null;
  const [open, ...older] = found;
  // Re-asking the same question isn't a replacement, and one message never
  // carries more than a few notices (older ones are long stale anyway).
  const seen = new Set([open.ask.id]);
  const replaced: Ask[] = [];
  for (const f of older) {
    if (seen.has(f.ask.id)) continue;
    seen.add(f.ask.id);
    replaced.push(f.ask);
  }
  return { ask: open.ask, eventId: open.eventId, replaced: replaced.slice(0, MAX_REPLACED_NOTICES).reverse() };
}

/**
 * What became of each question the agent asked, by the agent message it came
 * from: the user's next reply answered the latest question before it (picked
 * or in words); earlier ones it replaced; one with no reply yet is waiting.
 */
export function deriveAskOutcomes(events: readonly MessageLike[]): Map<string, AskOutcome> {
  const out = new Map<string, AskOutcome>();
  let pending: string[] = []; // agent messages with a readable ask, oldest first
  const settle = (latest: AskOutcome) => {
    pending.forEach((id, i) => out.set(id, i === pending.length - 1 ? latest : { kind: "replaced" }));
    pending = [];
  };
  for (const e of events) {
    if (isUserReply(e)) {
      if (pending.length > 0) settle(outcomeOfReply(replyText(e)));
      continue;
    }
    if (e.type !== "message" || e.role !== "assistant" || typeof e.content !== "string") continue;
    if (lastAskIn(e.content)) pending.push(e.eventId);
  }
  // Only the newest of several unanswered questions is waiting; the rest were replaced.
  pending.forEach((id, i) => out.set(id, i === pending.length - 1 ? { kind: "waiting" } : { kind: "replaced" }));
  return out;
}
