// The save step's notices against the real toast library (save-file.test.ts
// stubs it out): the "Ready — tap to save" prompt must survive, carry its ✕,
// and save the right file — sonner merges updates to a toast id and
// dismisses ids a couple of frames late, which a stub can't show.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act, within } from "@testing-library/react";
import { Toaster } from "sonner";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("./stamped-fetch", () => ({ stampedFetch: fetchMock }));
vi.mock("./frontend-logger", () => ({ systemLogger: { info: vi.fn(), warn: vi.fn() } }));

import { saveFile } from "./save-file";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const originalUa = navigator.userAgent;

function setProp(name: string, value: unknown): void {
  Object.defineProperty(navigator, name, { value, configurable: true, writable: true });
}

function namedError(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

/** Let promises, animation frames and sonner's 200 ms removal settle. */
async function settle(ms = 400): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

/** Toasts on screen — not ones already dismissed and animating out. */
function liveToasts(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("[data-sonner-toast]")].filter(
    (t) => t.getAttribute("data-removed") !== "true",
  );
}

function liveToast(text: RegExp): HTMLElement | null {
  return liveToasts().find((t) => text.test(t.textContent ?? "")) ?? null;
}

function toastWith(text: RegExp): HTMLElement {
  const t = liveToast(text);
  if (!t) throw new Error(`no live toast matching ${text}`);
  return t;
}

let share: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  setProp("userAgent", IPHONE_UA);
  setProp("standalone", true);
  share = vi.fn(() => Promise.resolve());
  setProp("share", share);
  setProp("canShare", () => true);
  setProp("userActivation", { isActive: false });
  render(<Toaster />);
});

afterEach(() => {
  setProp("userAgent", originalUa);
  for (const name of ["standalone", "share", "canShare", "userActivation"]) {
    delete (navigator as unknown as Record<string, unknown>)[name];
  }
});

describe("save notices with the real toast library", () => {
  it("after a slow load, Preparing… turns into a Ready prompt with a ✕ and no spinner", async () => {
    fetchMock.mockResolvedValue(new Response("png", { headers: { "content-type": "image/png" } }));
    act(() => saveFile({ filename: "photo.png", source: { url: "/photo.png" } }));
    await settle();

    expect(liveToast(/Preparing photo\.png/)).toBeNull();
    expect(liveToasts()).toHaveLength(1);
    const prompt = toastWith(/Ready — tap to save photo\.png/);
    expect(prompt.getAttribute("data-type")).not.toBe("loading");
    expect(prompt.querySelector("[data-close-button]")).not.toBeNull();

    fireEvent.click(within(prompt).getByRole("button", { name: "Save" }));
    await settle();
    expect(share).toHaveBeenCalledTimes(1);
    expect((share.mock.calls[0][0].files[0] as File).name).toBe("photo.png");
  });

  it("the prompt stays up when the share sheet refuses the expired tap", async () => {
    delete (navigator as unknown as Record<string, unknown>).userActivation;
    share.mockImplementationOnce(() => Promise.reject(namedError("NotAllowedError")));
    act(() => saveFile({ filename: "scan.pdf", source: { blob: new Blob(["%PDF"]) } }));
    await settle(600);
    expect(liveToast(/Ready — tap to save scan\.pdf/)).not.toBeNull();
  });

  it("a newer download's notice doesn't inherit the older prompt's Save button", async () => {
    act(() => saveFile({ filename: "a.png", source: { blob: new Blob(["a"]) } }));
    await settle();
    expect(liveToast(/Ready — tap to save a\.png/)).not.toBeNull();

    fetchMock.mockImplementation(() => new Promise(() => {})); // b.png still loading
    act(() => saveFile({ filename: "b.png", source: { url: "/b.png" } }));
    await settle();
    expect(liveToast(/Ready — tap to save a\.png/)).toBeNull();
    expect(liveToasts()).toHaveLength(1);
    const preparing = toastWith(/Preparing b\.png/);
    expect(within(preparing).queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("an error after tapping Save is shown, not swept away with the prompt", async () => {
    share.mockImplementationOnce(() => Promise.reject(namedError("TypeError")));
    act(() => saveFile({ filename: "c.png", source: { blob: new Blob(["c"]) } }));
    await settle();
    fireEvent.click(within(toastWith(/Ready — tap to save c\.png/)).getByRole("button", { name: "Save" }));
    await settle(600);
    expect(liveToast(/Couldn't open the share sheet for c\.png/)).not.toBeNull();
  });
});
