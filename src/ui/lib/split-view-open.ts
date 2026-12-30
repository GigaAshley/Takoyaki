// "Open in split view" — the menu item on everything that can be dragged into
// the split view (conversation and room rows, app tiles and rows, app and file
// chips, search results; the pencil's "New conversation in split view"). It
// puts the item where a drop on the right edge of the pane you're in would:
// beside the focused pane (else the largest), or, with no split up, beside
// what's showing. Something already on screen is focused instead of opened a
// second time. Desktop layout only — the items aren't offered on a phone.
//
// Surfaces deep in the sidebar, chat and search window ask through a window
// event; AppShell resolves the item to a tab and places it.

import type { ConversationSearchResult } from "@/api/conversation-search-api";
import type { FileChipDragPayload } from "@/features/pretty-view/file-url";
import type { Host } from "@/types/ui-types";
import type { SplitNode } from "./split-tree";
import { findLeaf } from "./split-tree";

export const OPEN_IN_SPLIT_VIEW_EVENT = "skynet:open-in-split-view";

/** A sidebar row, in the shape its drag carries. */
export interface SplitViewRow {
  id: string;
  host: Host | null;
  targetTmuxSession: string | null;
  fleetOnly: boolean;
  rdpHostRow: boolean;
  matrixRoomId?: string | null;
  roomTitle?: string | null;
}

export type OpenInSplitViewDetail =
  | { kind: "row"; row: SplitViewRow }
  | { kind: "app"; hostId: number; slug: string; title: string }
  | { kind: "file"; file: FileChipDragPayload }
  | { kind: "new-conversation" }
  | { kind: "search-result"; result: ConversationSearchResult };

export function requestOpenInSplitView(detail: OpenInSplitViewDetail): void {
  window.dispatchEvent(
    new CustomEvent<OpenInSplitViewDetail>(OPEN_IN_SPLIT_VIEW_EVENT, {
      detail,
    }),
  );
}

export type SplitViewOpenDecision = { kind: "focus" } | { kind: "beside" };

/** Already on screen — a pane of the split, or what's showing with no split
 *  up — is focused; anything else opens beside. */
export function decideSplitViewOpen(input: {
  tabId: string;
  splitTree: SplitNode | null;
  shownTabId: string | null;
}): SplitViewOpenDecision {
  const { tabId, splitTree, shownTabId } = input;
  if (splitTree !== null)
    return findLeaf(splitTree, tabId) !== null
      ? { kind: "focus" }
      : { kind: "beside" };
  return tabId === shownTabId ? { kind: "focus" } : { kind: "beside" };
}

/** An open tab for the same app, if any — reused rather than opening a copy. */
export function findAppTab<
  T extends { type: string; app?: { hostId: number; slug: string } },
>(tabs: readonly T[], hostId: number, slug: string): T | undefined {
  return tabs.find(
    (t) => t.type === "app" && t.app?.hostId === hostId && t.app.slug === slug,
  );
}

/** An open tab for the same file, if any — reused rather than opening a copy. */
export function findFileTab<
  T extends { type: string; file?: { host: string; path: string } },
>(tabs: readonly T[], host: string, path: string): T | undefined {
  return tabs.find(
    (t) => t.type === "file" && t.file?.host === host && t.file.path === path,
  );
}
