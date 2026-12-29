/**
 * local-drag-data — the in-memory copy of a drag that started in this window,
 * used when the browser reports no drag data on dragover / drop.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { dragPayload, __resetLocalDragDataForTests } from "./local-drag-data";
import { hasSkynetDragPayload } from "./SplitView";

const ROW = "application/x-skynet-row";

function store(data: Record<string, string>) {
  return {
    types: Object.keys(data),
    getData: (k: string) => data[k] ?? "",
  } as unknown as DataTransfer;
}
const EMPTY = store({});

function fire(type: string, dataTransfer: DataTransfer | null, target: EventTarget = document.body) {
  const evt = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(evt, "dataTransfer", { value: dataTransfer });
  target.dispatchEvent(evt);
}

function startDrag(data: Record<string, string>) {
  fire("dragstart", store(data));
}

beforeEach(() => {
  __resetLocalDragDataForTests();
  vi.useRealTimers();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

describe("local-drag-data", () => {
  it("returns the real data whenever the browser reports any type", () => {
    startDrag({ [ROW]: '{"id":"a"}' });
    const real = store({ [ROW]: '{"id":"b"}' });
    expect(dragPayload(real)).toBe(real);
  });

  it("falls back to this window's copy when the browser reports no types", () => {
    startDrag({ "text/plain": "a", [ROW]: '{"id":"a"}' });
    const p = dragPayload(EMPTY);
    expect(p?.types).toEqual(["text/plain", ROW]);
    expect(p?.getData(ROW)).toBe('{"id":"a"}');
    expect(p?.getData("application/x-unknown")).toBe("");
    expect(hasSkynetDragPayload(EMPTY)).toBe(true);
  });

  it("gives nothing new to a drag that never started in this window", () => {
    expect(dragPayload(EMPTY)).toBe(EMPTY);
    expect(hasSkynetDragPayload(EMPTY)).toBe(false);
    expect(dragPayload(null)).toBeNull();
  });

  it("never copies OS files", () => {
    startDrag({ Files: "" });
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });

  it("clears on dragend", () => {
    startDrag({ [ROW]: "{}" });
    fire("dragend", EMPTY);
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });

  it("clears after a drop, once the drop's own handlers have run", async () => {
    startDrag({ [ROW]: "{}" });
    let seenDuringDrop: unknown = null;
    const onDrop = () => (seenDuringDrop = dragPayload(EMPTY)?.getData(ROW));
    document.body.addEventListener("drop", onDrop);
    fire("drop", EMPTY);
    document.body.removeEventListener("drop", onDrop);
    expect(seenDuringDrop).toBe("{}");
    // The session sweep defers its drop end a tick.
    await new Promise((r) => setTimeout(r, 0));
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });

  it("clears on a press — the drag is over even if dragend was lost", () => {
    startDrag({ [ROW]: "{}" });
    fire("pointerdown", null);
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });

  it("a new drag never inherits the previous one's copy", () => {
    startDrag({ [ROW]: '{"id":"old"}' });
    // A drag whose source sets nothing a copy would hold.
    startDrag({});
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });

  it("clears when the drag goes quiet, so a later drag never drops as this one", () => {
    vi.useFakeTimers();
    startDrag({ [ROW]: "{}" });
    vi.advanceTimersByTime(1500); // no dragover → the session watchdog ends it
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });

  it("copies nothing from a cancelled dragstart", () => {
    const evt = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(evt, "dataTransfer", { value: store({ [ROW]: "{}" }) });
    evt.preventDefault();
    document.body.dispatchEvent(evt);
    expect(dragPayload(EMPTY)).toBe(EMPTY);
  });
});
