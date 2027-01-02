// shape-voice-follows-played-bubble — playing a message in another
// conversation while voice mode is on moves voice mode to that conversation.
// Harness copied from ComposeBox.voice-mode.test.tsx (audio stubs, VAD level),
// with two panes each providing their own voice-mode slot the way PrettyView
// does, and a bare speak button standing in for a message bubble.
//
// Original header:
// 2026-10-06 — integration tests for hands-free voice mode on the ComposeBox.
// 2026-10-09: voice mode moved off the mic long-press onto its own button in
// the aux row (left of Stop); the status pill was folded into that button,
// which widens into a chip (phase + label, × to end) while voice mode is on.
// The user's requirement still holds: voice mode must not take over anything
// it doesn't have to — e.g. paste into the compose box and hit Send while
// voice mode is on.
//
// Audio stack stubs mirror ComposeBox.hold-to-mic.test.tsx, plus an
// AudioContext/AnalyserNode whose level the test drives for VAD.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { __resetKeptRecordingsForTests } from "./kept-recordings";
import { __resetKeptRecordingRetriesForTests } from "./useKeptRecordings";
import { __resetSpokenNoticeForTests } from "./spoken-notice";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import type { ComposeBoxProps } from "./ComposeBox";
import { KEPT_NOTICE_PART, LOST_PIECE_MARKER, PIECE_GAP_MS, TIMED_END_MS } from "./useVoiceMode";
import { appendVoiceLabel } from "./voice-label";
import { useRef } from "react";
import { __resetVoiceModeRegistryForTests, VoiceModePaneContext, type VoiceModePaneSlot } from "./voice-mode-registry";
import { useSpeakPlayback } from "./useSpeakPlayback";
import { ChatMessage } from "./ChatMessage";
import { clearCurrentPlayer } from "./speak-singleton";
import { textAreaSendKind } from "./text-area-sends";

vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "", queueSlots: [] }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));
vi.mock("../../api/voice-api", () => ({
  postSpeakStream: vi.fn(async () => new Response(new ReadableStream({ start(c) { c.close(); } }), { status: 200 })),
  speakResponseError: vi.fn(async () => null),
}));
/** Every speak-button player made, so a test can end its playback. */
const players = vi.hoisted(() => [] as Array<{ onEnded?: () => void }>);
vi.mock("./webAudioStreamPlayer", () => ({
  createWebAudioStreamPlayer: vi.fn((opts: { onCanPlay?: () => void; onEnded?: () => void }) => {
    players.push(opts);
    return {
      play: vi.fn(async () => {
        opts.onCanPlay?.();
      }),
      stop: vi.fn(),
      pause: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
    };
  }),
}));
const autoSpeakCue = vi.hoisted(() => ({ playAutoSpeakOn: vi.fn(), playAutoSpeakOff: vi.fn(), __resetForTest: vi.fn() }));
vi.mock("../../audio/auto-speak-cue", () => autoSpeakCue);
/** Every cue voice mode played through its own audio context. */
const cuesPlayed = vi.hoisted(() => [] as string[]);
vi.mock("./voice-mode-cues", async (importActual) => {
  const actual = await importActual<typeof import("./voice-mode-cues")>();
  return {
    ...actual,
    createVoiceModeCues: (...args: Parameters<typeof actual.createVoiceModeCues>) => {
      const cues = actual.createVoiceModeCues(...args);
      return { ...cues, play: (cue: Parameters<typeof cues.play>[0]) => { cuesPlayed.push(cue); return cues.play(cue); } };
    },
  };
});

import { ComposeBox } from "./ComposeBox";

let level = 0;

class MockAudioContext {
  state = "running";
  resume = vi.fn().mockResolvedValue(undefined);
  close = vi.fn().mockResolvedValue(undefined);
  createAnalyser() {
    return {
      fftSize: 1024,
      // A real mic is never exactly silent: "silence" carries a faint hiss.
      getFloatTimeDomainData: (buf: Float32Array) => buf.fill(level || 1e-4),
    };
  }
  createMediaStreamSource() {
    return { connect: vi.fn() };
  }
}

class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];
  mimeType = "audio/webm";
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: unknown) {
    MockMediaRecorder.instances.push(this);
  }
  start = vi.fn(() => {
    this.state = "recording";
  });
  stop = vi.fn(() => {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"], { type: "audio/webm" }) });
    this.onstop?.();
  });
}

let getUserMedia: ReturnType<typeof vi.fn>;

function makeStream() {
  const track = { stop: vi.fn(), onended: null };
  return { getTracks: () => [track], getAudioTracks: () => [track] };
}

function props(overrides: Partial<ComposeBoxProps> = {}): ComposeBoxProps {
  return {
    onSend: vi.fn(() => true),
    hostId: 1,
    tmuxSession: "s1",
    canSend: true,
    voiceModeFeed: { isWorking: false, messages: [], voices: ["Ruth"] },
    ...overrides,
  };
}

function mic(): HTMLButtonElement {
  const btn = screen.getByRole("button", { name: "Record voice" }) as HTMLButtonElement;
  Object.defineProperty(btn, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ left: 0, right: 40, top: 0, bottom: 40, x: 0, y: 0, width: 40, height: 40, toJSON: () => ({}) }),
  });
  return btn;
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function startVoiceMode() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Start voice mode" }));
  });
  await flush();
}

function chipPhase(): string | null {
  return screen.getByTestId("voice-mode-button").getAttribute("data-phase");
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetVoiceModeRegistryForTests();
  clearCurrentPlayer();
  players.length = 0;
  cuesPlayed.length = 0;
  level = 0;
  MockMediaRecorder.instances = [];
  vi.stubGlobal("MediaRecorder", MockMediaRecorder);
  vi.stubGlobal("AudioContext", MockAudioContext);
  getUserMedia = vi.fn().mockImplementation(() => Promise.resolve(makeStream()));
  Object.defineProperty(globalThis, "navigator", {
    value: { mediaDevices: { getUserMedia } },
    writable: true,
    configurable: true,
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ text: "spoken words" }) }),
  );
  vi.useFakeTimers({ shouldAdvanceTime: false });
});

afterEach(() => {
  __resetKeptRecordingsForTests();
  __resetKeptRecordingRetriesForTests();
  __resetSpokenNoticeForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A message bubble's speak button (or, with follows off, a file reader's). */
function SpeakButton({ text, follows = true }: { text: string; follows?: boolean }) {
  const { speakState, onSpeakClick } = useSpeakPlayback({
    ownerName: "test-bubble",
    getText: () => text,
    voices: [],
    followsVoiceMode: follows,
  });
  return (
    <button type="button" data-state={speakState} onClick={(e) => onSpeakClick(e)}>
      Speak {text}
    </button>
  );
}

/** One conversation pane: its own voice-mode slot, a composer, and its bubbles. */
function Pane({ id, compose, bubbles }: { id: string; compose: Partial<ComposeBoxProps>; bubbles: React.ReactNode }) {
  const slot = useRef<VoiceModePaneSlot>({ start: null, on: false });
  return (
    <VoiceModePaneContext.Provider value={slot}>
      <div data-testid={id}>
        {bubbles}
        <ComposeBox {...props({ tmuxSession: id, ...compose })} />
      </div>
    </VoiceModePaneContext.Provider>
  );
}

const pane = (id: string) => within(screen.getByTestId(id));
const phase = (id: string) => pane(id).getByTestId("voice-mode-button").getAttribute("data-phase");

async function tap(el: HTMLElement) {
  await act(async () => {
    fireEvent.click(el);
  });
}

describe("voice mode follows a played bubble", () => {
  it("playing a message in another conversation moves voice mode there in the same tap", async () => {
    const streams: ReturnType<typeof makeStream>[] = [];
    getUserMedia.mockImplementation(() => {
      const s = makeStream();
      streams.push(s);
      return Promise.resolve(s);
    });
    render(
      <>
        <Pane id="a" compose={{}} bubbles={<SpeakButton text="from a" />} />
        <Pane id="b" compose={{}} bubbles={<SpeakButton text="from b" />} />
      </>,
    );
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    expect(phase("a")).toBe("listening");

    await tap(pane("b").getByRole("button", { name: "Speak from b" }));
    // A let go of its mic and B asked for one, inside the tap.
    expect(streams[0].getTracks()[0].stop).toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    await flush();
    expect(phase("a")).toBe("off");
    expect(phase("b")).not.toBe("off");
    // The message plays on through the switch.
    expect(pane("b").getByRole("button", { name: "Speak from b" }).getAttribute("data-state")).toBe("playing");
    // Only B's "on" sound; no "off" from A.
    expect(autoSpeakCue.playAutoSpeakOn).toHaveBeenCalledTimes(2);
    expect(autoSpeakCue.playAutoSpeakOff).not.toHaveBeenCalled();
    expect(cuesPlayed).not.toContain("off");

    // When it finishes it's the user's turn — in B.
    await act(async () => {
      players[players.length - 1].onEnded?.();
    });
    await flush();
    expect(cuesPlayed).toContain("yourTurn");
    expect(phase("b")).toBe("listening");
    expect(phase("a")).toBe("off");
  });

  it("words said in the old conversation and not sent are thrown away", async () => {
    const onSendA = vi.fn((_text: string, _mqid?: string) => true);
    const onSendB = vi.fn((_text: string, _mqid?: string) => true);
    render(
      <>
        <Pane id="a" compose={{ onSend: onSendA }} bubbles={null} />
        <Pane id="b" compose={{ onSend: onSendB }} bubbles={<SpeakButton text="from b" />} />
      </>,
    );
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    // Partway through talking in A.
    level = 0.2;
    await flush(500);

    await tap(pane("b").getByRole("button", { name: "Speak from b" }));
    level = 0;
    await flush(PIECE_GAP_MS + TIMED_END_MS + 1000);
    expect(phase("a")).toBe("off");
    expect(onSendA).not.toHaveBeenCalled();
    expect(onSendB).not.toHaveBeenCalled();
    expect((pane("a").getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("with voice mode off, playing a message only plays it", async () => {
    render(<Pane id="b" compose={{}} bubbles={<SpeakButton text="from b" />} />);
    await tap(pane("b").getByRole("button", { name: "Speak from b" }));
    await flush();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(phase("b")).toBe("off");
    expect(pane("b").getByRole("button", { name: "Speak from b" }).getAttribute("data-state")).toBe("playing");
  });

  it("playing a message in the conversation that already has voice mode changes nothing", async () => {
    render(<Pane id="a" compose={{}} bubbles={<SpeakButton text="from a" />} />);
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    await tap(pane("a").getByRole("button", { name: "Speak from a" }));
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(phase("a")).not.toBe("off");
    expect(autoSpeakCue.playAutoSpeakOn).toHaveBeenCalledTimes(1);
  });

  it("a conversation without voice mode, or a speak button that isn't a message, doesn't pull voice mode away", async () => {
    render(
      <>
        <Pane id="a" compose={{}} bubbles={null} />
        <Pane id="relay" compose={{ voiceModeFeed: undefined }} bubbles={<SpeakButton text="in room" />} />
        <Pane id="b" compose={{}} bubbles={<SpeakButton text="a file" follows={false} />} />
      </>,
    );
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    await tap(pane("relay").getByRole("button", { name: "Speak in room" }));
    await flush();
    await tap(pane("b").getByRole("button", { name: "Speak a file" }));
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(phase("a")).not.toBe("off");
    expect(phase("b")).toBe("off");
  });

  it("pausing a message that's already playing doesn't move voice mode", async () => {
    render(
      <>
        <Pane id="a" compose={{}} bubbles={null} />
        <Pane id="b" compose={{}} bubbles={<SpeakButton text="from b" />} />
      </>,
    );
    // B's message is already playing when voice mode starts in A.
    await tap(pane("b").getByRole("button", { name: "Speak from b" }));
    await flush();
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    const speak = pane("b").getByRole("button", { name: "Speak from b" });
    expect(speak.getAttribute("data-state")).toBe("playing");

    await tap(speak);
    await flush();
    expect(speak.getAttribute("data-state")).toBe("paused");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(phase("a")).not.toBe("off");
    expect(phase("b")).toBe("off");
  });
  it("the conversation's own message bubbles move voice mode (not just a bare speak button)", async () => {
    render(
      <>
        <Pane id="a" compose={{}} bubbles={null} />
        <Pane id="b" compose={{}} bubbles={<ChatMessage role="assistant" content="Reply in b" />} />
      </>,
    );
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    await tap(pane("b").getAllByLabelText(/speak/i)[0]);
    await flush();
    expect(phase("a")).toBe("off");
    expect(phase("b")).not.toBe("off");
  });

  it("tapping a message while the old conversation is reading a reply aloud stops that reply and moves", async () => {
    const reply = { type: "message", role: "assistant", content: "reply in a", eventId: "a1", ts: Date.now() };
    const feed = (messages: typeof reply[]) => ({ voiceModeFeed: { isWorking: false, messages, voices: [] as string[] } });
    const view = (messages: typeof reply[]) => (
      <>
        <Pane id="a" compose={feed(messages)} bubbles={null} />
        <Pane id="b" compose={{}} bubbles={<SpeakButton text="from b" />} />
      </>
    );
    const { rerender } = render(view([]));
    await tap(pane("a").getByRole("button", { name: "Start voice mode" }));
    await flush();
    // A new reply arrives in A and voice mode reads it.
    rerender(view([reply]));
    await flush(100);
    expect(phase("a")).toBe("speaking");

    await tap(pane("b").getByRole("button", { name: "Speak from b" }));
    await flush();
    expect(phase("a")).toBe("off");
    expect(phase("b")).not.toBe("off");
    expect(pane("b").getByRole("button", { name: "Speak from b" }).getAttribute("data-state")).toBe("playing");
  });
});
