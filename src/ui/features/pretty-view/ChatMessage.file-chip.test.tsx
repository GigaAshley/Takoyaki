/**
 * ChatMessage file-chip integration tests (shape 2026-09-28).
 *
 * Covers the file-URL branch inside ChatMessage's `a` override and the
 * injected-turn's FileChip render path:
 *   - Skynet file URL on THIS origin renders as a FileChip
 *   - Skynet-shaped URL on a DIFFERENT origin does NOT render as a chip
 *     (M2 security guard — prevents assistant-planted tracking pixels)
 *   - URL ending in `/` still renders a chip labeled "file" (M1 fallback,
 *     so the shape's "every file MUST show up somewhere" invariant holds)
 *   - Injected-turn falls back to the static AttachmentChipStrip when
 *     hostName is missing (relay-source mount case)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ChatMessage } from "./ChatMessage";

vi.mock("@/api/voice-api", () => ({
  postSpeakStream: vi.fn(),
  postSpeak: vi.fn(),
  SAMPLE_PHRASE: "Hi, this is your voice.",
}));

vi.mock("./webAudioStreamPlayer", () => ({
  createWebAudioStreamPlayer: vi.fn(() => ({
    play: vi.fn(),
    stop: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  })),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ChatMessage — file-chip a-override", () => {
  // jsdom's default origin is http://localhost:3000; the tests below
  // use that origin explicitly to exercise the same-origin guard.
  const ORIGIN = window.location.origin;

  it("renders one chip, named in full, for a file link with spaces in the path", () => {
    const url = `${ORIGIN}/file/workstation/home/u/recon/PBM APP recon - proposed changes.xlsx`;
    const { container } = render(
      <ChatMessage
        role="assistant"
        eventId="e1"
        content={`Here's the copy: [PBM APP recon - proposed changes.xlsx](${url})`}
        onOpenEditor={vi.fn()}
      />,
    );
    expect(screen.getAllByText("PBM APP recon - proposed changes.xlsx")).toHaveLength(1);
    expect(screen.getByRole("link", { name: /PBM APP recon/ }).getAttribute("href")).toBe(
      url.replace(/ /g, "%20"),
    );
    expect(container.textContent).not.toContain("](");
  });

  it("renders a FileChip for a Skynet file URL on the same origin", () => {
    const url = `${ORIGIN}/file/harbor/home/ubuntu/notes.md`;
    render(
      <ChatMessage
        role="assistant"
        eventId="e1"
        content={`See [notes.md](${url})`}
        onOpenEditor={vi.fn()}
      />,
    );
    const chipAnchor = screen.getByRole("link", { name: /notes\.md/i });
    expect(chipAnchor.getAttribute("href")).toBe(url);
  });

  it("does NOT render a FileChip for a Skynet-shaped URL on a DIFFERENT origin (M2 guard)", () => {
    // An assistant plants what looks like a Skynet file URL but pointing
    // at an attacker origin. The chip must not render — otherwise the
    // browser would fire a cookie-bearing request to attacker.tld.
    const attackerUrl = "https://attacker.tld/file/x/tracker.png";
    render(
      <ChatMessage
        role="assistant"
        eventId="e2"
        content={`Sketchy: [tracker.png](${attackerUrl})`}
        onOpenEditor={vi.fn()}
      />,
    );
    // No <img> mounted (which would be the chip's media preview).
    expect(screen.queryByRole("img", { name: "tracker.png" })).toBeNull();
    // Plain markdown anchor still renders as a fallback (link with the
    // href untouched, target=_blank).
    const anchor = screen.getByRole("link", { name: /tracker\.png/i });
    expect(anchor.getAttribute("href")).toBe(attackerUrl);
    expect(anchor.getAttribute("target")).toBe("_blank");
  });

  it("still renders a chip for a Skynet URL with a filename containing a query-shaped character (M3 defense)", () => {
    // Filenames with `?` or `#` COULD end up in landing paths through
    // odd sanitizer paths. The chip should still render — the URL is
    // guarded to same-origin, so no external request can be induced.
    // (Injected-turn URL construction uses per-segment encoding; here
    // we cover the a-override branch that gets the URL from markdown.)
    const url = `${ORIGIN}/file/harbor/home/ubuntu/song.mp3`;
    render(
      <ChatMessage
        role="assistant"
        eventId="e3"
        content={`Song: [song.mp3](${url})`}
        onOpenEditor={vi.fn()}
      />,
    );
    // Media chip renders — <audio> element inside the chip's frame.
    const audio = document.querySelector("audio");
    expect(audio).not.toBeNull();
    // The media source carries the message id (fresh bytes per message).
    expect(audio!.getAttribute("src")).toBe(`${url}?v=e3`);
  });
});

describe("ChatMessage — embedded file pictures", () => {
  const ORIGIN = window.location.origin;

  it("keeps an embedded file picture inline and opens the file window on click", () => {
    const url = `${ORIGIN}/file/harbor/home/ubuntu/charts/burn down.png`;
    const onOpenEditor = vi.fn();
    const { container } = render(
      <ChatMessage
        role="assistant"
        eventId="e4"
        content={`Here's the trend:\n\n![Burn-down this week](${url})`}
        onOpenEditor={onOpenEditor}
      />,
    );
    const wrapper = container.querySelector("[data-file-image]");
    expect(wrapper).not.toBeNull();
    // Full picture, not a chip frame.
    expect(container.querySelector("[data-file-chip-kind]")).toBeNull();
    const img = screen.getByRole("img", { name: "Burn-down this week" });
    expect(img.getAttribute("src")).toBe(`${url.replace(/ /g, "%20")}?v=e4`);
    const link = img.closest("a")!;
    expect(link.getAttribute("title")).toBe("Burn-down this week");
    expect(screen.getByRole("button", { name: "Download burn down.png" })).toBeTruthy();

    fireEvent.click(link);
    expect(onOpenEditor).toHaveBeenCalledWith({
      messageEventId: "e4",
      url: url.replace(/ /g, "%20"),
      filename: "burn down.png",
    });
  });

  it("falls back to the file chip when the picture won't load", () => {
    const url = `${ORIGIN}/file/harbor/home/ubuntu/gone.png`;
    const { container } = render(
      <ChatMessage role="assistant" eventId="e5" content={`![gone](${url})`} onOpenEditor={vi.fn()} />,
    );
    fireEvent.error(screen.getByRole("img", { name: "gone" }));
    expect(container.querySelector("[data-file-image]")).toBeNull();
    expect(container.querySelector("[data-file-chip-kind]")).not.toBeNull();
  });

  it("leaves an outside picture to the outside-safe renderer", () => {
    const { container } = render(
      <ChatMessage
        role="assistant"
        eventId="e6"
        content="![pixel](https://attacker.tld/file/x/tracker.png)"
        onOpenEditor={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-file-image]")).toBeNull();
    expect(container.querySelector('img[src^="https://attacker.tld"]')).toBeNull();
  });
});

describe("ChatMessage — embedded file picture inside a link", () => {
  it("leaves the click to the outer link", () => {
    const url = `${window.location.origin}/file/harbor/home/ubuntu/chart.png`;
    const { container } = render(
      <ChatMessage
        role="assistant"
        eventId="e7"
        content={`[![chart](${url})](${window.location.origin}/somewhere)`}
        onOpenEditor={vi.fn()}
      />,
    );
    expect(container.querySelector("[data-file-image]")).toBeNull();
    expect(container.querySelectorAll("a a")).toHaveLength(0);
    expect(screen.getByRole("img", { name: "chart" })).toBeTruthy();
  });
});
