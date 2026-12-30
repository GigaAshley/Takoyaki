// Relay-room rows: Leave + Rename… in the row menu, and the stacked faces in
// the picture spot.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Identity } from "@/api/identities-api";
import type { RelayRoomFace } from "@/api/sessions-api";
import type { ConversationRow as ConversationRowShape } from "@/state/conversation-store";

if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

let identities = new Map<string, Identity>();
vi.mock("@/state/identities-store", () => ({
  useIdentities: () => ({ byKey: identities, identities: [], loaded: true, refresh: async () => {} }),
}));
vi.mock("@/state/trapped-work-store", () => ({ useTrappedWork: () => undefined }));

const leaveMock = vi.fn();
const renameMock = vi.fn();
vi.mock("./relay-room-row-actions", () => ({
  confirmAndLeaveRelayRoom: (...a: unknown[]) => leaveMock(...a),
  promptAndRenameRelayRoom: (...a: unknown[]) => renameMock(...a),
}));

import { PrettyConversationRow } from "./PrettyConversationRow";
import { encodeWorkspaceSpec } from "@/lib/tab-url";
import { OPEN_IN_SPLIT_VIEW_EVENT } from "@/lib/split-view-open";

const AGENT: RelayRoomFace = { mxid: "@finch:hs", kind: "agent", name: "finch" };
const PERSON: RelayRoomFace = {
  mxid: "@zed_human:hs",
  kind: "human",
  name: "zed",
  userId: "u-zed",
  avatarPath: "z.webp",
};

function roomRow(over: Partial<ConversationRowShape> = {}): ConversationRowShape {
  return {
    id: "room-1",
    type: "terminal",
    label: "Launch plans",
    host: undefined,
    targetTmuxSession: null,
    kind: "relay-room",
    roomId: "!room:hs",
    roomTitle: "Launch plans",
    ...over,
  };
}

function renderRow(row: ConversationRowShape) {
  return render(
    <PrettyConversationRow
      row={row}
      selected={false}
      pinned={false}
      variant="desktop"
      onSelect={vi.fn()}
      onTogglePin={vi.fn()}
    />,
  );
}

async function openMenu(container: HTMLElement) {
  const trigger = container.querySelector('[data-testid="pv-row-kebab-trigger"]') as HTMLElement;
  await userEvent.setup().click(trigger);
  return screen.getByRole("menu");
}

beforeEach(() => {
  identities = new Map();
  leaveMock.mockReset();
  renameMock.mockReset();
});

describe("relay-room row menu", () => {
  it("offers Rename… and Leave, wired to the room", async () => {
    const { container } = renderRow(roomRow());
    const menu = await openMenu(container);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename…" }));
    expect(renameMock).toHaveBeenCalledWith({ roomId: "!room:hs", currentTitle: "Launch plans", frozen: null });

    const menu2 = await openMenu(container);
    fireEvent.click(within(menu2).getByRole("menuitem", { name: "Leave" }));
    expect(leaveMock).toHaveBeenCalledWith({ roomId: "!room:hs", title: "Launch plans" });
  });

  it("relay isolation: a frozen room gets a snowflake whose label says who can't reach whom", () => {
    const clashes = [{ a: { mxid: "@ripley:hs", name: "ripley", you: false }, b: { mxid: "@bob:hs", name: "Bob", you: false } }];
    const { getByTestId } = renderRow(roomRow({ roomFrozen: { clashes } }));
    const mark = getByTestId("pv-frozen-mark");
    expect(mark.getAttribute("title")).toBe("Frozen: ripley and Bob can't reach each other.");
    expect(mark.getAttribute("aria-label")).toBe("Frozen: ripley and Bob can't reach each other.");
  });

  it("relay isolation: no snowflake on a room that isn't frozen", () => {
    const { queryByTestId } = renderRow(roomRow());
    expect(queryByTestId("pv-frozen-mark")).toBeNull();
  });

  it("relay isolation: a frozen room's menu leads with the reason (a phone's press-and-hold), and Rename… knows", async () => {
    const clashes = [{ a: { mxid: "@ripley:hs", name: "ripley", you: false }, b: { mxid: "@bob:hs", name: "Bob", you: false } }];
    const { container } = renderRow(roomRow({ roomFrozen: { clashes } }));
    const menu = await openMenu(container);
    const items = within(menu).getAllByRole("menuitem");
    expect(items[0].textContent).toContain("Frozen");
    expect(items[0].textContent).toContain("ripley and Bob can't reach each other.");
    expect(items[0].getAttribute("aria-disabled") ?? items[0].getAttribute("data-disabled")).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Rename…" }));
    expect(renameMock).toHaveBeenCalledWith({ roomId: "!room:hs", currentTitle: "Launch plans", frozen: clashes });
  });

  it("Open in new tab opens the room alone in a new tab", async () => {
    const original = window.open;
    const openMock = vi.fn(() => ({}) as Window);
    window.open = openMock as unknown as typeof window.open;
    try {
      const { container } = renderRow(roomRow());
      const menu = await openMenu(container);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Open in new tab" }));
      expect(openMock).toHaveBeenCalledTimes(1);
      const [url, target] = openMock.mock.calls[0] as unknown as [string, string];
      expect(target).toBe("_blank");
      expect(url).toBe("#" + encodeWorkspaceSpec({ tabs: [{ protocol: "relay", roomId: "!room:hs" }], activeIndex: 0, only: true }));
    } finally {
      window.open = original;
    }
  });

  it("Open in split view asks the shell to put the room beside the pane you're in", async () => {
    const asked: unknown[] = [];
    const onAsk = (e: Event) => asked.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
    try {
      const { container } = renderRow(roomRow());
      const menu = await openMenu(container);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Open in split view" }));
      expect(asked).toEqual([
        {
          kind: "row",
          row: {
            id: "room-1",
            host: null,
            targetTmuxSession: null,
            fleetOnly: false,
            rdpHostRow: false,
            matrixRoomId: "!room:hs",
            roomTitle: "Launch plans",
          },
        },
      ]);
    } finally {
      window.removeEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
    }
  });

  it("agent rows get no Leave", async () => {
    const { container } = render(
      <PrettyConversationRow
        row={{ id: "c", type: "terminal", label: "nelly", host: undefined, targetTmuxSession: "nelly" }}
        selected={false}
        pinned={false}
        variant="desktop"
        onSelect={vi.fn()}
      />,
    );
    const menu = await openMenu(container);
    expect(within(menu).queryByRole("menuitem", { name: "Leave" })).toBeNull();
  });
});

describe("relay-room stacked faces", () => {
  it("two others + more → two stacked faces and +N", () => {
    identities.set("finch", {
      identityKey: "finch",
      displayName: "Finch",
      avatarUrl: "/identities/finch/avatar?hostId=1",
    } as Identity);
    const { container } = renderRow(roomRow({ roomFaces: [AGENT, PERSON], roomOthersCount: 4 }));
    const avatar = container.querySelector('[data-testid="pcrow-avatar"]') as HTMLElement;
    expect(avatar.className).toContain("pv-avatar--faces");
    const faces = avatar.querySelectorAll('[data-testid="pv-room-face"]');
    expect([...faces].map((f) => f.getAttribute("data-mxid"))).toEqual(["@finch:hs", "@zed_human:hs"]);
    expect(faces[0].querySelector("img")?.getAttribute("src")).toBe("/identities/finch/avatar?hostId=1");
    expect(faces[1].querySelector("img")?.getAttribute("src")).toBe("/users/u-zed/avatar?f=z.webp");
    expect(within(avatar).getByTestId("pv-room-more").textContent).toBe("+2");
  });

  it("exactly two others → no +N", () => {
    const { container } = renderRow(roomRow({ roomFaces: [AGENT, PERSON], roomOthersCount: 2 }));
    expect(container.querySelector('[data-testid="pv-room-more"]')).toBeNull();
  });

  it("one other person → just their face, filling the spot", () => {
    const { container } = renderRow(
      roomRow({ roomFaces: [{ ...PERSON, avatarPath: null }], roomOthersCount: 1 }),
    );
    const avatar = container.querySelector('[data-testid="pcrow-avatar"]') as HTMLElement;
    expect(avatar.className).not.toContain("pv-avatar--faces");
    const faces = avatar.querySelectorAll('[data-testid="pv-room-face"]');
    expect(faces).toHaveLength(1);
    // No picture → their initial.
    expect(within(avatar).getByTestId("avatar-initial").textContent).toBe("Z");
  });

  it("no faces known → the plain icon", () => {
    const { container } = renderRow(roomRow());
    expect(container.querySelector('[data-testid="pv-room-face"]')).toBeNull();
    expect(container.querySelector(".pv-avatar-fallback-icon")).not.toBeNull();
  });
});
