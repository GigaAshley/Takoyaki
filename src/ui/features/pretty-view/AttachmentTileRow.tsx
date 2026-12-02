import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { File as FileIcon, X, Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatHumanSize } from "@/api/pretty-view-upload-protocol";
import type { StagedAttachmentLike } from "./AttachmentChipStrip";

// shape-composer-attachment-row: the composer's staged attachments as one
// sideways-scrolling row of fixed height — photo previews and compact file
// tiles, each with its own remove and upload state. The sent-message bubble
// keeps the read-only AttachmentChipStrip.

export const PHOTO_TILE_PX = 60;
export const FILE_TILE_PX = 150;
const FADE_PX = 28;
const GAP_MIN = 6;
const GAP_MAX = 16;
const GAP_DEFAULT = 8;

// The smallest gap (GAP_MIN..GAP_MAX) that leaves the tile at the row's visible right
// edge between a quarter and three quarters shown, so the row reads as
// continuing. Default gap when everything fits or no gap gives a clean cut.
export function pickPeekGap(widths: number[], viewport: number): number {
  for (let gap = GAP_MIN; gap <= GAP_MAX; gap += 0.5) {
    let x = 0;
    for (const w of widths) {
      if (x < viewport && x + w > viewport) {
        const shown = (viewport - x) / w;
        if (shown >= 0.25 && shown <= 0.75) return gap;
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
  onRemove: (tempId: string) => void;
}

export function AttachmentTileRow({ attachments, onRemove }: AttachmentTileRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [gap, setGap] = useState(GAP_DEFAULT);
  const [fade, setFade] = useState({ left: false, right: false });
  const [reasonFor, setReasonFor] = useState<string | null>(null);
  // Photos the browser couldn't draw — shown as file tiles instead.
  const [undrawable, setUndrawable] = useState<ReadonlySet<string>>(new Set());
  const prevCount = useRef(attachments.length);
  const isEmpty = attachments.length === 0;

  const tileWidth = (a: StagedAttachmentLike) =>
    isPicture(a) && !undrawable.has(a.tempId) ? PHOTO_TILE_PX : FILE_TILE_PX;
  const widthsKey = attachments.map(tileWidth).join(",");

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

  useLayoutEffect(updateFade, [gap]);

  // New picks go on the end — bring them into view.
  useEffect(() => {
    const el = rowRef.current;
    const added = attachments.length - prevCount.current;
    if (added !== 0) {
      console.info(
        `[attach-row] count ${prevCount.current}->${attachments.length} photos=${attachments.filter(isPicture).length}`,
      );
    }
    if (el && added > 0) el.scrollLeft = el.scrollWidth;
    prevCount.current = attachments.length;
  }, [attachments]);

  // A plain mouse wheel scrolls the row sideways. The row keeps the wheel
  // even at its ends, so the conversation behind never scrolls from here.
  // Native listener: React's wheel handler is passive and can't cancel.
  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return; // pinch-zoom
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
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
        onScroll={updateFade}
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
            onRemove={(id) => {
              console.info(`[attach-row] remove tempId=${id} status=${att.status}`);
              onRemove(id);
            }}
            onUndrawable={(id) => {
              console.info(`[attach-row] preview-failed tempId=${id} type=${att.file.type}`);
              setUndrawable((s) => new Set(s).add(id));
            }}
            onToggleReason={(id) => setReasonFor((cur) => (cur === id ? null : id))}
          />
        ))}
      </div>
      {reasonAtt && (
        <div
          data-testid="attachment-error-reason"
          role="status"
          className="mt-1.5 mx-0.5 text-[11px] text-[#f8caca] truncate"
        >
          {reasonAtt.file.name}: {reasonAtt.error ?? "upload failed"}
        </div>
      )}
    </div>
  );
}

function Tile({
  attachment,
  asPhoto,
  onRemove,
  onUndrawable,
  onToggleReason,
}: {
  attachment: StagedAttachmentLike;
  asPhoto: boolean;
  onRemove: (tempId: string) => void;
  onUndrawable: (tempId: string) => void;
  onToggleReason: (tempId: string) => void;
}) {
  const { tempId, file, status, bytesUploaded, error } = attachment;
  const isError = status === "error";
  const pct =
    file.size > 0 ? Math.max(0, Math.min(100, Math.round((bytesUploaded / file.size) * 100))) : 0;

  // Preview from the local file; released when the tile goes away.
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!asPhoto || !(file instanceof Blob)) return;
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [asPhoto, file]);

  return (
    <div
      data-testid="attachment-chip"
      data-status={status}
      data-kind={asPhoto ? "photo" : "file"}
      role="listitem"
      title={isError ? (error ?? "upload failed") : `${file.name} (${formatHumanSize(file.size)})`}
      className={cn(
        "relative shrink-0 overflow-hidden rounded-[10px] border transition-colors",
        "shadow-[inset_0_1px_0_rgba(220,225,245,0.05)]",
        isError ? "border-red-500" : "border-white/10",
        !asPhoto && "flex items-center gap-2 pl-2.5 pr-8 bg-[rgba(10,12,20,0.55)] text-[#e8e4d8]",
      )}
      style={{ width: asPhoto ? PHOTO_TILE_PX : FILE_TILE_PX, height: PHOTO_TILE_PX }}
    >
      {asPhoto ? (
        src && (
          <img
            src={src}
            alt={file.name}
            draggable={false}
            className="size-full object-cover"
            onError={() => onUndrawable(tempId)}
          />
        )
      ) : (
        <>
          <FileIcon className="size-5 shrink-0 opacity-70" aria-hidden />
          <div className="min-w-0">
            <div className="truncate text-xs">{file.name}</div>
            <div className="text-[11px] opacity-60">{formatHumanSize(file.size)}</div>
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
            className="h-full bg-emerald-400/90 transition-[width] duration-150"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      {status === "complete" && (
        <span
          className="absolute left-1 bottom-1 grid place-items-center size-4 rounded-full bg-emerald-500 text-[#04140d]"
          aria-label="Upload complete"
        >
          <Check className="size-3" strokeWidth={3} />
        </span>
      )}
      {isError && (
        <button
          type="button"
          aria-label={`Upload failed: ${file.name} — show reason`}
          onClick={() => onToggleReason(tempId)}
          className="absolute left-1 bottom-1 grid place-items-center size-[18px] rounded-full bg-red-500 text-white text-xs font-bold leading-none"
        >
          !
        </button>
      )}

      <button
        type="button"
        aria-label={`Remove attachment ${file.name}`}
        title={`Remove ${file.name}`}
        onClick={() => onRemove(tempId)}
        className="absolute top-[3px] right-[3px] grid place-items-center size-5 rounded-full bg-black/60 text-white hover:bg-black/80"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}
