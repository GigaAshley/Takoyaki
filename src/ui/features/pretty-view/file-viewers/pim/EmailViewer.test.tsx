/**
 * The email body is shown in its own page (so the app page's backstop
 * against outside pictures doesn't apply there), and remote pictures load
 * only after the reader confirms the sites they come from.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests, type KitConfirmOptions } from "@/components/kit";
import EmailViewer from "./EmailViewer";

const EML = [
  "From: Ada <ada@example.com>",
  "To: linus@example.com",
  "Subject: Newsletter",
  "MIME-Version: 1.0",
  "Content-Type: text/html; charset=utf-8",
  "",
  '<p>Hello</p><img src="https://tracker.example/p.gif"><img src="https://cdn.example/a.png"><a href="https://example.com">site</a>',
  "",
].join("\r\n");

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new TextEncoder().encode(EML)));
});

afterEach(() => {
  __resetKitDialogsForTests();
  vi.restoreAllMocks();
});

function frame(): HTMLIFrameElement {
  return screen.getByTestId("email-body") as HTMLIFrameElement;
}

/** The frame says it's ready; returns what the viewer posted back. */
function handshake(): { type: string; html: string } {
  const win = frame().contentWindow!;
  const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
  window.dispatchEvent(new MessageEvent("message", { source: win, data: { type: "mail-frame:ready" } }));
  expect(post).toHaveBeenCalledTimes(1);
  return post.mock.calls[0][0] as { type: string; html: string };
}

describe("EmailViewer", () => {
  it("shows the body in its own sandboxed page, with remote pictures blocked", async () => {
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" />);
    await screen.findByTestId("email-body");
    expect(frame().getAttribute("src")).toMatch(/\/mail-frame\/frame\.html$/);
    expect(frame().hasAttribute("srcdoc")).toBe(false);
    expect(frame().getAttribute("sandbox")).not.toContain("allow-same-origin");
    const msg = handshake();
    expect(msg.type).toBe("mail-frame:show");
    expect(msg.html).toContain("img-src data:;");
  });

  it("ignores messages that aren't from its own frame", async () => {
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" />);
    await screen.findByTestId("email-body");
    const post = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "mail-frame:ready" } }));
    expect(post).not.toHaveBeenCalled();
  });

  it("asks, naming the picture sites, before loading remote pictures", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" />);
    fireEvent.click(await screen.findByRole("button", { name: "Load remote images" }));
    await waitFor(() => expect(screen.queryByTestId("email-remote-blocked")).toBeNull());
    const opts = dialogs.calls[0].opts as KitConfirmOptions;
    expect(opts.title).toBe("Load remote images?");
    const holder = document.createElement("div");
    render(<>{opts.body}</>, { container: holder });
    expect(holder.textContent).toContain("tracker.example");
    expect(holder.textContent).toContain("cdn.example");
    expect(holder.textContent).not.toContain("example.com");
    expect(handshake().html).toContain("img-src data: https: http:");
  });

  it("keeps remote pictures blocked when the reader cancels", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" />);
    fireEvent.click(await screen.findByRole("button", { name: "Load remote images" }));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(screen.getByTestId("email-remote-blocked")).toBeTruthy();
    expect(handshake().html).toContain("img-src data:;");
  });
});
