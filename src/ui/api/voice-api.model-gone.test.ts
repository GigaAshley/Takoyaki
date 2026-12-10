import { describe, expect, it, vi } from "vitest";

vi.mock("@/main-axios", () => ({ authApi: {}, handleApiError: vi.fn() }));

import { speakResponseError } from "./voice-api";
import { ModelGoneError } from "@/lib/model-gone";
import { notifySpeakFailed } from "@/features/pretty-view/speak-errors";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));

describe("a failed speak", () => {
  it("carries the plain message when the model is gone", async () => {
    const res = new Response(
      JSON.stringify({ error: "TTS stream error", status: 502, reason: "model_gone", slot: "tts-gemini", message: "Replies can't be read aloud with Google Gemini right now: …" }),
      { status: 502 },
    );
    const err = await speakResponseError(res);
    expect(err).toBeInstanceOf(ModelGoneError);
    notifySpeakFailed(502, err);
    expect(toastError).toHaveBeenLastCalledWith("Couldn't speak this message", expect.objectContaining({ description: err.message }));
  });

  it("keeps the status otherwise, for the usual notice", async () => {
    const err = await speakResponseError(new Response("unavailable", { status: 503 }));
    expect(err.message).toBe("postSpeakStream returned 503");
    notifySpeakFailed(503, err);
    expect(toastError).toHaveBeenLastCalledWith("Couldn't speak this message", { description: "The voice service is unavailable." });
  });
});
