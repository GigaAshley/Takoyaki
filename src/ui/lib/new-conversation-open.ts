// Where a click on the pencil (or a project's / role's "new conversation")
// lands. A fresh new-conversation pane opens and shows the way a
// conversation click does — unless what's on screen already is a lone
// new-conversation pane: then that one is used (the pencil leaves it as it
// is; a project or role switches it to that starting point).

import type { SplitNode } from "./split-tree";
import { findLeaf } from "./split-tree";

export type NewConversationOpenDecision =
  | { kind: "reuse"; tabId: string }
  | { kind: "open" };

export function decideNewConversationOpen(input: {
  /** The tab on screen (the selected one), if any. */
  shown: { id: string; type: string } | undefined;
  splitTree: SplitNode | null;
  /** A phone shows one pane at a time — never a split. */
  isMobile: boolean;
  /** The shown pane's conversation is being created right now: it's left
   *  alone (it becomes that conversation), and a fresh pane opens instead. */
  shownIsStarting?: boolean;
}): NewConversationOpenDecision {
  const { shown, splitTree, isMobile } = input;
  if (shown === undefined || shown.type !== "new-conversation") return { kind: "open" };
  if (input.shownIsStarting) return { kind: "open" };
  // Shown alone: no split, a phone, a lone pane left over from closing one,
  // or laid over a split it isn't part of.
  const alone =
    isMobile || splitTree === null || splitTree.kind === "session" || findLeaf(splitTree, shown.id) === null;
  return alone ? { kind: "reuse", tabId: shown.id } : { kind: "open" };
}

/**
 * The tab to show when the one on screen goes: the last of the others, skipping
 * new-conversation panes that were closed while being made (they wait out of
 * sight and must never come back on screen) — the dashboard when none is left.
 */
export function lastShowableTab(otherTabIds: readonly string[], hidden: ReadonlySet<string>): string {
  for (let i = otherTabIds.length - 1; i >= 0; i--) {
    if (!hidden.has(otherTabIds[i])) return otherTabIds[i];
  }
  return "dashboard";
}

/**
 * A new-conversation pane closed while its conversation is being made steps
 * out of sight rather than going (it finishes there). If it was on screen,
 * the view moves on: to what was showing before it opened, if that's still
 * open and showable, else the last showable other tab, else the dashboard.
 * Off screen: nothing to move (null).
 */
export function viewAfterStartingPaneSteppedAside(input: {
  tabId: string;
  shownNow: boolean;
  /** What was showing when the pane opened, if anything. */
  prev: string | null;
  /** Every open tab's id, the pane's own included. */
  openTabIds: readonly string[];
  /** Panes already closed while being made. */
  hidden: ReadonlySet<string>;
}): string | null {
  if (!input.shownNow) return null;
  const others = input.openTabIds.filter((id) => id !== input.tabId);
  if (input.prev !== null && others.includes(input.prev) && !input.hidden.has(input.prev)) return input.prev;
  return lastShowableTab(others, input.hidden);
}
