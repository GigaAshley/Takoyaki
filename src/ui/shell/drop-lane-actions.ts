// ─── drop-lane-actions.ts ──────────────────────────────────────────────────
// What the drop lane offers for the drag in flight (shape-sidebar-drop-lane):
// what the dragged thing's own menu offers.
//   - A pane handle (badge-drag) is open by definition, so Close is live.
//     An agent's archives through the badge path; any other pane's Archive is
//     what its bar published to lane-drag (an app's), else none.
//   - A sidebar item (lane-drag) brings its menu's Archive. Close is live
//     when it's open in this window's panes — an app's or a conversation
//     row's, matched here — and shuts those panes; disabled when there are
//     none. A project never is.
//   - Anything else: no lane.

import type { DraggedBadge } from "./badge-drag";
import type { ConversationMatch, LaneDrag } from "./lane-drag";

type LaneTab = {
  id: string;
  type: string;
  host?: { id: string };
  targetTmuxSession?: string | null;
  relayRoomId?: string;
  app?: { hostId: number; slug: string };
};

/** The panes in this window showing a sidebar conversation row. */
export function conversationTabIds(tabs: readonly LaneTab[], m: ConversationMatch): string[] {
  return tabs
    .filter((t) => {
      if (t.id === m.rowId) return true;
      if (m.roomId !== null) return t.relayRoomId === m.roomId;
      if (m.hostId === null || t.host?.id !== m.hostId) return false;
      if (m.rdpHost) return t.type === "rdp";
      return m.session !== null && t.type === "terminal" && t.targetTmuxSession === m.session;
    })
    .map((t) => t.id);
}

export interface DropLaneActions {
  active: boolean;
  onClose: (() => void) | null;
  onArchive: (() => void) | null;
  /** Archive is locked (a long-term agent): the zone shows greyed out with this note. */
  archiveLocked: string | null;
}

export function dropLaneActions(args: {
  draggedBadge: DraggedBadge | null;
  laneDrag: LaneDrag | null;
  tabs: readonly LaneTab[];
  /** Closes these tabs together (the next active tab is none of them). */
  closeTabs: (tabIds: string[]) => void;
  /** The agent's archive for this badge; null when the badge isn't an agent's. */
  agentArchive: (badge: DraggedBadge) => (() => void) | null;
  /** Why this badge's agent can't be archived (long-term), or null. */
  agentArchiveLocked?: (badge: DraggedBadge) => string | null;
}): DropLaneActions {
  const { draggedBadge, laneDrag, tabs, closeTabs, agentArchive, agentArchiveLocked } = args;
  // A badge whose tab is already gone (a cross-window move closed it before
  // its dragend could reach this window) hides the lane rather than leaving
  // it stuck over the content.
  if (draggedBadge !== null) {
    if (!tabs.some((t) => t.id === draggedBadge.tabId)) {
      return { active: false, onClose: null, onArchive: null, archiveLocked: null };
    }
    const paneArchive = laneDrag?.source === "pane" ? laneDrag.archive : null;
    const locked = agentArchiveLocked?.(draggedBadge) ?? null;
    return {
      active: true,
      onClose: () => closeTabs([draggedBadge.tabId]),
      onArchive: locked !== null ? null : (agentArchive(draggedBadge) ?? paneArchive),
      archiveLocked: locked,
    };
  }
  if (laneDrag !== null && laneDrag.source === "sidebar") {
    let onClose = laneDrag.close;
    if (laneDrag.app !== undefined) {
      const { hostId, slug } = laneDrag.app;
      const appTabIds = tabs
        .filter((t) => t.app !== undefined && t.app.hostId === hostId && t.app.slug === slug)
        .map((t) => t.id);
      onClose = appTabIds.length > 0 ? () => closeTabs(appTabIds) : null;
    } else if (laneDrag.conversation !== undefined) {
      const ids = conversationTabIds(tabs, laneDrag.conversation);
      onClose = ids.length > 0 ? () => closeTabs(ids) : null;
    }
    const locked = laneDrag.archiveLocked ?? null;
    return { active: true, onClose, onArchive: locked !== null ? null : laneDrag.archive, archiveLocked: locked };
  }
  return { active: false, onClose: null, onArchive: null, archiveLocked: null };
}
