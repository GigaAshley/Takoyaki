/**
 * Where a click on the pencil (or a project's / role's "new conversation")
 * lands: a fresh pane, unless a lone new-conversation pane is already shown.
 */

import { describe, it, expect } from "vitest";
import { decideNewConversationOpen, lastShowableTab, viewAfterStartingPaneSteppedAside } from "./new-conversation-open";
import type { SplitNode } from "./split-tree";

const split = (a: string, b: string): SplitNode =>
  ({
    kind: "split",
    direction: "vertical",
    children: [
      { kind: "session", tabId: a },
      { kind: "session", tabId: b },
    ],
  }) as unknown as SplitNode;

describe("decideNewConversationOpen", () => {
  it("opens a fresh pane when nothing is shown", () => {
    expect(decideNewConversationOpen({ shown: undefined, splitTree: null, isMobile: false })).toEqual({ kind: "open" });
  });

  it("opens a fresh pane over a conversation", () => {
    expect(
      decideNewConversationOpen({ shown: { id: "c", type: "terminal" }, splitTree: null, isMobile: false }),
    ).toEqual({ kind: "open" });
  });

  it("reuses a lone new-conversation pane", () => {
    expect(
      decideNewConversationOpen({ shown: { id: "n", type: "new-conversation" }, splitTree: null, isMobile: false }),
    ).toEqual({ kind: "reuse", tabId: "n" });
  });

  it("reuses one laid over a split it isn't part of (shown alone)", () => {
    expect(
      decideNewConversationOpen({
        shown: { id: "n", type: "new-conversation" },
        splitTree: split("a", "b"),
        isMobile: false,
      }),
    ).toEqual({ kind: "reuse", tabId: "n" });
  });

  it("opens a fresh one when the selected new-conversation pane sits in a split", () => {
    expect(
      decideNewConversationOpen({
        shown: { id: "n", type: "new-conversation" },
        splitTree: split("a", "n"),
        isMobile: false,
      }),
    ).toEqual({ kind: "open" });
  });

  it("reuses one that is a lone pane left over from closing a split", () => {
    expect(
      decideNewConversationOpen({ shown: { id: "n", type: "new-conversation" }, splitTree: { kind: "session", tabId: "n" }, isMobile: false }),
    ).toEqual({ kind: "reuse", tabId: "n" });
    expect(
      decideNewConversationOpen({ shown: { id: "n", type: "new-conversation" }, splitTree: { kind: "session", tabId: "x" }, isMobile: false }),
    ).toEqual({ kind: "reuse", tabId: "n" });
  });

  it("on a phone the shown pane is always alone", () => {
    expect(
      decideNewConversationOpen({
        shown: { id: "n", type: "new-conversation" },
        splitTree: split("a", "n"),
        isMobile: true,
      }),
    ).toEqual({ kind: "reuse", tabId: "n" });
  });

  it("a lone pane whose conversation is being created is left alone — a fresh one opens", () => {
    expect(
      decideNewConversationOpen({
        shown: { id: "n", type: "new-conversation" },
        splitTree: null,
        isMobile: false,
        shownIsStarting: true,
      }),
    ).toEqual({ kind: "open" });
  });
});

describe("viewAfterStartingPaneSteppedAside — closing a pane whose conversation is being made", () => {
  const none = new Set<string>();
  const base = { tabId: "nc", prev: "a", openTabIds: ["a", "b", "nc"], hidden: none };

  it("off screen: the view stays where it is", () => {
    expect(viewAfterStartingPaneSteppedAside({ ...base, shownNow: false })).toBeNull();
  });

  it("on screen: back to what was showing before it opened", () => {
    expect(viewAfterStartingPaneSteppedAside({ ...base, shownNow: true })).toBe("a");
  });

  it("on screen, that one since closed: the last other tab", () => {
    expect(viewAfterStartingPaneSteppedAside({ ...base, shownNow: true, prev: "gone" })).toBe("b");
    expect(viewAfterStartingPaneSteppedAside({ ...base, shownNow: true, prev: null })).toBe("b");
  });

  it("on screen and nothing else open: the dashboard", () => {
    expect(viewAfterStartingPaneSteppedAside({ tabId: "nc", prev: null, openTabIds: ["nc"], shownNow: true, hidden: none })).toBe("dashboard");
  });

  it("never lands on another pane already waiting out of sight", () => {
    const hidden = new Set(["nc1"]);
    expect(
      viewAfterStartingPaneSteppedAside({ tabId: "nc2", prev: "nc1", openTabIds: ["a", "nc1", "nc2"], shownNow: true, hidden }),
    ).toBe("a");
    expect(
      viewAfterStartingPaneSteppedAside({ tabId: "nc2", prev: null, openTabIds: ["nc1", "nc2"], shownNow: true, hidden }),
    ).toBe("dashboard");
  });
});

describe("lastShowableTab — what shows when the tab on screen goes", () => {
  it("the last of the others", () => {
    expect(lastShowableTab(["a", "b"], new Set())).toBe("b");
  });

  it("skips panes waiting out of sight", () => {
    expect(lastShowableTab(["a", "nc"], new Set(["nc"]))).toBe("a");
  });

  it("the dashboard when nothing else is showable", () => {
    expect(lastShowableTab([], new Set())).toBe("dashboard");
    expect(lastShowableTab(["nc"], new Set(["nc"]))).toBe("dashboard");
  });
});
