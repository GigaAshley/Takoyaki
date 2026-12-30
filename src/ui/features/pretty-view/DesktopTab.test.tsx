import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";

const connectDesktop = vi.fn();
const startDesktop = vi.fn();
const getDesktopStatus = vi.fn();
const takeDesktopControl = vi.fn();
const renewDesktopControl = vi.fn();
const releaseDesktopControl = vi.fn();
vi.mock("@/api/workspace-desktop-api", () => ({
  connectDesktop: (...a: unknown[]) => connectDesktop(...a),
  startDesktop: (...a: unknown[]) => startDesktop(...a),
  getDesktopStatus: (...a: unknown[]) => getDesktopStatus(...a),
  takeDesktopControl: (...a: unknown[]) => takeDesktopControl(...a),
  renewDesktopControl: (...a: unknown[]) => renewDesktopControl(...a),
  releaseDesktopControl: (...a: unknown[]) => releaseDesktopControl(...a),
}));

const toastError = vi.fn();
const toastInfo = vi.fn();
vi.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastError(...a),
    info: (...a: unknown[]) => toastInfo(...a),
  },
}));

// Stand-in for the Guacamole canvas: records its props and exposes the callbacks.
const displayProps: Record<string, unknown>[] = [];
vi.mock("@/features/guacamole/GuacamoleDisplay", () => ({
  GuacamoleDisplay: (props: Record<string, unknown>) => {
    displayProps.push(props);
    return <div data-testid="guac-display" />;
  },
}));

const mobileState = { isMobile: false };
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobileState.isMobile }));

import { StrictMode } from "react";
import DesktopTab from "./DesktopTab";
import { HANDOVER_MS, __resetDesktopHandoversForTest } from "./desktop-session";
import { __resetKitDialogsForTests, autoAnswerKitDialogs } from "@/components/kit";

function lastDisplay() {
  return displayProps[displayProps.length - 1] as {
    viewOnly: boolean;
    fixedRemoteSize?: boolean;
    connectionConfig: {
      token: string;
      protocol: string;
      width?: number;
      height?: number;
    };
    onDisconnect: () => void;
  };
}

beforeEach(() => {
  connectDesktop.mockReset();
  startDesktop.mockReset();
  getDesktopStatus.mockReset();
  takeDesktopControl.mockReset();
  renewDesktopControl.mockReset().mockResolvedValue({ ok: true });
  releaseDesktopControl.mockReset().mockResolvedValue({ ok: true });
  toastError.mockReset();
  toastInfo.mockReset();
  displayProps.length = 0;
  mobileState.isMobile = false;
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.unstubAllGlobals();
  __resetDesktopHandoversForTest();
  __resetKitDialogsForTests();
});

describe("DesktopTab", () => {
  it("connects when visible and renders a view-only VNC display at the desktop's size", async () => {
    connectDesktop.mockResolvedValue({
      token: "tok",
      geometry: "1280x800",
      userHasControl: false,
    });
    render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
    await screen.findByTestId("guac-display");
    expect(connectDesktop).toHaveBeenCalledWith("alice", 7);
    const p = lastDisplay();
    expect(p.viewOnly).toBe(true);
    // The agent's screen size is never the viewer's to change.
    expect(p.fixedRemoteSize).toBe(true);
    expect(p.connectionConfig).toEqual({
      token: "tok",
      protocol: "vnc",
      width: 1280,
      height: 800,
    });
    expect(screen.getByTestId("desktop-view-only").textContent).toContain(
      "View only",
    );
  });

  describe("body sizing", () => {
    function mockViewport(phone: boolean) {
      vi.spyOn(window, "matchMedia").mockImplementation(
        (query: string) =>
          ({
            matches: phone,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          }) as unknown as MediaQueryList,
      );
    }
    function body(): HTMLElement {
      return screen.getByTestId("desktop-tab").children[1] as HTMLElement;
    }

    it("takes the desktop's shape on a wide screen", async () => {
      mockViewport(false);
      connectDesktop.mockResolvedValue({
        token: "tok",
        geometry: "1920x1080",
        userHasControl: false,
      });
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("guac-display");
      expect(body().style.aspectRatio).toBe("1920 / 1080");
      expect(body().style.width).toBe("100%");
    });

    it("drops the aspect ratio on a phone so the picture fits the screen width", async () => {
      mockViewport(true);
      connectDesktop.mockResolvedValue({
        token: "tok",
        geometry: "1280x800",
        userHasControl: false,
      });
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("guac-display");
      expect(body().style.aspectRatio).toBe("");
      expect(body().style.width).toBe("100%");
    });
  });

  it("does not connect while hidden", () => {
    render(<DesktopTab identityKey="alice" hostId={7} isVisible={false} />);
    expect(connectDesktop).not.toHaveBeenCalled();
  });

  it("shows the stopped state with a Start button, then connects once it is running", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      connectDesktop
        .mockRejectedValueOnce(new Error("not_running"))
        .mockResolvedValue({
          token: "tok2",
          geometry: "1280x800",
          userHasControl: false,
        });
      startDesktop.mockResolvedValue({ starting: true });
      getDesktopStatus
        .mockResolvedValueOnce({ available: true, running: false })
        .mockResolvedValue({ available: true, running: true });

      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      fireEvent.click(await screen.findByTestId("desktop-start"));
      await screen.findByText("Starting the desktop…");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await screen.findByTestId("guac-display");
      expect(startDesktop).toHaveBeenCalledWith("alice", 7);
      expect(lastDisplay().connectionConfig.token).toBe("tok2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers Reconnect after the stream drops, and reconnects with a fresh token", async () => {
    connectDesktop
      .mockResolvedValueOnce({
        token: "a",
        geometry: "1280x800",
        userHasControl: false,
      })
      .mockResolvedValueOnce({
        token: "b",
        geometry: "1280x800",
        userHasControl: false,
      });
    render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
    await screen.findByTestId("guac-display");
    act(() => lastDisplay().onDisconnect());
    await screen.findByText("Lost the connection to the desktop");
    fireEvent.click(screen.getByTestId("desktop-reconnect"));
    await waitFor(() => expect(lastDisplay().connectionConfig.token).toBe("b"));
  });

  it("shows friendly copy for backend error classes", async () => {
    connectDesktop.mockRejectedValue(new Error("guacd_unreachable"));
    render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
    await screen.findByText("The viewer service isn't reachable");
  });

  describe("take control", () => {
    const view = { token: "view", geometry: "1280x800", userHasControl: false };
    const drive = {
      token: "drive",
      geometry: "1280x800",
      userHasControl: true,
    };

    it("switches to an interactive display, tells the modal, and renews the lease", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        connectDesktop.mockResolvedValue(view);
        takeDesktopControl.mockResolvedValue(drive);
        const onControlChange = vi.fn();
        render(
          <DesktopTab
            identityKey="alice"
            hostId={7}
            isVisible
            onControlChange={onControlChange}
          />,
        );
        fireEvent.click(await screen.findByTestId("desktop-take-control"));
        await screen.findByTestId("desktop-in-control");
        expect(takeDesktopControl).toHaveBeenCalledWith("alice", 7);
        expect(lastDisplay().viewOnly).toBe(false);
        expect(lastDisplay().fixedRemoteSize).toBe(true);
        expect(lastDisplay().connectionConfig.token).toBe("drive");
        expect(onControlChange).toHaveBeenLastCalledWith(true);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        expect(renewDesktopControl).toHaveBeenCalledWith("alice", 7);
      } finally {
        vi.useRealTimers();
      }
    });

    it("hand back releases the lease and returns to a view-only stream", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      const onControlChange = vi.fn();
      render(
        <DesktopTab
          identityKey="alice"
          hostId={7}
          isVisible
          onControlChange={onControlChange}
        />,
      );
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      fireEvent.click(await screen.findByTestId("desktop-hand-back"));
      await screen.findByTestId("desktop-view-only");
      expect(releaseDesktopControl).toHaveBeenCalledWith("alice", 7);
      expect(onControlChange).toHaveBeenLastCalledWith(false);
      await waitFor(() => expect(lastDisplay().viewOnly).toBe(true));
      expect(lastDisplay().connectionConfig.token).toBe("view");
    });

    it("releases when the tab closes while in control", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      const { unmount } = render(
        <DesktopTab identityKey="alice" hostId={7} isVisible />,
      );
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      unmount();
      expect(releaseDesktopControl).toHaveBeenCalledWith("alice", 7);
    });

    it("says it handed back when the tab is hidden while in control", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      const onControlChange = vi.fn();
      const { rerender } = render(
        <DesktopTab
          identityKey="alice"
          hostId={7}
          isVisible
          onControlChange={onControlChange}
        />,
      );
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      rerender(
        <DesktopTab
          identityKey="alice"
          hostId={7}
          isVisible={false}
          onControlChange={onControlChange}
        />,
      );
      expect(releaseDesktopControl).toHaveBeenCalledWith("alice", 7);
      expect(onControlChange).toHaveBeenLastCalledWith(false);
      expect(toastInfo).toHaveBeenCalledWith("Handed back to agent");
    });

    it("says nothing when the tab is hidden while only watching", async () => {
      connectDesktop.mockResolvedValue(view);
      const { rerender } = render(
        <DesktopTab identityKey="alice" hostId={7} isVisible />,
      );
      await screen.findByTestId("guac-display");
      rerender(<DesktopTab identityKey="alice" hostId={7} isVisible={false} />);
      expect(releaseDesktopControl).not.toHaveBeenCalled();
      expect(toastInfo).not.toHaveBeenCalled();
    });

    it("releases when the stream drops while in control", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      act(() => lastDisplay().onDisconnect());
      await screen.findByText("Lost the connection to the desktop");
      expect(releaseDesktopControl).toHaveBeenCalledTimes(1);
    });

    it("stays view-only and says why when taking control fails", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockRejectedValue(new Error("permission_denied"));
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await waitFor(() => expect(toastError).toHaveBeenCalled());
      expect(screen.getByTestId("desktop-view-only")).toBeTruthy();
      expect(lastDisplay().viewOnly).toBe(true);
      expect(releaseDesktopControl).not.toHaveBeenCalled();
    });

    it("shows when someone else has paused the agent", async () => {
      connectDesktop.mockResolvedValue({ ...view, userHasControl: true });
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("guac-display");
      expect(screen.getByTestId("desktop-view-only").textContent).toContain(
        "agent control paused",
      );
    });

    it("hand back waits for the release before reconnecting", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      let finishRelease: () => void = () => {};
      releaseDesktopControl.mockImplementation(
        () => new Promise((r) => (finishRelease = () => r({ ok: true }))),
      );
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      fireEvent.click(await screen.findByTestId("desktop-hand-back"));
      await waitFor(() => expect(releaseDesktopControl).toHaveBeenCalled());
      expect(connectDesktop).toHaveBeenCalledTimes(1);
      await act(async () => finishRelease());
      await waitFor(() => expect(connectDesktop).toHaveBeenCalledTimes(2));
    });

    it("another surface opening as this one hands back waits for the release", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      let finishRelease: () => void = () => {};
      releaseDesktopControl.mockImplementation(
        () => new Promise((r) => (finishRelease = () => r({ ok: true }))),
      );
      const { rerender } = render(
        <DesktopTab identityKey="alice" hostId={7} isVisible />,
      );
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      // "Open beside conversation": this one hides, a pane opens.
      rerender(<DesktopTab identityKey="alice" hostId={7} isVisible={false} />);
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await waitFor(() => expect(releaseDesktopControl).toHaveBeenCalled());
      expect(connectDesktop).toHaveBeenCalledTimes(1);
      await act(async () => finishRelease());
      await waitFor(() => expect(connectDesktop).toHaveBeenCalledTimes(2));
    });

    it("a connect that resumes after the surface hid doesn't go live", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      let finishRelease: () => void = () => {};
      releaseDesktopControl.mockImplementation(
        () => new Promise((r) => (finishRelease = () => r({ ok: true }))),
      );
      const { rerender } = render(
        <DesktopTab identityKey="alice" hostId={7} isVisible />,
      );
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      fireEvent.click(await screen.findByTestId("desktop-hand-back"));
      await waitFor(() => expect(releaseDesktopControl).toHaveBeenCalled());
      rerender(<DesktopTab identityKey="alice" hostId={7} isVisible={false} />);
      await act(async () => finishRelease());
      expect(connectDesktop).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Connecting to the desktop…")).toBeTruthy();
    });

    it("keeps the paused note current while watching", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        connectDesktop.mockResolvedValue({ ...view, userHasControl: true });
        const status = {
          available: true,
          running: true,
          display: 100,
          vncPort: 16000,
          geometry: "1280x800",
          userHasControl: false,
        };
        getDesktopStatus.mockResolvedValue(status);
        render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
        await screen.findByTestId("guac-display");
        const note = () => screen.getByTestId("desktop-view-only").textContent;
        expect(note()).toContain("agent control paused");

        await act(async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        });
        expect(getDesktopStatus).toHaveBeenCalledWith("alice", 7);
        expect(note()).not.toContain("agent control paused");

        getDesktopStatus.mockResolvedValue({ ...status, userHasControl: true });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(16_000);
        });
        expect(note()).toContain("agent control paused");
        // Re-reading control never reconnects the stream.
        expect(connectDesktop).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("doesn't poll control status while it has control", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        connectDesktop.mockResolvedValue(view);
        takeDesktopControl.mockResolvedValue(drive);
        render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
        fireEvent.click(await screen.findByTestId("desktop-take-control"));
        await screen.findByTestId("desktop-in-control");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31_000);
        });
        expect(getDesktopStatus).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("open beside conversation", () => {
    it("the button calls onPopOut", async () => {
      connectDesktop.mockResolvedValue({ token: "t", geometry: "1280x800", userHasControl: false });
      const onPopOut = vi.fn();
      render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={onPopOut} />);
      fireEvent.click(await screen.findByTestId("desktop-pop-out"));
      expect(onPopOut).toHaveBeenCalledTimes(1);
    });

    it("no button without onPopOut, or on a phone", async () => {
      connectDesktop.mockResolvedValue({ token: "t", geometry: "1280x800", userHasControl: false });
      const { unmount } = render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("guac-display");
      expect(screen.queryByTestId("desktop-pop-out")).toBeNull();
      unmount();
      mobileState.isMobile = true;
      render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      await screen.findAllByTestId("guac-display");
      expect(screen.queryByTestId("desktop-pop-out")).toBeNull();
    });
  });

  describe("on a phone: open full screen", () => {
    const view = { token: "view", geometry: "1280x800", userHasControl: false };
    const drive = { token: "drive", geometry: "1280x800", userHasControl: true };
    const phone = (w: number, h: number) => {
      vi.stubGlobal("screen", { width: w, height: h });
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("coarse"), media: q, addEventListener: () => {}, removeEventListener: () => {} }));
    };

    it("offers Open full screen instead of Open beside conversation, held either way", async () => {
      connectDesktop.mockResolvedValue(view);
      phone(390, 844);
      mobileState.isMobile = true;
      const { unmount } = render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      await screen.findByTestId("guac-display");
      expect(screen.getByTestId("desktop-full-screen")).toBeTruthy();
      expect(screen.queryByTestId("desktop-pop-out")).toBeNull();
      unmount();
      // Sideways the window is wide, but it's still a phone.
      phone(844, 390);
      mobileState.isMobile = false;
      render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      await screen.findAllByTestId("guac-display");
      expect(screen.getByTestId("desktop-full-screen")).toBeTruthy();
      expect(screen.queryByTestId("desktop-pop-out")).toBeNull();
    });

    it("a small screen without touch isn't a phone", async () => {
      connectDesktop.mockResolvedValue(view);
      vi.stubGlobal("screen", { width: 390, height: 844 });
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} }));
      render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      await screen.findByTestId("guac-display");
      expect(screen.queryByTestId("desktop-full-screen")).toBeNull();
    });

    it("a tablet keeps Open beside conversation", async () => {
      connectDesktop.mockResolvedValue(view);
      phone(820, 1180);
      render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      await screen.findByTestId("guac-display");
      expect(screen.getByTestId("desktop-pop-out")).toBeTruthy();
      expect(screen.queryByTestId("desktop-full-screen")).toBeNull();
    });

    it("watching: opens full screen and the full-screen view starts view only", async () => {
      connectDesktop.mockResolvedValue(view);
      phone(390, 844);
      const onPopOut = vi.fn();
      const { unmount } = render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={onPopOut} />);
      fireEvent.click(await screen.findByTestId("desktop-full-screen"));
      expect(onPopOut).toHaveBeenCalledTimes(1);
      unmount();
      // The next view of this desktop connects view-only.
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("desktop-view-only");
      expect(takeDesktopControl).not.toHaveBeenCalled();
      expect(releaseDesktopControl).not.toHaveBeenCalled();
    });

    it("in control: control carries over to the next view without being released", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      phone(390, 844);
      const onPopOut = vi.fn();
      const first = render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={onPopOut} />);
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      fireEvent.click(screen.getByTestId("desktop-full-screen"));
      first.unmount();
      expect(releaseDesktopControl).not.toHaveBeenCalled();
      expect(toastInfo).not.toHaveBeenCalled();

      connectDesktop.mockClear();
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("desktop-in-control");
      expect(takeDesktopControl).toHaveBeenCalledTimes(2);
      expect(connectDesktop).not.toHaveBeenCalled();
      expect(lastDisplay().viewOnly).toBe(false);
      expect(releaseDesktopControl).not.toHaveBeenCalled();
    });

    it("a carried-over control survives the effect running twice (no view-only connect over it)", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      phone(390, 844);
      const first = render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      fireEvent.click(screen.getByTestId("desktop-full-screen"));
      first.unmount();
      connectDesktop.mockClear();
      render(
        <StrictMode>
          <DesktopTab identityKey="alice" hostId={7} isVisible />
        </StrictMode>,
      );
      await screen.findByTestId("desktop-in-control");
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(connectDesktop).not.toHaveBeenCalled();
      expect(screen.getByTestId("desktop-in-control")).toBeTruthy();
      expect(releaseDesktopControl).not.toHaveBeenCalled();
    });

    it("a carried-over control that can't be kept is handed back, and says so", async () => {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValueOnce(drive).mockRejectedValueOnce(new Error("host_unreachable"));
      phone(390, 844);
      const first = render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
      fireEvent.click(await screen.findByTestId("desktop-take-control"));
      await screen.findByTestId("desktop-in-control");
      fireEvent.click(screen.getByTestId("desktop-full-screen"));
      first.unmount();
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByTestId("desktop-view-only");
      expect(releaseDesktopControl).toHaveBeenCalledWith("alice", 7);
      expect(toastError).toHaveBeenCalledWith("Couldn't keep control — handed back to agent");
    });

    it("a handed-over control nothing picks up is released", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        connectDesktop.mockResolvedValue(view);
        takeDesktopControl.mockResolvedValue(drive);
        phone(390, 844);
        const first = render(<DesktopTab identityKey="alice" hostId={7} isVisible onPopOut={vi.fn()} />);
        fireEvent.click(await screen.findByTestId("desktop-take-control"));
        await screen.findByTestId("desktop-in-control");
        fireEvent.click(screen.getByTestId("desktop-full-screen"));
        first.unmount();
        expect(releaseDesktopControl).not.toHaveBeenCalled();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(HANDOVER_MS + 100);
        });
        expect(releaseDesktopControl).toHaveBeenCalledWith("alice", 7);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("clicking a watched desktop", () => {
    const view = { token: "view", geometry: "1280x800", userHasControl: false };
    const drive = { token: "drive", geometry: "1280x800", userHasControl: true };

    function press(
      el: HTMLElement,
      opts: { id?: number; type?: string; button?: number; x?: number; y?: number } = {},
    ) {
      const { id = 1, type = "mouse", button = 0, x = 100, y = 100 } = opts;
      fireEvent.pointerDown(el, { pointerId: id, pointerType: type, button, clientX: x, clientY: y });
    }
    function lift(el: HTMLElement, opts: { id?: number; x?: number; y?: number } = {}) {
      const { id = 1, x = 100, y = 100 } = opts;
      fireEvent.pointerUp(el, { pointerId: id, clientX: x, clientY: y });
      // The browser's click follows the lift (a drag off the layer has none,
      // but one landing back on it does — the checks must still hold).
      fireEvent.click(el);
    }
    async function watched(): Promise<HTMLElement> {
      connectDesktop.mockResolvedValue(view);
      takeDesktopControl.mockResolvedValue(drive);
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      return screen.findByTestId("desktop-click-to-take-control");
    }

    it("a click asks, and yes takes control the same way the button does", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const layer = await watched();
      press(layer);
      lift(layer);
      await screen.findByTestId("desktop-in-control");
      expect(dialogs.calls).toHaveLength(1);
      const opts = dialogs.calls[0].opts as { title: string; body: string; confirmLabel: string; cancelLabel: string };
      expect(opts.title).toBe("Take control of this desktop?");
      expect(opts.body).toBe(
        "You'll be using its mouse and keyboard. The agent can't use the desktop until you hand it back, but it keeps working on everything else.",
      );
      expect(opts.confirmLabel).toBe("Take control");
      expect(opts.cancelLabel).toBe("Not now");
      expect(takeDesktopControl).toHaveBeenCalledWith("alice", 7);
      expect(lastDisplay().viewOnly).toBe(false);
      // In control, the desktop takes clicks itself — no more asking.
      expect(screen.queryByTestId("desktop-click-to-take-control")).toBeNull();
    });

    it("not now changes nothing, and the next click asks again", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const layer = await watched();
      press(layer);
      lift(layer);
      await waitFor(() => expect(dialogs.calls).toHaveLength(1));
      press(layer);
      lift(layer);
      await waitFor(() => expect(dialogs.calls).toHaveLength(2));
      expect(takeDesktopControl).not.toHaveBeenCalled();
      expect(screen.getByTestId("desktop-view-only")).toBeTruthy();
    });

    it("a right click asks, without the browser's menu (menu event on the press)", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const layer = await watched();
      press(layer, { button: 2 });
      expect(fireEvent.contextMenu(layer)).toBe(false);
      fireEvent.pointerUp(layer, { pointerId: 1, clientX: 100, clientY: 100 });
      await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    });

    it("a right click asks, without the browser's menu (menu event after the release)", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const layer = await watched();
      press(layer, { button: 2 });
      fireEvent.pointerUp(layer, { pointerId: 1, clientX: 100, clientY: 100 });
      expect(fireEvent.contextMenu(layer)).toBe(false);
      await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    });

    it("a touch long-press's menu event doesn't ask", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const layer = await watched();
      press(layer, { type: "touch" });
      expect(fireEvent.contextMenu(layer)).toBe(false);
      await act(async () => {});
      expect(dialogs.calls).toHaveLength(0);
    });

    it("an answer after the stream dropped takes nothing", async () => {
      const layer = await watched();
      press(layer);
      lift(layer);
      const confirm = await screen.findByTestId("kit-dialog-confirm");
      // The stream drops while the question is still open.
      act(() => lastDisplay().onDisconnect());
      expect(screen.queryByTestId("desktop-click-to-take-control")).toBeNull();
      fireEvent.click(confirm);
      await act(async () => {});
      expect(takeDesktopControl).not.toHaveBeenCalled();
    });

    it("an answer after the tab was hidden takes nothing", async () => {
      connectDesktop.mockResolvedValue(view);
      const { rerender } = render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      const layer = await screen.findByTestId("desktop-click-to-take-control");
      press(layer);
      lift(layer);
      const confirm = await screen.findByTestId("kit-dialog-confirm");
      rerender(<DesktopTab identityKey="alice" hostId={7} isVisible={false} />);
      fireEvent.click(confirm);
      await act(async () => {});
      expect(takeDesktopControl).not.toHaveBeenCalled();
    });

    it("a tap asks too", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const layer = await watched();
      press(layer, { type: "touch" });
      lift(layer);
      await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    });

    it("moving, dragging, pinching, a long press or a middle click don't ask", async () => {
      const dialogs = autoAnswerKitDialogs({ confirm: true });
      const layer = await watched();
      // Hovering.
      fireEvent.pointerMove(layer, { pointerId: 1, clientX: 50, clientY: 50 });
      // A drag.
      press(layer);
      fireEvent.pointerMove(layer, { pointerId: 1, clientX: 160, clientY: 100 });
      lift(layer, { x: 160 });
      // A pinch: a second finger lands.
      press(layer, { id: 2, type: "touch" });
      press(layer, { id: 3, type: "touch", x: 200 });
      lift(layer, { id: 3, x: 200 });
      lift(layer, { id: 2 });
      // The browser takes a touch over for scrolling.
      press(layer, { id: 4, type: "touch" });
      fireEvent.pointerCancel(layer, { pointerId: 4 });
      lift(layer, { id: 4 });
      // A middle click.
      press(layer, { button: 1 });
      lift(layer);
      // A long touch press.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        press(layer, { id: 5, type: "touch" });
        vi.advanceTimersByTime(800);
        lift(layer, { id: 5 });
      } finally {
        vi.useRealTimers();
      }
      await act(async () => {});
      expect(dialogs.calls).toHaveLength(0);
      expect(takeDesktopControl).not.toHaveBeenCalled();
    });

    it("isn't there before the desktop is live", async () => {
      connectDesktop.mockReturnValue(new Promise(() => {}));
      render(<DesktopTab identityKey="alice" hostId={7} isVisible />);
      await screen.findByText("Connecting to the desktop…");
      expect(screen.queryByTestId("desktop-click-to-take-control")).toBeNull();
    });
  });
});
