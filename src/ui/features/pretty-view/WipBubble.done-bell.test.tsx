import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";

// In-process coverage for the done-bell (campaign notify-when-done, shape
// done-bell; moved beside the orb by shape-bell-by-orb): while the agent works
// the bell sits at the far end of the work indicator's row; its menu picks the
// notify-me / call-me skill, offers Call me only with a phone number on file,
// and asks the browser's permission when nothing else reaches the user.

const getMyPhoneMock = vi.fn();
vi.mock("@/api/user-phone-api", () => ({ getMyPhone: () => getMyPhoneMock() }));
const getTelegramStatusMock = vi.fn();
vi.mock("@/features/notifications/telegram-setup-api", () => ({
  getTelegramStatus: () => getTelegramStatusMock(),
}));
let browserState: "unsupported" | "blocked" | "off" | "on" = "off";
const setBrowserEnabledMock = vi.fn(async (_on: boolean) => "on" as const);
vi.mock("@/features/notifications/browser-notifications", () => ({
  getBrowserNotificationsState: () => browserState,
  setBrowserNotificationsEnabled: (on: boolean) => setBrowserEnabledMock(on),
}));

import { WipBubble, type WipBell, type WipStop } from "./WipBubble";
import type { DoneBellChoice } from "./DoneBellButton";
import { _resetDoneBellReachForTests } from "./done-bell-reach";

let permission: NotificationPermission = "default";

function bell(over: Partial<WipBell> = {}): WipBell {
  return { hostId: 1, disabled: false, onChoose: vi.fn(), ...over };
}

/** The work indicator with the bell, as PrettyView shows it while the agent works. */
function renderWip(over: Partial<WipBell> = {}, stop?: WipStop) {
  const b = bell(over);
  render(<WipBubble bell={b} stop={stop} />);
  return b;
}

/** Radix DropdownMenu opens on a primary-button pointerdown. */
function openMenu(button: HTMLElement): void {
  act(() => {
    fireEvent.pointerDown(button, { button: 0, ctrlKey: false, pointerType: "mouse" });
  });
}

async function settleReach(): Promise<void> {
  await waitFor(() => expect(getTelegramStatusMock).toHaveBeenCalled());
  await act(async () => {});
}

describe("WipBubble — done-bell", () => {
  beforeEach(() => {
    _resetDoneBellReachForTests();
    localStorage.clear();
    getMyPhoneMock.mockReset().mockResolvedValue("+17165550100");
    getTelegramStatusMock.mockReset().mockResolvedValue({ linked: true });
    setBrowserEnabledMock.mockClear();
    browserState = "off";
    permission = "default";
    vi.stubGlobal("Notification", { get permission() { return permission; } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sits in the work indicator's row, right after the words", () => {
    renderWip();
    const wip = screen.getByTestId("pv-wip");
    const btn = screen.getByTestId("done-bell-button");
    expect(wip.contains(btn)).toBe(true);
    expect(wip.lastElementChild).toBe(btn);
    expect(btn.className).toContain("pv-wip-bell");
    expect(btn.getAttribute("data-main")).toBeNull();
    expect(btn.getAttribute("aria-label")).toBe("Notify or call me when it's done");
  });

  it("isn't there without a bell (a view that can't send)", () => {
    render(<WipBubble />);
    expect(screen.queryByTestId("done-bell-button")).toBeNull();
  });

  it("hides while a Stop's outcome shows, and is back once it's gone", () => {
    const stop: WipStop = { canStop: true, onStop: vi.fn(), feedback: null };
    const b = bell();
    const { rerender } = render(<WipBubble bell={b} stop={stop} />);
    expect(screen.getByTestId("done-bell-button")).toBeTruthy();
    for (const feedback of ["stopping", "stopped", "cancelled"] as const) {
      rerender(<WipBubble bell={b} stop={{ ...stop, feedback }} />);
      expect(screen.queryByTestId("done-bell-button")).toBeNull();
    }
    rerender(<WipBubble bell={b} stop={stop} />);
    expect(screen.getByTestId("done-bell-button")).toBeTruthy();
  });

  it("disabled: no menu opens", async () => {
    renderWip({ disabled: true });
    await settleReach();
    const btn = screen.getByTestId("done-bell-button") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    openMenu(btn);
    expect(screen.queryByTestId("done-bell-menu")).toBeNull();
  });

  it("a long line shortens beside the bell — never wraps, never pushes it out", () => {
    // Layout itself is checked in a real browser; here, the structure that
    // makes it hold: the line is the one part that can shrink, cut off with an
    // ellipsis on one line, and the bell is outside it at the row's end.
    const long = "Reading every route in the backend to find where the upload limit is enforced before changing it";
    render(<WipBubble bell={bell()} narration={{ short: "Finding the upload limit", long }} />);
    const wip = screen.getByTestId("pv-wip");
    expect(wip.style.minWidth).toBe("0px");
    expect(wip.style.flex).toBe("");
    const line = screen.getByTestId("wip-narration");
    expect(line.className).toContain("whitespace-nowrap");
    expect(line.className).toContain("text-ellipsis");
    expect(line.className).toContain("overflow-hidden");
    const slot = line.parentElement!;
    expect(slot.className).toContain("min-w-0");
    // Only as wide as its words — it shrinks, never grows to push the bell away.
    expect(slot.className).toContain("flex-initial");
    expect(slot.className).not.toContain("flex-1");
    const btn = screen.getByTestId("done-bell-button");
    expect(slot.contains(btn)).toBe(false);
    expect(slot.nextElementSibling).toBe(btn);
  });

  it("with no line yet, the bell follows 'Working' — the row doesn't stretch", () => {
    renderWip();
    const wip = screen.getByTestId("pv-wip");
    expect(wip.textContent).toContain("Working");
    expect(wip.getAttribute("style")).toBeNull();
    const word = [...wip.children].find((c) => c.textContent === "Working")!;
    expect(word.nextElementSibling).toBe(screen.getByTestId("done-bell-button"));
  });

  it("picks the long version by the room the row has, less the orb and the bell", () => {
    // The line hugs its words, so "does the long one fit" is judged against
    // the row's container, not the line's own (word-sized) box.
    const sizes = new Map<string, number>([["row", 300], ["wip", 260], ["slot", 180], ["measure", 220]]);
    const role = (el: Element) =>
      el.getAttribute("data-testid") === "pv-wip" ? "wip"
        : el.querySelector?.(":scope > [data-testid='pv-wip']") ? "row"
        : el.querySelector?.(":scope > [data-testid='wip-narration']") ? "slot"
        : el.getAttribute("aria-hidden") === "true" && el.parentElement?.querySelector("[data-testid='wip-narration']") ? "measure"
        : "";
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return sizes.get(role(this)) ?? 0; });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return sizes.get(role(this)) ?? 0; });
    const narration = { short: "Finding the limit", long: "Finding where the upload limit is set" };
    // Room for the line = 300 − (260 − 180) = 220: the long one (220) fits.
    const first = render(<WipBubble bell={bell()} narration={narration} />);
    expect(screen.getByTestId("wip-narration").textContent).toBe(narration.long);
    first.unmount();
    // Narrower row: 250 − 80 = 170 < 220 → the short one.
    sizes.set("row", 250);
    render(<WipBubble bell={bell()} narration={narration} />);
    expect(screen.getByTestId("wip-narration").textContent).toBe(narration.short);
    vi.restoreAllMocks();
  });

  it("offers Notify me and Call me with the same hint, nothing highlighted", async () => {
    renderWip();
    await settleReach();
    openMenu(screen.getByTestId("done-bell-button"));
    const notify = await screen.findByTestId("done-bell-notify");
    const call = screen.getByTestId("done-bell-call");
    expect(notify.textContent).toContain("Notify me");
    expect(call.textContent).toContain("Call me");
    expect(notify.textContent).toContain("When it's done or needs you");
    expect(call.textContent).toContain("When it's done or needs you");
    expect(notify.hasAttribute("data-highlighted")).toBe(false);
    expect(call.hasAttribute("data-highlighted")).toBe(false);
  });

  it("leaves out Call me without a phone number on file", async () => {
    getMyPhoneMock.mockResolvedValue(null);
    renderWip();
    await settleReach();
    openMenu(screen.getByTestId("done-bell-button"));
    await screen.findByTestId("done-bell-notify");
    expect(screen.queryByTestId("done-bell-call")).toBeNull();
  });

  it("leaves out Call me when the phone number couldn't be read", async () => {
    getMyPhoneMock.mockRejectedValue(new Error("down"));
    renderWip();
    await settleReach();
    openMenu(screen.getByTestId("done-bell-button"));
    await screen.findByTestId("done-bell-notify");
    expect(screen.queryByTestId("done-bell-call")).toBeNull();
  });

  it("forgets the phone number on logout", async () => {
    renderWip();
    await settleReach();
    act(() => {
      window.dispatchEvent(new Event("skynet:logout"));
    });
    getMyPhoneMock.mockReturnValue(new Promise(() => {}));
    openMenu(screen.getByTestId("done-bell-button"));
    await screen.findByTestId("done-bell-notify");
    expect(screen.queryByTestId("done-bell-call")).toBeNull();
  });

  it("Notify me picks notify-me and the menu closes", async () => {
    const onChoose = vi.fn();
    renderWip({ onChoose });
    await settleReach();
    openMenu(screen.getByTestId("done-bell-button"));
    fireEvent.click(await screen.findByTestId("done-bell-notify"));
    expect(onChoose).toHaveBeenCalledTimes(1);
    expect(onChoose).toHaveBeenCalledWith("notify-me");
    await waitFor(() => expect(screen.queryByTestId("done-bell-menu")).toBeNull());
  });

  it("Call me picks call-me", async () => {
    const onChoose = vi.fn();
    renderWip({ onChoose });
    await settleReach();
    openMenu(screen.getByTestId("done-bell-button"));
    fireEvent.click(await screen.findByTestId("done-bell-call"));
    expect(onChoose).toHaveBeenCalledWith("call-me");
    expect(setBrowserEnabledMock).not.toHaveBeenCalled();
  });

  describe("where focus goes when the menu closes", () => {
    it("after a tap and a pick, focus isn't left on the bell (no surprise keyboard at the turn's end)", async () => {
      renderWip();
      await settleReach();
      const btn = screen.getByTestId("done-bell-button");
      openMenu(btn);
      fireEvent.click(await screen.findByTestId("done-bell-notify"));
      await waitFor(() => expect(screen.queryByTestId("done-bell-menu")).toBeNull());
      expect(document.activeElement).not.toBe(btn);
    });

    it("after a tap and closing without a pick, focus isn't left on the bell either", async () => {
      renderWip();
      await settleReach();
      const btn = screen.getByTestId("done-bell-button");
      openMenu(btn);
      await screen.findByTestId("done-bell-notify");
      fireEvent.keyDown(screen.getByTestId("done-bell-menu"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("done-bell-menu")).toBeNull());
      expect(document.activeElement).not.toBe(btn);
    });

    it("opened from the keyboard and closed with Escape, focus comes back to the bell", async () => {
      renderWip();
      await settleReach();
      const btn = screen.getByTestId("done-bell-button");
      act(() => btn.focus());
      fireEvent.keyDown(btn, { key: "Enter" });
      await screen.findByTestId("done-bell-notify");
      fireEvent.keyDown(screen.getByTestId("done-bell-menu"), { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("done-bell-menu")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(btn));
    });
  });

  describe("the Allow prompt on Notify me", () => {
    async function pickNotify(onChoose = vi.fn<(c: DoneBellChoice) => void>()) {
      renderWip({ onChoose });
      await settleReach();
      openMenu(screen.getByTestId("done-bell-button"));
      fireEvent.click(await screen.findByTestId("done-bell-notify"));
      expect(onChoose).toHaveBeenCalledTimes(1);
      expect(onChoose).toHaveBeenCalledWith("notify-me");
    }

    it("asks when there's no Telegram and this browser hasn't been asked", async () => {
      getTelegramStatusMock.mockResolvedValue({ linked: false });
      await pickNotify();
      expect(setBrowserEnabledMock).toHaveBeenCalledWith(true);
    });

    it("doesn't ask when Telegram already reaches them", async () => {
      await pickNotify();
      expect(setBrowserEnabledMock).not.toHaveBeenCalled();
    });

    it("doesn't ask again once the browser has been answered", async () => {
      getTelegramStatusMock.mockResolvedValue({ linked: false });
      permission = "granted"; // answered before, then switched off in Preferences
      await pickNotify();
      expect(setBrowserEnabledMock).not.toHaveBeenCalled();
    });

    it("doesn't ask when notifications are blocked — and still sends", async () => {
      getTelegramStatusMock.mockResolvedValue({ linked: false });
      browserState = "blocked";
      permission = "denied";
      await pickNotify();
      expect(setBrowserEnabledMock).not.toHaveBeenCalled();
    });

    it("doesn't ask on a phone, where they aren't offered", async () => {
      getTelegramStatusMock.mockResolvedValue({ linked: false });
      browserState = "unsupported";
      await pickNotify();
      expect(setBrowserEnabledMock).not.toHaveBeenCalled();
    });

    it("asks only once per browser, even if the prompt was closed unanswered", async () => {
      getTelegramStatusMock.mockResolvedValue({ linked: false });
      const onChoose = vi.fn<(c: DoneBellChoice) => void>();
      await pickNotify(onChoose);
      expect(setBrowserEnabledMock).toHaveBeenCalledTimes(1);
      // Closed with X: the browser's permission is still unset.
      openMenu(screen.getByTestId("done-bell-button"));
      fireEvent.click(await screen.findByTestId("done-bell-notify"));
      expect(onChoose).toHaveBeenCalledTimes(2);
      expect(setBrowserEnabledMock).toHaveBeenCalledTimes(1);
    });

    it("doesn't ask on a guess when Telegram's status couldn't be read", async () => {
      getTelegramStatusMock.mockRejectedValue(new Error("down"));
      await pickNotify();
      expect(setBrowserEnabledMock).not.toHaveBeenCalled();
    });
  });
});
