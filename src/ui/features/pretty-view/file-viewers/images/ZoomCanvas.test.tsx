/**
 * Pan / zoom viewer: pictures go through it (ImageView), and a double-tap /
 * double-click toggles fit ↔ actual size.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ZoomCanvas } from "./ZoomCanvas";
import { ImageView } from "../media-views";

// jsdom has no layout and (depending on version) no PointerEvent.
const HOST_W = 416;
const HOST_H = 316;
let restore: Array<() => void> = [];
beforeAll(() => {
  for (const [prop, value] of [["clientWidth", HOST_W], ["clientHeight", HOST_H]] as const) {
    const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
    Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => value });
    restore.push(() => orig && Object.defineProperty(HTMLElement.prototype, prop, orig));
  }
  if (!("PointerEvent" in window)) {
    class FakePointerEvent extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    (window as unknown as { PointerEvent: unknown }).PointerEvent = FakePointerEvent;
    restore.push(() => delete (window as unknown as { PointerEvent?: unknown }).PointerEvent);
  }
});
afterAll(() => {
  restore.forEach((r) => r());
  restore = [];
});

function loadedImage(w: number, h: number): HTMLImageElement {
  const img = new Image();
  Object.defineProperty(img, "naturalWidth", { value: w });
  Object.defineProperty(img, "naturalHeight", { value: h });
  Object.defineProperty(img, "complete", { value: true });
  return img;
}

function tap(el: Element, x: number, y: number, pointerId = 1): void {
  fireEvent.pointerDown(el, { pointerId, clientX: x, clientY: y });
  fireEvent.pointerUp(el, { pointerId, clientX: x, clientY: y });
}

const level = () => screen.getByTestId("zoom-level").textContent;

describe("ZoomCanvas — double-tap", () => {
  it("toggles a large picture between fit and actual size", () => {
    render(<ZoomCanvas canvas={loadedImage(2000, 1000)} />);
    const host = screen.getByTestId("zoom-canvas");
    expect(level()).toBe("20%");
    tap(host, 100, 100);
    tap(host, 102, 101);
    expect(level()).toBe("100%");
    tap(host, 100, 100);
    tap(host, 100, 100);
    expect(level()).toBe("20%");
  });

  it("doubles a picture that already fits at actual size", () => {
    render(<ZoomCanvas canvas={loadedImage(100, 100)} />);
    const host = screen.getByTestId("zoom-canvas");
    expect(level()).toBe("100%");
    tap(host, 50, 50);
    tap(host, 50, 50);
    expect(level()).toBe("200%");
  });

  it("ignores taps far apart in time or space, and drags", async () => {
    render(<ZoomCanvas canvas={loadedImage(2000, 1000)} />);
    const host = screen.getByTestId("zoom-canvas");
    tap(host, 10, 10);
    tap(host, 200, 200);
    expect(level()).toBe("20%");
    tap(host, 10, 10);
    await act(() => new Promise((r) => setTimeout(r, 350)));
    tap(host, 10, 10);
    expect(level()).toBe("20%");
    // A drag between two taps breaks the pair.
    tap(host, 300, 300);
    fireEvent.pointerDown(host, { pointerId: 1, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(host, { pointerId: 1, clientX: 310, clientY: 300 });
    fireEvent.pointerUp(host, { pointerId: 1, clientX: 310, clientY: 300 });
    tap(host, 310, 300);
    expect(level()).toBe("20%");
    // So does a pinch.
    await act(() => new Promise((r) => setTimeout(r, 350)));
    tap(host, 100, 100);
    fireEvent.pointerDown(host, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(host, { pointerId: 2, clientX: 104, clientY: 100 });
    fireEvent.pointerUp(host, { pointerId: 2, clientX: 104, clientY: 100 });
    fireEvent.pointerUp(host, { pointerId: 1, clientX: 100, clientY: 100 });
    expect(level()).toBe("20%");
  });

  it("sizes and fits a picture once it finishes loading", () => {
    const img = new Image();
    let w = 0;
    Object.defineProperty(img, "naturalWidth", { get: () => w });
    Object.defineProperty(img, "naturalHeight", { get: () => w / 2 });
    render(<ZoomCanvas canvas={img} />);
    w = 2000;
    act(() => {
      img.dispatchEvent(new Event("load"));
    });
    expect(level()).toBe("20%");
    expect(img.style.width).toBe("400px");
  });
});

describe("ImageView", () => {
  it("shows the picture in the zoom viewer", () => {
    render(<ImageView src="https://x/file/h/photo.png" filename="photo.png" content="" onChange={() => {}} />);
    const img = screen.getByAltText("photo.png");
    expect(screen.getByTestId("zoom-canvas").contains(img)).toBe(true);
  });

  it("falls back to the plain view when the picture won't load", () => {
    render(<ImageView src="https://x/file/h/photo.png" filename="photo.png" content="" onChange={() => {}} />);
    act(() => {
      screen.getByAltText("photo.png").dispatchEvent(new Event("error"));
    });
    expect(screen.queryByTestId("zoom-canvas")).toBeNull();
    expect(screen.getByAltText("photo.png").getAttribute("src")).toBe("https://x/file/h/photo.png");
  });

  it("falls back to the plain view for a picture with no size of its own", () => {
    render(<ImageView src="https://x/file/h/icon.svg" filename="icon.svg" content="" onChange={() => {}} />);
    act(() => {
      screen.getByAltText("icon.svg").dispatchEvent(new Event("load"));
    });
    expect(screen.queryByTestId("zoom-canvas")).toBeNull();
  });
});
