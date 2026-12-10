/**
 * Every place that calls a provider uses the model chosen under Admin →
 * Models, and turns "that model doesn't exist" into the plain message with
 * the slot to change.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../database/db/index.js", () => ({ getDb: () => ({}) }));
vi.mock("../agent-services/admin/settings-store.js", () => ({ setSetting: vi.fn(), clearSetting: vi.fn() }));
vi.mock("../utils/auth-manager.js", () => ({
  AuthManager: { getInstance: () => ({ createAuthMiddleware: () => (_q: unknown, _s: unknown, next: () => void) => next() }) },
}));
vi.mock("../branding/branding-config-loader.js", () => ({
  loadBrandingConfig: async () => ({ avatarDirectorSpec: "SPEC", avatarGammaDefault: 0.7 }),
  getBundledDefaults: () => ({}),
}));

import { resetModelChoicesForTests } from "./choices.js";
import { ModelGoneError } from "./gone.js";
import { callOpenAiImageGen } from "../agent-services/services/image-gen/adapter.js";
import { generateAvatarImages } from "../database/routes/identity-avatar-batch.js";
import { transcribeWithModel, groqSttProvider } from "../voice/stt-http-providers.js";
import { elevenLabsTtsProvider } from "../voice/tts-http-providers.js";
import { buildCallTwiml } from "../agent-services/services/agent-phone/call-script.js";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const sentModel = (fetchMock: ReturnType<typeof vi.fn>, i = 0) => {
  const init = fetchMock.mock.calls[i][1] as RequestInit;
  return init.body instanceof FormData ? init.body.get("model") ?? init.body.get("model_id") : JSON.parse(String(init.body)).model ?? JSON.parse(String(init.body)).model_id;
};

beforeEach(() => resetModelChoicesForTests());
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.OPENAI_API_KEY;
  delete process.env.GROQ_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  delete process.env.STT_PROVIDER;
  delete process.env.STT_MODEL;
});

describe("the agents' picture service", () => {
  it("sends the chosen model, and reports a retired one as model_gone", async () => {
    resetModelChoicesForTests({ "image-service": "gpt-image-old" });
    const fetchMock = vi.fn(async () => json(400, { error: { message: "The model 'gpt-image-old' does not exist.", code: "invalid_value" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await callOpenAiImageGen({ prompt: "x" }, undefined, "key");
    expect(sentModel(fetchMock)).toBe("gpt-image-old");
    expect(result).toEqual({ ok: false, reason: "model_gone", message: expect.stringContaining("Agents can't make pictures right now") });
  });
});

describe("role and agent pictures", () => {
  it("use the chosen drafter and image models", async () => {
    process.env.OPENAI_API_KEY = "key";
    resetModelChoicesForTests({ "avatar-drafter": "gpt-6-mini", "avatar-image": "gpt-image-9" });
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("chat") ? json(200, { choices: [{ message: { content: '{"prompts":["a"]}' } }] }) : json(500, {}),
    );
    vi.stubGlobal("fetch", fetchMock);
    await generateAvatarImages({ name: "n", title: "t", brief: "b", colorHue: null }, 1);
    expect(sentModel(fetchMock, 0)).toBe("gpt-6-mini");
    expect(sentModel(fetchMock, 1)).toBe("gpt-image-9");
  });

  it("say plainly when the picture model is gone, naming the slot", async () => {
    process.env.OPENAI_API_KEY = "key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("chat")
          ? json(200, { choices: [{ message: { content: '{"prompts":["a"]}' } }] })
          : json(400, { error: { message: "The model 'gpt-image-2.6-flare' does not exist." } }),
      ),
    );
    const result = await generateAvatarImages({ name: "n", title: "t", brief: "b", colorHue: null }, 1);
    expect(result).toMatchObject({ ok: false, goneSlot: "avatar-image", error: expect.stringContaining("OpenAI no longer offers") });
  });

  it("keep the generic failure for other errors", async () => {
    process.env.OPENAI_API_KEY = "key";
    vi.stubGlobal("fetch", vi.fn(async () => json(429, { error: { message: "Rate limit" } })));
    const result = await generateAvatarImages({ name: "n", title: "t", brief: "b", colorHue: null }, 1);
    expect(result).toEqual({ ok: false, status: 502, error: "avatar generation failed" });
  });
});

describe("speech to text", () => {
  it("an admin's choice beats STT_MODEL; a gone model throws ModelGoneError", async () => {
    process.env.GROQ_API_KEY = "key";
    process.env.STT_PROVIDER = "groq";
    process.env.STT_MODEL = "whisper-env";
    const fetchMock = vi.fn(async () => json(200, { text: "hi" }));
    vi.stubGlobal("fetch", fetchMock);
    const input = { audio: Buffer.from("x"), mimetype: "audio/wav", ext: "wav" };
    await groqSttProvider.transcribe(input);
    expect(sentModel(fetchMock)).toBe("whisper-env");
    resetModelChoicesForTests({ "stt-groq": "whisper-admin" });
    await groqSttProvider.transcribe(input);
    expect(sentModel(fetchMock, 1)).toBe("whisper-admin");

    vi.stubGlobal("fetch", vi.fn(async () => json(404, { error: { message: "The model `whisper-admin` does not exist", code: "model_not_found" } })));
    const err = await groqSttProvider.transcribe(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelGoneError);
    expect((err as ModelGoneError).slotId).toBe("stt-groq");
    // Try names its own model.
    vi.stubGlobal("fetch", fetchMock);
    await transcribeWithModel("groq", "whisper-try", input);
    expect(sentModel(fetchMock, fetchMock.mock.calls.length - 1)).toBe("whisper-try");
  });
});

describe("reading aloud", () => {
  it("a gone ElevenLabs model throws ModelGoneError; a bad voice doesn't", async () => {
    process.env.ELEVENLABS_API_KEY = "key";
    resetModelChoicesForTests({ "tts-elevenlabs": "eleven_old" });
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { detail: { message: "An invalid ID has been received for voice: 'eleven_old'." } })));
    await expect(elevenLabsTtsProvider.synthesize("hi", "SAz9YHcvj6GT2YYXdXww")).rejects.toBeInstanceOf(ModelGoneError);
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { detail: { message: "An invalid ID has been received for voice: 'nope'." } })));
    await expect(elevenLabsTtsProvider.synthesize("hi", "nope")).rejects.not.toBeInstanceOf(ModelGoneError);
  });
});

describe("phone calls", () => {
  it("listen with the chosen speech model, escaped for the call script", () => {
    expect(buildCallTwiml("hello", "bye")).toContain('speechModel="googlev2_telephony"');
    resetModelChoicesForTests({ "phone-speech": "deepgram_nova-3" });
    expect(buildCallTwiml("hello", "bye")).toContain('speechModel="deepgram_nova-3"');
  });
});
