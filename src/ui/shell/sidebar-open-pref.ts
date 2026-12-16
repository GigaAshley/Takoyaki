// Whether the desktop sidebar is open or collapsed in THIS page, so a refresh
// brings it back the same way — alongside the open conversations, which also
// come back per page. Kept in sessionStorage: it survives a reload of this
// browser tab but isn't shared with other tabs or fresh windows, which start
// open as before. Only desktop toggles are recorded: the narrow-window
// auto-close and the touch list screen drive the sidebar themselves.

const STORAGE_KEY = "skynet_sidebarOpen";

// Open/Move-to-new-window opens without `noopener`, so the child inherits the
// opener's sessionStorage; its URL carries `only=1`. Start that window fresh
// (same guard as the conversation store's active set). Called from main.tsx
// at startup, beside snapshotPendingTab, before anything rewrites the URL.
export function clearInheritedSidebarState(): void {
  try {
    const hash = window.location.hash.replace(/^#/, "");
    if (new URLSearchParams(hash).get("only") === "1") {
      sessionStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // No window/storage — nothing inherited to clear.
  }
}

/** This page's last state; open when nothing (or something unreadable) is saved. */
export function readSidebarOpenPref(): boolean {
  try {
    return sessionStorage.getItem(STORAGE_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeSidebarOpenPref(open: boolean): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, open ? "1" : "0");
  } catch {
    // Storage blocked — the sidebar still works, it just won't survive a refresh.
  }
}
