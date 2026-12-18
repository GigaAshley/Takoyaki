/**
 * Conversation search's line judge (shape-search-matches-conversation).
 *
 * Search finds only what the conversation view shows, attributed the way the
 * view attributes it. Rather than keep its own rules about what counts, it
 * asks the same pipeline the conversation uses to turn transcript lines into
 * bubbles: the session-file parser, then the queued-send dedup, then the
 * bubble-text tidying ChatMessage applies before rendering. A line the
 * conversation hides judges to null; a line it shows judges to the words its
 * bubble displays and who the bubble belongs to.
 *
 * One judge per transcript, fed lines in file order — the queued-send dedup
 * is stateful (a queued send appears twice).
 *
 * One thing a single line can't tell: whether the user later cancelled a
 * message (the conversation learns that from the next prompt). Callers that
 * need it run the conversation's cancel tracker too — over the lines they
 * hold (user-reply-scan.ts) or via search's cancel pass
 * (conversation-search-cancels.ts).
 */

import { parseSessionLineQuietly } from "./session-file-parser.js";
import { __applyQueueDedupForTests } from "./queue-dedup.js";
import {
  agentBubbleText,
  userBubbleText,
} from "../../ui/features/pretty-view/bubble-text.js";

/** Whose bubble a match is in. `relay` = a relay message the agent sent;
 *  only those addressed to the viewer are kept (conversation-search.ts). */
export type SearchSpeaker = "user" | "agent" | "relay";

export interface JudgedLine {
  speaker: SearchSpeaker;
  /** The words the bubble displays. */
  text: string;
  /** relay only: the sender's mxid for a message the agent received; null for
   *  one the agent sent. */
  relayFrom?: string | null;
  /** relay only: who the agent addressed a message it sent (mxid or name as
   *  the agent wrote it), null when unknown or for a received message. */
  relayTo?: string | null;
  /** relay only: the room it went through, so the row can name the parties
   *  from the room's members the way the relay cards do. */
  relayRoom?: string | null;
}

export interface SearchLineJudge {
  judge(rawLine: string): JudgedLine | null;
  /** What the dedup steps remember so far — enough to carry on judging the
   *  same transcript later from where this judge stopped (the search index
   *  judges each transcript a piece at a time). */
  state(): SearchLineJudgeState;
}

export interface SearchLineJudgeState {
  /** Queued sends still waiting for their dequeue repeat. */
  queued: Array<[string, number]>;
}

export function createSearchLineJudge(from?: SearchLineJudgeState | null): SearchLineJudge {
  const queueDedup = new Map<string, number>(from?.queued ?? []);

  return {
    state(): SearchLineJudgeState {
      return { queued: [...queueDedup] };
    },
    judge(rawLine: string): JudgedLine | null {
      const parsed = parseSessionLineQuietly(rawLine);

      if (parsed.kind === "message" || parsed.kind === "image") {
        if (parsed.kind === "message" && parsed.interrupted) return null;
        if (parsed.role !== "user" && parsed.role !== "assistant") return null;
        // Queued sends: the conversation shows the enqueue and drops the
        // dequeue repeat. Opening a conversation replays the whole file at one
        // moment, so the repeat window never runs out there; a fixed clock
        // does the same here.
        let rawObj: Record<string, unknown>;
        try {
          rawObj = JSON.parse(rawLine) as Record<string, unknown>;
        } catch {
          return null;
        }
        const { suppress } = __applyQueueDedupForTests({
          parsedFrame: parsed,
          rawObj,
          dedupMap: queueDedup,
          now: 0,
        });
        if (suppress) return null;
        const raw = parsed.kind === "message" ? parsed.content : parsed.text;
        const text = parsed.role === "user" ? userBubbleText(raw) : agentBubbleText(raw);
        if (text.trim().length === 0) return null;
        return { speaker: parsed.role === "user" ? "user" : "agent", text };
      }

      // An agent's conversation doesn't show the relay messages it received.
      if (parsed.kind === "relay_inbound") return null;

      // Its sends show only when addressed to the user — who that is the
      // judge can't know, so search keeps them and drops the rest per viewer
      // (conversation-search.ts).
      if (parsed.kind === "relay_outbound") {
        // A send whose body couldn't be read shows no words to match.
        if (parsed.body === null || parsed.body.trim().length === 0) return null;
        return {
          speaker: "relay",
          text: parsed.body,
          relayFrom: null,
          relayTo: parsed.to ?? null,
          relayRoom: parsed.room,
        };
      }

      return null;
    },
  };
}
