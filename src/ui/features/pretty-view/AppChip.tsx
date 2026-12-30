// convo-scoped apps: an app link in a chat bubble, rendered as a chip — the
// app's icon and title, like a file chip. Click opens the app (same as a
// sidebar tile click); drag splits it into the view (desktop), carrying the
// same payload a sidebar tile drag does. Works for conversation apps and
// sidebar apps alike. An app the browser doesn't know (e.g. its conversation
// was archived) still renders as a chip, with a generic glyph and the slug.
// Its menu (right-click, press-and-hold, the menu key) holds only the app's
// two opens — Open in new tab (desktop) and Open standalone — the same items
// the sidebar app's menu has. Managing the app stays elsewhere.

import {
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { AppWindow } from "lucide-react";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { systemLogger } from "@/lib/frontend-logger";
import { useAppTiles } from "@/state/app-tiles-store";
import { appIconUrl } from "../pretty-conversations/app-icon-url";
import { buildAppMenuItems } from "../pretty-conversations/app-menu-items";
import {
  useRowKebabContextMenu,
  type RowKebabMenuItem,
} from "../pretty-conversations/RowKebabMenu";
import {
  isCoarsePointer,
  useRowTouchGestures,
} from "../pretty-conversations/row-touch-gestures";
import {
  findAppForLink,
  requestOpenApp,
  writeAppDragData,
  type AppAddress,
} from "../apps/app-link";

export interface AppChipProps {
  url: string;
  address: AppAddress;
  className?: string;
}

export function AppChip({ url, address, className }: AppChipProps) {
  const isMobile = useIsMobile();
  const app = findAppForLink(useAppTiles(), address);
  // Open, drag and fetch the icon through the viewer's own host row once the
  // app is known — the rest of the app UI is keyed on it.
  const hostId = app ? Number(app.hostId) : address.hostId;
  const [imgFailed, setImgFailed] = useState(false);
  const title = app?.title ?? address.slug;
  const showIcon = app?.hasIcon === true && !imgFailed;

  const canDrag = !isMobile && !isCoarsePointer();

  const handleOpen = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    systemLogger.info("[app-chip] open", {
      operation: "app_chip_open",
      hostId,
      linkHostId: address.hostId,
      slug: address.slug,
      known: app !== undefined,
    });
    requestOpenApp({ hostId, slug: address.slug, title });
  };

  const handleDragStart = (e: DragEvent<HTMLAnchorElement>) => {
    writeAppDragData(e.dataTransfer, { hostId, slug: address.slug, title });
  };

  const logContext = {
    hostId,
    linkHostId: address.hostId,
    slug: address.slug,
    known: app !== undefined,
  };
  const menuItems = buildAppMenuItems({
    hostId: String(hostId),
    slug: address.slug,
    title,
  });
  const logPick = (
    item: RowKebabMenuItem,
    operation: string,
    testId: string,
  ): RowKebabMenuItem => ({
    ...item,
    testId,
    onClick: () => {
      systemLogger.info(`[app-chip] menu: ${item.label}`, {
        operation,
        ...logContext,
      });
      item.onClick?.();
    },
  });
  const items: RowKebabMenuItem[] = [
    ...(isMobile
      ? []
      : [
          logPick(
            menuItems.openInNewWindow,
            "app_chip_open_new_tab",
            "app-chip-menu-open-new-tab",
          ),
          logPick(
            menuItems.openInSplitView,
            "app_chip_open_split_view",
            "app-chip-menu-open-split-view",
          ),
        ]),
    logPick(
      menuItems.openStandalone,
      "app_chip_open_standalone",
      "app-chip-menu-open-standalone",
    ),
  ];
  const contextMenu = useRowKebabContextMenu(items);
  // Same hold machinery as the project app row, so a hold's open is logged
  // with the app like right-click and keyboard opens are.
  const touch = useRowTouchGestures({
    onHold: (x, y) => {
      systemLogger.info("[app-chip] menu open", {
        operation: "app_chip_menu_open",
        how: "hold",
        ...logContext,
      });
      contextMenu.openAt(x, y);
    },
  });

  const handleContextMenu = (e: MouseEvent<HTMLAnchorElement>) => {
    // A touch hold already cancelled this event (and opens the menu itself);
    // only log an open this handler actually made.
    const alreadyHandled = e.defaultPrevented;
    contextMenu.onContextMenu(e);
    if (!alreadyHandled && e.defaultPrevented) {
      systemLogger.info("[app-chip] menu open", {
        operation: "app_chip_menu_open",
        how: "right-click",
        ...logContext,
      });
    }
  };
  const handleKeyDown = (e: KeyboardEvent<HTMLAnchorElement>) => {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      systemLogger.info("[app-chip] menu open", {
        operation: "app_chip_menu_open",
        how: "keyboard",
        ...logContext,
      });
      const r = e.currentTarget.getBoundingClientRect();
      contextMenu.openAt(r.left + 12, r.bottom);
    }
  };

  return (
    <>
      <a
        href={url}
        onClick={handleOpen}
        // Press-and-hold on a touch screen opens the menu (and stops the
        // phone's own link preview); a hold never also opens the app.
        {...touch.handlers}
        data-hold-menu=""
        onContextMenu={handleContextMenu}
        onKeyDown={handleKeyDown}
        // Never draggable on a touch screen (tablets included), like sidebar
        // app rows: a drag there would swallow the press-and-hold. A link is
        // draggable by default, so say so explicitly.
        {...(canDrag
          ? { draggable: true, onDragStart: handleDragStart }
          : { draggable: false })}
        className={cn(
          "inline-flex max-w-full items-center gap-2 px-2.5 py-1.5",
          "rounded-lg border text-xs no-underline",
          "bg-[rgba(10,12,20,0.5)] border-white/10 text-[#e8e4d8]",
          "shadow-[inset_0_1px_0_rgba(220,225,245,0.05)]",
          "hover:bg-[rgba(20,24,34,0.65)] hover:border-white/[0.18]",
          "transition-[background-color,border-color] duration-[120ms]",
          "cursor-pointer [&_img]:[-webkit-user-drag:none]",
          className,
        )}
        title={app?.description ? `${title} — ${app.description}` : title}
        data-app-chip=""
        data-app-chip-known={app ? "true" : "false"}
      >
        {showIcon ? (
          <img
            src={appIconUrl(hostId, address.slug, app?.iconVersion)}
            alt=""
            className="size-5 shrink-0 rounded-[5px]"
            draggable={false}
            onError={() => setImgFailed(true)}
          />
        ) : (
          <AppWindow className="size-4 shrink-0 opacity-70" aria-hidden />
        )}
        <span
          className={cn(
            "max-w-[220px] truncate underline underline-offset-[3px]",
            "decoration-white/[0.35] hover:decoration-white/[0.85]",
          )}
        >
          {title}
        </span>
      </a>
      {contextMenu.menu}
    </>
  );
}
