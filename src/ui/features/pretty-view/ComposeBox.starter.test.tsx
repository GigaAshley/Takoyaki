// ComposeBox `starter` — the compose box of a conversation that hasn't
// started yet (the new-conversation pane). Send starts the conversation with
// what's typed — it waits for words, unless nothing can be typed (a shell) —
// the main button is Send throughout, nothing is saved as a draft, and
// nothing goes down the usual send path. While starting the box is cleared and
// locked; if starting ends without the pane going, the words come back.

import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, fireEvent } from "@testing-library/react";

vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "", queueSlots: [] }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));

import { ComposeBox, type ComposeBoxProps } from "./ComposeBox";
import { getComposeDraft, putComposeDraft } from "@/api/compose-drafts-api";

function props(starter: Partial<NonNullable<ComposeBoxProps["starter"]>> = {}, extra: Partial<ComposeBoxProps> = {}) {
  const onStart = vi.fn();
  const onSend = vi.fn(() => true);
  const p: ComposeBoxProps = {
    onSend,
    hostId: 3,
    tmuxSession: null,
    showPaperclip: false,
    starter: { placeholder: "What should Alicia do first?", canStart: true, busy: false, onStart, ...starter },
    ...extra,
  };
  return { p, onStart, onSend };
}

const textarea = (c: HTMLElement) => c.querySelector("textarea") as HTMLTextAreaElement;
const startButton = (c: HTMLElement) =>
  c.querySelector('button[data-main="true"]') as HTMLButtonElement;

describe("ComposeBox starter", () => {
  beforeEach(() => {
    vi.mocked(getComposeDraft).mockClear();
    vi.mocked(putComposeDraft).mockClear();
    localStorage.clear();
  });

  it("shows the starter's placeholder and a Send-shaped main button, waiting for words", () => {
    const { p } = props();
    const { container } = render(<ComposeBox {...p} />);
    expect(textarea(container).placeholder).toBe("What should Alicia do first?");
    const btn = startButton(container);
    expect(btn).toHaveAttribute("data-action", "send");
    expect(btn).toHaveAttribute("aria-label", "Start the conversation");
    expect(btn.disabled).toBe(true);
    fireEvent.change(textarea(container), { target: { value: "hi" } });
    expect(startButton(container).disabled).toBe(false);
    // No thumbs-up, no voice mode (none was fed).
    expect(container.querySelector('button[aria-label="Send \'thumbs up\'"]')).toBeNull();
    expect(container.querySelector('[data-testid="voice-mode-button"]')).toBeNull();
  });

  it("nothing typed: neither Send nor Enter starts it", () => {
    const { p, onStart, onSend } = props({}, { isTouchDevice: false });
    const { container } = render(<ComposeBox {...p} />);
    fireEvent.click(startButton(container));
    fireEvent.change(textarea(container), { target: { value: "   " } });
    fireEvent.keyDown(textarea(container), { key: "Enter" });
    expect(onStart).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("starting clears the box; ending without the pane going (a failure) brings the words back", () => {
    const idle = props();
    const { container, rerender } = render(<ComposeBox {...idle.p} />);
    fireEvent.change(textarea(container), { target: { value: "Sketch three ideas" } });
    fireEvent.click(startButton(container));
    expect(idle.onStart).toHaveBeenCalledWith("Sketch three ideas");
    rerender(<ComposeBox {...props({ busy: true }).p} />);
    expect(textarea(container).value).toBe("");
    expect(textarea(container).disabled).toBe(true);
    rerender(<ComposeBox {...idle.p} />);
    expect(textarea(container).value).toBe("Sketch three ideas");
    expect(textarea(container).disabled).toBe(false);
  });

  it("the machine changing before it starts keeps the words", () => {
    const { p } = props();
    const { container, rerender } = render(<ComposeBox {...p} hostId={0} />);
    fireEvent.change(textarea(container), { target: { value: "Tidy the logs" } });
    rerender(<ComposeBox {...p} hostId={7} />);
    expect(textarea(container).value).toBe("Tidy the logs");
  });

  it("Send carries the typed words and leaves them in the box", () => {
    const { p, onStart } = props();
    const { container } = render(<ComposeBox {...p} />);
    fireEvent.change(textarea(container), { target: { value: "  Sketch three ideas\r\nfor a card game  " } });
    fireEvent.click(startButton(container));
    expect(onStart).toHaveBeenCalledWith("Sketch three ideas\nfor a card game");
    expect(textarea(container).value).toContain("Sketch three ideas");
  });

  it("Enter starts too (desktop)", () => {
    const { p, onStart } = props({}, { isTouchDevice: false });
    const { container } = render(<ComposeBox {...p} />);
    fireEvent.change(textarea(container), { target: { value: "hello" } });
    fireEvent.keyDown(textarea(container), { key: "Enter" });
    expect(onStart).toHaveBeenCalledWith("hello");
  });

  it("waits for canStart, and does nothing while busy (spinner, disabled)", () => {
    const blocked = props({ canStart: false });
    const r1 = render(<ComposeBox {...blocked.p} />);
    expect(startButton(r1.container).disabled).toBe(true);
    fireEvent.keyDown(textarea(r1.container), { key: "Enter" });
    expect(blocked.onStart).not.toHaveBeenCalled();
    r1.unmount();

    const busy = props({ busy: true });
    const r2 = render(<ComposeBox {...busy.p} />);
    const btn = startButton(r2.container);
    expect(btn.disabled).toBe(true);
    expect(btn).toHaveAttribute("aria-label", "Starting the conversation");
    expect(btn.querySelector("svg.animate-spin")).not.toBeNull();
    fireEvent.keyDown(textarea(r2.container), { key: "Enter" });
    expect(busy.onStart).not.toHaveBeenCalled();
  });

  it("while busy the box and the mic are locked; unlocked again after", () => {
    // Stub navigator.mediaDevices so the mic renders (jsdom has none).
    const originalNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: { getUserMedia: vi.fn(() => new Promise(() => {})) } },
      writable: true,
      configurable: true,
    });
    try {
      const idle = props();
      const { container, rerender } = render(<ComposeBox {...idle.p} />);
      fireEvent.change(textarea(container), { target: { value: "Sketch three ideas" } });
      const mic = () => container.querySelector('button[aria-label="Record voice"]') as HTMLButtonElement;
      expect(mic().disabled).toBe(false);

      const busy = props({ busy: true });
      rerender(<ComposeBox {...busy.p} />);
      expect(textarea(container).disabled).toBe(true);
      expect(mic().disabled).toBe(true);

      // Starting failed: everything is usable again, words intact.
      rerender(<ComposeBox {...idle.p} />);
      expect(textarea(container).disabled).toBe(false);
      expect(textarea(container).value).toBe("Sketch three ideas");
      expect(mic().disabled).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: originalNavigator, writable: true, configurable: true });
    }
  });

  it("refuses a blocked command typed in the box, as a conversation does", () => {
    const { p, onStart } = props();
    const { container } = render(<ComposeBox {...p} />);
    fireEvent.change(textarea(container), { target: { value: "/login" } });
    fireEvent.click(startButton(container));
    expect(onStart).not.toHaveBeenCalled();
    expect(container.querySelector(".pv-compose-error")).not.toBeNull();
  });

  it("keeps no draft — nothing is loaded, saved or mirrored", async () => {
    vi.useFakeTimers();
    try {
      const { p } = props();
      const { container, unmount } = render(<ComposeBox {...p} />);
      fireEvent.change(textarea(container), { target: { value: "draft words" } });
      await vi.advanceTimersByTimeAsync(5000);
      unmount();
      expect(getComposeDraft).not.toHaveBeenCalled();
      expect(putComposeDraft).not.toHaveBeenCalled();
      expect(Object.keys(localStorage).filter((k) => k.startsWith("skynet:compose-draft:"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("allowText false: nothing to type, no mic, no skills — Send still starts", () => {
    const { p, onStart } = props({ allowText: false, placeholder: "Press send to open the shell" });
    const { container } = render(<ComposeBox {...p} />);
    expect(textarea(container).disabled).toBe(true);
    expect(container.querySelector('button[aria-label="Record voice"]')).toBeNull();
    expect(container.querySelector('[data-testid="skill-actions-button"]')).toBeNull();
    fireEvent.click(startButton(container));
    expect(onStart).toHaveBeenCalledWith("");
  });
});
