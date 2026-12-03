import { useEffect, useState } from "react";
import { ZoomCanvas } from "./images/ZoomCanvas";
import type { ChipPreviewProps, FileModeViewProps } from "./registry";

/**
 * Native browser viewers for image / audio / video / rendered SVG. Both the
 * full-size view (inside FileView) and the small inline preview (inside a
 * chat FileChip) source straight from a URL — either the served file URL or
 * a blob URL FileView builds from already-fetched bytes.
 */

/**
 * A picture in the pan / zoom viewer, so it can be pinched or zoomed past the
 * window's size. One that won't load, or that has no size of its own (an SVG
 * without width/height or viewBox dimensions), falls back to the plain view.
 */
export function ImageView({ src, filename }: FileModeViewProps): JSX.Element {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [plain, setPlain] = useState(false);
  useEffect(() => {
    setPlain(false);
    if (!src) {
      setImg(null);
      return;
    }
    const el = new Image();
    el.alt = filename;
    el.draggable = false;
    el.decoding = "async";
    const onLoad = () => {
      if (!el.naturalWidth || !el.naturalHeight) setPlain(true);
    };
    const onError = () => setPlain(true);
    el.addEventListener("load", onLoad);
    el.addEventListener("error", onError);
    el.src = src;
    setImg(el);
    return () => {
      el.removeEventListener("load", onLoad);
      el.removeEventListener("error", onError);
      el.removeAttribute("src"); // stop a download nobody will see
    };
  }, [src, filename]);

  if (!plain && img) {
    return (
      <div className="flex-1 min-h-0 h-full">
        <ZoomCanvas canvas={img} vector={/\.svgz?$/i.test(filename)} />
      </div>
    );
  }
  return (
    <div className="flex-1 min-h-0 h-full overflow-auto flex items-center justify-center p-6 bg-black/30">
      <img
        src={src ?? undefined}
        alt={filename}
        className="max-w-full max-h-full object-contain"
        draggable={false}
      />
    </div>
  );
}

export function AudioView({ src }: FileModeViewProps): JSX.Element {
  return (
    <div className="flex-1 min-h-0 h-full flex items-center justify-center p-6">
      <audio src={src ?? undefined} controls preload="metadata" className="w-full max-w-xl" />
    </div>
  );
}

export function VideoView({ src }: FileModeViewProps): JSX.Element {
  return (
    <div className="flex-1 min-h-0 h-full overflow-auto flex items-center justify-center p-6 bg-black/30">
      <video src={src ?? undefined} controls preload="metadata" className="max-w-full max-h-full" />
    </div>
  );
}

// Chip previews cap at max-height so a tall image doesn't blow out the
// bubble; audio is a single row of native controls; video has native
// controls and no autoplay.

export function ImageChipPreview({ url, filename, onError }: ChipPreviewProps): JSX.Element {
  return (
    <img
      src={url}
      alt={filename}
      className="block max-w-full max-h-[240px] mx-auto"
      loading="lazy"
      draggable={false}
      onError={onError}
    />
  );
}

export function AudioChipPreview({ url, onError }: ChipPreviewProps): JSX.Element {
  return <audio src={url} controls preload="metadata" className="block w-full" onError={onError} />;
}

export function VideoChipPreview({ url, onError }: ChipPreviewProps): JSX.Element {
  return (
    <video
      src={url}
      controls
      preload="metadata"
      className="block max-w-full max-h-[240px] mx-auto bg-black"
      onError={onError}
    />
  );
}
