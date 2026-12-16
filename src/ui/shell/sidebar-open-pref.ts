// Whether the desktop sidebar is open or collapsed in THIS page, so a refresh
// brings it back the same way — alongside the open conversations, which also
// come back per page. Kept in sessionStorage: it survives a reload of this
// browser tab but isn't shared with other tabs or fresh windows, which start
// open as before. Only desktop toggles are recorded: the narrow-window
// auto-close and the touch list screen drive the sidebar themselves.

const STORAGE_KEY = "skynet_sidebarOpen";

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
