/**
 * convo-scoped apps: app pane links in an agent's message render as app chips.
 * In-process flow: an app is known to the store → the agent links it → the
 * chip shows its title → clicking asks the shell to open it (OPEN_APP_EVENT,
 * the same open a sidebar tile click does) → dragging carries the sidebar
 * tile's drag payload so the split view accepts it.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChatMessage } from "./ChatMessage";
import { publishAppSnapshot, __resetForTest as resetAppTiles } from "@/state/app-tiles-store";
import { APP_TILE_MIME, OPEN_APP_EVENT, parseSkynetAppUrl, type OpenAppDetail } from "../apps/app-link";
import { OPEN_IN_SPLIT_VIEW_EVENT, type OpenInSplitViewDetail } from "@/lib/split-view-open";
import type { AppState } from "@/api/fleet-status-types";

vi.mock("@/api/voice-api", () => ({
  postSpeakStream: vi.fn(),
  postSpeak: vi.fn(),
  SAMPLE_PHRASE: "Hi, this is your voice.",
}));
vi.mock("./webAudioStreamPlayer", () => ({
  createWebAudioStreamPlayer: vi.fn(() => ({ play: vi.fn(), stop: vi.fn(), pause: vi.fn(), resume: vi.fn() })),
}));
const mobile = { value: false };
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobile.value }));

const ORIGIN = window.location.origin;

if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

const tally: AppState = {
  hostId: "6",
  slug: "tally",
  title: "Tally Board",
  description: "counts things",
  port: 9505,
  hasIcon: false,
  createdAtMs: 0,
  isHealthy: true,
  healthMessage: null,
  owner: "alpha",
};

function renderMessage(content: string) {
  return render(<ChatMessage role="assistant" eventId="e1" content={content} onOpenEditor={vi.fn()} />);
}

beforeEach(() => {
  mobile.value = false;
  resetAppTiles();
  publishAppSnapshot([tally]);
});
afterEach(() => {
  cleanup();
  resetAppTiles();
});

describe("parseSkynetAppUrl", () => {
  it("accepts same-origin and root-relative pane links", () => {
    expect(parseSkynetAppUrl(`${ORIGIN}/apps/6/tally/pane/`)).toEqual({ hostId: 6, slug: "tally" });
    expect(parseSkynetAppUrl(`${ORIGIN}/apps/6/tally/pane`)).toEqual({ hostId: 6, slug: "tally" });
    expect(parseSkynetAppUrl(`${ORIGIN}/apps/6/tally/pane/settings?x=1`)).toEqual({ hostId: 6, slug: "tally" });
    expect(parseSkynetAppUrl("/apps/12/my-app/pane/")).toEqual({ hostId: 12, slug: "my-app" });
  });
  it("rejects other origins and other shapes", () => {
    expect(parseSkynetAppUrl("https://attacker.tld/apps/6/tally/pane/")).toBeNull();
    expect(parseSkynetAppUrl(`${ORIGIN}/apps/6/tally`)).toBeNull();
    expect(parseSkynetAppUrl(`${ORIGIN}/apps/0/tally/pane/`)).toBeNull();
    expect(parseSkynetAppUrl(`${ORIGIN}/apps/6/Bad_Slug/pane/`)).toBeNull();
    expect(parseSkynetAppUrl(`${ORIGIN}/file/harbor/home/x.md`)).toBeNull();
    expect(parseSkynetAppUrl(undefined)).toBeNull();
  });
});

describe("ChatMessage — app chip", () => {
  it("renders a known app as a chip with its title", () => {
    const { container } = renderMessage(`Here you go: [the board](${ORIGIN}/apps/6/tally/pane/)`);
    const chip = container.querySelector("[data-app-chip]") as HTMLAnchorElement;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toContain("Tally Board");
    expect(chip.getAttribute("data-app-chip-known")).toBe("true");
    expect(chip.getAttribute("target")).toBeNull();
  });

  it("clicking the chip asks the shell to open the app", () => {
    const seen: OpenAppDetail[] = [];
    const onOpen = (e: Event) => seen.push((e as CustomEvent<OpenAppDetail>).detail);
    window.addEventListener(OPEN_APP_EVENT, onOpen);
    try {
      renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
      fireEvent.click(screen.getByRole("link", { name: /Tally Board/ }));
      expect(seen).toEqual([{ hostId: 6, slug: "tally", title: "Tally Board" }]);
    } finally {
      window.removeEventListener(OPEN_APP_EVENT, onOpen);
    }
  });

  it("dragging the chip carries the sidebar tile payload (desktop)", () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    const chip = container.querySelector("[data-app-chip]") as HTMLElement;
    expect(chip.getAttribute("draggable")).toBe("true");
    const data: Record<string, string> = {};
    fireEvent.dragStart(chip, {
      dataTransfer: {
        clearData: () => {},
        setData: (k: string, v: string) => (data[k] = v),
        effectAllowed: "",
      },
    });
    expect(JSON.parse(data[APP_TILE_MIME])).toEqual({ hostId: 6, slug: "tally", title: "Tally Board" });
  });

  it("isn't draggable on a phone", () => {
    mobile.value = true;
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    expect((container.querySelector("[data-app-chip]") as HTMLElement).getAttribute("draggable")).toBe("false");
  });

  it("an unknown app still renders as a chip, named by its slug", () => {
    const { container } = renderMessage(`[old](${ORIGIN}/apps/6/gone-app/pane/)`);
    const chip = container.querySelector("[data-app-chip]") as HTMLElement;
    expect(chip.getAttribute("data-app-chip-known")).toBe("false");
    expect(chip.textContent).toContain("gone-app");
  });

  it("a sidebar app link gets the same chip", () => {
    publishAppSnapshot([tally, { ...tally, slug: "groceries", title: "Groceries", owner: null }]);
    const { container } = renderMessage(`[list](${ORIGIN}/apps/6/groceries/pane/)`);
    expect(container.querySelector("[data-app-chip]")?.textContent).toContain("Groceries");
  });

  it("a look-alike link on another origin stays a plain link", () => {
    const { container } = renderMessage(`[x](https://attacker.tld/apps/6/tally/pane/)`);
    expect(container.querySelector("[data-app-chip]")).toBeNull();
    expect(screen.getByRole("link", { name: "x" }).getAttribute("target")).toBe("_blank");
  });

  describe("a viewer with their own host row for the machine", () => {
    // The link names machine 3 (what agents write); this viewer's row for the
    // same box is 22, so the app reaches their browser keyed on 22.
    const theirs: AppState = { ...tally, hostId: "22", machineId: "3" };

    it("matches the link on the machine id and shows the app", () => {
      publishAppSnapshot([theirs]);
      const { container } = renderMessage(`[board](${ORIGIN}/apps/3/tally/pane/)`);
      const chip = container.querySelector("[data-app-chip]") as HTMLElement;
      expect(chip.getAttribute("data-app-chip-known")).toBe("true");
      expect(chip.textContent).toContain("Tally Board");
    });

    it("opens and drags through the viewer's own row", () => {
      publishAppSnapshot([theirs]);
      const seen: OpenAppDetail[] = [];
      const onOpen = (e: Event) => seen.push((e as CustomEvent<OpenAppDetail>).detail);
      window.addEventListener(OPEN_APP_EVENT, onOpen);
      try {
        const { container } = renderMessage(`[board](${ORIGIN}/apps/3/tally/pane/)`);
        const chip = container.querySelector("[data-app-chip]") as HTMLElement;
        fireEvent.click(chip);
        expect(seen).toEqual([{ hostId: 22, slug: "tally", title: "Tally Board" }]);
        const data: Record<string, string> = {};
        fireEvent.dragStart(chip, {
          dataTransfer: {
            clearData: () => {},
            setData: (k: string, v: string) => (data[k] = v),
            effectAllowed: "",
          },
        });
        expect(JSON.parse(data[APP_TILE_MIME])).toEqual({ hostId: 22, slug: "tally", title: "Tally Board" });
      } finally {
        window.removeEventListener(OPEN_APP_EVENT, onOpen);
      }
    });

    it("prefers an exact row match over a machine match", () => {
      publishAppSnapshot([
        { ...tally, hostId: "22", machineId: "3", title: "Via machine" },
        { ...tally, hostId: "3", machineId: "3", title: "Own row" },
      ]);
      const { container } = renderMessage(`[board](${ORIGIN}/apps/3/tally/pane/)`);
      expect(container.querySelector("[data-app-chip]")?.textContent).toContain("Own row");
    });

    it("with several own rows for the machine, takes the lowest (the row the server picks)", () => {
      publishAppSnapshot([
        { ...tally, hostId: "30", machineId: "3", title: "Row 30" },
        { ...tally, hostId: "22", machineId: "3", title: "Row 22" },
      ]);
      const { container } = renderMessage(`[board](${ORIGIN}/apps/3/tally/pane/)`);
      expect(container.querySelector("[data-app-chip]")?.textContent).toContain("Row 22");
    });

    it("a tile without a machine id still only matches on its row", () => {
      publishAppSnapshot([{ ...tally, hostId: "22" }]);
      const { container } = renderMessage(`[board](${ORIGIN}/apps/3/tally/pane/)`);
      expect(
        (container.querySelector("[data-app-chip]") as HTMLElement).getAttribute("data-app-chip-known"),
      ).toBe("false");
    });
  });
});

describe("ChatMessage — app chip menu", () => {
  const opened: Array<[string | URL | undefined, string | undefined, string | undefined]> = [];
  const appOpens: OpenAppDetail[] = [];
  const onOpen = (e: Event) => appOpens.push((e as CustomEvent<OpenAppDetail>).detail);

  beforeEach(() => {
    opened.length = 0;
    appOpens.length = 0;
    vi.spyOn(window, "open").mockImplementation((u, t, f) => {
      opened.push([u, t, f]);
      return null;
    });
    window.addEventListener(OPEN_APP_EVENT, onOpen);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.removeEventListener(OPEN_APP_EVENT, onOpen);
  });

  function chipOf(container: HTMLElement): HTMLElement {
    return container.querySelector("[data-app-chip]") as HTMLElement;
  }

  function menuLabels(): string[] {
    return screen.getAllByRole("menuitem").map((el) => el.textContent ?? "");
  }

  it("right-click opens a menu with just the opens, instead of the browser's", async () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    const browserMenuAllowed = fireEvent.contextMenu(chipOf(container), { clientX: 50, clientY: 60 });
    expect(browserMenuAllowed).toBe(false);
    await screen.findByRole("menuitem", { name: "Open standalone" });
    expect(menuLabels()).toEqual(["Open in new tab", "Open in split view", "Open standalone"]);
  });

  it("Open standalone opens the app alone in a new tab, without also opening it here", async () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    fireEvent.contextMenu(chipOf(container), { clientX: 50, clientY: 60 });
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Open standalone" }));
    expect(opened).toEqual([["/apps/6/tally", "_blank", "noopener,noreferrer"]]);
    expect(appOpens).toEqual([]);
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  it("Open in new tab opens the client in a new tab showing just the app", async () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    fireEvent.contextMenu(chipOf(container), { clientX: 50, clientY: 60 });
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Open in new tab" }));
    expect(opened).toHaveLength(1);
    expect(String(opened[0][0]).startsWith("#")).toBe(true);
    expect(opened[0][1]).toBe("_blank");
    expect(appOpens).toEqual([]);
  });

  it("Open in split view asks the shell to put the app beside the pane you're in", async () => {
    publishAppSnapshot([{ ...tally, hostId: "22", machineId: "6" }]);
    const asked: OpenInSplitViewDetail[] = [];
    const onAsk = (e: Event) => asked.push((e as CustomEvent<OpenInSplitViewDetail>).detail);
    window.addEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
    try {
      const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
      fireEvent.contextMenu(chipOf(container), { clientX: 50, clientY: 60 });
      await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Open in split view" }));
      expect(asked).toEqual([{ kind: "app", hostId: 22, slug: "tally", title: tally.title }]);
      expect(opened).toEqual([]);
      expect(appOpens).toEqual([]);
    } finally {
      window.removeEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
    }
  });

  it("opens through the viewer's own host row, like a click does", async () => {
    publishAppSnapshot([{ ...tally, hostId: "22", machineId: "3" }]);
    const { container } = renderMessage(`[board](${ORIGIN}/apps/3/tally/pane/)`);
    fireEvent.contextMenu(chipOf(container), { clientX: 50, clientY: 60 });
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Open standalone" }));
    expect(opened[0][0]).toBe("/apps/22/tally");
  });

  it("an unknown app's chip gets the same menu", async () => {
    const { container } = renderMessage(`[old](${ORIGIN}/apps/6/gone-app/pane/)`);
    fireEvent.contextMenu(chipOf(container), { clientX: 50, clientY: 60 });
    await screen.findByRole("menuitem", { name: "Open standalone" });
    expect(menuLabels()).toEqual(["Open in new tab", "Open in split view", "Open standalone"]);
  });

  it("the menu key opens it", async () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    fireEvent.keyDown(chipOf(container), { key: "ContextMenu" });
    expect(await screen.findByRole("menuitem", { name: "Open standalone" })).toBeTruthy();
  });

  it("Shift+F10 opens it", async () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    fireEvent.keyDown(chipOf(container), { key: "F10", shiftKey: true });
    expect(await screen.findByRole("menuitem", { name: "Open standalone" })).toBeTruthy();
  });

  it("isn't draggable on a touch screen, even a wide one", () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === "(pointer: coarse)", media: q })) as typeof window.matchMedia;
    try {
      const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
      expect(chipOf(container).getAttribute("draggable")).toBe("false");
    } finally {
      window.matchMedia = original;
    }
  });

  it("a plain click still opens the app and opens no menu", () => {
    const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
    fireEvent.click(chipOf(container));
    expect(appOpens).toEqual([{ hostId: 6, slug: "tally", title: "Tally Board" }]);
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  describe("on a phone", () => {
    beforeEach(() => {
      mobile.value = true;
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    function touch(el: Element, x: number, y: number) {
      return [{ identifier: 0, clientX: x, clientY: y, target: el }];
    }

    it("holding the chip opens the menu without Open in new tab, and doesn't also open the app", () => {
      const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
      const chip = chipOf(container);
      expect(chip.hasAttribute("data-hold-menu")).toBe(true);
      const t = touch(chip, 30, 40);
      fireEvent.touchStart(chip, { touches: t, changedTouches: t });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      fireEvent.touchEnd(chip, { touches: [], changedTouches: t });
      fireEvent.click(chip);
      expect(appOpens).toEqual([]);
      expect(screen.getByTestId("row-kebab-context-anchor").style.left).toBe("30px");
      expect(menuLabels()).toEqual(["Open standalone"]);
    });

    it("moving the finger (a scroll) opens no menu", () => {
      const { container } = renderMessage(`[board](${ORIGIN}/apps/6/tally/pane/)`);
      const chip = chipOf(container);
      const t = touch(chip, 30, 40);
      fireEvent.touchStart(chip, { touches: t, changedTouches: t });
      const moved = touch(chip, 30, 80);
      fireEvent.touchMove(chip, { touches: moved, changedTouches: moved });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      fireEvent.touchEnd(chip, { touches: [], changedTouches: moved });
      expect(screen.queryByTestId("row-kebab-context-anchor")).toBeNull();
    });
  });
});
