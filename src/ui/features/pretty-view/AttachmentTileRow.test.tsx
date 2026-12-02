import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import {
  AttachmentTileRow,
  pickPeekGap,
  PHOTO_TILE_PX,
  FILE_TILE_PX,
  FADE_PX,
  PEEK_MIN,
  PEEK_MAX,
} from "./AttachmentTileRow";
import type { StagedAttachmentLike } from "./AttachmentChipStrip";

// jsdom has no image decoding — previews resolve to a fake thumbnail URL,
// or fail for files named "broken.*".
let thumbN = 0;
vi.mock("./attachment-thumbnail", () => ({
  makeThumbnail: vi.fn((file: File, stillWanted: () => boolean) => {
    if (!stillWanted()) return Promise.resolve(null);
    if (file.name.startsWith("broken")) return Promise.reject(new Error("undecodable"));
    return Promise.resolve(`blob:thumb/${++thumbN}`);
  }),
}));
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const photo = (tempId: string, over: Partial<StagedAttachmentLike> = {}): StagedAttachmentLike => ({
  tempId,
  file: new File([new Uint8Array(1000)], `${tempId}.jpeg`, { type: "image/jpeg" }),
  status: "staged",
  bytesUploaded: 0,
  error: null,
  ...over,
});
const doc = (tempId: string, over: Partial<StagedAttachmentLike> = {}): StagedAttachmentLike => ({
  tempId,
  file: { name: `${tempId}.pdf`, size: 4096, type: "application/pdf" },
  status: "staged",
  bytesUploaded: 0,
  error: null,
  ...over,
});

describe("pickPeekGap", () => {
  it("leaves the tile at the edge partly shown, wider than the fade", () => {
    const widths = Array(17).fill(PHOTO_TILE_PX);
    for (let viewport = 300; viewport <= 1000; viewport++) {
      const gap = pickPeekGap(widths, viewport);
      let x = 0;
      for (const w of widths) {
        if (x < viewport && x + w > viewport) {
          const shown = (viewport - x) / w;
          expect(shown).toBeGreaterThanOrEqual(PEEK_MIN);
          expect(shown).toBeLessThanOrEqual(PEEK_MAX);
          // The visible sliver is wider than the fade over it.
          expect(viewport - x).toBeGreaterThan(FADE_PX);
          break;
        }
        x += w + gap;
      }
      expect(gap).toBeGreaterThanOrEqual(6);
      expect(gap).toBeLessThanOrEqual(16);
    }
  });

  it("handles mixed photo and file tiles", () => {
    const widths = [60, 60, FILE_TILE_PX, 60, 60, 60, FILE_TILE_PX, 60, 60];
    const gap = pickPeekGap(widths, 358);
    let x = 0;
    for (const w of widths) {
      if (x < 358 && x + w > 358) {
        const shown = (358 - x) / w;
        expect(shown).toBeGreaterThanOrEqual(PEEK_MIN);
        expect(shown).toBeLessThanOrEqual(PEEK_MAX);
        break;
      }
      x += w + gap;
    }
  });

  it("falls back to the default gap when everything fits", () => {
    expect(pickPeekGap([60, 60], 400)).toBe(8);
    expect(pickPeekGap([], 400)).toBe(8);
  });
});

describe("AttachmentTileRow", () => {
  beforeEach(() => {
    thumbN = 0;
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => vi.restoreAllMocks());

  it("renders nothing when empty", () => {
    const { container } = render(<AttachmentTileRow attachments={[]} onRemove={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows pictures as small previews and other files as file tiles, in one row", async () => {
    render(<AttachmentTileRow attachments={[photo("a"), doc("b"), photo("c")]} onRemove={vi.fn()} />);
    await flush();
    const tiles = screen.getAllByTestId("attachment-chip");
    expect(tiles.map((t) => t.getAttribute("data-kind"))).toEqual(["photo", "file", "photo"]);
    expect(screen.getByAltText("a.jpeg").getAttribute("src")).toMatch(/^blob:thumb\//);
    expect(screen.getByText("b.pdf")).toBeTruthy();
    expect(screen.getByTestId("attachment-chip-strip").getAttribute("data-layout")).toBe("row");
  });

  it("a picture that can't be drawn becomes a file tile", async () => {
    render(<AttachmentTileRow attachments={[photo("broken")]} onRemove={vi.fn()} />);
    await flush();
    const tile = screen.getByTestId("attachment-chip");
    expect(tile.getAttribute("data-kind")).toBe("file");
    expect(screen.getByText("broken.jpeg")).toBeTruthy();
    expect(screen.queryByRole("img", { name: "broken.jpeg" })).toBeNull();
  });

  it("each tile removes only itself", () => {
    const onRemove = vi.fn();
    render(<AttachmentTileRow attachments={[photo("a"), doc("b")]} onRemove={onRemove} />);
    fireEvent.click(screen.getByLabelText("Remove attachment b.pdf"));
    expect(onRemove).toHaveBeenCalledWith("b");
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("releases a preview when its tile goes away", async () => {
    const a = photo("a");
    const b = photo("b");
    const { rerender } = render(<AttachmentTileRow attachments={[a, b]} onRemove={vi.fn()} />);
    await flush();
    const aSrc = screen.getByAltText("a.jpeg").getAttribute("src");
    rerender(<AttachmentTileRow attachments={[b]} onRemove={vi.fn()} />);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(aSrc);
  });

  it("keeps the same preview while upload status changes", async () => {
    const a = photo("a");
    const { rerender } = render(<AttachmentTileRow attachments={[a]} onRemove={vi.fn()} />);
    await flush();
    const src = screen.getByAltText("a.jpeg").getAttribute("src");
    rerender(<AttachmentTileRow attachments={[{ ...a, status: "uploading", bytesUploaded: 10 }]} onRemove={vi.fn()} />);
    await flush();
    expect(screen.getByAltText("a.jpeg").getAttribute("src")).toBe(src);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });

  it("shows per-tile upload progress, done tick, and failure with a reason on tap", () => {
    render(
      <AttachmentTileRow
        attachments={[
          photo("a", { status: "uploading", bytesUploaded: 500 }),
          photo("b", { status: "complete", bytesUploaded: 1000 }),
          doc("c", { status: "error", error: "connection dropped" }),
        ]}
        onRemove={vi.fn()}
      />,
    );
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-label")).toBe("Upload progress for a.jpeg");
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(screen.getByRole("img", { name: "Upload complete" })).toBeTruthy();

    const reason = screen.getByTestId("attachment-error-reason");
    expect(reason.textContent).toBe("");
    fireEvent.click(screen.getByLabelText(/Upload failed: c\.pdf/));
    expect(reason.textContent).toBe("c.pdf: connection dropped");
    fireEvent.click(screen.getByLabelText(/Upload failed: c\.pdf/));
    expect(reason.textContent).toBe("");
    // A failed file can still be removed on its own.
    expect(screen.getByLabelText("Remove attachment c.pdf")).toBeTruthy();
  });

  it("hovering the failure mark with a mouse shows the reason; leaving hides it", () => {
    render(<AttachmentTileRow attachments={[doc("c", { status: "error", error: "too big" })]} onRemove={vi.fn()} />);
    const mark = screen.getByLabelText(/Upload failed: c\.pdf/);
    const reason = screen.getByTestId("attachment-error-reason");
    fireEvent.pointerEnter(mark, { pointerType: "mouse" });
    expect(reason.textContent).toBe("c.pdf: too big");
    fireEvent.pointerLeave(mark, { pointerType: "mouse" });
    expect(reason.textContent).toBe("");
    // A tap-opened reason survives the pointer leaving.
    fireEvent.click(mark);
    fireEvent.pointerLeave(mark, { pointerType: "mouse" });
    expect(reason.textContent).toBe("c.pdf: too big");
  });

  it("drops the reason line when the failed file is removed", () => {
    const failed = doc("c", { status: "error", error: "nope" });
    const { rerender } = render(<AttachmentTileRow attachments={[photo("a"), failed]} onRemove={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Upload failed: c\.pdf/));
    expect(screen.getByTestId("attachment-error-reason").textContent).not.toBe("");
    rerender(<AttachmentTileRow attachments={[photo("a")]} onRemove={vi.fn()} />);
    expect(screen.getByTestId("attachment-error-reason").textContent).toBe("");
  });

  it("a plain mouse wheel scrolls the row sideways and never passes through", () => {
    render(<AttachmentTileRow attachments={[photo("a"), photo("b")]} onRemove={vi.fn()} />);
    const row = screen.getByRole("list");
    row.scrollLeft = 0;
    const ev = new WheelEvent("wheel", { deltaY: 40, cancelable: true, bubbles: true });
    row.dispatchEvent(ev);
    expect(row.scrollLeft).toBe(40);
    expect(ev.defaultPrevented).toBe(true);
    // Pinch-zoom (ctrl+wheel) is left alone.
    const zoom = new WheelEvent("wheel", { deltaY: 40, ctrlKey: true, cancelable: true, bubbles: true });
    row.dispatchEvent(zoom);
    expect(zoom.defaultPrevented).toBe(false);
  });

  it("sideways trackpad swipes are left to the browser", () => {
    render(<AttachmentTileRow attachments={[photo("a"), photo("b")]} onRemove={vi.fn()} />);
    const row = screen.getByRole("list");
    row.scrollLeft = 0;
    const ev = new WheelEvent("wheel", { deltaX: 30, deltaY: 2, cancelable: true, bubbles: true });
    row.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect(row.scrollLeft).toBe(0);
  });

  it("the wheel works when the first attachment arrives after mount", () => {
    const { rerender } = render(<AttachmentTileRow attachments={[]} onRemove={vi.fn()} />);
    rerender(<AttachmentTileRow attachments={[photo("a")]} onRemove={vi.fn()} />);
    const ev = new WheelEvent("wheel", { deltaY: 10, cancelable: true, bubbles: true });
    screen.getByRole("list").dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("scrolls to show new picks at the end", () => {
    const { rerender } = render(<AttachmentTileRow attachments={[photo("a")]} onRemove={vi.fn()} />);
    const row = screen.getByRole("list");
    Object.defineProperty(row, "scrollWidth", { configurable: true, value: 900 });
    rerender(<AttachmentTileRow attachments={[photo("a"), photo("b")]} onRemove={vi.fn()} />);
    expect(row.scrollLeft).toBe(900);
  });

  it("stays at the end when a just-added photo turns into a wider file tile", async () => {
    const { rerender } = render(<AttachmentTileRow attachments={[]} onRemove={vi.fn()} />);
    rerender(<AttachmentTileRow attachments={[photo("a"), photo("broken")]} onRemove={vi.fn()} />);
    const row = screen.getByRole("list");
    expect(row.scrollLeft).toBeGreaterThanOrEqual(0);
    Object.defineProperty(row, "scrollWidth", { configurable: true, value: 1200 });
    await flush();
    expect(screen.getAllByTestId("attachment-chip")[1].getAttribute("data-kind")).toBe("file");
    expect(row.scrollLeft).toBe(1200);
  });
});
