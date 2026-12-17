/**
 * TaskPill — memory off the pill (shape-memory-off-pill).
 *
 * The pill carries no memory pie. Its ⋯ menu offers Compact conversation…
 * on every agent that isn't archived, just above Close / Archive. It asks
 * first, then posts the request with no guidance; while a compaction is under
 * way the item stays put, greyed out and reading Compacting…, until the
 * fleet-status poll says it's done (or a 2-minute upper bound passes with no
 * word). A failed request says why in a toast.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Identity } from "@/api/identities-api";
import {
  autoAnswerKitDialogs,
  __resetKitDialogsForTests,
  type KitConfirmOptions,
} from "@/components/kit";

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

vi.mock("@/main-axios", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, authApi: { post: vi.fn(), get: vi.fn() } };
});

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { TaskPill } from "./TaskPill";
import { __resetCompactRequestsForTests } from "@/state/compact-request-store";
import { __resetAgentCondenseForTests } from "./use-agent-condense";
import { authApi } from "@/main-axios";
import { toast } from "sonner";
import {
  __setSessionContextPctForTests,
  __resetSessionContextPctForTests,
} from "@/api/fleet-status-client";
import {
  publishFleetStatusSessionState,
  __resetForTest as resetWorkingStore,
} from "@/state/session-working-store";

const postMock = authApi.post as unknown as ReturnType<typeof vi.fn>;
const toastError = toast.error as unknown as ReturnType<typeof vi.fn>;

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

async function pressCompact() {
  const user = await openMenu();
  await user.click(screen.getByRole("menuitem", { name: "Compact conversation…" }));
}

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
  beforeEach(() => {
    vi.clearAllMocks();
    __resetSessionContextPctForTests();
    postMock.mockResolvedValue({ status: 200, data: { ok: true } });
  });
  afterEach(() => {
    __resetCompactRequestsForTests();
    __resetAgentCondenseForTests();
    __resetKitDialogsForTests();
    act(() => {
      resetWorkingStore();
    });
    __resetSessionContextPctForTests();
    vi.useRealTimers();
  });

  it("no memory pie in the pill, whatever the reading", () => {
    __setSessionContextPctForTests("1", "willow", 90);
    renderPill();
    expect(screen.getByTestId("pv-task-pill").querySelector('[data-testid="memory-gauge"]')).toBeNull();
    expect(screen.getByTestId("pv-task-pill").textContent).not.toContain("%");
  });

  it("no pie while compacting either — the working orb says so, not the pill", () => {
    act(() => {
      publishFleetStatusSessionState("1", condensingState(true));
    });
    renderPill();
    expect(screen.queryByTestId("memory-gauge")).toBeNull();
    expect(screen.getByTestId("pv-task-pill").textContent).not.toContain("Compacting");
  });

  it("the ⋯ menu offers Compact conversation… just above Close / Archive", async () => {
    renderPill();
    await openMenu();
    expect(menuLabels()).toEqual(["Move to new tab", "Compact conversation…", "Close", "Archive"]);
  });

  it("with no Close or Archive it goes at the end; with no other items the ⋯ still shows", async () => {
    renderPill({ menuItems: [] });
    await openMenu();
    expect(menuLabels()).toEqual(["Compact conversation…"]);
  });

  it("an archived agent gets no Compact item", async () => {
    renderPill({ identity: FIXTURE, menuItems: [{ label: "Close", onClick: vi.fn() }] });
    await openMenu();
    expect(menuLabels()).toEqual(["Close"]);
  });

  it("asks first, without any typed-text line; a dismissed confirm requests nothing", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    const { onOpen } = renderPill();
    await pressCompact();
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    const opts = dialogs.calls[0].opts as KitConfirmOptions;
    expect(String(opts.title)).toBe("Compact this conversation?");
    expect(String(opts.body)).not.toContain("typed");
    await new Promise((r) => setTimeout(r, 0));
    expect(postMock).not.toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("accepted: posts the request with no guidance; the item greys out reading Compacting…, in the same place", async () => {
    autoAnswerKitDialogs({ confirm: true });
    const { onOpen } = renderPill();
    await pressCompact();
    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(postMock).toHaveBeenCalledWith("/identities/willow/condense", { hostId: 1 });
    await openMenu();
    expect(menuLabels()).toEqual(["Move to new tab", "Compacting…", "Close", "Archive"]);
    const item = screen.getByRole("menuitem", { name: "Compacting…" });
    expect(item.getAttribute("aria-disabled") ?? item.getAttribute("data-disabled")).not.toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("a greyed-out Compacting… item requests nothing when pressed", async () => {
    act(() => {
      publishFleetStatusSessionState("1", condensingState(true));
    });
    renderPill();
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Compacting…" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(postMock).not.toHaveBeenCalled();
  });

  it("a failed request says why in a toast and the item doesn't claim a compaction", async () => {
    autoAnswerKitDialogs({ confirm: true });
    postMock.mockRejectedValue(new Error("Network Error"));
    renderPill();
    await pressCompact();
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Not connected — try again in a moment"));
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Compact conversation…" })).toBeTruthy();
  });

  it("a server error is named as one, not 'Not connected'", async () => {
    autoAnswerKitDialogs({ confirm: true });
    postMock.mockRejectedValue(Object.assign(new Error("500"), { response: { status: 500 } }));
    renderPill();
    await pressCompact();
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Couldn't compact — something went wrong. Try again in a moment."),
    );
  });

  it("an answer without ok is a failure too", async () => {
    autoAnswerKitDialogs({ confirm: true });
    postMock.mockResolvedValue({ status: 200, data: {} });
    renderPill();
    await pressCompact();
    await waitFor(() => expect(toastError).toHaveBeenCalled());
  });

  it("the backend's condensing axis clears the item back to Compact conversation… when done", async () => {
    act(() => {
      publishFleetStatusSessionState("1", condensingState(true));
    });
    renderPill();
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Compacting…" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await act(async () => {
      publishFleetStatusSessionState("1", condensingState(false));
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "Compact conversation…" })).toBeTruthy();
  });
});
