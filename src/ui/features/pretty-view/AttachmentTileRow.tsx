import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { File as FileIcon, X, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatHumanSize } from "@/api/pretty-view-upload-protocol";
import type { StagedAttachmentLike } from "./AttachmentChipStrip";
import { makeThumbnail } from "./attachment-thumbnail";

// shape-composer-attachment-row: the composer's staged attachments as one
// sideways-scrolling row of fixed height — photo previews and compact file
// tiles, each with its own remove and upload state. The sent-message bubble
// keeps the read-only AttachmentChipStrip.

export const PHOTO_TILE_PX = 60;
export const FILE_TILE_PX = 150;
export const FADE_PX = 18;
const GAP_MIN = 6;
const GAP_MAX = 16;
const GAP_DEFAULT = 8;
// The edge tile shows between these shares of itself; the low end keeps
// the sliver wider than the fade so it stays visible.
export const PEEK_MIN = 0.35;
export const PEEK_MAX = 0.8;

// The smallest gap (GAP_MIN..GAP_MAX) that leaves the tile at the row's
// visible right edge partly shown, so the row reads as continuing. Default
// gap when everything fits or no gap gives a clean cut.
export function pickPeekGap(widths: number[], viewport: number): number {
  for (let gap = GAP_MIN; gap <= GAP_MAX; gap += 0.5) {
    let x = 0;
    for (const w of widths) {
      if (x < viewport && x + w > viewport) {
        const shown = (viewport - x) / w;
        if (shown >= PEEK_MIN && shown <= PEEK_MAX) return gap;
        break;
      }
      x += w + gap;
    }
  }
  return GAP_DEFAULT;
}

const isPicture = (att: StagedAttachmentLike) =>
  att.file.type.startsWith("image/") &&
  typeof Blob !== "undefined" &&
  att.file instanceof Blob;

export interface AttachmentTileRowProps {
  attachments: StagedAttachmentLike[];
  /** Absent: the files can't be removed right now (no × on the tiles). */
  onRemove?: (tempId: string) => void;
}

export function AttachmentTileRow({ attachments, onRemove }: AttachmentTileRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [gap, setGap] = useState(GAP_DEFAULT);
  const [fade, setFade] = useState({ left: false, right: false });
  const [reasonFor, setReasonFor] = useState<string | null>(null);
  const reasonByHover = useRef(false);
  // Photos the browser couldn't draw — shown as file tiles instead.
  const [undrawable, setUndrawable] = useState<ReadonlySet<string>>(new Set());
  const prevCount = useRef(attachments.length);
  const prevStatus = useRef(new Map<string, string>());
  const isEmpty = attachments.length === 0;

  const tileWidth = (a: StagedAttachmentLike) =>
    isPicture(a) && !undrawable.has(a.tempId) ? PHOTO_TILE_PX : FILE_TILE_PX;
  const widthsKey = attachments.map(tileWidth).join(",");

  // Whether the row is showing its end — kept there when tiles change
  // width afterwards (a photo that can't be drawn widens to a file tile).
  const atEnd = useRef(false);

  const updateFade = () => {
    const el = rowRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const next = { left: el.scrollLeft > 2, right: el.scrollLeft < max - 2 };
    setFade((f) => (f.left === next.left && f.right === next.right ? f : next));
  };

  // Re-pick the gap whenever the row's width or its tiles change.
  useLayoutEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const widths = widthsKey ? widthsKey.split(",").map(Number) : [];
    const relayout = () => {
      setGap(pickPeekGap(widths, el.clientWidth));
      updateFade();
    };
    relayout();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(relayout);
    ro.observe(el);
    return () => ro.disconnect();
  }, [widthsKey]);

  useLayoutEffect(() => {
    const el = rowRef.current;
    if (el && atEnd.current) el.scrollLeft = el.scrollWidth;
    updateFade();
  }, [gap, widthsKey]);

  // New picks go on the end — bring them into view before paint.
  useLayoutEffect(() => {
    const el = rowRef.current;
    const added = attachments.length - prevCount.current;
    if (added !== 0) {
      console.info(
        `[attach-row] count ${prevCount.current}->${attachments.length} photos=${attachments.filter(isPicture).length}`,
      );
    }
    if (el && added > 0) {
      el.scrollLeft = el.scrollWidth;
      atEnd.current = true;
    }
    prevCount.current = attachments.length;
  }, [attachments]);

  // Per-file upload state changes (not every progress tick).
  useEffect(() => {
    const seen = new Map<string, string>();
    for (const a of attachments) {
      const before = prevStatus.current.get(a.tempId);
      if (before && before !== a.status) {
        console.info(
          `[attach-row] status tempId=${a.tempId} ${before}->${a.status}${a.status === "error" ? ` error=${a.error ?? "none"}` : ""}`,
        );
      }
      seen.set(a.tempId, a.status);
    }
    prevStatus.current = seen;
  }, [attachments]);

  // A plain mouse wheel (mostly-vertical movement) scrolls the row
  // sideways, and the row keeps it even at its ends so the conversation
  // behind never scrolls from here. Sideways trackpad swipes stay native.
  // Native listener: React's wheel handler is passive and can't cancel.
  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch-zoom
      if (Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const d = e.deltaY;
      el.scrollLeft += e.deltaMode === 1 ? d * 16 : e.deltaMode === 2 ? d * el.clientWidth : d;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
    // The row only exists while something is attached.
  }, [isEmpty]);

  // Close the reason line if its file went away or stopped failing.
  const reasonAtt = attachments.find((a) => a.tempId === reasonFor && a.status === "error");
  useEffect(() => {
    if (reasonFor && !reasonAtt) setReasonFor(null);
  }, [reasonFor, reasonAtt]);

  if (isEmpty) return null;

  const mask = `linear-gradient(to right, transparent 0, #000 ${fade.left ? FADE_PX : 0}px, #000 calc(100% - ${fade.right ? FADE_PX : 0}px), transparent 100%)`;

  return (
    <div data-testid="attachment-chip-strip" data-layout="row">
      <div
        ref={rowRef}
        role="list"
        aria-label="Staged attachments"
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollLeft >= el.scrollWidth - el.clientWidth - 2;
          updateFade();
        }}
        data-fade-left={fade.left || undefined}
        data-fade-right={fade.right || undefined}
        className="flex overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{ gap: `${gap}px`, WebkitMaskImage: mask, maskImage: mask }}
      >
        {attachments.map((att) => (
          <Tile
            key={att.tempId}
            attachment={att}
            asPhoto={tileWidth(att) === PHOTO_TILE_PX}
            onRemove={
              onRemove
                ? (id) => {
                    console.info(`[attach-row] remove tempId=${id} status=${att.status}`);
                    onRemove(id);
                  }
                : undefined
            }
            onUndrawable={(id) => {
              console.info(`[attach-row] preview-failed tempId=${id} type=${att.file.type}`);
              setUndrawable((s) => new Set(s).add(id));
            }}
            onToggleReason={(id) => {
              reasonByHover.current = false;
              setReasonFor((cur) => (cur === id ? null : id));
            }}
            onHoverReason={(id, on) => {
              if (on) {
                reasonByHover.current = true;
                setReasonFor(id);
              } else if (reasonByHover.current) {
                reasonByHover.current = false;
                setReasonFor((cur) => (cur === id ? null : cur));
              }
            }}
          />
        ))}
      </div>
      {/* Stays mounted so screen readers announce the reason when it fills. */}
      <div
        data-testid="attachment-error-reason"
        role="status"
        className={cn(
          "mx-0.5 truncate text-[11px] text-[var(--k-danger-text)]",
          reasonAtt && "mt-1.5",
        )}
      >
        {reasonAtt ? `${reasonAtt.file.name}: ${reasonAtt.error ?? "upload failed"}` : ""}
      </div>
    </div>
  );
}

function Tile({
  attachment,
  asPhoto,
  onRemove,
  onUndrawable,
  onToggleReason,
  onHoverReason,
}: {
  attachment: StagedAttachmentLike;
  asPhoto: boolean;
  onRemove?: (tempId: string) => void;
  onUndrawable: (tempId: string) => void;
  onToggleReason: (tempId: string) => void;
  onHoverReason: (tempId: string, on: boolean) => void;
}) {
  const { tempId, file, status, bytesUploaded, error } = attachment;
  const isError = status === "error";
  const pct =
    file.size > 0 ? Math.max(0, Math.min(100, Math.round((bytesUploaded / file.size) * 100))) : 0;

  // Small preview made from the local file; released when the tile goes away.
  const [src, setSrc] = useState<string | null>(null);
  const undrawable = useRef(onUndrawable);
  undrawable.current = onUndrawable;
  useEffect(() => {
    if (!asPhoto || !(file instanceof Blob)) return;
    let live = true;
    let url: string | null = null;
    makeThumbnail(file, () => live).then(
      (made) => {
        if (!made) return;
        if (!live) return URL.revokeObjectURL(made);
        url = made;
        setSrc(made);
      },
      () => {
        if (live) undrawable.current(tempId);
      },
    );
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [asPhoto, file, tempId]);

  return (
    <div
      data-testid="attachment-chip"
      data-status={status}
      data-kind={asPhoto ? "photo" : "file"}
      role="listitem"
      title={isError ? (error ?? "upload failed") : `${file.name} (${formatHumanSize(file.size)})`}
      className={cn(
        "relative shrink-0 overflow-hidden rounded-[10px] border transition-colors bg-[var(--k-s2)]",
        isError ? "border-[var(--k-danger)]" : "border-[var(--k-hair2)]",
        !asPhoto && "flex items-center gap-2 pl-2.5 pr-8 text-[var(--k-t1)]",
      )}
      style={{ width: asPhoto ? PHOTO_TILE_PX : FILE_TILE_PX, height: PHOTO_TILE_PX }}
    >
      {asPhoto ? (
        src && (
          <img
            src={src}
            alt={file.name}
            draggable={false}
            className="size-full select-none object-cover [-webkit-touch-callout:none]"
            onError={() => onUndrawable(tempId)}
          />
        )
      ) : (
        <>
          <FileIcon className="size-5 shrink-0 text-[var(--k-t3)]" aria-hidden />
          <div className="min-w-0">
            <div className="truncate text-xs">{file.name}</div>
            <div className="text-[11px] text-[var(--k-t3)]">{formatHumanSize(file.size)}</div>
          </div>
        </>
      )}

      {status === "uploading" && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-label={`Upload progress for ${file.name}`}
          className="absolute inset-x-0 bottom-0 h-[5px] bg-white/15"
        >
          <div
            className="h-full bg-[var(--k-ok)] transition-[width] duration-150"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      {status === "complete" && (
        <span
          role="img"
          aria-label="Upload complete"
          className="absolute left-1 bottom-1 grid place-items-center size-4 rounded-full bg-[var(--k-ok)] text-[var(--k-bg)]"
        >
          <Check className="size-3" strokeWidth={3} aria-hidden />
        </span>
      )}
      {/* Corner buttons: a small visible mark inside a larger tap area that
          stays within its own corner, so ✕ and ! never overlap. */}
      {isError && (
        <button
          type="button"
          aria-label={`Upload failed: ${file.name} — show reason`}
          onClick={() => onToggleReason(tempId)}
          onPointerEnter={(e) => e.pointerType === "mouse" && onHoverReason(tempId, true)}
          onPointerLeave={(e) => e.pointerType === "mouse" && onHoverReason(tempId, false)}
          className="absolute left-0 bottom-0 flex size-8 items-end justify-start p-1"
        >
          <span className="grid place-items-center size-[18px] rounded-full bg-[var(--k-danger)] text-white text-xs font-bold leading-none">
            !
          </span>
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove attachment ${file.name}`}
          title={`Remove ${file.name}`}
          onClick={() => onRemove(tempId)}
          className="group absolute right-0 top-0 flex size-8 items-start justify-end p-[3px]"
        >
          <span className="grid place-items-center size-5 rounded-full bg-black/60 text-white group-hover:bg-black/80">
            <X className="size-3" aria-hidden />
          </span>
        </button>
      )}
    </div>
  );
}
