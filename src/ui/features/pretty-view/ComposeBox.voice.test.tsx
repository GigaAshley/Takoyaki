// Integration tests for the ComposeBox voice flow (Phase 16, Plan 03).
//
// Covers ten key behaviors (post quick 260729-3y1 co-render refactor):
//   1. MicButton present when text="" + asideActive=false + no attachments
//   2. MicButton present when text is non-empty (co-renders with Send —
//      swap-in-single-slot pattern replaced by co-render at right-11 bottom-0.5)
//   3. MicButton absent when asideActive=true (X-for-Resume owns the slot)
//   4. Tapping MicButton calls navigator.mediaDevices.getUserMedia
//   5. After getUserMedia + MediaRecorder resolve, the mic grows into the dictation pill
//      (cancel, trace, pause, add to text) and Send stays as the main button
//   6. Tapping Cancel returns to idle (MicButton visible, no fetch)
//   7. Tapping Append triggers fetch to /voice/transcribe and updates textarea
//   8. Tapping Send triggers fetch, then calls onSend prop (D-16-05 same-send-path assertion)
//   9. When fetch returns HTTP 500, state returns to idle with error visible
//  10. MicButton and Send both visible — co-render regression guard for the
//      idle + text-non-empty state (quick 260729-3y1)
//
// Setup mirrors ComposeBox.test.tsx exactly:
//   - vi.mock("@/api/compose-drafts-api") before importing ComposeBox
//   - Same baseProps helper
//   - MockMediaRecorder + getUserMedia + fetch mocked in beforeEach
//
// Do NOT modify ComposeBox.test.tsx / ComposeBox.aside-morph.test.tsx /
// ComposeBox.aside-props.test.tsx — this file is the additive voice test suite.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { __resetKeptRecordingsForTests, keepRecording, keptConversationKey, listKeptRecordings, markRecordingFailed, type KeptRecording, type KeptRecordingsBackend } from "./kept-recordings";
import { __resetKeptRecordingRetriesForTests } from "./useKeptRecordings";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";
import type { ComposeBoxProps } from "./ComposeBox";

// Mock the compose-drafts API BEFORE importing ComposeBox so the module's
// effect uses the mock at first render (same rationale as ComposeBox.test.tsx).
vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "" }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));

// No real network from the composer's side requests (skills list etc.).
vi.mock("@/main-axios", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    authApi: {
      post: vi.fn().mockResolvedValue({ status: 200, data: { ok: true } }),
      get: vi.fn(),
    },
  };
});

import { ComposeBox } from "./ComposeBox";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function baseProps(overrides: Partial<ComposeBoxProps> = {}): ComposeBoxProps {
  return {
    onSend: vi.fn(() => true),
    hostId: 1,
    tmuxSession: "s1",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Mock infrastructure (mirrors useVoiceRecording.test.ts patterns)
// ---------------------------------------------------------------------------

/** Minimal MediaStream stub: getTracks() returns one stoppable track. */
function makeMockStream() {
  const track = { stop: vi.fn() };
  return {
    getTracks: vi.fn(() => [track]),
    _track: track,
  };
}

/** Minimal MediaRecorder stub. Tests can trigger ondataavailable / onstop manually. */
class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];

  mimeType = "audio/webm";
  // Mirrors real MediaRecorder.state — starts "inactive", flips to "recording"
  // on start(), flips to "inactive" on stop(). useVoiceRecording's stopRecording()
  // guard reads this field (iOS Safari dropped-onstop cascade fix, quick-260808-1pa).
  state: "inactive" | "recording" | "paused" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  start = vi.fn().mockImplementation(() => {
    this.state = "recording";
  });
  stop = vi.fn().mockImplementation(() => {
    // Automatically fire onstop after stop() is called (mirrors real behavior).
    this.state = "inactive";
    if (this.onstop) this.onstop();
  });

  constructor(public stream: MediaStream) {
    MockMediaRecorder.instances.push(this);
  }

  /** Helper for tests to push a data chunk as if the recorder emitted it. */
  emitData(blob: Blob) {
    if (this.ondataavailable) this.ondataavailable({ data: blob });
  }
}

// ---------------------------------------------------------------------------
// beforeEach / afterEach
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  // Cross-user leak fix: compose-draft keys are namespaced by the
  // currently-logged-in user. Seed skynet_auth so the key factory emits the
  // canonical production shape (not the "__anon" fallback).
  localStorage.setItem(
    "skynet_auth",
    JSON.stringify({ loggedIn: true, username: "test-user" }),
  );

  MockMediaRecorder.instances = [];
  // Assign stub MediaRecorder to globalThis.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).MediaRecorder = MockMediaRecorder;

  // Stub navigator.mediaDevices.getUserMedia to resolve with a mock stream.
  // This ALSO satisfies the showMicButton `navigator.mediaDevices != null` guard
  // so the MicButton renders in these tests (unlike the existing test suite
  // which does not mock mediaDevices and therefore still sees the Send button).
  const mockStream = makeMockStream();
  const getUserMediaMock = vi.fn().mockResolvedValue(mockStream);
  Object.defineProperty(globalThis, "navigator", {
    value: {
      mediaDevices: {
        getUserMedia: getUserMediaMock,
      },
    },
    writable: true,
    configurable: true,
  });

  // Default fetch mock: successful STT response returning "hello world".
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ text: "hello world" }),
    }),
  );

  // Auto-accept any kit confirm a test happens to raise.
  autoAnswerKitDialogs({ confirm: true });
});

afterEach(() => {
  __resetKeptRecordingsForTests();
  __resetKeptRecordingRetriesForTests();
  __resetKitDialogsForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ComposeBox — Phase 16 voice flow", () => {

  it("Test 1: MicButton is present when text is empty, asideActive is false, and no attachments", () => {
    render(
      <ComposeBox
        {...baseProps({
          asideActive: false,
        })}
      />,
    );
    // MicButton renders with aria-label "Record voice" in the slot.
    const micBtn = screen.getByRole("button", { name: "Record voice" });
    expect(micBtn).toBeTruthy();
    // shape-conversation-view: with nothing typed the main button is the
    // thumbs-up (Send renders once there's something to send); the mic sits
    // beside it either way.
    expect(screen.getByRole("button", { name: "Send 'thumbs up'" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  });

  it("Test 2 (user 260729-3y1 lock: mic always reachable): mic + main button coexist regardless of textarea content", async () => {
    // user UX rule: mic must stay reachable regardless of textarea contents
    // so voice capture can start without clearing input first.
    render(<ComposeBox {...baseProps()} />);
    const textarea = screen.getByPlaceholderText(/message/i);

    fireEvent.change(textarea, { target: { value: "hello" } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    });

    fireEvent.change(textarea, { target: { value: "" } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Send 'thumbs up'" })).toBeTruthy();
    });
  });

  it("Test 3: MicButton is NOT present when asideActive=true; Resume button owns the slot", () => {
    render(
      <ComposeBox
        {...baseProps({
          asideActive: true,
          onAsideDismiss: vi.fn(),
        })}
      />,
    );
    // When asideActive, the button morphs to Resume — MicButton must NOT appear.
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Record voice" })).toBeNull();
  });

  it("Test 4: Tapping the MicButton calls navigator.mediaDevices.getUserMedia with echo cancellation off", () => {
    render(<ComposeBox {...baseProps()} />);
    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);
    // getUserMedia must have been called synchronously inside the tap handler
    // (D-16-02 iOS Safari sync-getUserMedia constraint).
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: false } });
  });

  it("Test 5: After getUserMedia + MediaRecorder resolve, the mic grows into the dictation pill and Send stays", async () => {
    render(<ComposeBox {...baseProps()} />);
    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    // After the getUserMedia promise resolves and MediaRecorder is set up,
    // the hook transitions to "recording" state. Use findByLabelText for
    // polling auto-wait.
    const cancelBtn = await screen.findByRole("button", { name: "Cancel recording" });
    const appendBtn = await screen.findByRole("button", { name: "Add to text" });
    const sendBtn = await screen.findByRole("button", { name: "Send" });

    expect(cancelBtn).toBeTruthy();
    expect(appendBtn).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pause recording" })).toBeTruthy();
    const pill = screen.getByTestId("mic-pill");
    expect(pill.dataset.kind).toBe("dictate");
    expect(pill.contains(cancelBtn) && pill.contains(appendBtn)).toBe(true);
    // Send is the composer's own main button, outside the pill, and live
    // even with an empty box: it sends what was said.
    expect(pill.contains(sendBtn)).toBe(false);
    expect((sendBtn as HTMLButtonElement).disabled).toBe(false);
    // The mic has grown into the pill.
    expect(screen.queryByRole("button", { name: "Record voice" })).toBeNull();
  });

  it("Test 6: Tapping Cancel returns to idle-with-empty-text state (MicButton visible, no fetch)", async () => {
    render(<ComposeBox {...baseProps()} />);
    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    // Wait for recording state.
    const cancelBtn = await screen.findByRole("button", { name: "Cancel recording" });
    fireEvent.click(cancelBtn);

    // After cancel, voice returns to idle + text was never changed → MicButton shows again.
    await screen.findByRole("button", { name: "Record voice" });
    // No fetch to /voice/transcribe was made.
    expect(fetch).not.toHaveBeenCalled();
  });

  it("Test 7: Tapping Append triggers fetch to /voice/transcribe and updates textarea; onSend NOT called", async () => {
    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);

    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    // Wait for recording controls.
    const appendBtn = await screen.findByRole("button", { name: "Add to text" });

    // Push a data chunk before stopping so the blob is non-empty.
    act(() => {
      const recorder = MockMediaRecorder.instances[0];
      recorder.emitData(new Blob(["audio"], { type: "audio/webm" }));
    });

    fireEvent.click(appendBtn);

    // Wait for the fetch to complete and the textarea to update.
    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    // Trailing space appended per fix 49b5712d — enables seamless
    // multi-chunk dictation (subsequent chunks concatenate cleanly).
    await waitFor(() => {
      expect(textarea.value).toBe("hello world ");
    });

    // Fetch was called to /voice/transcribe.
    expect(fetch).toHaveBeenCalledTimes(1);
    const [fetchUrl] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string];
    expect(fetchUrl).toBe("/voice/transcribe");

    // onSend from props was NOT called — append does not send.
    expect(onSend).not.toHaveBeenCalled();

    // State returns to idle — MicButton + Send are both visible
    // after the append completes. Quick 260729-3y1: MicButton is no longer
    // gated by text length, so it co-renders alongside Send at right-11
    // bottom-0.5 even though the textarea now contains "hello world".
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    });
  });

  it("Send while dictating stops, adds the words after what's typed, and sends it all in one message", async () => {
    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "pasted error:" } });

    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    await screen.findByRole("button", { name: "Cancel recording" });
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(onSend).toHaveBeenCalledTimes(1);
    });
    const sent = (onSend.mock.calls[0] as unknown[])[0] as string;
    expect(sent.startsWith("pasted error:")).toBe(true);
    expect(sent.endsWith("hello world")).toBe(true);
  });

  it("the pill shows the moment the mic is tapped, with a spinner, until the mic opens; then it records", async () => {
    let resolveStream: (s: unknown) => void = () => {};
    const gum = vi.fn(() => new Promise((r) => { resolveStream = r; }));
    const prev = navigator.mediaDevices.getUserMedia;
    (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = gum;
    try {
      render(<ComposeBox {...baseProps()} />);
      fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
      const pill = screen.getByTestId("mic-pill");
      expect(pill.dataset.busy).toBe("true");
      expect((screen.getByRole("button", { name: "Add to text" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Pause recording" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByTestId("mic-status").textContent).toBe("Starting");

      await act(async () => {
        resolveStream(await (prev as () => Promise<unknown>)());
      });
      await waitFor(() => expect(screen.getByTestId("mic-pill").dataset.busy).toBeUndefined());
      expect(screen.getByTestId("mic-status").textContent).toBe("Recording");
      expect((screen.getByRole("button", { name: "Add to text" }) as HTMLButtonElement).disabled).toBe(false);
    } finally {
      (navigator.mediaDevices as { getUserMedia: unknown }).getUserMedia = prev;
    }
  });

  it("Enter while dictating (desktop) is Send: stops, adds the words, sends it all", async () => {
    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);
    const textarea = screen.getByRole("textbox");
    fireEvent.change(textarea, { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    await waitFor(() => expect(screen.getByTestId("mic-status").textContent).toBe("Recording"));
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect((onSend.mock.calls[0] as unknown[])[0]).toBe("draft hello world");
  });

  it("a relay room dictates with the same pill (and has no voice mode)", async () => {
    render(<ComposeBox {...baseProps({ mode: "relay" })} />);
    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    await screen.findByRole("button", { name: "Cancel recording" });
    expect(screen.getByTestId("mic-pill").dataset.kind).toBe("dictate");
    expect(screen.queryByTestId("voice-mode-button")).toBeNull();
  });

  it("Send while dictating with only a file attached sends the file even when no words came through", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ text: "" }) }));
    const onSend = vi.fn(() => true);
    const onSendWithAttachments = vi.fn(() => Promise.resolve({ ok: true as const }));
    render(
      <ComposeBox
        {...baseProps({
          onSend,
          onSendWithAttachments,
          onRemoveAttachment: vi.fn(),
          stagedAttachments: [{ tempId: "a", file: { name: "snip.png", size: 10, type: "image/png" }, status: "staged", bytesUploaded: 0, error: null }],
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    await waitFor(() => expect(screen.getByTestId("mic-status").textContent).toBe("Recording"));
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSendWithAttachments).toHaveBeenCalledTimes(1));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("cancelling hands focus back to the mic", async () => {
    render(<ComposeBox {...baseProps()} />);
    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    const cancel = await screen.findByRole("button", { name: "Cancel recording" });
    await waitFor(() => expect(screen.getByTestId("mic-status").textContent).toBe("Recording"));
    cancel.focus();
    await act(async () => {
      fireEvent.click(cancel);
    });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Record voice" })));
  });

  it("Test 8: Tapping Send triggers fetch and calls onSend with the transcribed payload (D-16-05 assertion)", async () => {
    // D-16-05: voice.endSend MUST route through the SAME handleSend() path
    // that typed sends use — this test proves it by asserting props.onSend
    // is called with the transcribed payload.
    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);

    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    // Wait for recording controls.
    const sendTranscriptBtn = await screen.findByRole("button", { name: "Send" });

    // Push a data chunk.
    act(() => {
      const recorder = MockMediaRecorder.instances[0];
      recorder.emitData(new Blob(["audio"], { type: "audio/webm" }));
    });

    fireEvent.click(sendTranscriptBtn);

    // Wait for onSend to be called with the transcribed payload.
    // Starting text was "" and transcript is "hello world" → glued = "hello world".
    // handleSend trims the payload before dispatch, so onSend receives "hello world".
    await waitFor(() => {
      // Phase 50 D-18: onSend widened to (text, mqid?).
      expect(onSend).toHaveBeenCalledWith("hello world", expect.stringMatching(/^pv-optim-/));
    });

    // Fetch was called to /voice/transcribe.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("Test 9: When fetch returns HTTP 500, state returns to idle and the recording is kept with the reason", async () => {
    // Override fetch mock to return a 500 error.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: "internal server error" }),
      }),
    );

    render(<ComposeBox {...baseProps()} />);

    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    // Wait for recording state.
    const appendBtn = await screen.findByRole("button", { name: "Add to text" });

    act(() => {
      const recorder = MockMediaRecorder.instances[0];
      recorder.emitData(new Blob(["audio"], { type: "audio/webm" }));
    });

    fireEvent.click(appendBtn);

    // After the 500 the recording is kept (shape-keep-failed-recordings): its
    // line says why, with Try again.
    await waitFor(() => {
      expect(screen.getByText(/couldn't transcribe it \(500\)/i)).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("Test 10: mic + main button coexist regardless of text length (260729-3y1 lock)", async () => {
    // Regression guard against the pre-260729-3y1 swap-in-single-slot
    // pattern (mic OR send depending on text length) — both must coexist
    // whether the textarea is empty or non-empty.
    render(<ComposeBox {...baseProps()} />);
    const textarea = screen.getByPlaceholderText(/message/i);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Send 'thumbs up'" })).toBeTruthy();
    });

    fireEvent.change(textarea, { target: { value: "hello" } });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    });
  });

  it("Test 11: While STT fetch is in flight (voice.state === 'transcribing'), Send button renders a spinning Loader2, no paper-plane, still disabled with aria-label='Send' (quick 260730-lur)", async () => {
    // Quick 260730-lur: during the 1-3s STT round-trip we render a spinning
    // Loader2 in the send-button slot so user gets in-button feedback that
    // her Send-transcript tap registered. Freeze the transcribing state by
    // stubbing fetch with a never-resolving promise (overrides the beforeEach
    // default). afterEach's vi.unstubAllGlobals() cleans up.
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    render(<ComposeBox {...baseProps()} />);

    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    // Wait for recording controls.
    const sendTranscriptBtn = await screen.findByRole("button", { name: "Send" });

    // Push a data chunk so the emitted blob is non-empty (mirrors Test 8).
    act(() => {
      const recorder = MockMediaRecorder.instances[0];
      recorder.emitData(new Blob(["audio"], { type: "audio/webm" }));
    });

    fireEvent.click(sendTranscriptBtn);

    // With fetch frozen the hook stays in "transcribing" — RecordingControls
    // unmount and the disabled Send button re-appears with the spinner in its
    // icon slot. Wait for the Send button to re-appear.
    const sendBtn = await waitFor(() => {
      const btn = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      return btn;
    });

    // Assert the four properties per plan <behavior>:
    //   1. Contains a spinning Loader2 (svg.animate-spin).
    const spinner = sendBtn.querySelector("svg.animate-spin");
    expect(spinner).not.toBeNull();
    //   2. Does NOT contain the paper-plane path.
    const paperPlanePath = sendBtn.querySelector('path[d^="M14.536 21.686"]');
    expect(paperPlanePath).toBeNull();
    //   3. Is disabled (asserted above via waitFor).
    expect(sendBtn.disabled).toBe(true);
    //   4. Keeps aria-label="Send" (T-16-16 double-fire guard preserved —
    //      button semantics unchanged, only the icon swaps).
    expect(sendBtn.getAttribute("aria-label")).toBe("Send");
  });

  it("Test 12: Idle regression guard — Send button renders the paper-plane inline SVG and NO animate-spin (patch #130 byte-preservation guard, quick 260730-lur)", async () => {
    // Idle branch (no MicButton click, voice.state === "idle") MUST still
    // render the verbatim paper-plane inline SVG from user's DevTools console
    // snippet (patch #130). Proves the spinner is scoped to the transcribing
    // branch and the paper-plane path is preserved byte-for-byte.
    render(<ComposeBox {...baseProps()} />);
    // Send renders once there's something to send.
    fireEvent.change(screen.getByPlaceholderText(/message/i), { target: { value: "hi" } });
    const sendBtn = await screen.findByRole("button", { name: "Send" });
    // Paper-plane path present.
    const paperPlanePath = sendBtn.querySelector('path[d^="M14.536 21.686"]');
    expect(paperPlanePath).not.toBeNull();
    // No animate-spin inside the send button.
    const spinner = sendBtn.querySelector("svg.animate-spin");
    expect(spinner).toBeNull();
  });

  it("Test 16: Append with empty transcript + empty textarea leaves textarea empty (no lone space)", async () => {
    // STT returns {text:""} — e.g. mic muted / silence / no speech detected.
    // With baseText also empty, the textarea MUST NOT gain a lone trailing
    // space (bounty voice-empty-transcript-silent-noop UX symptom fix).
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "" }),
      }),
    );

    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);

    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    const appendBtn = await screen.findByRole("button", { name: "Add to text" });

    act(() => {
      const recorder = MockMediaRecorder.instances[0];
      recorder.emitData(new Blob(["audio"], { type: "audio/webm" }));
    });

    fireEvent.click(appendBtn);

    // State returns to idle (MicButton re-renders) — proves the append
    // round-trip completed.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
    });

    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("Test 17: Send with empty transcript + empty textarea does not fire onSend and leaves textarea empty", async () => {
    // Symmetric to Test 16 for the Send button. Empty-empty send MUST NOT
    // dispatch an empty payload through handleSend.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ text: "" }),
      }),
    );

    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);

    const micBtn = screen.getByRole("button", { name: "Record voice" });
    fireEvent.click(micBtn);

    const sendTranscriptBtn = await screen.findByRole("button", { name: "Send" });

    act(() => {
      const recorder = MockMediaRecorder.instances[0];
      recorder.emitData(new Blob(["audio"], { type: "audio/webm" }));
    });

    fireEvent.click(sendTranscriptBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Record voice" })).toBeTruthy();
    });

    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    expect(onSend).not.toHaveBeenCalled();
  });
  it("a cancelled send's words coming back mid-transcription are kept: the transcript lands after the draft as it is now", async () => {
    let resolveFetch!: (v: unknown) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((r) => { resolveFetch = r; })));
    const { rerender } = render(<ComposeBox {...baseProps()} />);
    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "draft" } });

    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    const appendBtn = await screen.findByRole("button", { name: "Add to text" });
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.click(appendBtn);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    rerender(<ComposeBox {...baseProps({ restoreRequest: { id: "r1", text: "older words" } })} />);
    expect(textarea.value).toBe("older words\n\ndraft");

    await act(async () => {
      resolveFetch({ ok: true, status: 200, json: () => Promise.resolve({ text: "hello world" }) });
    });
    await waitFor(() => expect(textarea.value).toBe("older words\n\ndraft hello world "));
  });

  it("a dictated blocked command sent straight from the mic is dropped: nothing sent, the box goes back to its draft, the refusal line shows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ text: "/clear" }) }),
    );
    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend })} />);

    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    const sendTranscriptBtn = await screen.findByRole("button", { name: "Send" });
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.click(sendTranscriptBtn);

    await screen.findByText("That command can't be used here.");
    expect(onSend).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });
});

// ---------------------------------------------------------------------------
// shape-keep-failed-recordings — a dictation that couldn't be transcribed is
// kept under the box; its words come back into the box, never sent.
// ---------------------------------------------------------------------------

describe("ComposeBox — recordings that couldn't be transcribed", () => {
  const ok = (text: string) => ({ ok: true, status: 200, json: () => Promise.resolve({ text }) });

  async function dictateAndFail(how: "Add to text" | "Send" = "Add to text") {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    const end = await screen.findByRole("button", { name: how === "Send" ? "Send" : "Add to text" });
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.click(end);
    await screen.findByTestId("kept-recording");
    // The quiet retry already ran.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/voice/transcribe"))).toHaveLength(2);
    return fetchMock;
  }

  it("lists it with why, and Try again puts the words in the box without sending — even after Send", async () => {
    const props = baseProps();
    render(<ComposeBox {...props} />);
    await dictateAndFail("Send");
    expect(screen.getByText("Couldn't reach the server")).toBeTruthy();
    expect(screen.queryByText(/STT error/)).toBeNull();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok("what I said")));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("what I said"));
    expect(screen.queryByTestId("kept-recording")).toBeNull();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("puts recovered words after what's being typed", async () => {
    render(<ComposeBox {...baseProps()} />);
    await dictateAndFail();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "typing this" } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok("recovered")));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("typing this recovered"));
  });

  it("a Try again that fails again keeps it, with the new reason", async () => {
    render(<ComposeBox {...baseProps()} />);
    await dictateAndFail();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503, json: () => Promise.resolve({ error: "voice STT unavailable", message: "transcription quota exhausted — your audio was saved" }) }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Transcription quota exhausted — your audio was saved");
    expect(screen.getAllByTestId("kept-recording")).toHaveLength(1);
  });

  it("Discard asks first, and only a yes throws it away", async () => {
    render(<ComposeBox {...baseProps()} />);
    await dictateAndFail();
    autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    expect(screen.getAllByTestId("kept-recording")).toHaveLength(1);
    autoAnswerKitDialogs({ confirm: true });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByTestId("kept-recording")).toBeNull());
    expect(listKeptRecordings(keptConversationKey(1, "s1"))).toEqual([]);
  });

  it("tries it again by itself once the conversation reconnects", async () => {
    const props = baseProps();
    const { rerender } = render(<ComposeBox {...props} />);
    await dictateAndFail();
    const fetchMock = vi.fn().mockResolvedValue(ok("back online"));
    vi.stubGlobal("fetch", fetchMock);
    rerender(<ComposeBox {...props} reconnectingActive />);
    await act(async () => {});
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/voice/transcribe"))).toHaveLength(0);
    rerender(<ComposeBox {...props} reconnectingActive={false} />);
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("back online"));
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("after a reload, a recording an earlier page never finished is tried again by itself", async () => {
    const rows = new Map<string, KeptRecording>();
    const device: KeptRecordingsBackend = {
      getAll: async () => [...rows.values()],
      get: async (id) => rows.get(id),
      put: async (rec) => void rows.set(rec.id, rec),
      delete: async (id) => void rows.delete(id),
    };
    __resetKeptRecordingsForTests(device);
    keepRecording({
      conversation: keptConversationKey(1, "s1"),
      source: "dictation",
      audio: new Blob(["audio"], { type: "audio/webm" }),
      durationMs: 3000,
      withHost: true,
      hostId: 1,
      tmuxSession: "s1",
    });
    await act(async () => {});
    // The page reloads.
    __resetKeptRecordingsForTests(device);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok("said before the reload")));
    render(<ComposeBox {...baseProps()} />);
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("said before the reload"));
    expect(rows.size).toBe(0);
  });

  it("words that come back after switching conversations stay kept for their own conversation", async () => {
    const props = baseProps();
    const { rerender } = render(<ComposeBox {...props} />);
    await dictateAndFail();
    let answer!: (v: unknown) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise((r) => (answer = r))));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => {});
    rerender(<ComposeBox {...props} tmuxSession="s2" />);
    await act(async () => {
      answer(ok("meant for s1"));
    });
    await act(async () => {});
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(listKeptRecordings(keptConversationKey(1, "s1"))).toHaveLength(1);
  });

  it("a try on its own waits while a dictation's words are on their way into a send", async () => {
    const props = baseProps();
    const { rerender } = render(<ComposeBox {...props} />);
    await act(async () => {});
    // A recording kept earlier in this conversation.
    const keptId = keepRecording({
      conversation: keptConversationKey(1, "s1"),
      source: "dictation",
      audio: new Blob(["old"], { type: "audio/webm" }),
      durationMs: 2000,
      withHost: true,
      hostId: 1,
      tmuxSession: "s1",
    });
    markRecordingFailed(keptId, "Couldn't reach the server");
    const calls: string[] = [];
    let answerDictation!: (v: unknown) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: unknown) => {
        if (!String(url).includes("/voice/transcribe")) return Promise.resolve(ok(""));
        calls.push("transcribe");
        return calls.length === 1 ? new Promise((r) => (answerDictation = r)) : Promise.resolve(ok("kept words"));
      }),
    );
    // A dictation, ended with Send, is being transcribed...
    fireEvent.click(screen.getByRole("button", { name: "Record voice" }));
    const send = await screen.findByRole("button", { name: "Send" });
    act(() => {
      MockMediaRecorder.instances[0].emitData(new Blob(["audio"], { type: "audio/webm" }));
    });
    fireEvent.click(send);
    await act(async () => {});
    expect(calls).toHaveLength(1);
    // ...when the conversation reconnects: the kept one waits.
    rerender(<ComposeBox {...props} reconnectingActive />);
    rerender(<ComposeBox {...props} reconnectingActive={false} />);
    await act(async () => {});
    expect(calls).toHaveLength(1);
    await act(async () => {
      answerDictation(ok("new message"));
    });
    await waitFor(() => expect(props.onSend).toHaveBeenCalled());
    expect(String((props.onSend as ReturnType<typeof vi.fn>).mock.calls[0][0])).toBe("new message");
    // Then it gets its try, into the box — not into the send.
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("kept words"));
    expect(props.onSend).toHaveBeenCalledTimes(1);
  });

  it("shows only in the conversation it was said in", async () => {
    const { unmount } = render(<ComposeBox {...baseProps()} />);
    await dictateAndFail();
    unmount();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    render(<ComposeBox {...baseProps({ tmuxSession: "s2" })} />);
    await act(async () => {});
    expect(screen.queryByTestId("kept-recording")).toBeNull();
  });
});
