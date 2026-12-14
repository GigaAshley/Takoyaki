// Where a search result opens. While a split is up (two or more panes, not
// a phone) it joins the split beside the largest pane — where the pencil's
// new conversation lands — instead of covering the whole arrangement; if
// it's already one of the panes it's just focused. Otherwise it takes over
// the view — and a lone pane left over from an earlier split (or a drop into
// an empty view) is replaced, not kept hidden underneath: kept, it would
// still count as on screen (its sidebar row lit) and swallow drops meant to
// split beside the conversation now showing.

import type { SplitNode, SplitPath } from "./split-tree";
import { findLeaf, splitTargetForOpen } from "./split-tree";

export type SearchResultPlacement =
  | { kind: "alone" }
  | { kind: "replace" }
  | { kind: "focus" }
  | { kind: "join"; path: SplitPath };

export function decideSearchResultPlacement(input: {
  tabId: string;
  splitTree: SplitNode | null;
  /** A phone shows one pane at a time — never a split. */
  isMobile: boolean;
}): SearchResultPlacement {
  const { tabId, splitTree, isMobile } = input;
  if (isMobile || splitTree === null) return { kind: "alone" };
  if (findLeaf(splitTree, tabId) !== null) return { kind: "focus" };
  const path = splitTargetForOpen(splitTree);
  return path === null ? { kind: "replace" } : { kind: "join", path };
}

/** The open tab already showing a search result's conversation, if any —
 *  the archived view for an archived result, the live conversation
 *  otherwise — so a click brings it forward instead of opening a second. */
export function findOpenResultTab<
  T extends { id: string; type: string; sessionKind?: string; host?: { id: string }; targetTmuxSession?: string | null },
>(tabs: readonly T[], hostId: string, identityKey: string, archived: boolean): T | undefined {
  const key = identityKey.toLowerCase();
  return tabs.find(
    (t) =>
      t.type === "terminal" &&
      t.host?.id === hostId &&
      (t.targetTmuxSession ?? "").toLowerCase() === key &&
      (archived ? t.sessionKind === "archived" : t.sessionKind === undefined || t.sessionKind === "harness"),
  );
}
