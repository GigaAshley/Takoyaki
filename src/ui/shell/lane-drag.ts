// ─── lane-drag.ts ──────────────────────────────────────────────────────────
// What the drop lane (BadgeDropLane) may do with the thing being dragged, for
// drags that start in the sidebar — conversation rows, app tiles, project app
// rows, project headers — and for an app pane's bar.
//
// Rule (shape-sidebar-drop-lane): the lane offers what the dragged thing's own
// menu offers. The drag source knows that at dragstart — whether it's open in
// this window and what its menu's Archive does — so it publishes it here, and
// AppShell hands it to the lane. Close closes it in this window only; Archive
// is the menu's own item, confirm included.
//
// Only drags that start in this window set it; every dragstart clears it first
// (capture phase, before the source's own handler), so a drag whose source
// publishes nothing — a file chip, a remote-desktop bar — never inherits an
// earlier one.

import { useSyncExternalStore } from "react";
import { subscribeDragSessionEnd } from "./drag-preview-session";

export interface LaneDrag {
  /** Where the drag started. Sidebar drags bring up the lane on their own. */
  source: "sidebar" | "pane";
  /**
   * Closes it in this window. null = it isn't open here (or is never opened
   * as a pane, like a project): Close shows disabled.
   */
  close: (() => void) | null;
  /**
   * An app: AppShell closes every pane of it in this window. Set instead of
   * `close`, since only AppShell knows which panes show the app.
   */
  app?: { hostId: number; slug: string };
  /**
   * A conversation row (agent, relay room, remote desktop): AppShell closes
   * the panes showing it in this window. Set instead of `close` — whether a
   * row is open is read from this window's panes, not the sidebar's own
   * list, which can still hold a row whose pane was closed another way.
   */
  conversation?: ConversationMatch;
  /** Archive is there but locked (a long-term agent): the zone shows greyed
   *  out with this note, and a drop there does nothing. */
  archiveLocked?: string;
  /** The menu's own Archive (its confirm included). null = no Archive zone. */
  archive: (() => void) | null;
}

export interface ConversationMatch {
  /** The row's id — an open conversation's pane has the same id. */
  rowId: string;
  /** Host (wire string) and session, for an agent or terminal row. */
  hostId: string | null;
  session: string | null;
  /** A relay room's id. */
  roomId: string | null;
  /** A remote-desktop row: its machine's remote-desktop pane. */
  rdpHost: boolean;
}

let current: LaneDrag | null = null;
const listeners = new Set<() => void>();
let installed = false;
// No dragover since the drag-session watchdog fired.
let quiet = false;

function set(next: LaneDrag | null): void {
  quiet = false;
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("dragstart", () => set(null), true);
  // Fallback for a drag whose dragend never reaches the window (its source
  // row re-rendered away mid-drag): pointer events don't fire during a
  // native drag, so a press — or movement after the drag went quiet — means
  // it's over. Without this the lane would sit over the content.
  window.addEventListener("dragover", () => (quiet = false), true);
  window.addEventListener("pointerdown", () => set(null), true);
  window.addEventListener(
    "pointermove",
    () => {
      if (quiet && current !== null) set(null);
    },
    true,
  );
  // A real end only — a watchdog end is a dragover gap in a still-live drag.
  // On drop, clear after the drop's own handlers have run.
  subscribeDragSessionEnd((reason) => {
    if (reason === "drop") setTimeout(() => set(null), 0);
    else if (reason === "dragend") set(null);
    else quiet = true;
  });
}

install();

/** Called by a drag source from its dragstart handler. */
export function startLaneDrag(drag: LaneDrag): void {
  install();
  // eslint-disable-next-line no-console
  console.info(
    `[lane-drag] start source=${drag.source} kind=${drag.app ? "app" : drag.conversation ? "conversation" : "other"} archive=${drag.archive !== null}`,
  );
  set(drag);
}

export function getLaneDrag(): LaneDrag | null {
  return current;
}

function subscribe(cb: () => void): () => void {
  install();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useLaneDrag(): LaneDrag | null {
  return useSyncExternalStore(subscribe, getLaneDrag, () => null);
}

/** Test-only. */
export function __resetLaneDragForTests(): void {
  set(null);
}
