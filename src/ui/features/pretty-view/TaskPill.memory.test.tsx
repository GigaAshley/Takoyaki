/**
 * TaskPill — memory off the pill (shape-memory-off-pill, fix
 * compact-out-of-pill-menu).
 *
 * The pill carries no memory pie, no compacting marker, and no Compact item
 * in its ⋯ / right-click menu: compacting lives in the agent window only.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Identity } from "@/api/identities-api";

const FIXTURE: Identity = {
  identityKey: "willow",
  hostId: 1,
  displayName: "Willow",
  title: null,
  colorHue: 200,
  voice: null,
  role: "skynet-maintainer",
  roles: ["skynet-maintainer"],
  avatarMime: "image/png",
  avatarUrl: "/identities/willow/avatar?hostId=1",
  avatarEtag: "etag-1",
  coordinator: false,
  task: "build the pool endpoint",
  project: null,
};

vi.mock("@/state/identities-store", () => ({
  useIdentities: vi.fn(() => ({
    identities: [FIXTURE],
    byKey: new Map([[FIXTURE.identityKey, FIXTURE]]),
    byHostKey: new Map([[`1::${FIXTURE.identityKey}`, FIXTURE]]),
    loaded: true,
    refresh: vi.fn(),
  })),
}));

vi.mock("@/state/trapped-work-store", () => ({
  useTrappedWork: vi.fn(() => undefined),
}));

vi.mock("@/state/conversation-store", () => ({
  useProjects: vi.fn(() => []),
}));


import { TaskPill } from "./TaskPill";
import {
  __setSessionContextPctForTests,
  __resetSessionContextPctForTests,
} from "@/api/fleet-status-client";
import {
  publishFleetStatusSessionState,
  __resetForTest as resetWorkingStore,
} from "@/state/session-working-store";


function renderPill(overrides: Partial<React.ComponentProps<typeof TaskPill>> = {}) {
  const onOpen = vi.fn();
  const utils = render(
    <TaskPill
      identityKey="willow"
      hostId={1}
      tmuxSession="willow"
      tabId="tab-1"
      dragDescriptor={{ tabType: "terminal", sessionKind: "harness", targetTmuxSession: "willow" }}
      menuItems={[
        { label: "Move to new tab", onClick: vi.fn() },
        { label: "Close", onClick: vi.fn() },
        { label: "Archive", danger: true, onClick: vi.fn() },
      ]}
      onOpen={onOpen}
      {...overrides}
    />,
  );
  return { ...utils, onOpen };
}

async function openMenu() {
  const user = userEvent.setup();
  await user.click(screen.getByTestId("pv-task-pill-kebab-trigger"));
  return user;
}

const menuLabels = () => screen.getAllByRole("menuitem").map((m) => m.textContent?.trim());


function condensingState(condensing: boolean) {
  return {
    hostId: "1",
    tmuxSession: "willow",
    sessionId: "test-session",
    pid: 12345,
    status: "idle" as const,
    backgroundTasks: [] as never[],
    updatedAt: Date.now(),
    lastMessageAt: null,
    aiTitle: null,
    dormant: false,
    condensing,
  };
}

describe("TaskPill — memory off the pill", () => {
  afterEach(() => {
    act(() => {
      resetWorkingStore();
    });
    __resetSessionContextPctForTests();
  });

  it("no memory pie in the pill, whatever the reading", () => {
    __setSessionContextPctForTests("1", "willow", 90);
    renderPill();
    expect(screen.getByTestId("pv-task-pill").querySelector('[data-testid="memory-gauge"]')).toBeNull();
    expect(screen.getByTestId("pv-task-pill").textContent).not.toContain("%");
  });

  it("no marker while compacting either — the working orb says so, not the pill", () => {
    act(() => {
      publishFleetStatusSessionState("1", condensingState(true));
    });
    renderPill();
    expect(screen.queryByTestId("memory-gauge")).toBeNull();
    expect(screen.getByTestId("pv-task-pill").textContent).not.toContain("Compacting");
  });

  it("the ⋯ menu has no Compact item — only the items it was given", async () => {
    renderPill();
    await openMenu();
    expect(menuLabels()).toEqual(["Move to new tab", "Close", "Archive"]);
  });

  it("nor while compacting", async () => {
    act(() => {
      publishFleetStatusSessionState("1", condensingState(true));
    });
    renderPill();
    await openMenu();
    expect(menuLabels()).toEqual(["Move to new tab", "Close", "Archive"]);
  });

  it("the right-click menu has none either", async () => {
    renderPill();
    fireEvent.contextMenu(screen.getByTestId("pv-task-pill"), { clientX: 100, clientY: 40 });
    await screen.findByRole("menuitem", { name: "Archive" });
    expect(screen.queryByRole("menuitem", { name: /Compact/ })).toBeNull();
  });

  it("with no menu items there's no ⋮ at all", () => {
    renderPill({ menuItems: [] });
    expect(screen.queryByTestId("pv-task-pill-kebab-trigger")).toBeNull();
  });
});
