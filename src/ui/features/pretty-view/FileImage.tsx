import { useState } from "react";
import { cn } from "@/lib/utils";
import { DownloadButton, FileChip } from "./FileChip";
import { useFileChipActions } from "./useFileChipActions";
import { withFileVersion } from "./file-url";

/**
 * A picture an agent embedded in its message (`![caption](<file URL>)`)
 * pointing at one of this app's own file URLs. It keeps the inline size the
 * agent gave it — a chip preview would shrink a chart past reading — and
 * behaves like a FileChip: plain click opens the file window, desktop drag
 * and the menu put it in a file pane, a corner button downloads it, and the
 * caption is the hover text. A picture that fails to load becomes the file's
 * chip, so the file still shows up somewhere.
 */
export interface FileImageProps {
  /** Same-origin file URL (callers check isSkynetFileUrl). */
  url: string;
  /** Filename with extension, for the download and the fallback chip. */
  filename: string;
  /** The image's alt text — the agent's caption. */
  alt?: string;
  /** The image's own title, when the markdown gave one. */
  title?: string;
  onOpen: () => void;
  dragOrigin?: string | null;
  /** The message's event id; versions the picture's source like a chip preview. */
  version?: string | null;
}

export function FileImage({ url, filename, alt, title, onOpen, dragOrigin, version }: FileImageProps) {
  const [broken, setBroken] = useState(false);
  const { handleOpen, handleDownload, dragProps, menuProps, contextMenu } = useFileChipActions({
    url,
    filename,
    onOpen,
    dragOrigin,
  });

  if (broken) {
    return (
      <span className="block my-1.5">
        <FileChip url={url} filename={filename} onOpen={onOpen} dragOrigin={dragOrigin} version={version} plain />
      </span>
    );
  }

  const hover = title || alt || filename;
  return (
    <span className="group relative inline-block max-w-full align-top" data-file-image="">
      <a
        href={url}
        onClick={handleOpen}
        {...dragProps}
        {...menuProps}
        title={hover}
        className="block cursor-pointer [&_img]:[-webkit-user-drag:none]"
      >
        <img src={withFileVersion(url, version)} alt={alt ?? ""} onError={() => setBroken(true)} />
      </a>
      <span
        className={cn(
          "absolute top-1.5 right-1.5 rounded bg-black/60",
          "opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
          "transition-opacity duration-[120ms]",
        )}
      >
        <DownloadButton onClick={handleDownload} label={`Download ${filename}`} />
      </span>
      {contextMenu.menu}
    </span>
  );
}
