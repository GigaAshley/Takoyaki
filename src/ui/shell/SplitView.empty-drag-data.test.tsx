/**
 * SplitView — drops still land when the browser reports no drag data.
 *
 * Some browsers get into a state where every drag's dataTransfer is empty on
 * dragover and drop, though the source set it at dragstart. A drag that
 * started in this window must still preview and drop onto a pane.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, createEvent, cleanup } from "@testing-library/react";
import { SplitView } from "./SplitView";
import type { SplitNode } from "@/lib/split-tree";
import type { Tab } from "@/types/ui-types";
import { __resetLocalDragDataForTests } from "./local-drag-data";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));
vi.mock("@/shell/tabUtils", () => ({
  tabIcon: (_type: string) => "ICON",
}));

const ROW = "application/x-skynet-row";
const tabTarget = {
  id: "target",
  instanceId: "target",
  type: "terminal",
  label: "TargetTab",
  openedAt: 0,
  targetTmuxSession: null,
} as unknown as Tab;
const leaf = (tabId: string): SplitNode => ({ kind: "session", tabId });
const EMPTY = { types: [] as readonly string[], getData: () => "", dropEffect: "none" };

function dispatchAt(kind: "drop" | "dragOver", el: Element, x: number, y: number, dataTransfer: object) {
  const evt = createEvent[kind](el, { dataTransfer });
  Object.defineProperty(evt, "clientX", { value: x, configurable: true });
  Object.defineProperty(evt, "clientY", { value: y, configurable: true });
  fireEvent(el, evt);
  return evt;
}

function paneOuter(container: HTMLElement): HTMLElement {
  let cur: HTMLElement | null = (container.querySelector("[data-tab-id]") as HTMLElement).parentElement;
  while (cur && !cur.className.includes("relative isolate flex flex-col")) cur = cur.parentElement;
  if (!cur) throw new Error("Pane outer div not found");
  cur.getBoundingClientRect = () =>
    ({ left: 0, right: 100, top: 0, bottom: 100, width: 100, height: 100, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return cur;
}

function startRowDrag(source: Element, row: object) {
  const data: Record<string, string> = { "text/plain": "row-a", [ROW]: JSON.stringify(row) };
  const evt = createEvent.dragStart(source, {
    dataTransfer: { types: Object.keys(data), getData: (k: string) => data[k] ?? "" },
  });
  fireEvent(source, evt);
}

beforeEach(() => {
  cleanup();
  __resetLocalDragDataForTests();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("SplitView — empty browser drag data", () => {
  it("a row dragged from this window previews and drops on a pane edge", () => {
    const onDropRowInTree = vi.fn();
    const { container } = render(
      <>
        <div data-testid="row-source" draggable />
        <SplitView splitTree={leaf("target")} tabs={[tabTarget]} onDropRowInTree={onDropRowInTree} />
      </>,
    );
    const pane = paneOuter(container);
    startRowDrag(container.querySelector("[data-testid=row-source]")!, { id: "row-a" });

    const over = dispatchAt("dragOver", pane, 2, 50, EMPTY);
    expect(over.defaultPrevented).toBe(true);
    dispatchAt("drop", pane, 2, 50, EMPTY);

    expect(onDropRowInTree).toHaveBeenCalledTimes(1);
    expect(onDropRowInTree.mock.calls[0][0]).toEqual({ id: "row-a" });
    expect(onDropRowInTree.mock.calls[0][2]).toBe("left");
  });

  it("an empty drag with no local start is still refused", () => {
    const onDropRowInTree = vi.fn();
    const { container } = render(
      <SplitView splitTree={leaf("target")} tabs={[tabTarget]} onDropRowInTree={onDropRowInTree} />,
    );
    const pane = paneOuter(container);
    const over = dispatchAt("dragOver", pane, 2, 50, EMPTY);
    expect(over.defaultPrevented).toBe(false);
    dispatchAt("drop", pane, 2, 50, EMPTY);
    expect(onDropRowInTree).not.toHaveBeenCalled();
  });
});
