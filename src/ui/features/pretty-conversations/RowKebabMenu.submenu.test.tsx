import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";

// Submenus (Move to): a flyout on desktop; on a phone the parent drills in,
// swapping the menu's content for the submenu with a Back row.

const mobileState = vi.hoisted(() => ({ isMobile: false }));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.isMobile,
}));

import {
  RowKebabMenu,
  type RowKebabMenuItem,
} from "@/features/pretty-conversations/RowKebabMenu";

if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

function menuItems(onMove: (slug: string) => void, onRename = () => {}): RowKebabMenuItem[] {
  return [
    { label: "Rename…", onClick: onRename },
    {
      label: "Move to",
      testId: "move-to",
      submenu: [
        { label: "Pinned", onClick: () => onMove("pinned"), testId: "move-pinned" },
        { label: "Infra", onClick: () => onMove("infra"), testId: "move-infra", checked: true },
        { label: "Infra › Runs", onClick: () => onMove("runs"), testId: "move-runs", indent: 1 },
      ],
    },
    { label: "Archive", onClick: () => {}, danger: true },
  ];
}

describe("RowKebabMenu submenus", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  describe("on a phone", () => {
    beforeEach(() => {
      mobileState.isMobile = true;
    });

    it("tapping the submenu parent swaps the menu for the submenu, with a Back row", async () => {
      const user = userEvent.setup();
      render(<RowKebabMenu items={menuItems(() => {})} />);
      await user.click(screen.getByTestId("row-kebab-trigger"));
      await user.click(await screen.findByTestId("move-to"));

      expect(await screen.findByTestId("row-kebab-submenu-back")).toBeTruthy();
      expect(screen.getByTestId("move-infra")).toBeTruthy();
      expect(screen.getByTestId("move-runs")).toBeTruthy();
      // Top level is gone while drilled in.
      expect(screen.queryByText("Rename…")).toBeNull();
      expect(screen.queryByText("Archive")).toBeNull();
      // No flyout is used on a phone.
      expect(document.querySelector('[data-slot="dropdown-menu-sub-content"]')).toBeNull();
    });

    it("picking a submenu item runs it and closes the menu", async () => {
      const user = userEvent.setup();
      const onMove = vi.fn();
      render(<RowKebabMenu items={menuItems(onMove)} />);
      await user.click(screen.getByTestId("row-kebab-trigger"));
      await user.click(await screen.findByTestId("move-to"));
      await user.click(await screen.findByTestId("move-runs"));

      expect(onMove).toHaveBeenCalledWith("runs");
      expect(screen.queryByTestId("row-kebab-submenu-back")).toBeNull();
    });

    it("Back returns to the top level without closing", async () => {
      const user = userEvent.setup();
      const onRename = vi.fn();
      render(<RowKebabMenu items={menuItems(() => {}, onRename)} />);
      await user.click(screen.getByTestId("row-kebab-trigger"));
      await user.click(await screen.findByTestId("move-to"));
      await user.click(await screen.findByTestId("row-kebab-submenu-back"));

      expect(await screen.findByText("Rename…")).toBeTruthy();
      expect(screen.queryByTestId("move-infra")).toBeNull();
      await user.click(screen.getByText("Rename…"));
      expect(onRename).toHaveBeenCalledTimes(1);
    });

    it("a reopened menu starts at the top level", async () => {
      const user = userEvent.setup();
      render(<RowKebabMenu items={menuItems(() => {})} />);
      const trigger = screen.getByTestId("row-kebab-trigger");
      await user.click(trigger);
      await user.click(await screen.findByTestId("move-to"));
      await screen.findByTestId("row-kebab-submenu-back");
      await user.keyboard("{Escape}");
      await user.click(trigger);

      expect(await screen.findByText("Rename…")).toBeTruthy();
      expect(screen.queryByTestId("row-kebab-submenu-back")).toBeNull();
    });
  });

  describe("on desktop", () => {
    beforeEach(() => {
      mobileState.isMobile = false;
    });

    it("opens a flyout that is capped to the window and scrolls", async () => {
      const user = userEvent.setup();
      render(<RowKebabMenu items={menuItems(() => {})} />);
      await user.click(screen.getByTestId("row-kebab-trigger"));
      await user.click(await screen.findByTestId("move-to"));

      const infra = await screen.findByTestId("move-infra");
      const flyout = infra.closest('[data-slot="dropdown-menu-sub-content"]');
      expect(flyout).toBeTruthy();
      expect(flyout!.className).toContain("overflow-y-auto");
      expect(flyout!.className).toContain("max-h-(--radix-dropdown-menu-content-available-height)");
      // Desktop keeps the top level beside the flyout; no Back row.
      expect(screen.getByText("Rename…")).toBeTruthy();
      expect(screen.queryByTestId("row-kebab-submenu-back")).toBeNull();
    });
  });
});

describe("RowKebabMenu submenu focus on a phone", () => {
  beforeEach(() => {
    mobileState.isMobile = true;
  });

  it("drilling in focuses Back; Back focuses the parent again", async () => {
    const user = userEvent.setup();
    render(<RowKebabMenu items={menuItems(() => {})} />);
    await user.click(screen.getByTestId("row-kebab-trigger"));
    await user.click(await screen.findByTestId("move-to"));

    const back = await screen.findByTestId("row-kebab-submenu-back");
    expect(document.activeElement).toBe(back);

    await user.click(back);
    const parent = await screen.findByTestId("move-to");
    expect(document.activeElement).toBe(parent);
  });

  it("keyboard: Enter drills in, arrows move within the submenu", async () => {
    const user = userEvent.setup();
    render(<RowKebabMenu items={menuItems(() => {})} />);
    await user.click(screen.getByTestId("row-kebab-trigger"));
    const parent = await screen.findByTestId("move-to");
    parent.focus();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(await screen.findByTestId("row-kebab-submenu-back"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByTestId("move-pinned"));
  });
});
