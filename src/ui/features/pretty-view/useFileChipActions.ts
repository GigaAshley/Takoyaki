import type { DragEvent, KeyboardEvent, MouseEvent } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { systemLogger } from "@/lib/frontend-logger";
import { saveFile } from "@/lib/save-file";
import { requestOpenInSplitView } from "@/lib/split-view-open";
import { useRowKebabContextMenu, type RowKebabMenuItem } from "../pretty-conversations/RowKebabMenu";
import { FILE_CHIP_MIME, parseSkynetFileUrl, type FileChipDragPayload } from "./file-url";
import type { FileChipProps } from "./FileChip";

/**
 * What makes a file showing behave like a file chip: plain click opens the
 * file window, the download step, and on desktop the drag source and menu
 * that put the file in a pane. Shared by FileChip and FileImage.
 */
export function useFileChipActions({
  url,
  filename,
  onOpen,
  onDownload,
  dragOrigin,
}: Pick<FileChipProps, "url" | "filename" | "onOpen" | "onDownload" | "dragOrigin">) {
  const isMobile = useIsMobile();

  // onClick intercept for the whole chip / whole frame. preventDefault
  // stops the anchor from navigating on plain click. Middle-click and
  // ⌘-click never fire this handler, so browser-native open-in-new-tab
  // survives untouched.
  const handleOpen = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    onOpen();
  };

  const handleDownload = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (onDownload) {
      onDownload();
      return;
    }
    // Default: the shared save step — an <a download> click (same-origin
    // URLs respect the attribute over any inline content-disposition, so
    // the file lands in Downloads), or the share sheet in a home-screen
    // iOS app.
    saveFile({ filename, source: { url } });
  };

  // Desktop-only drag source (no split view on a phone). URLs that don't
  // parse to a (host, path) pair stay plain links.
  const address = isMobile ? null : parseSkynetFileUrl(url);
  const handleDragStart = (e: DragEvent<HTMLElement>) => {
    if (address === null) return;
    // Drop the browser's own link data (text/plain would read as a stray
    // text drag) — only the file payload rides along.
    e.dataTransfer.clearData();
    const payload: FileChipDragPayload = {
      host: address.host,
      path: address.path,
      filename,
      origin: dragOrigin ?? null,
    };
    e.dataTransfer.setData(FILE_CHIP_MIME, JSON.stringify(payload));
    e.dataTransfer.effectAllowed = "copy";
    systemLogger.info("[file-chip-drag] start", {
      operation: "file_chip_drag_start",
      host: address.host,
      filename,
      hasOrigin: !!dragOrigin,
    });
  };
  const dragProps =
    address === null
      ? {}
      : { draggable: true, onDragStart: handleDragStart, "data-file-chip-draggable": "" };

  // The chip's menu — just "Open in split view", what dragging the chip into
  // the split does (lib/split-view-open.ts). Desktop layout only, like the drag.
  const menuItems: RowKebabMenuItem[] =
    address === null
      ? []
      : [
          {
            label: "Open in split view",
            testId: "file-chip-menu-open-split-view",
            onClick: () => {
              systemLogger.info("[file-chip] menu: Open in split view", {
                operation: "file_chip_open_split_view",
                host: address.host,
                filename,
              });
              requestOpenInSplitView({
                kind: "file",
                file: { host: address.host, path: address.path, filename, origin: dragOrigin ?? null },
              });
            },
          },
        ];
  const contextMenu = useRowKebabContextMenu(menuItems);
  const menuProps =
    address === null
      ? {}
      : {
          ...contextMenu.holdProps,
          onContextMenu: contextMenu.onContextMenu,
          onKeyDown: (e: KeyboardEvent<HTMLAnchorElement>) => {
            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              contextMenu.openAt(r.left + 12, r.bottom);
            }
          },
        };
  return { handleOpen, handleDownload, dragProps, menuProps, contextMenu };
}
