/**
 * PreferencesVoicePane tests — Phase 137 Plan 03 Task 1
 *
 * Covers all 6 acceptance cases:
 *   1. The saved fallbackVoice is the pinned current row
 *   2. fallbackVoice=null makes the "Default" row current
 *   3. Use fires saveUserPreferences with the new voice
 *   4. Use on "Default" saves null, not empty string
 *   5. Failed save reverts local state and surfaces inline error
 *   6. No debounce — PUT fires within the same Use click's task-tick
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PreferencesVoicePane, SPEED_SAVE_DEBOUNCE_MS } from "./PreferencesVoicePane";
import type { UserPreferences } from "@/api/open-tabs-api";

// Mock saveUserPreferences from open-tabs-api
vi.mock("@/api/open-tabs-api", () => ({
  saveUserPreferences: vi.fn(),
}));

// VoicePicker loads the active TTS provider's voice list from the server.
vi.mock("@/api/voice-api", () => ({
  SAMPLE_PHRASE: "Hi, this is your voice.",
  postSpeak: vi.fn(async () => new Blob([], { type: "audio/wav" })),
  fetchVoiceCatalog: vi.fn(async () => ({
    voices: ["Danielle", "Joanna", "Ruth", "Salli", "Tiffany", "Matthew", "Stephen"].map((id) => ({ id, name: id })),
    defaultVoice: "Joanna",
    listError: false,
  })),
}));

import { saveUserPreferences } from "@/api/open-tabs-api";
import { fetchVoiceCatalog } from "@/api/voice-api";
import { resetVoiceCatalogCache } from "./pickers/useVoiceCatalog";

const mockSave = saveUserPreferences as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockSave.mockResolvedValue(undefined);
});

function makePrefs(partial: Partial<UserPreferences> = {}): UserPreferences {
  return { fallbackVoice: null, ...partial };
}

function currentVoice(): string | null {
  return screen.getByTestId("voice-picker-current").getAttribute("data-voice");
}

describe("PreferencesVoicePane", () => {
  beforeEach(() => resetVoiceCatalogCache());

  it("case 1: the saved fallbackVoice is the current row, the list sits in the page", async () => {
    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ fallbackVoice: "Ruth" })}
      />,
    );

    expect(currentVoice()).toBe("Ruth");
    // Inline, in a box that scrolls on its own rather than stretching the page.
    const list = await screen.findByTestId("voice-picker-list");
    expect(list.className).toContain("max-h-[480px]");
    expect(list.className).toContain("overflow-y-auto");
  });

  it("case 2: fallbackVoice=null makes the Default row current", () => {
    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ fallbackVoice: null })}
      />,
    );

    expect(currentVoice()).toBe("");
    expect(screen.getByTestId("voice-picker-current").textContent).toContain("Default");
  });

  it("case 3: Use fires saveUserPreferences with the new voice; playing saves nothing", async () => {
    const user = userEvent.setup();

    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ fallbackVoice: null })}
      />,
    );

    await user.click(await screen.findByLabelText("Play Joanna"));
    expect(mockSave).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText("Use Joanna"));

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockSave).toHaveBeenCalledWith({ fallbackVoice: "Joanna" });
    });
    // The list stays and the highlight moves.
    expect(currentVoice()).toBe("Joanna");
    expect(screen.getByTestId("voice-picker-list")).toBeTruthy();
  });

  it("case 3b: after Use, keyboard focus lands on the chosen voice once it's saved", async () => {
    const user = userEvent.setup();
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ fallbackVoice: null })} />);

    await user.click(await screen.findByLabelText("Use Joanna"));

    const current = screen.getByTestId("voice-picker-current");
    await waitFor(() => expect(document.activeElement).toBe(within(current).getByTestId("voice-picker-play")));
  });

  it("case 4: Use on Default saves null not empty string", async () => {
    const user = userEvent.setup();

    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ fallbackVoice: "Ruth" })}
      />,
    );

    await user.click(await screen.findByLabelText("Use Default"));

    await waitFor(() => {
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockSave).toHaveBeenCalledWith({ fallbackVoice: null });
    });
  });

  it("case 5: failed save reverts local state and surfaces inline error", async () => {
    const user = userEvent.setup();
    mockSave.mockRejectedValueOnce(new Error("Network error"));

    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ fallbackVoice: "Ruth" })}
      />,
    );

    await user.click(await screen.findByLabelText("Use Joanna"));

    await waitFor(() => {
      // Should revert to previous value
      expect(currentVoice()).toBe("Ruth");
      // Should show inline error
      const errorEl = screen.getByTestId("preferences-voice-error");
      expect(errorEl.textContent).toBeTruthy();
    });
  });

  it("case 6: no debounce — PUT fires within the same Use click's task-tick", async () => {
    const user = userEvent.setup();

    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ fallbackVoice: null })}
      />,
    );

    await user.click(await screen.findByLabelText("Use Matthew"));

    // Mock was called immediately (no debounce after Use).
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave).toHaveBeenCalledWith({ fallbackVoice: "Matthew" });
  });
});

describe("PreferencesVoicePane — speed slider", () => {
  it("speed 1: renders the saved speed, or 1× when unset", () => {
    const { unmount } = render(
      <PreferencesVoicePane userId="user1" userPrefs={makePrefs({ ttsPlaybackRate: 1.25 })} />,
    );
    expect((screen.getByTestId("preferences-voice-speed") as HTMLInputElement).value).toBe("1.25");
    expect(screen.getByTestId("preferences-voice-speed-value").textContent).toBe("1.25×");
    unmount();

    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    expect(screen.getByTestId("preferences-voice-speed-value").textContent).toBe("1×");
  });

  it("speed 2: spans 0.25×–4× in 0.05 steps", () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    const slider = screen.getByTestId("preferences-voice-speed") as HTMLInputElement;
    expect(slider.min).toBe("0.25");
    expect(slider.max).toBe("4");
    expect(slider.step).toBe("0.05");
  });

  it("speed 3: a burst of changes saves once, after the debounce, with the final value", async () => {
    vi.useFakeTimers();
    try {
      const onChanged = vi.fn();
      render(
        <PreferencesVoicePane userId="user1" userPrefs={makePrefs()} onUserPrefsChanged={onChanged} />,
      );
      const slider = screen.getByTestId("preferences-voice-speed");
      fireEvent.change(slider, { target: { value: "1.5" } });
      fireEvent.change(slider, { target: { value: "2.75" } });
      expect(screen.getByTestId("preferences-voice-speed-value").textContent).toBe("2.75×");
      expect(mockSave).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(SPEED_SAVE_DEBOUNCE_MS);
      });
      expect(mockSave).toHaveBeenCalledTimes(1);
      expect(mockSave).toHaveBeenCalledWith({ ttsPlaybackRate: 2.75 });
      expect(onChanged).toHaveBeenCalledWith({ ttsPlaybackRate: 2.75 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("speed 4: Reset saves null so the user tracks the 1× default", async () => {
    vi.useFakeTimers();
    try {
      render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ ttsPlaybackRate: 1.25 })} />);
      fireEvent.click(screen.getByTestId("preferences-voice-speed-reset"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SPEED_SAVE_DEBOUNCE_MS);
      });
      expect(mockSave).toHaveBeenCalledWith({ ttsPlaybackRate: null });
      expect(screen.getByTestId("preferences-voice-speed-value").textContent).toBe("1×");
    } finally {
      vi.useRealTimers();
    }
  });

  it("speed 5: failed save reverts to the last saved speed and shows an inline error", async () => {
    vi.useFakeTimers();
    try {
      mockSave.mockRejectedValueOnce(new Error("boom"));
      render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ ttsPlaybackRate: 1.25 })} />);
      fireEvent.change(screen.getByTestId("preferences-voice-speed"), { target: { value: "3" } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SPEED_SAVE_DEBOUNCE_MS);
      });
      expect(screen.getByTestId("preferences-voice-speed-value").textContent).toBe("1.25×");
      expect(screen.getByTestId("preferences-voice-speed-error")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PreferencesVoicePane — a saved voice the service doesn't have", () => {
  beforeEach(() => resetVoiceCatalogCache());
  afterEach(() => resetVoiceCatalogCache());

  it("says so on the saved voice's row, naming the voice that plays instead", async () => {
    vi.mocked(fetchVoiceCatalog).mockResolvedValueOnce({
      voices: [
        { id: "marin", name: "Marin" },
        { id: "cedar", name: "Cedar" },
      ],
      defaultVoice: "marin",
      listError: false,
      labels: { Matthew: "Matthew" },
    });
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ fallbackVoice: "Matthew" })} />);
    const note = await screen.findByTestId("voice-picker-unavailable-note");
    expect(note.textContent).toBe("Not available on the current voice service, so replies use Marin");
    // The saved voice stays current, greyed, not shown as if in use.
    const current = screen.getByTestId("voice-picker-current");
    expect(current.getAttribute("data-unavailable")).toBe("true");
    expect(current.textContent).toContain("Matthew");
  });

  it("says nothing when the saved voice is available", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ fallbackVoice: "Ruth" })} />);
    await screen.findByTestId("voice-picker-list");
    expect(screen.queryByTestId("voice-picker-unavailable-note")).toBeNull();
  });
});

describe("PreferencesVoicePane — voice mode: when to send", () => {
  it("is a radio group of the two choices", () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    const group = screen.getByRole("radiogroup", { name: "Voice mode sends what you said" });
    expect(group.getAttribute("data-testid")).toBe("preferences-voice-mode-turn");
    expect(group.querySelectorAll("input[type=radio]")).toHaveLength(2);
  });

  it("defaults to 'after a pause' with no phrase box", () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    expect((screen.getByTestId("preferences-voice-mode-turn-timed") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId("preferences-voice-mode-phrase")).toBeNull();
    expect((screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement).value).toBe("3");
    expect(screen.getByText("3 seconds of silence sends it.")).toBeTruthy();
  });

  it("choosing 'when I say a phrase' saves it and shows the phrase prefilled with 'over'", async () => {
    const onUserPrefsChanged = vi.fn();
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} onUserPrefsChanged={onUserPrefsChanged} />);
    fireEvent.click(screen.getByTestId("preferences-voice-mode-turn-phrase"));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModeEndOfTurn: "phrase" }));
    expect(onUserPrefsChanged).toHaveBeenCalledWith({ voiceModeEndOfTurn: "phrase" });
    expect((screen.getByTestId("preferences-voice-mode-phrase") as HTMLInputElement).value).toBe("over");
  });

  it("switching back to 'after a pause' stores null (the default)", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModeEndOfTurn: "phrase" })} />);
    fireEvent.click(screen.getByTestId("preferences-voice-mode-turn-timed"));
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModeEndOfTurn: null }));
  });

  it("saves a custom phrase on blur, trimmed", async () => {
    const onUserPrefsChanged = vi.fn();
    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ voiceModeEndOfTurn: "phrase" })}
        onUserPrefsChanged={onUserPrefsChanged}
      />,
    );
    const input = screen.getByTestId("preferences-voice-mode-phrase") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  over and out " } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModeSendPhrase: "over and out" }));
    expect(onUserPrefsChanged).toHaveBeenCalledWith({ voiceModeSendPhrase: "over and out" });
  });

  it("a blank phrase falls back to the default without an extra save", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModeEndOfTurn: "phrase" })} />);
    const input = screen.getByTestId("preferences-voice-mode-phrase") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.blur(input);
    await waitFor(() => expect(input.value).toBe("over"));
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("rejects a phrase with no letters and keeps the saved one", async () => {
    render(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ voiceModeEndOfTurn: "phrase", voiceModeSendPhrase: "over and out" })}
      />,
    );
    const input = screen.getByTestId("preferences-voice-mode-phrase") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "!!!" } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByTestId("preferences-voice-mode-turn-error")).toBeTruthy());
    expect(input.value).toBe("over and out");
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("saves an edited phrase if the pane closes before the box loses focus", async () => {
    const { unmount } = render(
      <PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModeEndOfTurn: "phrase" })} />,
    );
    fireEvent.change(screen.getByTestId("preferences-voice-mode-phrase"), { target: { value: "that's all" } });
    unmount();
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModeSendPhrase: "that's all" }));
  });

  it("reverts the choice and shows an error when the save fails", async () => {
    mockSave.mockRejectedValueOnce(new Error("nope"));
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    fireEvent.click(screen.getByTestId("preferences-voice-mode-turn-phrase"));
    await waitFor(() => expect(screen.getByTestId("preferences-voice-mode-turn-error")).toBeTruthy());
    expect((screen.getByTestId("preferences-voice-mode-turn-timed") as HTMLInputElement).checked).toBe(true);
  });
});

describe("PreferencesVoicePane — voice mode: pause length", () => {
  it("shows the saved pause and hides the box in phrase mode", () => {
    const { rerender } = render(
      <PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 7 })} />,
    );
    expect((screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement).value).toBe("7");
    expect(screen.getByText("7 seconds of silence sends it.")).toBeTruthy();
    rerender(
      <PreferencesVoicePane
        userId="user1"
        userPrefs={makePrefs({ voiceModePauseSeconds: 7, voiceModeEndOfTurn: "phrase" })}
      />,
    );
    expect(screen.queryByTestId("preferences-voice-mode-pause")).toBeNull();
  });

  it("saves a new pause on blur and updates the description", async () => {
    const onUserPrefsChanged = vi.fn();
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} onUserPrefsChanged={onUserPrefsChanged} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "30" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModePauseSeconds: 30 }));
    expect(onUserPrefsChanged).toHaveBeenCalledWith({ voiceModePauseSeconds: 30 });
    await waitFor(() => expect(screen.getByText("30 seconds of silence sends it.")).toBeTruthy());
  });

  it("stores the default (3) as null", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 10 })} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "3" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModePauseSeconds: null }));
  });

  it("snaps a pause under 2 seconds up to 2 with a note", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModePauseSeconds: 2 }));
    expect(input.value).toBe("2");
    expect(screen.getByTestId("preferences-voice-mode-pause-note").textContent).toMatch(/shortest pause is 2 seconds/);
  });

  it("caps a pause at an hour with a note", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "99999" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModePauseSeconds: 3600 }));
    expect(screen.getByTestId("preferences-voice-mode-pause-note").textContent).toMatch(/an hour/);
  });

  it("rounds a fractional pause to whole seconds", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "4.6" } });
    fireEvent.blur(input);
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModePauseSeconds: 5 }));
  });

  it("a blank pause puts the saved one back without a save", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 10 })} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await waitFor(() => expect(input.value).toBe("10"));
    expect(mockSave).not.toHaveBeenCalled();
    expect(screen.queryByTestId("preferences-voice-mode-turn-error")).toBeNull();
  });

  it("text the browser can't read as a number keeps the saved pause and says so", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 10 })} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    // Browsers report "" plus validity.badInput for unreadable text in a number box.
    Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByTestId("preferences-voice-mode-turn-error").textContent).toMatch(/number of seconds/));
    expect(input.value).toBe("10");
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("text the browser can't read isn't saved when the pane closes", async () => {
    const { unmount } = render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 10 })} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
    fireEvent.change(input, { target: { value: "" } });
    unmount();
    await Promise.resolve();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("an earlier error doesn't hide the minimum note", async () => {
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 2 })} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: "1" } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByTestId("preferences-voice-mode-pause-note")).toBeTruthy());
    expect(screen.queryByTestId("preferences-voice-mode-turn-error")).toBeNull();
  });

  it("saves an edited pause if the pane closes before the box loses focus", async () => {
    const { unmount } = render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs()} />);
    fireEvent.change(screen.getByTestId("preferences-voice-mode-pause"), { target: { value: "12" } });
    unmount();
    await waitFor(() => expect(mockSave).toHaveBeenCalledWith({ voiceModePauseSeconds: 12 }));
  });

  it("reverts and shows an error when the save fails", async () => {
    mockSave.mockRejectedValueOnce(new Error("nope"));
    render(<PreferencesVoicePane userId="user1" userPrefs={makePrefs({ voiceModePauseSeconds: 6 })} />);
    const input = screen.getByTestId("preferences-voice-mode-pause") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.blur(input);
    await waitFor(() => expect(screen.getByTestId("preferences-voice-mode-turn-error")).toBeTruthy());
    expect(input.value).toBe("6");
    expect(screen.getByText("6 seconds of silence sends it.")).toBeTruthy();
  });
});
