import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { AttachmentTileRow, pickPeekGap, PHOTO_TILE_PX, FILE_TILE_PX } from "./AttachmentTileRow";
import type { StagedAttachmentLike } from "./AttachmentChipStrip";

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
  it("leaves the tile at the edge between a quarter and three quarters shown", () => {
    const widths = Array(17).fill(PHOTO_TILE_PX);
    for (let viewport = 280; viewport <= 1000; viewport++) {
      const gap = pickPeekGap(widths, viewport);
      let x = 0;
      for (const w of widths) {
        if (x < viewport && x + w > viewport) {
          const shown = (viewport - x) / w;
          expect(shown).toBeGreaterThanOrEqual(0.25);
          expect(shown).toBeLessThanOrEqual(0.75);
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
        expect(shown).toBeGreaterThanOrEqual(0.25);
        expect(shown).toBeLessThanOrEqual(0.75);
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
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:test/${++n}`);
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => vi.restoreAllMocks());

  it("renders nothing when empty", () => {
    const { container } = render(<AttachmentTileRow attachments={[]} onRemove={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows pictures as previews and other files as file tiles, in one row", () => {
    render(<AttachmentTileRow attachments={[photo("a"), doc("b"), photo("c")]} onRemove={vi.fn()} />);
    const tiles = screen.getAllByTestId("attachment-chip");
    expect(tiles.map((t) => t.getAttribute("data-kind"))).toEqual(["photo", "file", "photo"]);
    expect(screen.getByAltText("a.jpeg").getAttribute("src")).toMatch(/^blob:/);
    expect(screen.getByText("b.pdf")).toBeTruthy();
    expect(screen.getByTestId("attachment-chip-strip").getAttribute("data-layout")).toBe("row");
  });

  it("a picture that can't be drawn becomes a file tile", () => {
    render(<AttachmentTileRow attachments={[photo("a")]} onRemove={vi.fn()} />);
    fireEvent.error(screen.getByAltText("a.jpeg"));
    const tile = screen.getByTestId("attachment-chip");
    expect(tile.getAttribute("data-kind")).toBe("file");
    expect(screen.getByText("a.jpeg")).toBeTruthy();
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it("each tile removes only itself", () => {
    const onRemove = vi.fn();
    render(<AttachmentTileRow attachments={[photo("a"), doc("b")]} onRemove={onRemove} />);
    fireEvent.click(screen.getByLabelText("Remove attachment b.pdf"));
    expect(onRemove).toHaveBeenCalledWith("b");
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("releases a preview when its tile goes away", () => {
    const { rerender } = render(<AttachmentTileRow attachments={[photo("a"), photo("b")]} onRemove={vi.fn()} />);
    rerender(<AttachmentTileRow attachments={[photo("b")]} onRemove={vi.fn()} />);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test/1");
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
    expect(screen.getByLabelText("Upload complete")).toBeTruthy();

    expect(screen.queryByTestId("attachment-error-reason")).toBeNull();
    fireEvent.click(screen.getByLabelText(/Upload failed: c\.pdf/));
    expect(screen.getByTestId("attachment-error-reason").textContent).toBe("c.pdf: connection dropped");
    fireEvent.click(screen.getByLabelText(/Upload failed: c\.pdf/));
    expect(screen.queryByTestId("attachment-error-reason")).toBeNull();
    // A failed file can still be removed on its own.
    expect(screen.getByLabelText("Remove attachment c.pdf")).toBeTruthy();
  });

  it("drops the reason line when the failed file is removed", () => {
    const failed = doc("c", { status: "error", error: "nope" });
    const { rerender } = render(<AttachmentTileRow attachments={[photo("a"), failed]} onRemove={vi.fn()} />);
    fireEvent.click(screen.getByLabelText(/Upload failed: c\.pdf/));
    expect(screen.getByTestId("attachment-error-reason")).toBeTruthy();
    rerender(<AttachmentTileRow attachments={[photo("a")]} onRemove={vi.fn()} />);
    expect(screen.queryByTestId("attachment-error-reason")).toBeNull();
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
});
