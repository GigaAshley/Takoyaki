import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, RotateCw } from "lucide-react";

import {
  buildAppMenuItems,
  buildAppMoveToItem,
  canArchiveApp,
  openAppInNewWindow,
} from "@/features/pretty-conversations/app-menu-items";
import type { RowKebabMenuItem } from "@/features/pretty-conversations/RowKebabMenu";
import { useIsMobile } from "@/hooks/use-mobile";
import { useIsTouchDevice } from "@/hooks/use-is-touch-device";
import { systemLogger } from "@/lib/frontend-logger";
import { useAppTiles } from "@/state/app-tiles-store";
import { appIconUrl } from "@/features/pretty-conversations/app-icon-url";
import {
  EMPTY_FRAME_HISTORY,
  canFrameGoBack,
  canFrameGoForward,
  observeFrameUrl,
  planFrameStep,
  type FrameHistory,
  type FrameNavKind,
} from "./app-frame-history";
import { hasSkynetDragPayload } from "./SplitView";
import { subscribeDragSessionEnd } from "./drag-preview-session";
import { keepFrameOutOfSessionHistory } from "./app-frame-no-history";
import { watchFrameBackdrop } from "./app-frame-backdrop";
import { PANE_BAR_BUTTON_CLASS, PaneBar } from "./PaneBar";
import { useAppMoveProjects } from "@/features/apps/use-app-move-projects";
import { useMultiUserMachine } from "@/features/sharing/AppShareWindow";
import { paneAddressHostId } from "@/features/apps/app-link";

// Re-exported for existing importers; the bar now lives in PaneBar.
export { sidebarToggleClearance } from "./PaneBar";

// ─── AppPane — Phase 120 Plan 06 (D-05, D-19, D-20) ─────────────────────────
//
// Single-purpose iframe wrapper that mounts inside the pane's leaf renderer
// for tab.type === "app". Renders the live authenticated web view of an app
// running on its home box, served under Skynet's own primary origin via the
// /apps/:hostId/:slug/pane/* reverse-proxy path (Plan 05).
//
// Skynet's contribution to the leaf is exactly the app bar (see § App bar
// below — drag handle, back/forward/reload, static app title) + the frame
// that hosts the app; the app owns everything below the bar. The pane stays
// transparent to the app: nothing is injected into it or signalled to it.
//
// Attribute discipline:
//   - `src` uses encodeURIComponent on BOTH hostId (defensive; a number cast
//     to string cannot contain URL-unsafe chars, but the consistency mirrors
//     the AppTile.tsx MEDIUM-1 fix pattern) and slug (T-120-32 mitigation:
//     slugs like `"../evil"` become `%2E%2E%2Fevil` — cannot break out of
//     the URL path segment; defence-in-depth atop the backend's APP_SLUG_RE
//     gate at the proxy boundary).
//   - Referrer policy: D-20 discipline — the pane sends NO signal to the
//     app about which Skynet page opened it (no custom header, no query
//     parameter, no injected JavaScript, no Referer leak).
//   - Eager load: the pane is visible immediately on tab open; deferring
//     first paint would show a blank leaf longer than necessary.
//   - Fully-permissive frame (T-120-34 accepted trade-off): app is same-
//     origin + fully authenticated + trusted at the pane level per shape
//     file philosophy; restricting frame permissions would break the app's
//     own JavaScript, forms, and cookies.
//   - `flex-1 min-h-0 w-full border-0 bg-white scheme-light` — fills the
//     leaf below the bar. No border, because the app owns the content area.
//     The white bg + light color-scheme reproduce a top-level tab's
//     browser-default-white canvas for apps that declare no background,
//     without touching the app document: when the iframe element's
//     color-scheme matches the app's (light by default) the app canvas is
//     transparent and this white shows through; an app declaring
//     `color-scheme: dark` mismatches and the browser paints an opaque dark
//     canvas instead — same as in its own tab. Never inject a background
//     into the app's html/body — a root-element background stops the app's
//     `body` background from propagating to the canvas, leaving short dark
//     apps white below their content (2026-10-09). Between pages, the frame
//     takes the color the page being left painted over the whole frame (if
//     any), so a dark app's page changes don't flash white
//     (app-frame-backdrop.ts).
//   - `title={`App ${slug}`}` — accessibility affordance (iframes need a
//     title). Reflects the slug (NOT the app's live document.title per D-19
//     — the pane never peeks at the app's internal state).
//
// Failure surface (D-17): tunnel failures render Phase 103's interstitial
// inside the frame via the proxy. No Skynet-authored placeholder here (fleet
// rule).
//
// ─── No white flash on open (2026-10-21) ───────────────────────────────────
// The frame's white bg (above) would show as a white flash while the app's
// first page is still on its way — blinding against Skynet's dark chrome,
// even for dark apps. So the frame stays transparent (opacity 0, pane's dark
// base showing, clicks off) until its first document's load event, then fades
// in. Load, not readyState: "interactive" comes before stylesheets apply and
// before deferred/module scripts render, so revealing there still flashes.
// A hard cap reveals anyway so a stuck page never leaves the pane blank. Only
// the first page is held back; the gap between later pages is covered by
// app-frame-backdrop.ts.
//
// ─── Iframe drag-passthrough (2026-09-21) ──────────────────────────────────
// Drag events (dragover/dragenter/drop) fire in the iframe's own document,
// not on the parent. Without intervention a Skynet drag (identity badge, conv
// row, app tile) landing on an app pane never reaches the Pane's outer
// dragover listener at SplitView.tsx:355 — no coral preview, drop silently
// ignored. While a Skynet drag is in flight we set the iframe's
// pointer-events to "none" so those events pass through to the pane element
// underneath. Gated on hasSkynetDragPayload so browser text-selection drags
// and OS file drags leave the iframe interactive.
//
// Restore rides the shared drag-session end (drag-preview-session.ts):
// window-capture drop (a bubble-phase drop listener never sees drops onto a
// split Pane — the Pane stopPropagation()s), dragend, or the dragover
// heartbeat watchdog for drags whose dragend is lost to a detached source.
// Restoring on watchdog is deliberate — a stuck-muted iframe eats every
// click. A watchdog can also fire mid-drag (cursor outside the window), so
// the next Skynet dragover re-mutes.
//
// ─── App bar (shape-app-pane-strip, 2026-10-09) ────────────────────────────
// The bar itself is the shared PaneBar (also used by RemotePane); this file
// supplies the app's back/forward/reload buttons, title glyph and menu.
// The pane is no longer chrome-free: a bar sits above the iframe, always
// visible. The WHOLE bar (minus its buttons) is the pane's drag handle and
// writes the same application/x-skynet-badge payload an IdentityBadge does,
// so every existing badge drop path (split edges/center, the badge drop
// lane's Close zone, cross-window via the descriptor) applies with no
// app-specific branch. Sidebar sections don't take it (no sidebar row) and
// the lane offers no Archive for it. Not draggable on mobile (no split view there).
//
// Back / forward / reload act on the iframe only. The bar keeps its own list
// of the pages this pane has visited (app-frame-history.ts) and moves by
// loading the target page in place with location.replace() — it never
// traverses the browser's session history, which is shared by Skynet's page
// and every app frame (traversing it from one frame rewinds the others).
// Back never goes before the first page the pane showed. The list is fed from
// the frame's load events plus the Navigation API's navigation types where
// the browser has them (in-document pushState shows up only with the API).
//
// The bar shows the app's static title (sidebar tile metadata), never the
// app's live document.title. The only thing read from the frame is its
// current address, to keep the page list.
//
// Bar menu (2026-10-11): a ⋯ button at the bar's right end, and right-click on
// the bar, open the same RowKebabMenu an IdentityBadge has. Items: Move to new
// window (desktop) → Open standalone → Rename… → Close (desktop) → Archive.
// The app actions come from buildAppMenuItems, shared with the sidebar tile,
// so both surfaces stay identical. Right-click inside the app itself is the
// app's own (separate document) and never reaches the bar.

// ─── Chrome auto-rendered-viewer dark-mode injection ──────────────────────
// When an app route returns Content-Type: application/json or text/plain,
// Chrome hands the response to its built-in viewer (JSON tree + Pretty-print
// checkbox for JSON; plain <pre> for text). Those viewers have minimal
// styling — transparent body bg + black text in light mode — so they render
// as near-invisible-black-text against Skynet's dark pane. Real app HTML is
// left untouched (D-20 pane-transparency to the app).
//
// The injected stylesheet flips html.color-scheme to dark (so Chrome remaps
// its own syntax-color palette to the dark variants) and paints an explicit
// bg matching --color-pv-base so the viewer blends into the pane chrome.
// Kept as a stylesheet-only injection (no JS side effects); the app can
// still respond to any programmatic-client Accept: application/json request
// exactly as before — this only touches what the human sees inside the pane.

const AUTO_RENDERED_VIEWER_STYLESHEET = `
  html { color-scheme: dark; background-color: #141520; }
  body { background-color: #141520; }
`;

// Exported for unit tests — the load handler wires this to iframe.contentDocument.
export function injectDarkViewerStylesheetIfApplicable(doc: Document | null): void {
  if (doc === null) return;
  const ct = doc.contentType ?? "";
  if (!ct.startsWith("application/json") && !ct.startsWith("text/plain")) return;
  const style = doc.createElement("style");
  style.textContent = AUTO_RENDERED_VIEWER_STYLESHEET;
  doc.head.appendChild(style);
}

type FrameWindow = Window & {
  navigation?: {
    activation?: { navigationType?: string } | null;
    addEventListener(type: string, cb: (e: Event) => void): void;
    removeEventListener(type: string, cb: (e: Event) => void): void;
  };
};

function frameWindow(el: HTMLIFrameElement | null): FrameWindow | null {
  return (el?.contentWindow as FrameWindow | null | undefined) ?? null;
}

// The frame's current address, or null when it can't be read (cross-origin
// after an off-site redirect) or is the initial blank document.
function frameUrl(el: HTMLIFrameElement | null): string | null {
  try {
    const href = frameWindow(el)?.location.href ?? null;
    if (href === null || href === "about:blank") return null;
    return href;
  } catch {
    return null;
  }
}

// Upper bound on how long a pane stays dark waiting for the app's first page.
export const APP_REVEAL_CAP_MS = 4000;

function toNavKind(t: unknown): FrameNavKind {
  return t === "push" || t === "replace" || t === "reload" || t === "traverse"
    ? t
    : "unknown";
}

export interface AppPaneProps {
  hostId: number;
  slug: string;
  tabId: string;
  isVisible: boolean;
  /** Tab label — fallback title when the app isn't in the tiles store. */
  label?: string;
  /** Clicking the bar selects this pane (split focus). */
  onSelectPane?: (tabId: string) => void;
  /** Bar menu's Close / Move to new tab tear this pane down. */
  onCloseTab?: (tabId: string) => void;
  /** Bar menu's Archive — closes every open pane for this app. */
  onArchiveApp?: (hostId: number, slug: string, title: string) => void;
}

export function AppPane({
  hostId,
  slug,
  tabId,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  isVisible,
  label,
  onSelectPane,
  onCloseTab,
  onArchiveApp,
}: AppPaneProps): ReactElement {
  // isVisible is honoured by the parent Pane one layer up — matches
  // GuacamoleApp integration (parent manages visibility via CSS
  // display:none / hidden style; the iframe stays mounted so state is
  // preserved when the user swaps between leaves).
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const isMobile = useIsMobile();
  const isTouchDevice = useIsTouchDevice();

  const tiles = useAppTiles();
  const moveProjects = useAppMoveProjects(hostId);
  const tile = tiles.find((a) => a.hostId === String(hostId) && a.slug === slug);
  const title = (tile?.title ?? label ?? slug).trim() || slug;
  const initial = title.charAt(0).toUpperCase() || "?";
  const iconUrl = appIconUrl(hostId, slug, tile?.iconVersion);
  const [iconFailed, setIconFailed] = useState(false);
  useEffect(() => {
    setIconFailed(false);
  }, [iconUrl]);
  const showIcon = tile?.hasIcon === true && !iconFailed;

  // Bar menu (see § Bar menu above).
  // Share… needs to know the app is a sidebar app (its tile is known and has
  // no owning conversation or project) on a machine more than one person uses.
  const shareable = useMultiUserMachine(hostId) && !!tile && !tile.owner && !tile.project;
  // Built once: the bar menu and the drop lane share its Archive.
  const appMenu = useMemo(
    () => buildAppMenuItems({ hostId: String(hostId), slug, title, project: tile?.project ?? null }, onArchiveApp),
    [hostId, slug, title, tile, onArchiveApp],
  );
  const menuItems = useMemo<RowKebabMenuItem[]>(() => {
    const app = appMenu;
    const items: RowKebabMenuItem[] = [];
    // Desktop-only — mobile has no multi-window story.
    if (!isMobile) {
      items.push({
        label: "Move to new tab",
        testId: "app-pane-menu-move-new-window",
        onClick: () => {
          const w = openAppInNewWindow(hostId, slug);
          systemLogger.info("[app-bar-menu] move to new tab", {
            operation: "app_bar_menu_move_window",
            tabId,
            hostId,
            slug,
            opened: w !== null,
          });
          // Popup blocked → keep the pane rather than lose it.
          if (w !== null) onCloseTab?.(tabId);
        },
      });
    }
    // A conversation app lives and dies with its conversation — no archive
    // (canArchiveApp) or rename of its own. Every app can be moved to the
    // sidebar or a project (project-scoped apps).
    items.push(app.openStandalone);
    if (shareable) items.push(app.share);
    if (!tile?.owner) items.push(app.rename);
    if (tile) {
      items.push(
        buildAppMoveToItem(
          { hostId: String(hostId), slug, title, owner: tile.owner ?? null, project: tile.project ?? null },
          moveProjects,
        ),
      );
    }
    // Desktop-only: on a phone the pane IS the screen.
    if (!isMobile && onCloseTab) {
      items.push({
        label: "Close",
        testId: "app-pane-menu-close",
        onClick: () => onCloseTab(tabId),
      });
    }
    if (canArchiveApp(tile)) items.push(app.archive);
    return items;
  }, [appMenu, hostId, slug, title, tabId, isMobile, onCloseTab, tile, moveProjects, shareable]);

  // The bar menu's Archive, for the drop lane while the bar is dragged.
  const laneArchive = canArchiveApp(tile) ? appMenu.archive.onClick : undefined;

  // Page list for back/forward (see § App bar above).
  const historyRef = useRef<FrameHistory>(EMPTY_FRAME_HISTORY);
  const [nav, setNav] = useState({ canBack: false, canForward: false });
  const publishNav = useCallback(() => {
    const h = historyRef.current;
    const next = { canBack: canFrameGoBack(h), canForward: canFrameGoForward(h) };
    setNav((prev) =>
      prev.canBack === next.canBack && prev.canForward === next.canForward ? prev : next,
    );
  }, []);
  // Set when keepFrameOutOfSessionHistory turns an app push into a replace:
  // the browser reports the landing as "replace", but for the page list it
  // is still a new page.
  const pushConvertedRef = useRef(false);
  const observe = useCallback(
    (kind: FrameNavKind) => {
      const url = frameUrl(iframeRef.current);
      if (url === null) return;
      const effectiveKind: FrameNavKind = pushConvertedRef.current ? "push" : kind;
      pushConvertedRef.current = false;
      historyRef.current = observeFrameUrl(historyRef.current, url, effectiveKind);
      publishNav();
    },
    [publishNav],
  );

  useEffect(() => {
    const mute = (e: DragEvent) => {
      if (!hasSkynetDragPayload(e.dataTransfer)) return;
      const el = iframeRef.current;
      if (el !== null && el.style.pointerEvents !== "none") {
        el.style.pointerEvents = "none";
      }
    };
    const unsubscribe = subscribeDragSessionEnd(() => {
      const el = iframeRef.current;
      if (el !== null) el.style.pointerEvents = "";
    });
    // dragstart mutes a local drag up front; dragover re-mutes after a
    // mid-drag watchdog restore (and covers drags started in another
    // Skynet window).
    window.addEventListener("dragstart", mute);
    window.addEventListener("dragover", mute);
    return () => {
      window.removeEventListener("dragstart", mute);
      window.removeEventListener("dragover", mute);
      unsubscribe();
    };
  }, []);

  // First-paint reveal (see § No white flash on open above).
  const [revealed, setRevealed] = useState(false);
  useEffect(() => {
    if (revealed) return;
    const startedAt = Date.now();
    let done = false;
    const reveal = (reason: string) => {
      if (done) return;
      done = true;
      setRevealed(true);
      systemLogger.info(`[app-pane] revealed (${reason})`, {
        operation: "app_pane_reveal",
        tabId,
        hostId,
        slug,
        reason,
        ms: Date.now() - startedAt,
      });
    };
    const timer = window.setTimeout(() => reveal("cap"), APP_REVEAL_CAP_MS);
    const el = iframeRef.current;
    const onLoad = () => reveal("load");
    el?.addEventListener("load", onLoad);
    return () => {
      window.clearTimeout(timer);
      el?.removeEventListener("load", onLoad);
    };
  }, [revealed, tabId, hostId, slug]);

  const isTouchDeviceRef = useRef(isTouchDevice);
  isTouchDeviceRef.current = isTouchDevice;
  const logCtxRef = useRef({ tabId, hostId, slug });
  logCtxRef.current = { tabId, hostId, slug };

  useEffect(() => {
    const el = iframeRef.current;
    if (el === null) return;
    // Touch only: keep the app's page changes out of the tab's shared
    // history so back leaves the app for the conversation list (see
    // app-frame-no-history.ts). Desktop has no Skynet entry to protect, and
    // there it would make the browser's back button leave Skynet.
    let releaseNoHistory: (() => void) | null = null;
    // Each load is a fresh document with its own navigation object; in-
    // document pushState/replaceState fires currententrychange on it.
    // Re-subscribe per load so both kinds of page change reach the list.
    let subscribed: FrameWindow["navigation"] | null = null;
    const onEntryChange = (e: Event) => {
      observe(toNavKind((e as Event & { navigationType?: unknown }).navigationType));
    };
    const onLoad = () => {
      try {
        injectDarkViewerStylesheetIfApplicable(el.contentDocument);
      } catch {
        // Cross-origin access will throw a SecurityError; transient DOM
        // states can also raise here. Both are safe to swallow — the app
        // simply renders without the dark-viewer injection.
      }
      subscribed?.removeEventListener("currententrychange", onEntryChange);
      let navigation: FrameWindow["navigation"] | null = null;
      try {
        navigation = frameWindow(el)?.navigation ?? null;
      } catch {
        navigation = null;
      }
      subscribed = navigation;
      subscribed?.addEventListener("currententrychange", onEntryChange);
      observe(toNavKind(navigation?.activation?.navigationType));
      releaseNoHistory?.();
      releaseNoHistory = null;
      if (isTouchDeviceRef.current) {
        try {
          const win = frameWindow(el);
          if (win !== null) {
            releaseNoHistory = keepFrameOutOfSessionHistory(
              win,
              () => {
                pushConvertedRef.current = true;
              },
              logCtxRef.current,
            );
          }
        } catch (err) {
          // Off-site (cross-origin) frame: nothing to patch.
          systemLogger.warn(`[app-bar] no-history install skipped: ${(err as Error).message}`, {
            operation: "app_frame_no_history_skip",
            ...logCtxRef.current,
          });
        }
      }
    };
    el.addEventListener("load", onLoad);
    return () => {
      el.removeEventListener("load", onLoad);
      subscribed?.removeEventListener("currententrychange", onEntryChange);
      try {
        releaseNoHistory?.();
      } catch {
        // Frame already gone or navigated off-site.
      }
    };
  }, [observe]);

  // Between-pages backdrop (see app-frame-backdrop.ts).
  // Applied straight to the element (React doesn't manage its style), so
  // the color is in before the browser's next paint.
  useEffect(() => {
    const el = iframeRef.current;
    if (el === null) return;
    return watchFrameBackdrop(
      el,
      (color) => {
        el.style.backgroundColor = color ?? "";
      },
      () => logCtxRef.current,
    );
  }, []);

  const onNavClick = (action: "back" | "forward" | "reload") => {
    const el = iframeRef.current;
    const h = historyRef.current;
    systemLogger.info(`[app-bar] ${action}`, {
      operation: "app_bar_nav",
      tabId,
      hostId,
      slug,
      index: h.index,
      length: h.entries.length,
    });
    try {
      if (action === "reload") {
        frameWindow(el)?.location.reload();
        return;
      }
      // Re-plan at click time — state can lag a fast double-click.
      const step = planFrameStep(h, action === "back" ? -1 : 1);
      if (step === null) {
        systemLogger.info(`[app-bar] ${action} refused — nowhere to go`, {
          operation: "app_bar_floor_guard",
          tabId,
          index: h.index,
          length: h.entries.length,
        });
        return;
      }
      historyRef.current = step.next;
      frameWindow(el)?.location.replace(step.url);
    } catch (err) {
      historyRef.current = { ...historyRef.current, pending: null };
      systemLogger.warn(`[app-bar] ${action} failed: ${(err as Error).message}`, {
        operation: "app_bar_nav",
        tabId,
      });
    }
  };

  // The frame's address names the box's machine id where it can — the number
  // every user with the box shares, and the one apps bake into their own
  // links. An app that routes in the browser only knows its own address, so
  // on a second user's row id it can't find its pages. Once chosen it sticks,
  // so the app briefly leaving the list doesn't reload the frame.
  const paneHostIdRef = useRef<string | null>(null);
  if (tile) paneHostIdRef.current = paneAddressHostId(tiles, tile);
  const paneHostId = paneHostIdRef.current ?? String(hostId);
  const src = `/apps/${encodeURIComponent(paneHostId)}/${encodeURIComponent(slug)}/pane/`;
  return (
    <div
      className="flex flex-col h-full w-full bg-[var(--color-pv-base)]"
      data-testid="app-pane"
    >
      <PaneBar
        tabId={tabId}
        testIdPrefix="app-pane"
        logTag="app-bar"
        logContext={{ hostId, slug }}
        dragPayload={{
          identityKey: null,
          hostId,
          descriptor: { tabType: "app", app: { hostId, slug }, label: title },
        }}
        title={title}
        titleIconIsPicture={showIcon}
        titleIcon={
          showIcon ? (
            <img
              src={iconUrl}
              alt=""
              className="w-full h-full object-cover"
              draggable={false}
              onError={() => setIconFailed(true)}
            />
          ) : (
            initial
          )
        }
        menuItems={menuItems}
        laneArchive={laneArchive}
        onSelectPane={onSelectPane}
        navButtons={
          <>
            <button
              type="button"
              data-testid="app-pane-back"
              aria-label="Back"
              title="Back"
              draggable={false}
              disabled={!nav.canBack}
              onClick={() => onNavClick("back")}
              className={PANE_BAR_BUTTON_CLASS}
              data-icon="arrow"
            >
              <ChevronLeft aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="app-pane-forward"
              aria-label="Forward"
              title="Forward"
              draggable={false}
              disabled={!nav.canForward}
              onClick={() => onNavClick("forward")}
              className={PANE_BAR_BUTTON_CLASS}
              data-icon="arrow"
            >
              <ChevronRight aria-hidden="true" />
            </button>
            <button
              type="button"
              data-testid="app-pane-reload"
              aria-label="Reload"
              title="Reload"
              draggable={false}
              onClick={() => onNavClick("reload")}
              className={`${PANE_BAR_BUTTON_CLASS} ml-1`}
            >
              <RotateCw aria-hidden="true" />
            </button>
          </>
        }
      />
      <iframe
        ref={iframeRef}
        src={src}
        title={`App ${slug}`}
        referrerPolicy="no-referrer"
        loading="eager"
        className={`flex-1 min-h-0 w-full border-0 bg-white scheme-light transition-opacity duration-150 ${revealed ? "opacity-100" : "opacity-0 pointer-events-none"}`}
        data-revealed={revealed ? "true" : "false"}
        data-app-hostid={hostId}
        data-app-slug={slug}
        data-tab-id={tabId}
      />
    </div>
  );
}
