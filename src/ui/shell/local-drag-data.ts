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
// reports none — a drag with real data behaves exactly as before. A drag from
// another window never has a copy here, so it gets nothing new.
//
// The copy is cleared the way lane-drag clears its record: at the next
// dragstart (capture, before the source sets anything), after a drop's own
// handlers have run, on dragend, and on a press or movement after the drag
// went quiet — for a drag whose dragend never reached the window.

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
let quiet = false;
let dragNo = 0;

function clear(): void {
  quiet = false;
  current = null;
}

function onDragStartCapture(): void {
  clear();
}

function onDragStartBubble(e: DragEvent): void {
  const dt = e.dataTransfer;
  if (dt === null) return;
  // OS files never start in this window's DOM; a copy of them would be
  // meaningless anyway.
  const types = Array.from(dt.types).filter((t) => t !== "Files");
  if (types.length === 0) return;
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
  window.addEventListener("dragover", () => (quiet = false), true);
  window.addEventListener("pointerdown", clear, true);
  window.addEventListener(
    "pointermove",
    () => {
      if (quiet && current !== null) clear();
    },
    true,
  );
  // A real end only — a watchdog end is a dragover gap in a still-live drag.
  subscribeDragSessionEnd((reason) => {
    if (reason === "drop") setTimeout(clear, 0);
    else if (reason === "dragend") clear();
    else quiet = true;
  });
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
  if (dt.types.length > 0 || current === null) return dt;
  if (!current.fallbackLogged) {
    current.fallbackLogged = true;
    // eslint-disable-next-line no-console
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
