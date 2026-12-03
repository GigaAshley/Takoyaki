import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Maximize, Minus, Plus } from "lucide-react";

/**
 * Pan / zoom surface for a picture or a rendered diagram: fit on load,
 * scroll or pinch to zoom around the pointer, drag to pan, 1:1, +/−, and a
 * double-tap / double-click that toggles fit ↔ actual size at that spot. A
 * canvas is scaled with a CSS transform (huge images aren't re-rendered on
 * every move); an <img> (e.g. an SVG diagram) is resized instead, so vector
 * art stays crisp at any zoom.
 */

type Zoomable = HTMLCanvasElement | HTMLImageElement;

function naturalSize(el: Zoomable): [number, number] {
  return el instanceof HTMLImageElement ? [el.naturalWidth || el.width, el.naturalHeight || el.height] : [el.width, el.height];
}

const MIN = 0.02;
const MAX = 32;
/** A tap: lifted within this long, having moved less than this far. */
const TAP_MS = 300;
const TAP_SLOP_PX = 10;
/** A second tap this soon after, and this close to, the first is a double-tap. */
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;

export function ZoomCanvas({
  canvas,
  background = "checker",
}: {
  canvas: Zoomable | null;
  /** Checkerboard shows transparency; "paper" suits diagrams. */
  background?: "checker" | "paper";
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; scale: number } | null>(null);
  const fitScale = useRef(1);
  // The gesture in progress (from the first finger down to the last up) and
  // the last tap, for double-tap. Detected here rather than by dblclick so a
  // phone's double-tap and a mouse's double-click take the same single path.
  const gesture = useRef<{ x: number; y: number; t: number; multi: boolean } | null>(null);
  const lastTap = useRef<{ x: number; y: number; t: number } | null>(null);
  // Bumped when an <img> finishes loading, so it's sized and fitted then.
  const [loaded, setLoaded] = useState(0);

  const fit = useCallback(() => {
    const host = hostRef.current;
    if (!host || !canvas) return;
    const [w, h] = naturalSize(canvas);
    if (!w || !h) return;
    const scale = Math.min(1, (host.clientWidth - 16) / w, (host.clientHeight - 16) / h) || 1;
    fitScale.current = scale;
    setView({
      scale,
      x: (host.clientWidth - w * scale) / 2,
      y: (host.clientHeight - h * scale) / 2,
    });
  }, [canvas]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const holder = host.querySelector<HTMLDivElement>("[data-canvas-holder]");
    if (!holder) return;
    holder.replaceChildren(...(canvas ? [canvas] : []));
    if (!canvas) return;
    canvas.style.display = "block";
    fit();
    if (canvas instanceof HTMLImageElement) {
      const onLoad = () => {
        setLoaded((n) => n + 1);
        fit();
      };
      canvas.addEventListener("load", onLoad);
      return () => canvas.removeEventListener("load", onLoad);
    }
  }, [canvas, fit]);

  // Images are resized rather than scaled, to stay sharp.
  useLayoutEffect(() => {
    if (!(canvas instanceof HTMLImageElement)) return;
    const [w, h] = naturalSize(canvas);
    canvas.style.width = `${w * view.scale}px`;
    canvas.style.height = `${h * view.scale}px`;
    canvas.style.maxWidth = "none";
  }, [canvas, view.scale, loaded]);

  const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
    setView((v) => {
      const scale = Math.min(MAX, Math.max(MIN, v.scale * factor));
      const k = scale / v.scale;
      return { scale, x: cx - (cx - v.x) * k, y: cy - (cy - v.y) * k };
    });
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = host.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  /** Fit ↔ actual size around (cx, cy); a picture smaller than the view
   *  (already shown at actual size) goes to twice its size instead. */
  const toggleZoom = (cx: number, cy: number) => {
    const fitted = fitScale.current;
    if (view.scale > fitted * 1.05) {
      fit();
      return;
    }
    const target = fitted < 1 ? 1 : fitted * 2;
    zoomAt(target / view.scale, cx, cy);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      gesture.current = { x: e.clientX, y: e.clientY, t: e.timeStamp, multi: false };
    } else if (gesture.current) {
      gesture.current.multi = true;
    }
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: view.scale };
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const r = hostRef.current!.getBoundingClientRect();
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const target = pinch.current.scale * (dist / pinch.current.dist);
      zoomAt(target / view.scale, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
      return;
    }
    setView((v) => ({ ...v, x: v.x + e.clientX - prev.x, y: v.y + e.clientY - prev.y }));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size < 2) pinch.current = null;
    if (pointers.current.size > 0) return;
    const g = gesture.current;
    gesture.current = null;
    const isTap =
      e.type === "pointerup" &&
      g !== null &&
      !g.multi &&
      e.timeStamp - g.t <= TAP_MS &&
      Math.hypot(e.clientX - g.x, e.clientY - g.y) < TAP_SLOP_PX;
    if (!isTap) {
      lastTap.current = null;
      return;
    }
    const prev = lastTap.current;
    if (prev && e.timeStamp - prev.t <= DOUBLE_TAP_MS && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < DOUBLE_TAP_PX) {
      lastTap.current = null;
      const r = hostRef.current!.getBoundingClientRect();
      toggleZoom(e.clientX - r.left, e.clientY - r.top);
      return;
    }
    lastTap.current = { x: e.clientX, y: e.clientY, t: e.timeStamp };
  };

  const center = () => {
    const host = hostRef.current;
    return host ? [host.clientWidth / 2, host.clientHeight / 2] : [0, 0];
  };

  return (
    <div className="relative h-full min-h-0">
      <div
        ref={hostRef}
        className="absolute inset-0 cursor-grab touch-none overflow-hidden active:cursor-grabbing"
        style={
          background === "paper"
            ? { backgroundColor: "#f7f6f2" }
            : {
                backgroundColor: "#1c1915",
                backgroundImage:
                  "linear-gradient(45deg,#26221c 25%,transparent 25%),linear-gradient(-45deg,#26221c 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#26221c 75%),linear-gradient(-45deg,transparent 75%,#26221c 75%)",
                backgroundSize: "16px 16px",
                backgroundPosition: "0 0,0 8px,8px -8px,-8px 0",
              }
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        data-testid="zoom-canvas"
      >
        <div
          data-canvas-holder
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            transformOrigin: "0 0",
            transform:
              canvas instanceof HTMLImageElement
                ? `translate(${view.x}px, ${view.y}px)`
                : `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            imageRendering: view.scale >= 2 && !(canvas instanceof HTMLImageElement) ? "pixelated" : "auto",
          }}
        />
      </div>
      <div className="absolute bottom-2 right-2 flex items-center gap-0.5 rounded bg-black/60 p-0.5 text-[12px] text-[#e8e4d8]">
        <button type="button" title="Fit" aria-label="Fit to view" onClick={fit} className="rounded p-1 hover:bg-white/10">
          <Maximize size={13} aria-hidden />
        </button>
        <button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => zoomAt(1 / 1.25, ...(center() as [number, number]))} className="rounded p-1 hover:bg-white/10">
          <Minus size={13} aria-hidden />
        </button>
        <button
          type="button"
          title="Actual size"
          onClick={() => zoomAt(1 / view.scale, ...(center() as [number, number]))}
          className="min-w-[3.2rem] rounded px-1 py-0.5 tabular-nums hover:bg-white/10"
          data-testid="zoom-level"
        >
          {Math.round(view.scale * 100)}%
        </button>
        <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => zoomAt(1.25, ...(center() as [number, number]))} className="rounded p-1 hover:bg-white/10">
          <Plus size={13} aria-hidden />
        </button>
      </div>
    </div>
  );
}
