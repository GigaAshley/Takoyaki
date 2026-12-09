/**
 * Preferences → Conversations: the Show prompt-cache timer switch — off by
 * default, saved to the account as it changes, put back when a save fails.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

const save = vi.fn();
vi.mock("@/api/open-tabs-api", () => ({
  saveUserPreferences: (prefs: unknown) => save(prefs),
}));

import { PreferencesConversationsPane } from "./PreferencesConversationsPane";
const sw = () => screen.getByTestId("preferences-prompt-cache-timer") as HTMLInputElement;

describe("PreferencesConversationsPane", () => {
  afterEach(() => save.mockReset());

  it("is off by default and says what the timer is", () => {
    render(<PreferencesConversationsPane userPrefs={{}} />);
    expect(sw().checked).toBe(false);
    expect(screen.getByText("Show prompt-cache timer")).toBeTruthy();
    expect(screen.getByText(/12 ticks for the 1-hour cache, 5 for the 5-minute one/)).toBeTruthy();
  });

  it("switching on saves it to the account and tells the app", async () => {
    save.mockResolvedValue(undefined);
    const changed = vi.fn();
    render(<PreferencesConversationsPane userPrefs={{}} onUserPrefsChanged={changed} />);
    fireEvent.click(sw());
    await waitFor(() => expect(changed).toHaveBeenCalledWith({ promptCacheTimer: true }));
    expect(save).toHaveBeenCalledWith({ promptCacheTimer: true });
    expect(sw().checked).toBe(true);
  });

  it("a failed save puts the switch back and says so", async () => {
    save.mockImplementation(() => Promise.reject(new Error("boom")));
    const changed = vi.fn();
    render(<PreferencesConversationsPane userPrefs={{ promptCacheTimer: true }} onUserPrefsChanged={changed} />);
    expect(sw().checked).toBe(true);
    fireEvent.click(sw());
    await waitFor(() => expect(screen.getByTestId("preferences-conversations-error")).toBeTruthy());
    expect(sw().checked).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });
});
