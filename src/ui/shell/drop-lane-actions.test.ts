import { describe, it, expect, vi } from "vitest";

import { conversationTabIds, dropLaneActions } from "./drop-lane-actions";
import type { DraggedBadge } from "./badge-drag";
import type { LaneDrag } from "./lane-drag";

const agentBadge: DraggedBadge = {
  tabId: "tab-agent",
  hostId: 6,
  identityKey: "crane",
  sessionKind: "harness",
  targetTmuxSession: "crane",
  relayRoomId: null,
};
const appBadge: DraggedBadge = { ...agentBadge, tabId: "tab-app", identityKey: null, sessionKind: null, targetTmuxSession: null };
const tabs = [
  { id: "tab-agent", type: "terminal" },
  { id: "tab-app", type: "app", app: { hostId: 6, slug: "tracker" } },
  { id: "tab-app-2", type: "app", app: { hostId: 6, slug: "tracker" } },
  { id: "tab-other-app", type: "app", app: { hostId: 7, slug: "tracker" } },
];

function run(over: Partial<Parameters<typeof dropLaneActions>[0]>) {
  const closeTabs = vi.fn();
  const agentArchiveFn = vi.fn();
  const result = dropLaneActions({
    draggedBadge: null,
    laneDrag: null,
    tabs,
    closeTabs,
    agentArchive: (b) => (b.sessionKind === "harness" ? agentArchiveFn : null),
    ...over,
  });
  return { result, closeTabs, agentArchiveFn };
}

describe("dropLaneActions", () => {
  it("no drag → no lane", () => {
    expect(run({}).result).toEqual({ active: false, onClose: null, onArchive: null, archiveLocked: null });
  });

  it("agent pane handle: Close closes its tab, Archive is the agent's", () => {
    const { result, closeTabs, agentArchiveFn } = run({ draggedBadge: agentBadge });
    expect(result.active).toBe(true);
    result.onClose!();
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["tab-agent"]);
    expect(result.onArchive).toBe(agentArchiveFn);
  });

  it("app pane bar: Archive is what its bar published; none when it published nothing", () => {
    const barArchive = vi.fn();
    const withArchive = run({ draggedBadge: appBadge, laneDrag: { source: "pane", close: null, archive: barArchive } });
    expect(withArchive.result.onArchive).toBe(barArchive);
    expect(run({ draggedBadge: appBadge }).result.onArchive).toBeNull();
  });

  it("a pane drag never borrows a sidebar item's Archive", () => {
    const sidebarArchive = vi.fn();
    const { result } = run({ draggedBadge: appBadge, laneDrag: { source: "sidebar", close: null, archive: sidebarArchive } });
    expect(result.onArchive).toBeNull();
  });

  it("a badge whose tab is gone hides the lane", () => {
    expect(run({ draggedBadge: { ...agentBadge, tabId: "gone" } }).result.active).toBe(false);
  });

  it("project (nothing to match): Close disabled, its menu's Archive passed through", () => {
    const archive = vi.fn();
    const { result } = run({ laneDrag: { source: "sidebar", close: null, archive } });
    expect(result).toEqual({ active: true, onClose: null, onArchive: archive, archiveLocked: null });
  });

  it("sidebar conversation row open here: Close shuts its pane, Archive is its menu's", () => {
    const archive = vi.fn();
    const { result, closeTabs } = run({
      laneDrag: {
        source: "sidebar",
        close: null,
        conversation: { rowId: "tab-agent", hostId: "6", session: "crane", roomId: null, rdpHost: false },
        archive,
      },
    });
    expect(result.onArchive).toBe(archive);
    result.onClose!();
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["tab-agent"]);
  });

  it("sidebar conversation row with no pane here: Close disabled even if the sidebar still lists it", () => {
    const { result } = run({
      laneDrag: {
        source: "sidebar",
        close: null,
        conversation: { rowId: "fleet::6::crane", hostId: "6", session: "crane", roomId: null, rdpHost: false },
        archive: vi.fn(),
      },
    });
    expect(result.onClose).toBeNull();
  });

  it("sidebar app: Close shuts every pane of that app in this window together, and only those", () => {
    const drag: LaneDrag = { source: "sidebar", close: null, app: { hostId: 6, slug: "tracker" }, archive: null };
    const { result, closeTabs } = run({ laneDrag: drag });
    result.onClose!();
    expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["tab-app", "tab-app-2"]);
  });

  it("sidebar app with no pane open: Close disabled", () => {
    const drag: LaneDrag = { source: "sidebar", close: null, app: { hostId: 6, slug: "notes" }, archive: vi.fn() };
    expect(run({ laneDrag: drag }).result.onClose).toBeNull();
  });

  it("a pane-bar lane record without a badge (bar drag ended oddly) shows no lane", () => {
    expect(run({ laneDrag: { source: "pane", close: null, archive: vi.fn() } }).result.active).toBe(false);
  });

  describe("long-term lock", () => {
    const NOTE = "Long-term agent: turn off Long-term first";

    it("badge drag whose agent is locked: Archive is off and the note shows; Close still works", () => {
      const agentArchiveLocked = vi.fn(() => NOTE);
      const { result, closeTabs, agentArchiveFn } = run({ draggedBadge: agentBadge, agentArchiveLocked });
      expect(agentArchiveLocked).toHaveBeenCalledWith(agentBadge);
      expect(result.active).toBe(true);
      expect(result.onArchive).toBeNull();
      expect(result.archiveLocked).toBe(NOTE);
      expect(agentArchiveFn).not.toHaveBeenCalled();
      result.onClose!();
      expect(closeTabs).toHaveBeenCalledExactlyOnceWith(["tab-agent"]);
    });

    it("a locked badge never falls back to the pane bar's Archive", () => {
      const barArchive = vi.fn();
      const { result } = run({
        draggedBadge: agentBadge,
        laneDrag: { source: "pane", close: null, archive: barArchive },
        agentArchiveLocked: () => NOTE,
      });
      expect(result.onArchive).toBeNull();
      expect(result.archiveLocked).toBe(NOTE);
    });

    it("badge drag whose agent is not locked is unchanged", () => {
      const { result, agentArchiveFn } = run({ draggedBadge: agentBadge, agentArchiveLocked: () => null });
      expect(result.onArchive).toBe(agentArchiveFn);
      expect(result.archiveLocked).toBeNull();
    });

    it("sidebar drag with archiveLocked: Archive is off and the note shows", () => {
      const archive = vi.fn();
      const { result } = run({ laneDrag: { source: "sidebar", close: null, archive, archiveLocked: NOTE } });
      expect(result).toEqual({ active: true, onClose: null, onArchive: null, archiveLocked: NOTE });
    });

    it("sidebar drag without archiveLocked is unchanged", () => {
      const archive = vi.fn();
      const { result } = run({ laneDrag: { source: "sidebar", close: null, archive } });
      expect(result.onArchive).toBe(archive);
      expect(result.archiveLocked).toBeNull();
    });
  });
});

describe("conversationTabIds", () => {
  const host = (id: string) => ({ id });
  const t = [
    { id: "tab-1", type: "terminal", host: host("6"), targetTmuxSession: "crane" },
    { id: "tab-2", type: "terminal", host: host("7"), targetTmuxSession: "crane" },
    { id: "tab-3", type: "terminal", relayRoomId: "!room:x" },
    { id: "tab-4", type: "rdp", host: host("9") },
    { id: "tab-5", type: "terminal", host: host("9"), targetTmuxSession: "lark" },
  ];
  const m = (over: object) => ({ rowId: "row", hostId: null, session: null, roomId: null, rdpHost: false, ...over });

  it("matches a pane by the row's own id", () => {
    expect(conversationTabIds(t, m({ rowId: "tab-2" }))).toEqual(["tab-2"]);
  });
  it("matches an agent's pane by host and session (the row may carry another id shape)", () => {
    expect(conversationTabIds(t, m({ rowId: "fleet::6::crane", hostId: "6", session: "crane" }))).toEqual(["tab-1"]);
  });
  it("matches a relay room by its room only", () => {
    expect(conversationTabIds(t, m({ roomId: "!room:x" }))).toEqual(["tab-3"]);
    expect(conversationTabIds(t, m({ roomId: "!other:x" }))).toEqual([]);
  });
  it("matches a remote-desktop row to its machine's remote-desktop pane, not its terminals", () => {
    expect(conversationTabIds(t, m({ hostId: "9", rdpHost: true }))).toEqual(["tab-4"]);
  });
  it("matches nothing for a row with no host and no room", () => {
    expect(conversationTabIds(t, m({}))).toEqual([]);
  });
});
