import { describe, expect, it, vi } from "vitest";
import {
  OPEN_IN_SPLIT_VIEW_EVENT,
  decideSplitViewOpen,
  findAppTab,
  findFileTab,
  requestOpenInSplitView,
} from "./split-view-open";
import type { SplitNode } from "./split-tree";

const leaf = (tabId: string): SplitNode => ({ kind: "session", tabId });
const two: SplitNode = { kind: "split", direction: "horizontal", children: [leaf("a"), leaf("b")] };

describe("decideSplitViewOpen", () => {
  it("focuses a pane that's already in the split", () => {
    expect(decideSplitViewOpen({ tabId: "b", splitTree: two, shownTabId: "a" })).toEqual({ kind: "focus" });
  });

  it("opens beside when the item isn't in the split", () => {
    expect(decideSplitViewOpen({ tabId: "c", splitTree: two, shownTabId: "a" })).toEqual({ kind: "beside" });
  });

  it("with no split, focuses what's already showing", () => {
    expect(decideSplitViewOpen({ tabId: "a", splitTree: null, shownTabId: "a" })).toEqual({ kind: "focus" });
  });

  it("with no split, opens anything else beside what's showing", () => {
    expect(decideSplitViewOpen({ tabId: "c", splitTree: null, shownTabId: "a" })).toEqual({ kind: "beside" });
  });

  it("a lone pane counts as on screen", () => {
    expect(decideSplitViewOpen({ tabId: "a", splitTree: leaf("a"), shownTabId: "z" })).toEqual({ kind: "focus" });
    expect(decideSplitViewOpen({ tabId: "c", splitTree: leaf("a"), shownTabId: "a" })).toEqual({ kind: "beside" });
  });
});

describe("finding an open copy", () => {
  const tabs = [
    { id: "t1", type: "app", app: { hostId: 3, slug: "notes" } },
    { id: "t2", type: "file", file: { host: "box", path: "/home/u/a.md" } },
    { id: "t3", type: "terminal" },
  ];

  it("matches an app by machine and slug", () => {
    expect(findAppTab(tabs, 3, "notes")?.id).toBe("t1");
    expect(findAppTab(tabs, 4, "notes")).toBeUndefined();
    expect(findAppTab(tabs, 3, "other")).toBeUndefined();
  });

  it("matches a file by machine and path", () => {
    expect(findFileTab(tabs, "box", "/home/u/a.md")?.id).toBe("t2");
    expect(findFileTab(tabs, "box", "/home/u/b.md")).toBeUndefined();
    expect(findFileTab(tabs, "other", "/home/u/a.md")).toBeUndefined();
  });
});

describe("requestOpenInSplitView", () => {
  it("hands the item to the shell as a window event", () => {
    const seen = vi.fn();
    const handle = (e: Event) => seen((e as CustomEvent).detail);
    window.addEventListener(OPEN_IN_SPLIT_VIEW_EVENT, handle);
    requestOpenInSplitView({ kind: "new-conversation" });
    window.removeEventListener(OPEN_IN_SPLIT_VIEW_EVENT, handle);
    expect(seen).toHaveBeenCalledWith({ kind: "new-conversation" });
  });
});
