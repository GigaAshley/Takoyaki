// ─── local-drag-data.ts ────────────────────────────────────────────────────
// What a drag that started in this window carries, kept in memory so drop
// targets still know what's being dragged when the browser stops telling
// them.
//
// Browsers can get into a state where every drag reports no data at all on
// dragover and drop (`dataTransfer.types` is empty) even though the source set
// it at dragstart. It has been seen after a drag interrupted by the window
// losing focus, and it lasts until the browser restarts, in every tab. Every
// drop target that checks the drag's type then refuses the drop — the
// permanent no-drop cursor. The drop lane kept working because it already
// remembers its drag itself (lane-drag.ts); this gives every other target the
// same footing.
//
// The drag source's data store is always readable during its own dragstart,
// so a window bubble-phase dragstart listener (after the source's handlers,
// React's included) copies it here. `dragPayload(dt)` hands back the real
// DataTransfer whenever it reports any type, and the copy only when it
// reports none — a drag with real data behaves exactly as before. (One
// difference while falling back: the copy answers getData during dragover,
// where the browser would return "".) A drag from another window never has a
// copy here, so it gets nothing new.
//
// The copy must never outlive its drag, or a later drag the browser reports
// empty would drop as the old one. It is cleared at the next dragstart
// (capture, before the source sets anything), on drop, on dragend, on a
// press, and when the drag goes quiet (the drag session's watchdog) — so a
// drag of ours that leaves the window for a moment loses the fallback, which
// costs a refused drop rather than a wrong one.

import { subscribeDragSessionEnd } from "./drag-preview-session";

/** The read side of a DataTransfer, which the copy also satisfies. */
export interface DragPayload {
  readonly types: readonly string[];
  getData(format: string): string;
}

interface Snapshot extends DragPayload {
  dragNo: number;
  fallbackLogged: boolean;
}

let current: Snapshot | null = null;
let installed = false;
let dragNo = 0;

function clear(): void {
  current = null;
}

function onDragStartCapture(): void {
  clear();
}

function onDragStartBubble(e: DragEvent): void {
  const dt = e.dataTransfer;
  if (dt === null || e.defaultPrevented) return;
  // OS files never start in this window's DOM; a copy of them would be
  // meaningless anyway.
  // `?? []`: a hand-built DataTransfer (tests, synthetic events) may carry no types.
  const types = Array.from(dt.types ?? []).filter((t) => t !== "Files");
  if (types.length === 0) {
    // The fallback rests on the source's data being readable at its own
    // dragstart; this line says when even that came up empty.
    console.info("[local-drag] dragstart with no drag data — nothing to fall back on");
    return;
  }
  const data = new Map<string, string>();
  for (const t of types) data.set(t, dt.getData(t));
  dragNo += 1;
  current = {
    dragNo,
    fallbackLogged: false,
    types,
    getData: (format: string) => data.get(format) ?? "",
  };
}

function install(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("dragstart", onDragStartCapture, true);
  window.addEventListener("dragstart", onDragStartBubble);
  window.addEventListener("pointerdown", clear, true);
  // Every end, the watchdog's included (see the header). The session already
  // defers its drop end until the drop's own handlers have run.
  subscribeDragSessionEnd(clear);
}

install();

/**
 * The drag's data: the real DataTransfer when the browser reports any type,
 * else this window's copy of the drag it started, else the (empty) real one.
 */
export function dragPayload(dt: DataTransfer): DragPayload;
export function dragPayload(dt: DataTransfer | null | undefined): DragPayload | null;
export function dragPayload(dt: DataTransfer | null | undefined): DragPayload | null {
  if (dt == null) return null;
  if ((dt.types?.length ?? 0) > 0 || current === null) return dt;
  if (!current.fallbackLogged) {
    current.fallbackLogged = true;
    console.info(
      `[local-drag] fallback drag=${current.dragNo} — browser reported no drag data; using this window's copy types=${JSON.stringify(current.types)}`,
    );
  }
  return current;
}

/** Test-only. */
export function __resetLocalDragDataForTests(): void {
  clear();
}
