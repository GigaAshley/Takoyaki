/**
 * VoicePicker component unit tests.
 *
 * The voice list comes from the server (GET /voice/voices — the active TTS
 * provider's voices); the picker keeps no list of its own. Every voice is a
 * row with its own play button and a Use button; the current voice is pinned
 * above the list. A saved voice the active provider doesn't offer stays on
 * screen, greyed out with a note.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, within } from "@testing-library/react";

// ── Module mocks ──────────────────────────────────────────────────────────────

const POLLY_CATALOG = {
  voices: [
    { id: "Joanna", name: "Joanna", description: "Warm" },
    { id: "Ruth", name: "Ruth" },
    { id: "Matthew", name: "Matthew", description: "Firm" },
  ],
  defaultVoice: "Joanna",
  listError: false,
};

vi.mock("@/api/voice-api", () => ({
  SAMPLE_PHRASE: "Hello. This is how I'll sound.",
  postSpeak: vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" })),
  fetchVoiceCatalog: vi.fn(),
}));

// ── Late imports ──────────────────────────────────────────────────────────────
import { VoicePicker, SAMPLE_PHRASE, UNAVAILABLE_NOTE, LIST_ERROR_NOTE } from "./VoicePicker";
import { resetVoiceCatalogCache } from "./useVoiceCatalog";
import { postSpeak, fetchVoiceCatalog } from "@/api/voice-api";

const mockedPostSpeak = vi.mocked(postSpeak);
const mockedFetchCatalog = vi.mocked(fetchVoiceCatalog);

/** Render and wait for the server voice list to land. */
async function renderLoaded(ui: React.ReactElement) {
  const utils = render(ui);
  await waitFor(() => expect(mockedFetchCatalog).toHaveBeenCalled());
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return utils;
}

/** Let a resolved sample fetch land and start playing. */
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function rowFor(voiceId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[data-testid="voice-picker-row"][data-voice="${voiceId}"]`);
  if (!row) throw new Error(`no row for ${voiceId}`);
  return row;
}

function playButton(voiceId: string): HTMLButtonElement {
  return within(rowFor(voiceId)).getByTestId("voice-picker-play") as HTMLButtonElement;
}

function listedIds(): string[] {
  return Array.from(document.querySelectorAll('[data-testid="voice-picker-row"]')).map(
    (el) => el.getAttribute("data-voice") ?? "",
  );
}

// ── Audio + URL globals ───────────────────────────────────────────────────────

let audios: MockAudio[] = [];

class MockAudio {
  src: string;
  onended: (() => void) | null = null;
  pause = vi.fn();
  play = vi.fn(() => Promise.resolve());

  constructor(src: string) {
    this.src = src;
    audios.push(this);
  }
}

// ── Setup / teardown ──────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  resetVoiceCatalogCache();
  mockedFetchCatalog.mockResolvedValue(POLLY_CATALOG);
  audios = [];
  vi.stubGlobal("Audio", MockAudio);
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:mock-voice-url"),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("VoicePicker — the list", () => {
  it("pins the current voice on top and lists the default row then every other voice", async () => {
    await renderLoaded(<VoicePicker value="Ruth" onChange={vi.fn()} defaultLabel="Role's voice" />);

    const current = screen.getByTestId("voice-picker-current");
    expect(current.getAttribute("data-voice")).toBe("Ruth");
    expect(current.textContent).toContain("Current");
    expect(within(current).queryByTestId("voice-picker-use")).toBeNull();
    expect(listedIds()).toEqual(["", "Joanna", "Matthew"]);
    expect(rowFor("").textContent).toContain("Role's voice");
  });

  it("shows each voice's description under its name", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} defaultDescription="The voice the role uses" />);

    expect(rowFor("Joanna").textContent).toBe("JoannaWarmUse");
    expect(screen.getByTestId("voice-picker-current").textContent).toContain("The voice the role uses");
  });

  it("the current row moves when the saved value changes", async () => {
    const { rerender } = await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    expect(screen.getByTestId("voice-picker-current").getAttribute("data-voice")).toBe("");

    rerender(<VoicePicker value="Matthew" onChange={vi.fn()} />);
    expect(screen.getByTestId("voice-picker-current").getAttribute("data-voice")).toBe("Matthew");
    expect(listedIds()).toEqual(["", "Joanna", "Ruth"]);
  });
});

describe("VoicePicker — playing samples", () => {
  it("plays a row's voice with the sample phrase and never changes the saved voice", async () => {
    const onChange = vi.fn();
    await renderLoaded(<VoicePicker value="" onChange={onChange} />);

    fireEvent.click(playButton("Matthew"));
    await flush();

    expect(SAMPLE_PHRASE).toBe("Hello. This is how I'll sound.");
    expect(mockedPostSpeak).toHaveBeenCalledWith(SAMPLE_PHRASE, ["Matthew"], expect.any(AbortSignal));
    expect(audios[0]?.play).toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("the default row plays what it resolves to", async () => {
    await renderLoaded(<VoicePicker value="Ruth" onChange={vi.fn()} defaultVoices={["Matthew", "Joanna"]} />);

    fireEvent.click(playButton(""));
    await flush();
    expect(mockedPostSpeak).toHaveBeenCalledWith(SAMPLE_PHRASE, ["Matthew", "Joanna"], expect.any(AbortSignal));
  });

  it("the current voice can be played too", async () => {
    await renderLoaded(<VoicePicker value="Ruth" onChange={vi.fn()} />);

    fireEvent.click(within(screen.getByTestId("voice-picker-current")).getByTestId("voice-picker-play"));
    await flush();
    expect(mockedPostSpeak).toHaveBeenCalledWith(SAMPLE_PHRASE, ["Ruth"], expect.any(AbortSignal));
  });

  it("spins while fetching, then becomes a stop button that stops it", async () => {
    let resolveSpeak!: (b: Blob) => void;
    mockedPostSpeak.mockImplementationOnce(() => new Promise<Blob>((r) => { resolveSpeak = r; }));
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    expect(within(rowFor("Joanna")).getByTestId("voice-picker-play-spinner")).toBeTruthy();
    expect(playButton("Joanna").getAttribute("aria-busy")).toBe("true");

    await act(async () => {
      resolveSpeak(new Blob([new Uint8Array([1])], { type: "audio/wav" }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(within(rowFor("Joanna")).queryByTestId("voice-picker-play-spinner")).toBeNull();
    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Stop Joanna");

    fireEvent.click(playButton("Joanna"));
    expect(audios[0].pause).toHaveBeenCalled();
    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Play Joanna again");
    expect(mockedPostSpeak).toHaveBeenCalledTimes(1);
  });

  it("pressing a row again while it's still fetching cancels it", async () => {
    let resolveSpeak!: (b: Blob) => void;
    mockedPostSpeak.mockImplementationOnce(() => new Promise<Blob>((r) => { resolveSpeak = r; }));
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    fireEvent.click(playButton("Joanna"));
    await act(async () => {
      resolveSpeak(new Blob([new Uint8Array([1])], { type: "audio/wav" }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(mockedPostSpeak).toHaveBeenCalledTimes(1);
    expect(audios).toHaveLength(0);
    expect(playButton("Joanna").getAttribute("data-played")).toBeNull();
  });

  it("starting another voice stops the one playing", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    await flush();
    fireEvent.click(playButton("Ruth"));
    await flush();

    expect(audios[0].pause).toHaveBeenCalled();
    expect(audios[1].play).toHaveBeenCalled();
    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Play Joanna again");
    expect(playButton("Ruth").getAttribute("aria-label")).toBe("Stop Ruth");
  });

  it("a slow sample that was superseded never plays over the newer one", async () => {
    let resolveFirst!: (b: Blob) => void;
    mockedPostSpeak.mockImplementationOnce(() => new Promise<Blob>((r) => { resolveFirst = r; }));
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    fireEvent.click(playButton("Ruth"));
    await flush();
    await act(async () => {
      resolveFirst(new Blob([new Uint8Array([1])], { type: "audio/wav" }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(audios).toHaveLength(1);
    expect(playButton("Ruth").getAttribute("aria-label")).toBe("Stop Ruth");
    expect(playButton("Joanna").getAttribute("data-played")).toBeNull();
  });

  it("goes back to play when the sample finishes", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    await flush();
    act(() => audios[0].onended?.());

    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Play Joanna again");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-url");
  });

  it("a failed sample shows a notice, clears the spinner and isn't marked played", async () => {
    const { toast } = await import("sonner");
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "id");
    mockedPostSpeak.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }));
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));

    await waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith("Couldn't speak this message", {
        description: "The voice service is unavailable.",
      }),
    );
    expect(within(rowFor("Joanna")).queryByTestId("voice-picker-play-spinner")).toBeNull();
    expect(playButton("Joanna").getAttribute("data-played")).toBeNull();
    expect(audios).toHaveLength(0);
  });
});

describe("VoicePicker — stopping and failures", () => {
  it("stopping cancels the sample request", async () => {
    mockedPostSpeak.mockImplementationOnce(() => new Promise<Blob>(() => {}));
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    const signal = mockedPostSpeak.mock.calls[0][2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    fireEvent.click(playButton("Joanna"));
    expect(signal.aborted).toBe(true);
  });

  it("switching voices and closing the list cancel the request too", async () => {
    mockedPostSpeak
      .mockImplementationOnce(() => new Promise<Blob>(() => {}))
      .mockImplementationOnce(() => new Promise<Blob>(() => {}));
    const { unmount } = await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    fireEvent.click(playButton("Ruth"));
    const [first, second] = mockedPostSpeak.mock.calls.map((c) => c[2] as AbortSignal);
    expect(first.aborted).toBe(true);
    expect(second.aborted).toBe(false);
    unmount();
    expect(second.aborted).toBe(true);
  });

  it("a sample that fails after it was stopped raises no notice", async () => {
    const { toast } = await import("sonner");
    const errorSpy = vi.spyOn(toast, "error").mockImplementation(() => "id");
    let rejectSpeak!: (e: unknown) => void;
    mockedPostSpeak.mockImplementationOnce(() => new Promise<Blob>((_, rej) => { rejectSpeak = rej; }));
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);

    fireEvent.click(playButton("Joanna"));
    fireEvent.click(playButton("Ruth"));
    await act(async () => {
      rejectSpeak(Object.assign(new Error("unavailable"), { status: 503 }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a sample the browser won't play isn't marked played", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    class RefusingAudio extends MockAudio {
      play = vi.fn(() => Promise.reject(new Error("NotAllowedError")));
    }
    vi.stubGlobal("Audio", RefusingAudio);

    fireEvent.click(playButton("Joanna"));
    await flush();

    expect(playButton("Joanna").getAttribute("data-played")).toBeNull();
    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Play Joanna");
  });

  it("an audio error mid-playback puts the button back to play", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    fireEvent.click(playButton("Joanna"));
    await flush();
    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Stop Joanna");

    act(() => (audios[0] as unknown as { onerror: () => void }).onerror());
    expect(playButton("Joanna").getAttribute("aria-label")).toBe("Play Joanna again");
  });
});

describe("VoicePicker — the played look", () => {
  it("a played voice keeps its played look while the list stays open", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    expect(playButton("Joanna").getAttribute("data-played")).toBeNull();

    fireEvent.click(playButton("Joanna"));
    await flush();
    fireEvent.click(playButton("Ruth"));
    await flush();

    expect(playButton("Joanna").getAttribute("data-played")).toBe("true");
    expect(playButton("Ruth").getAttribute("data-played")).toBe("true");
    expect(playButton("Matthew").getAttribute("data-played")).toBeNull();
  });

  it("closing the list forgets what was played", async () => {
    const { unmount } = await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    fireEvent.click(playButton("Joanna"));
    await flush();
    unmount();

    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    expect(playButton("Joanna").getAttribute("data-played")).toBeNull();
  });

  it("closing the list stops the sample playing", async () => {
    const { unmount } = await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    fireEvent.click(playButton("Joanna"));
    await flush();
    unmount();

    expect(audios[0].pause).toHaveBeenCalled();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-voice-url");
  });

  it("closing the list while a sample is still fetching keeps it from playing", async () => {
    let resolveSpeak!: (b: Blob) => void;
    mockedPostSpeak.mockImplementationOnce(() => new Promise<Blob>((r) => { resolveSpeak = r; }));
    const { unmount } = await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    fireEvent.click(playButton("Joanna"));
    unmount();
    await act(async () => {
      resolveSpeak(new Blob([new Uint8Array([1])], { type: "audio/wav" }));
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(audios).toHaveLength(0);
  });
});

describe("VoicePicker — choosing", () => {
  it("Use saves that voice", async () => {
    const onChange = vi.fn();
    await renderLoaded(<VoicePicker value="Joanna" onChange={onChange} />);

    fireEvent.click(within(rowFor("Ruth")).getByTestId("voice-picker-use"));
    expect(onChange).toHaveBeenCalledWith("Ruth");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("Use on the default row saves the empty value", async () => {
    const onChange = vi.fn();
    await renderLoaded(<VoicePicker value="Joanna" onChange={onChange} />);

    fireEvent.click(screen.getByLabelText("Use Default"));
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("after Use, focus follows the chosen voice to the top when the list stays", async () => {
    const onChange = vi.fn();
    const { rerender } = await renderLoaded(<VoicePicker value="" onChange={onChange} />);

    const useRuth = within(rowFor("Ruth")).getByTestId("voice-picker-use");
    useRuth.focus();
    fireEvent.click(useRuth);
    rerender(<VoicePicker value="Ruth" onChange={onChange} />);

    const current = screen.getByTestId("voice-picker-current");
    expect(document.activeElement).toBe(within(current).getByTestId("voice-picker-play"));
  });

  it("after Use, focus waits for a host that disables the list while saving", async () => {
    const onChange = vi.fn();
    const { rerender } = await renderLoaded(<VoicePicker value="" onChange={onChange} />);

    fireEvent.click(within(rowFor("Ruth")).getByTestId("voice-picker-use"));
    rerender(<VoicePicker value="Ruth" onChange={onChange} disabled />);
    rerender(<VoicePicker value="Ruth" onChange={onChange} />);

    const current = screen.getByTestId("voice-picker-current");
    expect(document.activeElement).toBe(within(current).getByTestId("voice-picker-play"));
  });

  it("Use stops a sample that's playing", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} />);
    fireEvent.click(playButton("Ruth"));
    await flush();

    fireEvent.click(within(rowFor("Ruth")).getByTestId("voice-picker-use"));
    expect(audios[0].pause).toHaveBeenCalled();
  });

  it("disabled turns off playing and choosing", async () => {
    await renderLoaded(<VoicePicker value="" onChange={vi.fn()} disabled />);

    for (const b of screen.getAllByTestId("voice-picker-play")) expect((b as HTMLButtonElement).disabled).toBe(true);
    for (const b of screen.getAllByTestId("voice-picker-use")) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("VoicePicker — a voice or list the service can't give", () => {
  const OPENAI_CATALOG = {
    voices: [{ id: "marin", name: "Marin" }, { id: "nova", name: "Nova" }],
    defaultVoice: "marin",
    labels: { Joanna: "Joanna", marin: "Marin", nova: "Nova" },
    listError: false,
  };

  it("an unavailable saved voice stays pinned, greyed, with the note and nothing to play", async () => {
    mockedFetchCatalog.mockResolvedValue(OPENAI_CATALOG);
    await renderLoaded(<VoicePicker value="Joanna" onChange={vi.fn()} />);

    const current = screen.getByTestId("voice-picker-current");
    expect(current.getAttribute("data-voice")).toBe("Joanna");
    expect(current.getAttribute("data-unavailable")).toBe("true");
    expect(current.textContent).toContain("Joanna");
    expect(screen.getByTestId("voice-picker-unavailable-note").textContent).toBe(UNAVAILABLE_NOTE);
    expect(within(current).queryByTestId("voice-picker-play")).toBeNull();
    expect(listedIds()).toEqual(["", "marin", "nova"]);
  });

  it("the host can word the unavailable note itself", async () => {
    mockedFetchCatalog.mockResolvedValue(OPENAI_CATALOG);
    await renderLoaded(<VoicePicker value="Joanna" onChange={vi.fn()} unavailableNote="Replies use Marin" />);

    expect(screen.getByTestId("voice-picker-unavailable-note").textContent).toBe("Replies use Marin");
  });

  it("list fetch failure: the saved voice still shows by name, an error line, nothing to choose", async () => {
    mockedFetchCatalog.mockResolvedValue({ voices: [], defaultVoice: "SAz9YHcvj6GT2YYXdXww", listError: true });
    await renderLoaded(<VoicePicker value="EXAVITQu4vr4xnSDxMaL" onChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByTestId("voice-picker-list-error").textContent).toBe(LIST_ERROR_NOTE));
    // Never the raw provider code on screen.
    expect(screen.getByTestId("voice-picker-current").textContent).toContain("Saved voice");
    expect(screen.getByTestId("voice-picker-current").textContent).not.toContain("EXAVITQu4vr4xnSDxMaL");
    expect(screen.queryByTestId("voice-picker-list")).toBeNull();
    expect(screen.queryByTestId("voice-picker-unavailable-note")).toBeNull();
  });

  it("while the list loads: the saved voice shows, nothing to choose yet", async () => {
    mockedFetchCatalog.mockImplementation(() => new Promise(() => {}));
    render(<VoicePicker value="Joanna" onChange={vi.fn()} />);

    expect(screen.getByTestId("voice-picker-loading")).toBeTruthy();
    expect(screen.getByTestId("voice-picker-current")).toBeTruthy();
    expect(screen.queryAllByTestId("voice-picker-use")).toHaveLength(0);
    // Until the list says the service has it, playing could quietly sound
    // like the service's default instead — so no play button yet.
    expect(screen.queryAllByTestId("voice-picker-play")).toHaveLength(0);
  });

  it("while the list loads, the default row can still be played", async () => {
    mockedFetchCatalog.mockImplementation(() => new Promise(() => {}));
    render(<VoicePicker value="" onChange={vi.fn()} />);

    expect(screen.getAllByTestId("voice-picker-play")).toHaveLength(1);
  });
});
