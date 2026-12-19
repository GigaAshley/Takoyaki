// ─── BadgeDropLane.tsx ─────────────────────────────────────────────────────
// The one place a dragged thing is put away. While a pane handle (identity
// badge, task pill, pane bar) or a sidebar item (conversation row, app tile,
// project app row, project header) is dragged in this window, a ~115px lane
// appears along the left edge of the content area (beside the sidebar when
// it's open, at the window edge when it's collapsed):
//   - top two-thirds  → Close: closes it in this window. Always present; when
//                       the thing isn't open here it shows disabled ("Not
//                       open") and a drop there does nothing.
//   - bottom third    → Archive: the thing's own menu Archive, confirm
//                       included. Present only when that menu has Archive.
// Rule (shape-sidebar-drop-lane): the lane offers what the dragged thing's
// menu offers. AppShell works out both actions (badge-drag, lane-drag) and
// hands them in; the lane only places them.
//
// Grammar (user, 2026-08-29): the lane is NEUTRAL at rest and lights only
// under the cursor — coral for close, red for archive. A lit-at-rest lane
// would read as "already at the destination". A disabled Close never lights.
//
// Native DOM drag listeners — NOT React synthetic (patch #514 lesson): React
// portal boundaries + synthetic drag events don't co-bubble reliably;
// SplitView.tsx is the canonical shape mirrored here. Listeners attach via a
// callback ref → state, so they bind the moment the div mounts on the first
// drag (inline-260830-close-lane-callback-ref: a plain useRef + [] deps
// never attached, because the component returns null when idle). Props are
// forwarded through refs so their churn doesn't reattach listeners.
//
// `isolation: isolate` sandboxes the hover state's z-index budget (mirrors
// the SplitView Pane wrapper).

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Archive, X } from "lucide-react";
import { useDragPreviewClaim } from "./drag-preview-session";

export const BADGE_DROP_LANE_WIDTH = 115;

type Zone = "close" | "archive";

interface BadgeDropLaneProps {
  /** Something is being dragged in this window that the lane can take. */
  active: boolean;
  /** Closes it in this window; null = not open here, Close shows disabled. */
  onClose: (() => void) | null;
  /** Its menu's Archive, confirm included; null = no Archive zone. */
  onArchive: (() => void) | null;
  /** Archive is there but locked (a long-term agent): the zone shows greyed
   *  out with this note, isn't a drop target, and a drop there does nothing. */
  archiveLocked?: string | null;
}

/**
 * Mount gate for AppShell: no lane on mobile (no split view) or on the
 * mobile list screen (the sidebar fills the viewport). Sidebar state no
 * longer matters — the lane shows beside an open sidebar too.
 */
export function shouldMountBadgeDropLane(args: {
  isMobile: boolean;
  isMobileListScreen: boolean;
}): boolean {
  return !args.isMobile && !args.isMobileListScreen;
}

/** Which zone a cursor y falls in: the bottom third archives. */
export function zoneAt(rect: { top: number; height: number }, clientY: number, archiveZone: boolean): Zone {
  if (!archiveZone) return "close";
  return clientY >= rect.top + (rect.height * 2) / 3 ? "archive" : "close";
}

const CORAL_BG = "rgba(255, 184, 150, 0.22)";
const CORAL_BORDER = "rgba(255, 184, 150, 0.60)";
const RED_BG = "rgba(239, 68, 68, 0.25)";
const RED_BORDER = "rgba(239, 68, 68, 0.75)";

export default function BadgeDropLane({ active, onClose, onArchive, archiveLocked = null }: BadgeDropLaneProps) {
  const [outerEl, setOuterEl] = useState<HTMLDivElement | null>(null);
  const outerRef = useCallback((el: HTMLDivElement | null) => {
    setOuterEl(el);
  }, []);
  const [hover, setHover] = useState<Zone | null>(null);
  const { claim: claimPreview, release: releasePreview } = useDragPreviewClaim(
    "badge-drop-lane",
    () => setHover(null),
  );

  const onCloseRef = useRef(onClose);
  const onArchiveRef = useRef(onArchive);
  const archiveLockedRef = useRef(archiveLocked);
  onCloseRef.current = onClose;
  onArchiveRef.current = onArchive;
  archiveLockedRef.current = archiveLocked;

  useEffect(() => {
    const el = outerEl;
    if (el === null) return;

    const zoneOf = (e: DragEvent) =>
      zoneAt(el.getBoundingClientRect(), e.clientY, onArchiveRef.current !== null || archiveLockedRef.current !== null);
    // A zone that can act: Archive is only laid out when it can; Close can't
    // when the thing isn't open here.
    const live = (zone: Zone) => (zone === "archive" ? onArchiveRef.current !== null : onCloseRef.current !== null);

    // No check on what kind of drag this is: `active` is only ever true for
    // a drag that started in this window (badge-drag / lane-drag), and only
    // one drag can be in flight. Keep it that way — a drag from another
    // window must never make the lane act.
    const onDragOver = (e: DragEvent) => {
      // The lane owns this cursor position — keep the pane drop targets
      // underneath from reacting too.
      e.stopPropagation();
      const zone = zoneOf(e);
      if (!live(zone)) {
        // Disabled Close: not a drop target, never lit.
        if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
        setHover(null);
        releasePreview();
        return;
      }
      e.preventDefault();
      setHover(zone);
      claimPreview();
    };

    const onDragLeave = (e: DragEvent) => {
      // Bounding-rect guard: crossing onto a child fires dragleave too.
      const rect = el.getBoundingClientRect();
      const stillInside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (stillInside) return;
      setHover(null);
      releasePreview();
    };

    const onDrop = (e: DragEvent) => {
      setHover(null);
      releasePreview();
      e.preventDefault();
      e.stopPropagation();
      const zone = zoneOf(e);
      const close = onCloseRef.current;
      const archive = onArchiveRef.current;
      // eslint-disable-next-line no-console
      console.info(`[badge-lane-drop] zone=${zone} closeLive=${close !== null} archive=${archive !== null}`);
      // The archive confirm is a modal — open it after the drop has
      // finished, not while the browser is still inside the drag.
      if (zone === "archive") {
        if (archive !== null) setTimeout(archive, 0);
      } else if (close !== null) {
        close();
      }
    };

    el.addEventListener("dragover", onDragOver);
    el.addEventListener("dragleave", onDragLeave);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener("dragover", onDragOver);
      el.removeEventListener("dragleave", onDragLeave);
      el.removeEventListener("drop", onDrop);
    };
  }, [outerEl, claimPreview, releasePreview]);

  if (!active) return null;

  const closeLive = onClose !== null;
  const archiveZone = onArchive !== null || archiveLocked !== null;

  const zoneStyle = (zone: Zone, flex: number): CSSProperties => {
    const lit = hover === zone;
    const red = zone === "archive";
    const disabled = zone === "close" ? !closeLive : archiveLocked !== null;
    return {
      flex,
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
      fontSize: 12,
      fontWeight: 600,
      transition: "background 120ms ease, opacity 120ms ease",
      background: lit ? (red ? RED_BG : CORAL_BG) : "transparent",
      outline: lit ? `2px solid ${red ? RED_BORDER : CORAL_BORDER}` : "none",
      outlineOffset: -2,
      opacity: lit ? 1 : disabled ? 0.3 : 0.6,
      ...(red ? { borderTop: "1px dashed rgba(239, 68, 68, 0.45)" } : {}),
    };
  };

  return (
    <div
      ref={outerRef}
      data-testid="badge-drop-lane"
      data-hover={hover ?? "none"}
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        width: BADGE_DROP_LANE_WIDTH,
        zIndex: 30,
        isolation: "isolate",
        display: "flex",
        flexDirection: "column",
        background: "var(--color-pv-base)",
        borderRight: "1px solid var(--color-pv-border-quiet-strong)",
        color: "var(--color-pv-fg)",
      }}
    >
      <div
        data-testid="badge-drop-lane-close"
        data-disabled={closeLive ? undefined : "true"}
        style={zoneStyle("close", 2)}
        aria-label={closeLive ? "Drop here to close it" : "Not open, nothing to close"}
        aria-disabled={closeLive ? undefined : true}
      >
        <X size={26} aria-hidden="true" />
        <span>Close</span>
        {!closeLive && <span style={{ fontSize: 11, fontWeight: 400 }}>Not open</span>}
      </div>
      {archiveZone && (
        <div
          data-testid="badge-drop-lane-archive"
          data-disabled={archiveLocked !== null ? "true" : undefined}
          style={zoneStyle("archive", 1)}
          aria-label={archiveLocked ?? "Drop here to archive it"}
          aria-disabled={archiveLocked !== null ? true : undefined}
        >
          <Archive size={22} aria-hidden="true" />
          <span>Archive</span>
          {archiveLocked !== null && (
            <span style={{ fontSize: 11, fontWeight: 400, textAlign: "center", padding: "0 6px" }}>{archiveLocked}</span>
          )}
        </div>
      )}
    </div>
  );
}
