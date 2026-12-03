// The one download step every download button in the app goes through.
//
// Everywhere except a home-screen iPhone/iPad app it downloads exactly as
// the buttons always did (an <a download> click, or a new tab where the
// button opened one). In a home-screen iOS app that same click sends the
// app's own window to iOS's file preview, which has no back control and
// strands the user — so there the file is loaded and handed to the share
// sheet (Save Image, Save to Files, AirDrop…), which always closes back into
// the app:
//
//   - "Preparing…" shows while a URL source loads.
//   - If iOS no longer counts the tap by the time the file is ready (slow
//     load, or a file that arrived with no tap at all, like a remote-desktop
//     transfer), the notice becomes "Ready — tap to save", whose button opens
//     the sheet from a fresh tap. It stays until tapped or closed.
//   - Too big (SHARE_MAX_BYTES), no file sharing on this iOS, or a type iOS
//     refuses: a plain "open the app in Safari" message instead.
//
// Only one notice shows at a time and only the newest save may touch it: a
// newer download cancels an older one's load and replaces its notice. Each
// notice gets its own toast id, because sonner merges updates to an id
// (keeping the old type and action) and dismisses an id a couple of frames
// late — reusing one id would let the late dismiss eat the next notice.

import type { MouseEvent } from "react";
import { toast } from "sonner";
import { systemLogger } from "./frontend-logger";
import { isIosHomeScreenApp } from "./is-ios-pwa";
import { stampedFetch } from "./stamped-fetch";

export const SHARE_MAX_BYTES = 200 * 1024 * 1024;

/** A load that delivers nothing for this long gives up with "Couldn't load". */
export const LOAD_STALL_MS = 30_000;

export const CANT_SAVE_MESSAGE =
  "This file can't be saved from the home-screen app. Open the app in Safari to download it.";

export type SaveSource = { url: string } | { blob: Blob };

export interface SaveFileRequest {
  filename: string;
  source: SaveSource;
  /**
   * What the button does outside a home-screen iOS app — kept exactly as
   * each button always behaved. "download" (default): <a download> click.
   * "new-tab": the same with target=_blank. "open": window.open in a new
   * tab (the server's attachment header does the download).
   */
  elsewhere?: "download" | "new-tab" | "open";
}

/** Save a file the user asked to download. */
export function saveFile(req: SaveFileRequest): void {
  if (isIosHomeScreenApp()) {
    void shareOnIos(req);
    return;
  }
  downloadInBrowser(req);
}

/**
 * onClick for a plain `<a href download>` link. Outside a home-screen iOS
 * app it does nothing and the link downloads natively; inside one it takes
 * over with the share-sheet path.
 */
export function interceptDownloadLink(e: MouseEvent<HTMLAnchorElement>, url: string, filename: string): void {
  if (!isIosHomeScreenApp()) return;
  e.preventDefault();
  void shareOnIos({ filename, source: { url } });
}

/** A file name for a download link that wasn't given one: the URL's last path part. */
export function downloadNameFromUrl(url: string): string {
  try {
    const last = new URL(url, window.location.href).pathname.split("/").pop() ?? "";
    return decodeURIComponent(last) || "download";
  } catch {
    return "download";
  }
}

function downloadInBrowser({ filename, source, elsewhere = "download" }: SaveFileRequest): void {
  const href = "url" in source ? source.url : URL.createObjectURL(source.blob);
  if (elsewhere === "open") {
    window.open(href, "_blank", "noopener,noreferrer");
  } else {
    const a = document.createElement("a");
    a.href = href;
    a.download = filename;
    if (elsewhere === "new-tab") {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    } else {
      a.rel = "noopener";
    }
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  if ("blob" in source) setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

// ─── iOS home-screen path ────────────────────────────────────────────────────

let latestSave = 0;
let activeLoad: AbortController | null = null;
let shownNotice: string | null = null;
let noticeCounter = 0;
// The Ready prompt's file lives here, not in the prompt's action: sonner
// keeps every toast it was ever given, so a File captured there would stay
// in memory (up to SHARE_MAX_BYTES each) until the page reloads.
let pendingFile: File | null = null;

/** Replace whatever save notice is up with a new one. */
function notice(show: (id: string) => void): string {
  if (shownNotice !== null) toast.dismiss(shownNotice);
  const id = `save-file-${++noticeCounter}`;
  shownNotice = id;
  show(id);
  return id;
}

function clearNotice(): void {
  if (shownNotice !== null) toast.dismiss(shownNotice);
  shownNotice = null;
}

type ShareNavigator = Navigator & {
  userActivation?: { isActive: boolean };
};

async function shareOnIos({ filename, source }: SaveFileRequest): Promise<void> {
  const save = ++latestSave;
  const isCurrent = () => save === latestSave;
  activeLoad?.abort();
  activeLoad = null;
  pendingFile = null;
  const ctx = { operation: "save_file_ios", filename, source: "url" in source ? "url" : "blob" };
  systemLogger.info("[save-file] ios save start", ctx);

  let blob: Blob;
  if ("blob" in source) {
    blob = source.blob;
  } else {
    notice((id) => toast.loading(`Preparing ${filename}…`, { id }));
    const controller = new AbortController();
    activeLoad = controller;
    const loaded = await loadCapped(source.url, controller);
    if (activeLoad === controller) activeLoad = null;
    if (!isCurrent()) return;
    if (loaded.kind === "too-big") {
      systemLogger.info("[save-file] ios too big", { ...ctx, bytes: loaded.bytes });
      cantSave();
      return;
    }
    if (loaded.kind === "failed") {
      systemLogger.warn("[save-file] ios load failed", { ...ctx, reason: loaded.reason });
      notice((id) => toast.error(`Couldn't load ${filename}.`, { id, duration: 5000, closeButton: true }));
      return;
    }
    blob = loaded.blob;
  }

  if (blob.size > SHARE_MAX_BYTES) {
    systemLogger.info("[save-file] ios too big", { ...ctx, bytes: blob.size });
    cantSave();
    return;
  }
  const file = new File([blob], filename, { type: shareType(blob.type, filename) });
  const nav = navigator as ShareNavigator;
  if (typeof nav.share !== "function" || typeof nav.canShare !== "function" || !nav.canShare({ files: [file] })) {
    systemLogger.info("[save-file] ios can't share", { ...ctx, type: file.type, hasShare: typeof nav.share === "function" });
    cantSave();
    return;
  }

  // The tap has expired (or there never was one): ask for a fresh one.
  if (nav.userActivation && !nav.userActivation.isActive) {
    systemLogger.info("[save-file] ios ready prompt", { ...ctx, why: "no_activation" });
    showReady(file);
    return;
  }
  clearNotice();
  const outcome = await openShareSheet(file);
  if (outcome === "not-allowed" && isCurrent()) {
    systemLogger.info("[save-file] ios ready prompt", { ...ctx, why: "not_allowed" });
    showReady(file);
  } else {
    systemLogger.info(`[save-file] ios share ${outcome}`, ctx);
  }
}

function showReady(file: File): void {
  pendingFile = file;
  const promptId = notice((id) =>
    toast.info(`Ready — tap to save ${file.name}`, {
      id,
      duration: Infinity,
      closeButton: true,
      onDismiss: () => {
        if (shownNotice === promptId) pendingFile = null;
      },
      action: {
        label: "Save",
        onClick: () => {
          const pending = pendingFile;
          pendingFile = null;
          if (shownNotice === promptId) shownNotice = null;
          if (!pending) return;
          void openShareSheet(pending).then((outcome) => {
            systemLogger.info(`[save-file] ios share from prompt ${outcome}`, {
              operation: "save_file_ios",
              filename: pending.name,
            });
            if (outcome === "not-allowed" || outcome === "failed") {
              notice((id) =>
                toast.error(`Couldn't open the share sheet for ${pending.name}.`, {
                  id,
                  duration: 5000,
                  closeButton: true,
                }),
              );
            }
          });
        },
      },
    }),
  );
}

function cantSave(): void {
  notice((id) => toast.error(CANT_SAVE_MESSAGE, { id, duration: 10_000, closeButton: true }));
}

type ShareOutcome = "shared" | "cancelled" | "not-allowed" | "failed";

async function openShareSheet(file: File): Promise<ShareOutcome> {
  try {
    await navigator.share({ files: [file] });
    return "shared";
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError") return "cancelled";
    if (name === "NotAllowedError") return "not-allowed";
    systemLogger.warn("[save-file] ios share failed", {
      operation: "save_file_ios",
      filename: file.name,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    });
    return "failed";
  }
}

// Servers label unknown files application/octet-stream, which the share
// sheet can only offer to Files; a real type lets photos go to Photos.
const TYPE_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  pdf: "application/pdf",
  txt: "text/plain",
  csv: "text/csv",
};

function shareType(type: string, filename: string): string {
  if (type && type !== "application/octet-stream") return type;
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  return TYPE_BY_EXTENSION[ext] ?? "application/octet-stream";
}

type Loaded =
  | { kind: "ok"; blob: Blob }
  | { kind: "too-big"; bytes: number }
  | { kind: "failed"; reason: string };

/**
 * Load a URL into memory, giving up as soon as it passes SHARE_MAX_BYTES,
 * when it stalls for LOAD_STALL_MS, or when a newer save aborts it.
 */
async function loadCapped(url: string, controller: AbortController): Promise<Loaded> {
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, LOAD_STALL_MS);
  };
  arm();
  try {
    // Our own server checks the client-build stamp; data:/blob: URLs and
    // other origins get a plain fetch.
    const sameOrigin = new URL(url, window.location.href).origin === window.location.origin;
    const init: RequestInit = { signal: controller.signal };
    const res = sameOrigin
      ? await stampedFetch(url, { ...init, credentials: "same-origin" })
      : await fetch(url, init);
    if (!res.ok) return { kind: "failed", reason: `http_${res.status}` };
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > SHARE_MAX_BYTES) {
      controller.abort();
      return { kind: "too-big", bytes: declared };
    }
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim();
    if (!res.body) {
      const blob = await res.blob();
      return blob.size > SHARE_MAX_BYTES ? { kind: "too-big", bytes: blob.size } : { kind: "ok", blob };
    }
    // Count as it arrives (a missing or wrong declared size can't slip past
    // the cap), and keep the stall timer fed while data flows. Peak memory
    // is about twice the file (the pieces plus the joined copy).
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      total += value.byteLength;
      if (total > SHARE_MAX_BYTES) {
        controller.abort();
        return { kind: "too-big", bytes: total };
      }
      chunks.push(value);
    }
    return { kind: "ok", blob: new Blob(chunks as BlobPart[], { type }) };
  } catch (err) {
    if (stalled) return { kind: "failed", reason: "stalled" };
    return { kind: "failed", reason: err instanceof Error ? `${err.name}: ${err.message}` : String(err) };
  } finally {
    clearTimeout(timer);
  }
}
