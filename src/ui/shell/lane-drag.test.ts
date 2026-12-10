import { describe, it, expect, beforeEach, vi } from "vitest";

import { getLaneDrag, startLaneDrag, __resetLaneDragForTests } from "./lane-drag";

beforeEach(() => {
  __resetLaneDragForTests();
  vi.spyOn(console, "info").mockImplementation(() => {});
});

function fire(type: string) {
  window.dispatchEvent(new Event(type));
}

describe("lane-drag", () => {
  it("holds what the drag source published", () => {
    const drag = { source: "sidebar" as const, close: null, archive: null };
    startLaneDrag(drag);
    expect(getLaneDrag()).toBe(drag);
  });

  it("any new dragstart clears it, so a source that publishes nothing never inherits one", () => {
    startLaneDrag({ source: "sidebar", close: null, archive: vi.fn() });
    fire("dragstart");
    expect(getLaneDrag()).toBeNull();
  });

  it("clears on dragend", () => {
    startLaneDrag({ source: "sidebar", close: null, archive: null });
    fire("dragend");
    expect(getLaneDrag()).toBeNull();
  });

  it("on drop, clears only after the drop's own handlers have run", () => {
    vi.useFakeTimers();
    startLaneDrag({ source: "sidebar", close: null, archive: null });
    fire("drop");
    expect(getLaneDrag()).not.toBeNull();
    vi.runAllTimers();
    expect(getLaneDrag()).toBeNull();
    vi.useRealTimers();
  });

  it("a press clears a drag whose end never arrived", () => {
    startLaneDrag({ source: "sidebar", close: null, archive: null });
    fire("pointerdown");
    expect(getLaneDrag()).toBeNull();
  });

  it("movement clears it only once the drag has gone quiet, not while drag events still flow", () => {
    vi.useFakeTimers();
    startLaneDrag({ source: "sidebar", close: null, archive: null });
    fire("dragover");
    fire("pointermove");
    expect(getLaneDrag()).not.toBeNull();
    // The drag-session watchdog fires after a dragover gap.
    vi.advanceTimersByTime(5000);
    fire("pointermove");
    expect(getLaneDrag()).toBeNull();
    vi.useRealTimers();
  });
});
