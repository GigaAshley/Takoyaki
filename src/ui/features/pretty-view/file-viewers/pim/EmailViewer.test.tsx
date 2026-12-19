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

type Shown = { type: string; html: string; policy: string };

/** Spy on the frame's window and say "ready" from it. jsdom may swap the
 *  frame's window while its page loads, so this is retried until it lands. */
async function ready(): Promise<ReturnType<typeof vi.fn>> {
  let post!: ReturnType<typeof vi.fn>;
  await waitFor(() => {
    const win = frame().contentWindow!;
    post = vi.spyOn(win, "postMessage").mockImplementation(() => {}) as unknown as ReturnType<typeof vi.fn>;
    window.dispatchEvent(new MessageEvent("message", { source: win, data: { type: "mail-frame:ready" } }));
    expect(post).toHaveBeenCalledTimes(1);
  });
  return post;
}

/** The frame says it's ready; returns what the viewer posted back. */
async function handshake(): Promise<Shown> {
  return (await ready()).mock.calls[0][0] as Shown;
}

describe("EmailViewer", () => {
  it("shows the body in its own sandboxed page, with remote pictures blocked", async () => {
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" content="" onChange={vi.fn()} />);
    await screen.findByTestId("email-body");
    expect(frame().getAttribute("src")).toMatch(/\/mail-frame\/frame\.html$/);
    expect(frame().hasAttribute("srcdoc")).toBe(false);
    expect(frame().getAttribute("sandbox")).not.toContain("allow-same-origin");
    const msg = await handshake();
    expect(msg.type).toBe("mail-frame:show");
    expect(msg.html).toContain("Hello");
    expect(msg.policy).toContain("img-src data:;");
  });

  it("sends the email once, however many times the frame says it's ready", async () => {
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" content="" onChange={vi.fn()} />);
    await screen.findByTestId("email-body");
    const post = await ready();
    window.dispatchEvent(new MessageEvent("message", { source: frame().contentWindow, data: { type: "mail-frame:ready" } }));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("asks before opening a link to another site clicked in the email", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" content="" onChange={vi.fn()} />);
    await screen.findByTestId("email-body");
    window.dispatchEvent(
      new MessageEvent("message", { source: frame().contentWindow, data: { type: "mail-frame:open", href: "https://example.com/?d=x" } }),
    );
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect((dialogs.calls[0].opts as KitConfirmOptions).title).toBe("Open example.com?");
    // Only the frame may ask.
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "mail-frame:open", href: "https://example.com/" } }));
    expect(dialogs.calls).toHaveLength(1);
  });

  it("ignores messages that aren't from its own frame", async () => {
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" content="" onChange={vi.fn()} />);
    await screen.findByTestId("email-body");
    const post = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "mail-frame:ready" } }));
    expect(post).not.toHaveBeenCalled();
  });

  it("asks, naming the picture sites, before loading remote pictures", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" content="" onChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Load remote images" }));
    await waitFor(() => expect(screen.queryByTestId("email-remote-blocked")).toBeNull());
    const opts = dialogs.calls[0].opts as KitConfirmOptions;
    expect(opts.title).toBe("Load remote images?");
    const holder = document.createElement("div");
    render(<>{opts.body}</>, { container: holder });
    expect(holder.textContent).toContain("tracker.example");
    expect(holder.textContent).toContain("cdn.example");
    expect(holder.textContent).not.toContain("example.com");
    expect((await handshake()).policy).toContain("img-src data: https: http:");
  });

  it("keeps remote pictures blocked when the reader cancels", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    render(<EmailViewer filename="news.eml" src="/file/box/news.eml" content="" onChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Load remote images" }));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(screen.getByTestId("email-remote-blocked")).toBeTruthy();
    expect((await handshake()).policy).toContain("img-src data:;");
  });
});
