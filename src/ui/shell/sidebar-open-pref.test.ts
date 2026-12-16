import { describe, it, expect, beforeEach } from "vitest";
import { readSidebarOpenPref, writeSidebarOpenPref, clearInheritedSidebarState } from "./sidebar-open-pref";

describe("sidebar open state per page", () => {
  beforeEach(() => sessionStorage.removeItem("skynet_sidebarOpen"));

  it("defaults to open when nothing is saved", () => {
    expect(readSidebarOpenPref()).toBe(true);
  });

  it("remembers a collapse and a re-open", () => {
    writeSidebarOpenPref(false);
    expect(readSidebarOpenPref()).toBe(false);
    writeSidebarOpenPref(true);
    expect(readSidebarOpenPref()).toBe(true);
  });

  it("treats an unreadable value as open", () => {
    sessionStorage.setItem("skynet_sidebarOpen", "garbage");
    expect(readSidebarOpenPref()).toBe(true);
  });

  it("a new window opened from the app (only=1) starts open, not inherited", () => {
    writeSidebarOpenPref(false);
    window.location.hash = "#tab=tmux:h:s&only=1";
    clearInheritedSidebarState();
    expect(readSidebarOpenPref()).toBe(true);
    window.location.hash = "";
  });

  it("a plain refresh keeps the page's state", () => {
    writeSidebarOpenPref(false);
    window.location.hash = "#tab=tmux:h:s";
    clearInheritedSidebarState();
    expect(readSidebarOpenPref()).toBe(false);
    window.location.hash = "";
  });
});
