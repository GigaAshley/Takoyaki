/**
 * FileChip — its menu.
 *
 * Covers: right-click (and the menu key) on a chip opens a menu holding only
 * "Open in split view", which asks the shell to open the file beside the pane
 * you're in without also opening it the usual way; phones and URLs that
 * aren't Skynet file URLs keep the browser's own menu.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mobileState = { isMobile: false };
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobileState.isMobile }));

import { FileChip } from "./FileChip";
import { OPEN_IN_SPLIT_VIEW_EVENT } from "@/lib/split-view-open";

const origin = window.location.origin;
const asked: unknown[] = [];
const onAsk = (e: Event) => asked.push((e as CustomEvent).detail);

beforeEach(() => {
  mobileState.isMobile = false;
  asked.length = 0;
  window.addEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
});
afterEach(() => {
  window.removeEventListener(OPEN_IN_SPLIT_VIEW_EVENT, onAsk);
  cleanup();
});

function menuLabels(): string[] {
  return screen.getAllByRole("menuitem").map((el) => el.textContent ?? "");
}

describe("FileChip — menu", () => {
  it("right-click opens a menu with just Open in split view, instead of the browser's", async () => {
    const { container } = render(
      <FileChip url={`${origin}/file/Skynet/home/ubuntu/a.txt`} filename="a.txt" onOpen={vi.fn()} />,
    );
    const browserMenuAllowed = fireEvent.contextMenu(container.querySelector("a")!, { clientX: 20, clientY: 30 });
    expect(browserMenuAllowed).toBe(false);
    await screen.findByRole("menuitem", { name: "Open in split view" });
    expect(menuLabels()).toEqual(["Open in split view"]);
  });

  it("Open in split view asks for the file beside the pane you're in, and doesn't open it the usual way", async () => {
    const onOpen = vi.fn();
    const { container } = render(
      <FileChip
        url={`${origin}/file/Skynet/home/ubuntu/notes/plan%20v2.md`}
        filename="plan v2.md"
        onOpen={onOpen}
        dragOrigin="tmux:Skynet:sahara"
      />,
    );
    fireEvent.contextMenu(container.querySelector("a")!, { clientX: 20, clientY: 30 });
    await userEvent.setup().click(await screen.findByRole("menuitem", { name: "Open in split view" }));
    expect(asked).toEqual([
      {
        kind: "file",
        file: { host: "Skynet", path: "/home/ubuntu/notes/plan v2.md", filename: "plan v2.md", origin: "tmux:Skynet:sahara" },
      },
    ]);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("an image-preview chip gets the same menu", async () => {
    const { container } = render(
      <FileChip url={`${origin}/file/Skynet/home/ubuntu/shot.png`} filename="shot.png" onOpen={vi.fn()} />,
    );
    fireEvent.contextMenu(container.querySelector("a")!, { clientX: 20, clientY: 30 });
    await screen.findByRole("menuitem", { name: "Open in split view" });
    expect(menuLabels()).toEqual(["Open in split view"]);
  });

  it("the menu key opens it", async () => {
    const { container } = render(
      <FileChip url={`${origin}/file/Skynet/home/ubuntu/a.txt`} filename="a.txt" onOpen={vi.fn()} />,
    );
    fireEvent.keyDown(container.querySelector("a")!, { key: "F10", shiftKey: true });
    await screen.findByRole("menuitem", { name: "Open in split view" });
  });

  it("a phone keeps the browser's menu", () => {
    mobileState.isMobile = true;
    const { container } = render(
      <FileChip url={`${origin}/file/Skynet/home/ubuntu/a.txt`} filename="a.txt" onOpen={vi.fn()} />,
    );
    expect(fireEvent.contextMenu(container.querySelector("a")!)).toBe(true);
    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  it("a URL that isn't a Skynet file URL keeps the browser's menu", () => {
    const { container } = render(
      <FileChip url="https://elsewhere.example/file/Skynet/a.txt" filename="a.txt" onOpen={vi.fn()} />,
    );
    expect(fireEvent.contextMenu(container.querySelector("a")!)).toBe(true);
    expect(screen.queryByRole("menuitem")).toBeNull();
  });
});
