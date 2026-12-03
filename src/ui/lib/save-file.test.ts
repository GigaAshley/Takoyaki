// The shared download step: unchanged browser downloads everywhere except a
// home-screen iPhone/iPad app, where the file goes to the share sheet, with
// a "Ready — tap to save" prompt when iOS no longer counts the tap, and an
// "open the app in Safari" message when the file can't be shared.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MouseEvent } from "react";

const toastMock = vi.hoisted(() => {
  const fn = vi.fn() as ReturnType<typeof vi.fn> & {
    loading: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    dismiss: ReturnType<typeof vi.fn>;
  };
  fn.loading = vi.fn();
  fn.info = vi.fn();
  fn.error = vi.fn();
  fn.dismiss = vi.fn();
  return fn;
});
vi.mock("sonner", () => ({ toast: toastMock }));

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("./stamped-fetch", () => ({ stampedFetch: fetchMock }));

vi.mock("./frontend-logger", () => ({
  systemLogger: { info: vi.fn(), warn: vi.fn() },
}));

import {
  CANT_SAVE_MESSAGE,
  LOAD_STALL_MS,
  SHARE_MAX_BYTES,
  interceptDownloadLink,
  saveFile,
} from "./save-file";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const originalUa = navigator.userAgent;

function setProp(name: string, value: unknown): void {
  Object.defineProperty(navigator, name, { value, configurable: true, writable: true });
}

function asHomeScreenIphone(): void {
  setProp("userAgent", IPHONE_UA);
  setProp("standalone", true);
}

interface ShareStubs {
  share: ReturnType<typeof vi.fn>;
  canShare: ReturnType<typeof vi.fn>;
}

function stubShare(opts: { tapActive?: boolean; canShare?: boolean; share?: () => Promise<void> } = {}): ShareStubs {
  const share = vi.fn(opts.share ?? (() => Promise.resolve()));
  const canShare = vi.fn(() => opts.canShare ?? true);
  setProp("share", share);
  setProp("canShare", canShare);
  setProp("userActivation", { isActive: opts.tapActive ?? true });
  return { share, canShare };
}

function namedError(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** The action button of the latest "Ready — tap to save" prompt. */
function readyPrompt(): { message: string; tap: () => void; opts: Record<string, unknown> & { onDismiss: () => void } } {
  const call = toastMock.info.mock.calls.at(-1)!;
  const opts = call[1] as Record<string, unknown> & { action: { onClick: () => void }; onDismiss: () => void };
  return { message: call[0] as string, tap: () => opts.action.onClick(), opts };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  setProp("userAgent", originalUa);
  for (const name of ["standalone", "share", "canShare", "userActivation"]) {
    delete (navigator as unknown as Record<string, unknown>)[name];
  }
  vi.restoreAllMocks();
});

describe("saveFile — everywhere but a home-screen iOS app", () => {
  function captureAnchors() {
    const clicked: HTMLAnchorElement[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    return clicked;
  }

  it("downloads a URL with an <a download> click", () => {
    const clicked = captureAnchors();
    saveFile({ filename: "photo.png", source: { url: "/file/harbor/home/ubuntu/photo.png" } });
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe("photo.png");
    expect(clicked[0].getAttribute("href")).toBe("/file/harbor/home/ubuntu/photo.png");
    expect(clicked[0].target).toBe("");
    expect(clicked[0].isConnected).toBe(false);
  });

  it("keeps a new-tab download opening in a new tab", () => {
    const clicked = captureAnchors();
    saveFile({ filename: "a.pdf", source: { url: "/x/a.pdf" }, elsewhere: "new-tab" });
    expect(clicked[0].target).toBe("_blank");
    expect(clicked[0].download).toBe("a.pdf");
  });

  it("keeps a window-open download as window.open", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    saveFile({ filename: "a.txt", source: { url: "/workspace/download?x=1" }, elsewhere: "open" });
    expect(open).toHaveBeenCalledWith("/workspace/download?x=1", "_blank", "noopener,noreferrer");
  });

  it("downloads a made-on-the-spot file through an object URL", () => {
    const clicked = captureAnchors();
    const create = vi.fn(() => "blob:made");
    Object.defineProperty(URL, "createObjectURL", { value: create, configurable: true, writable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: vi.fn(), configurable: true, writable: true });
    saveFile({ filename: "table.csv", source: { blob: new Blob(["a,b"]) } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(clicked[0].getAttribute("href")).toBe("blob:made");
    expect(clicked[0].download).toBe("table.csv");
  });

  it("never touches the share sheet, even where it exists (plain Safari on iPhone)", () => {
    setProp("userAgent", IPHONE_UA); // not standalone
    const { share } = stubShare();
    captureAnchors();
    saveFile({ filename: "photo.png", source: { url: "/p.png" } });
    expect(share).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a plain download link alone", () => {
    const e = { preventDefault: vi.fn() } as unknown as MouseEvent<HTMLAnchorElement>;
    interceptDownloadLink(e, "/f.ics", "f.ics");
    expect(e.preventDefault).not.toHaveBeenCalled();
  });
});

describe("saveFile — home-screen iPhone/iPad app", () => {
  beforeEach(() => {
    asHomeScreenIphone();
  });

  it("loads a remote file, shows Preparing…, then opens the share sheet with it", async () => {
    const { share } = stubShare();
    fetchMock.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click");

    saveFile({ filename: "photo.png", source: { url: "/file/harbor/home/ubuntu/photo.png" } });
    expect(toastMock.loading).toHaveBeenCalledWith("Preparing photo.png…", { id: expect.any(String) });
    const preparingId = toastMock.loading.mock.calls[0][1].id as string;
    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalledWith(
      "/file/harbor/home/ubuntu/photo.png",
      expect.objectContaining({ credentials: "same-origin" }),
    );
    expect(share).toHaveBeenCalledTimes(1);
    const file = share.mock.calls[0][0].files[0] as File;
    expect(file.name).toBe("photo.png");
    expect(file.type).toBe("image/png");
    expect(file.size).toBe(3);
    expect(toastMock.dismiss).toHaveBeenCalledWith(preparingId);
    expect(click).not.toHaveBeenCalled();
  });

  it("intercepts a plain download link and shares instead", async () => {
    const { share } = stubShare();
    fetchMock.mockResolvedValue(new Response("BEGIN:VCALENDAR"));
    const e = { preventDefault: vi.fn() } as unknown as MouseEvent<HTMLAnchorElement>;
    interceptDownloadLink(e, "/f.ics", "f.ics");
    expect(e.preventDefault).toHaveBeenCalled();
    await flush();
    await flush();
    expect(share).toHaveBeenCalledTimes(1);
  });

  it("shares a made-on-the-spot file straight away, with no Preparing notice", async () => {
    const { share } = stubShare();
    saveFile({ filename: "table.csv", source: { blob: new Blob(["a,b"], { type: "text/csv" }) } });
    await flush();
    expect(toastMock.loading).not.toHaveBeenCalled();
    expect(share).toHaveBeenCalledTimes(1);
  });

  it("asks for a fresh tap when iOS no longer counts the original one", async () => {
    const { share } = stubShare({ tapActive: false });
    saveFile({ filename: "scan.pdf", source: { blob: new Blob(["%PDF"]) } });
    await flush();
    expect(share).not.toHaveBeenCalled();

    const prompt = readyPrompt();
    expect(prompt.message).toBe("Ready — tap to save scan.pdf");
    expect(prompt.opts).toMatchObject({ id: expect.any(String), duration: Infinity, closeButton: true });

    prompt.tap();
    await flush();
    expect(share).toHaveBeenCalledTimes(1);
    expect((share.mock.calls[0][0].files[0] as File).name).toBe("scan.pdf");
  });

  it("falls back to the prompt when the share sheet refuses an expired tap", async () => {
    let calls = 0;
    const { share } = stubShare({
      share: () => (++calls === 1 ? Promise.reject(namedError("NotAllowedError")) : Promise.resolve()),
    });
    delete (navigator as unknown as Record<string, unknown>).userActivation; // older iOS: can't tell up front
    saveFile({ filename: "a.png", source: { blob: new Blob(["x"]) } });
    await flush();
    await flush();
    expect(readyPrompt().message).toBe("Ready — tap to save a.png");
    readyPrompt().tap();
    await flush();
    expect(share).toHaveBeenCalledTimes(2);
  });

  it("shows nothing when the user cancels the share sheet", async () => {
    stubShare({ share: () => Promise.reject(namedError("AbortError")) });
    saveFile({ filename: "a.png", source: { blob: new Blob(["x"]) } });
    await flush();
    await flush();
    expect(toastMock.error).not.toHaveBeenCalled();
    expect(toastMock.info).not.toHaveBeenCalled();
  });

  it("files that arrive with no tap behind them (remote desktop) go through the prompt", async () => {
    const { share } = stubShare({ tapActive: false });
    saveFile({ filename: "report.docx", source: { blob: new Blob(["x"]) } });
    await flush();
    expect(share).not.toHaveBeenCalled();
    expect(readyPrompt().message).toBe("Ready — tap to save report.docx");
  });

  it("says to open the app in Safari when the server says the file is too big", async () => {
    const { share } = stubShare();
    fetchMock.mockResolvedValue(
      new Response("x", { headers: { "content-length": String(SHARE_MAX_BYTES + 1) } }),
    );
    saveFile({ filename: "movie.mov", source: { url: "/movie.mov" } });
    await flush();
    await flush();
    expect(toastMock.error).toHaveBeenCalledWith(CANT_SAVE_MESSAGE, expect.objectContaining({ id: expect.any(String) }));
    expect(share).not.toHaveBeenCalled();
  });

  it("stops loading and says so once a file without a declared size passes the limit", async () => {
    const { share } = stubShare();
    const chunk = new Uint8Array(64 * 1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 10) controller.close();
      },
    });
    fetchMock.mockResolvedValue(new Response(body));
    saveFile({ filename: "big.bin", source: { url: "/big.bin" } });
    for (let i = 0; i < 20; i++) await flush();
    expect(toastMock.error).toHaveBeenCalledWith(CANT_SAVE_MESSAGE, expect.anything());
    expect(sent).toBeLessThanOrEqual(5);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal!.aborted).toBe(true);
    expect(share).not.toHaveBeenCalled();
  });

  it("says to open the app in Safari when iOS won't share the file", async () => {
    const { share } = stubShare({ canShare: false });
    saveFile({ filename: "weird.xyz", source: { blob: new Blob(["x"]) } });
    await flush();
    expect(toastMock.error).toHaveBeenCalledWith(CANT_SAVE_MESSAGE, expect.anything());
    expect(share).not.toHaveBeenCalled();
  });

  it("says to open the app in Safari on an iOS too old to share files", async () => {
    saveFile({ filename: "a.png", source: { blob: new Blob(["x"]) } });
    await flush();
    expect(toastMock.error).toHaveBeenCalledWith(CANT_SAVE_MESSAGE, expect.anything());
  });

  it("says the file couldn't load when the server fails", async () => {
    stubShare();
    fetchMock.mockResolvedValue(new Response("nope", { status: 404 }));
    saveFile({ filename: "gone.png", source: { url: "/gone.png" } });
    await flush();
    await flush();
    expect(toastMock.error).toHaveBeenCalledWith("Couldn't load gone.png.", expect.objectContaining({ id: expect.any(String) }));
  });

  it("a newer download replaces an older one still loading", async () => {
    const { share } = stubShare({ tapActive: false });
    let releaseFirst!: (r: Response) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((r) => (releaseFirst = r)))
      .mockResolvedValueOnce(new Response("second"));

    saveFile({ filename: "first.png", source: { url: "/first.png" } });
    saveFile({ filename: "second.png", source: { url: "/second.png" } });
    await flush();
    await flush();
    expect(readyPrompt().message).toBe("Ready — tap to save second.png");

    releaseFirst(new Response("first"));
    await flush();
    await flush();
    // The older load was cancelled, and finishing late doesn't take the
    // notice back.
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal!.aborted).toBe(true);
    expect(toastMock.info).toHaveBeenCalledTimes(1);
    expect(readyPrompt().message).toBe("Ready — tap to save second.png");
    expect(share).not.toHaveBeenCalled();
  });

  it("gives up with Couldn't load when the load stalls", async () => {
    vi.useFakeTimers();
    try {
      stubShare();
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal!.addEventListener("abort", () => reject(namedError("AbortError")));
          }),
      );
      saveFile({ filename: "slow.png", source: { url: "/slow.png" } });
      await vi.advanceTimersByTimeAsync(LOAD_STALL_MS + 10);
      expect(toastMock.error).toHaveBeenCalledWith("Couldn't load slow.png.", expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets go of the waiting file once its prompt is closed", async () => {
    const { share } = stubShare({ tapActive: false });
    saveFile({ filename: "a.png", source: { blob: new Blob(["x"]) } });
    await flush();
    const prompt = readyPrompt();
    prompt.opts.onDismiss();
    prompt.tap();
    await flush();
    expect(share).not.toHaveBeenCalled();
  });

  it("gives a photo a real type when the server only says it's binary", async () => {
    const { share } = stubShare();
    fetchMock.mockResolvedValue(new Response("x", { headers: { "content-type": "application/octet-stream" } }));
    saveFile({ filename: "IMG_1.HEIC", source: { url: "/IMG_1.HEIC" } });
    await flush();
    await flush();
    expect((share.mock.calls[0][0].files[0] as File).type).toBe("image/heic");
  });

  it("treats an iPad home-screen app (which reports a Mac) the same way", async () => {
    setProp("userAgent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15");
    setProp("maxTouchPoints", 5);
    const { share } = stubShare();
    saveFile({ filename: "a.png", source: { blob: new Blob(["x"]) } });
    await flush();
    expect(share).toHaveBeenCalledTimes(1);
    delete (navigator as unknown as Record<string, unknown>).maxTouchPoints;
  });
});
