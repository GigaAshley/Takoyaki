// ─── BadgeDropLane.test.tsx ────────────────────────────────────────────────
// The close / archive lane shown while a pane handle or a sidebar item is
// dragged (shape-sidebar-drop-lane). AppShell works out what Close and
// Archive do; the lane places them, disables Close when the thing isn't open,
// and runs the right one on drop.
//
// The lane attaches NATIVE drag listeners (patch #514 lesson), so events are
// dispatched as real DOM events with `dataTransfer` / `clientY` patched on
// via Object.defineProperty (jsdom's DragEvent init ignores both).
// getBoundingClientRect is pinned to a 115×900 rect: y < 600 is the close
// zone, y ≥ 600 the archive zone.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, act, cleanup } from "@testing-library/react";

import BadgeDropLane, { shouldMountBadgeDropLane, zoneAt } from "./BadgeDropLane";

function makeDataTransferStub(entries: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(entries));
  return {
    dropEffect: "move" as string,
    getData: (type: string) => store.get(type) ?? "",
    get types() {
      return Array.from(store.keys());
    },
  };
}
type Dt = ReturnType<typeof makeDataTransferStub>;

function dispatchNative(
  el: Element,
  type: "dragover" | "drop" | "dragleave",
  dt: Dt,
  at: { x?: number; y: number },
): Event {
  const evt = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(evt, "dataTransfer", { value: dt, configurable: true });
  Object.defineProperty(evt, "clientX", { value: at.x ?? 50, configurable: true });
  Object.defineProperty(evt, "clientY", { value: at.y, configurable: true });
  act(() => {
    el.dispatchEvent(evt);
  });
  return evt;
}

const RECT: DOMRect = {
  left: 0,
  top: 0,
  right: 115,
  bottom: 900,
  x: 0,
  y: 0,
  width: 115,
  height: 900,
  toJSON() {
    return this;
  },
};
const CLOSE_Y = 300;
const ARCHIVE_Y = 750;

const badgeDt = () =>
  makeDataTransferStub({ "text/plain": "tab-1", "application/x-skynet-badge": JSON.stringify({ tabId: "tab-1" }) });
const rowDt = () => makeDataTransferStub({ "text/plain": "row-1", "application/x-skynet-row": "{}" });

let originalRect: () => DOMRect;
beforeEach(() => {
  cleanup();
  originalRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () => RECT;
});
afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = originalRect;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderLane(opts: { closeLive?: boolean; archive?: boolean } = {}) {
  const onClose = vi.fn();
  const onArchive = vi.fn();
  const utils = render(
    <BadgeDropLane
      active={true}
      onClose={opts.closeLive === false ? null : onClose}
      onArchive={opts.archive === false ? null : onArchive}
    />,
  );
  return { ...utils, onClose, onArchive, lane: () => utils.getByTestId("badge-drop-lane") };
}

describe("BadgeDropLane", () => {
  it("renders nothing when nothing is being dragged", () => {
    const { queryByTestId } = render(<BadgeDropLane active={false} onClose={vi.fn()} onArchive={null} />);
    expect(queryByTestId("badge-drop-lane")).toBeNull();
  });

  it("is neutral at rest, with a Close zone and an Archive zone", () => {
    const { lane, getByTestId } = renderLane();
    expect(lane().getAttribute("data-hover")).toBe("none");
    expect(lane().getAttribute("style")).toContain("var(--color-pv-base)");
    expect(getByTestId("badge-drop-lane-close").textContent).toBe("Close");
    expect(getByTestId("badge-drop-lane-close").getAttribute("data-disabled")).toBeNull();
    expect(getByTestId("badge-drop-lane-archive").textContent).toContain("Archive");
  });

  it("lights the close zone (coral) over the top two-thirds, archive (red) over the bottom third", () => {
    const { lane, getByTestId } = renderLane();
    const dt = badgeDt();
    const over = dispatchNative(lane(), "dragover", dt, { y: CLOSE_Y });
    expect(over.defaultPrevented).toBe(true);
    expect(lane().getAttribute("data-hover")).toBe("close");
    expect(getByTestId("badge-drop-lane-close").getAttribute("style")).toContain("rgba(255, 184, 150, 0.22)");

    dispatchNative(lane(), "dragover", dt, { y: ARCHIVE_Y });
    expect(lane().getAttribute("data-hover")).toBe("archive");
    expect(getByTestId("badge-drop-lane-archive").getAttribute("style")).toContain("rgba(239, 68, 68, 0.25)");
  });

  it("takes sidebar drags the same as pane-handle drags", () => {
    const { lane, onClose } = renderLane();
    const over = dispatchNative(lane(), "dragover", rowDt(), { y: CLOSE_Y });
    expect(over.defaultPrevented).toBe(true);
    expect(lane().getAttribute("data-hover")).toBe("close");
    dispatchNative(lane(), "drop", rowDt(), { y: CLOSE_Y });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("drop on the close zone closes it", () => {
    const { lane, onClose, onArchive } = renderLane();
    const dt = badgeDt();
    dispatchNative(lane(), "dragover", dt, { y: CLOSE_Y });
    const drop = dispatchNative(lane(), "drop", dt, { y: CLOSE_Y });
    expect(drop.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onArchive).not.toHaveBeenCalled();
    expect(lane().getAttribute("data-hover")).toBe("none");
  });

  it("drop on the archive zone runs the menu's Archive after the drop has finished", () => {
    vi.useFakeTimers();
    const { lane, onClose, onArchive } = renderLane();
    dispatchNative(lane(), "drop", rowDt(), { y: ARCHIVE_Y });
    // Deferred past the drop so the confirm modal doesn't open mid-drag.
    expect(onArchive).not.toHaveBeenCalled();
    act(() => {
      vi.runAllTimers();
    });
    expect(onArchive).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("without Archive (relay room, remote desktop, conversation app) Close fills the lane", () => {
    const { lane, queryByTestId, onClose, onArchive } = renderLane({ archive: false });
    expect(queryByTestId("badge-drop-lane-archive")).toBeNull();
    dispatchNative(lane(), "dragover", badgeDt(), { y: ARCHIVE_Y });
    expect(lane().getAttribute("data-hover")).toBe("close");
    dispatchNative(lane(), "drop", badgeDt(), { y: ARCHIVE_Y });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onArchive).not.toHaveBeenCalled();
  });

  describe("when the thing isn't open here", () => {
    it("shows Close disabled with Not open, in the same place", () => {
      const { getByTestId } = renderLane({ closeLive: false });
      const close = getByTestId("badge-drop-lane-close");
      expect(close.getAttribute("data-disabled")).toBe("true");
      expect(close.getAttribute("aria-disabled")).toBe("true");
      expect(close.textContent).toContain("Not open");
      expect(close.getAttribute("style")).toContain("opacity: 0.3");
      expect(getByTestId("badge-drop-lane-archive")).toBeTruthy();
    });

    it("never lights Close and doesn't accept a drop there", () => {
      const { lane, getByTestId } = renderLane({ closeLive: false });
      const dt = rowDt();
      const over = dispatchNative(lane(), "dragover", dt, { y: CLOSE_Y });
      expect(over.defaultPrevented).toBe(false);
      expect(dt.dropEffect).toBe("none");
      expect(lane().getAttribute("data-hover")).toBe("none");
      expect(getByTestId("badge-drop-lane-close").getAttribute("style")).not.toContain("rgba(255, 184, 150");
    });

    it("but still stops the drag reaching the panes underneath", () => {
      const { lane } = renderLane({ closeLive: false });
      const below = vi.fn();
      lane().parentElement!.addEventListener("dragover", below);
      dispatchNative(lane(), "dragover", rowDt(), { y: CLOSE_Y });
      expect(below).not.toHaveBeenCalled();
    });

    it("a drop that lands on Close anyway does nothing", () => {
      const { lane, onClose, onArchive } = renderLane({ closeLive: false });
      dispatchNative(lane(), "drop", rowDt(), { y: CLOSE_Y });
      expect(onClose).not.toHaveBeenCalled();
      expect(onArchive).not.toHaveBeenCalled();
    });

    it("Archive still lights and archives", () => {
      vi.useFakeTimers();
      const { lane, onArchive } = renderLane({ closeLive: false });
      const over = dispatchNative(lane(), "dragover", rowDt(), { y: ARCHIVE_Y });
      expect(over.defaultPrevented).toBe(true);
      expect(lane().getAttribute("data-hover")).toBe("archive");
      dispatchNative(lane(), "drop", rowDt(), { y: ARCHIVE_Y });
      act(() => {
        vi.runAllTimers();
      });
      expect(onArchive).toHaveBeenCalledTimes(1);
    });

    it("with no Archive either, the whole lane is a disabled Close", () => {
      const { lane, queryByTestId, onClose } = renderLane({ closeLive: false, archive: false });
      expect(queryByTestId("badge-drop-lane-archive")).toBeNull();
      const over = dispatchNative(lane(), "dragover", rowDt(), { y: ARCHIVE_Y });
      expect(over.defaultPrevented).toBe(false);
      dispatchNative(lane(), "drop", rowDt(), { y: ARCHIVE_Y });
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe("when Archive is locked (a long-term agent)", () => {
    const NOTE = "Long-term agent: turn off Long-term first";
    function renderLocked() {
      const onClose = vi.fn();
      const utils = render(<BadgeDropLane active={true} onClose={onClose} onArchive={null} archiveLocked={NOTE} />);
      return { ...utils, onClose, lane: () => utils.getByTestId("badge-drop-lane") };
    }

    it("still shows the archive zone, greyed out, with the note", () => {
      const { getByTestId } = renderLocked();
      const zone = getByTestId("badge-drop-lane-archive");
      expect(zone.getAttribute("data-disabled")).toBe("true");
      expect(zone.getAttribute("aria-disabled")).toBe("true");
      expect(zone.getAttribute("aria-label")).toBe(NOTE);
      expect(zone.textContent).toContain("Archive");
      expect(zone.textContent).toContain(NOTE);
      expect(zone.getAttribute("style")).toContain("opacity: 0.3");
    });

    it("is not a drop target and never lights", () => {
      const { lane } = renderLocked();
      const dt = rowDt();
      const over = dispatchNative(lane(), "dragover", dt, { y: ARCHIVE_Y });
      expect(over.defaultPrevented).toBe(false);
      expect(dt.dropEffect).toBe("none");
      expect(lane().getAttribute("data-hover")).toBe("none");
    });

    it("a drop on it does nothing (not even Close)", () => {
      vi.useFakeTimers();
      const { lane, onClose } = renderLocked();
      dispatchNative(lane(), "drop", badgeDt(), { y: ARCHIVE_Y });
      act(() => {
        vi.runAllTimers();
      });
      expect(onClose).not.toHaveBeenCalled();
    });

    it("Close above it still closes", () => {
      const { lane, onClose } = renderLocked();
      dispatchNative(lane(), "drop", badgeDt(), { y: CLOSE_Y });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("unlocked Archive carries no disabled marks", () => {
      const { getByTestId } = renderLane();
      const zone = getByTestId("badge-drop-lane-archive");
      expect(zone.getAttribute("data-disabled")).toBeNull();
      expect(zone.getAttribute("aria-label")).toBe("Drop here to archive it");
    });
  });

  it("a dragleave still inside the rect (child crossing) keeps the hover", () => {
    const { lane } = renderLane();
    const dt = badgeDt();
    dispatchNative(lane(), "dragover", dt, { y: CLOSE_Y });
    dispatchNative(lane(), "dragleave", dt, { x: 50, y: CLOSE_Y });
    expect(lane().getAttribute("data-hover")).toBe("close");
    dispatchNative(lane(), "dragleave", dt, { x: 400, y: CLOSE_Y });
    expect(lane().getAttribute("data-hover")).toBe("none");
  });

  it("attaches listeners when it mounts after starting with no drag (callback-ref regression)", () => {
    const onClose = vi.fn();
    const { rerender, getByTestId } = render(<BadgeDropLane active={false} onClose={onClose} onArchive={null} />);
    rerender(<BadgeDropLane active={true} onClose={onClose} onArchive={null} />);
    dispatchNative(getByTestId("badge-drop-lane"), "drop", badgeDt(), { y: CLOSE_Y });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("zoneAt", () => {
  it("bottom third is archive; everything is close without an archive zone", () => {
    const r = { top: 100, height: 900 };
    expect(zoneAt(r, 100, true)).toBe("close");
    expect(zoneAt(r, 699, true)).toBe("close");
    expect(zoneAt(r, 700, true)).toBe("archive");
    expect(zoneAt(r, 999, false)).toBe("close");
  });
});

describe("shouldMountBadgeDropLane", () => {
  it("mounts on desktop whether or not the sidebar is open; never on mobile", () => {
    expect(shouldMountBadgeDropLane({ isMobile: false, isMobileListScreen: false })).toBe(true);
    expect(shouldMountBadgeDropLane({ isMobile: true, isMobileListScreen: false })).toBe(false);
    expect(shouldMountBadgeDropLane({ isMobile: false, isMobileListScreen: true })).toBe(false);
  });
});
