import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../agent-services/admin/key-store.js", () => ({
  getKeyStore: () => ({ get: async (service: string, name: string) => (service === "image-gen" && name === "OPENAI_API_KEY" ? "svc-key" : null) }),
}));
vi.mock("../agent-services/admin/settings-store.js", () => ({
  effectiveSettings: async () => ({ provider: "groq", backup: "none" }),
  setSetting: vi.fn(),
  clearSetting: vi.fn(),
}));
vi.mock("../database/db/index.js", () => ({ getDb: () => ({}) }));
vi.mock("../voice/polly-adapter.js", () => ({ synthesizeToPcm: vi.fn() }));
vi.mock("../voice/nova-sonic-adapter.js", () => ({ transcribeNovaSonic: vi.fn() }));

import { listSlotModels, providerMessage, slotInUse, trySlotModel } from "./provider-calls.js";
import { findSlot } from "./catalog.js";

const json = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(() => {
  process.env.OPENAI_API_KEY = "env-key";
  process.env.ELEVENLABS_API_KEY = "el-key";
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ["OPENAI_API_KEY", "ELEVENLABS_API_KEY", "GROQ_API_KEY", "TTS_PROVIDER", "STT_PROVIDER"]) delete process.env[k];
});

describe("providerMessage", () => {
  it("finds the provider's own words in its usual shapes", () => {
    expect(providerMessage('{"error":{"message":"The model does not exist."}}')).toBe("The model does not exist.");
    expect(providerMessage('{"detail":{"message":"bad id"}}')).toBe("bad id");
    expect(providerMessage('{"message":"Invalid model: x"}')).toBe("Invalid model: x");
    expect(providerMessage("  plain\n text ")).toBe("plain text");
  });
});

describe("model lists", () => {
  it("fixed sets come from the catalog, no provider asked", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await listSlotModels("tts-polly")).toEqual({ ok: true, models: ["generative", "long-form", "neural", "standard"], live: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks the provider, sorted and without duplicates", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(200, { data: [{ id: "gpt-b" }, { id: "gpt-a" }, { id: "gpt-b" }] })));
    expect(await listSlotModels("avatar-image")).toEqual({ ok: true, models: ["gpt-a", "gpt-b"], live: true });
  });

  it("reads ElevenLabs' transcription models from its answer to an unknown one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json(400, { detail: { message: "'list-models' is not a valid model_id. Available models: 'scribe_v1', 'scribe_v2'" } })),
    );
    expect(await listSlotModels("stt-elevenlabs")).toEqual({ ok: true, models: ["scribe_v1", "scribe_v2"], live: true });
  });

  it("says so when there's no key or the provider won't answer", async () => {
    expect(await listSlotModels("stt-groq")).toMatchObject({ ok: false, message: expect.stringMatching(/No key/) });
    vi.stubGlobal("fetch", vi.fn(async () => json(401, { error: { message: "Incorrect API key" } })));
    expect(await listSlotModels("avatar-image")).toMatchObject({ ok: false, message: expect.stringContaining("Incorrect API key") });
  });
});

describe("Try", () => {
  it("makes one small request with the model and reports success", async () => {
    const fetchMock = vi.fn(async () => json(200, { choices: [{ message: { content: "OK" } }] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await trySlotModel("avatar-drafter", "gpt-6-mini")).toEqual({ ok: true, detail: "Got a written answer." });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "gpt-6-mini" });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer env-key");
  });

  it("uses the agents' picture service's own key for its model", async () => {
    const fetchMock = vi.fn(async () => json(200, { data: [{ b64_json: "" }] }));
    vi.stubGlobal("fetch", fetchMock);
    await trySlotModel("image-service", "gpt-image-9");
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer svc-key");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "gpt-image-9", quality: "low" });
  });

  it("tells a gone model apart from other failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(400, { error: { message: "The model 'gpt-image-1.5' does not exist." } })));
    expect(await trySlotModel("avatar-image", "gpt-image-1.5")).toEqual({
      ok: false,
      gone: true,
      message: "400: The model 'gpt-image-1.5' does not exist.",
    });
    vi.stubGlobal("fetch", vi.fn(async () => json(429, { error: { message: "Rate limit reached" } })));
    expect(await trySlotModel("avatar-image", "gpt-image-2")).toMatchObject({ ok: false, gone: false });
  });

  it("isn't available without a key, or for the phone model", async () => {
    expect(await trySlotModel("stt-groq", "whisper-x")).toMatchObject({ ok: false, message: expect.stringMatching(/No key/) });
    expect(await trySlotModel("phone-speech", "googlev2_long")).toMatchObject({ ok: false, message: "Can only be tried on a real call." });
  });
});

describe("in use here", () => {
  it("follows the voice providers (Polly and Nova Sonic when unset) and the speech service", async () => {
    expect(await slotInUse(findSlot("tts-polly")!)).toBe(true);
    process.env.TTS_PROVIDER = "gemini";
    expect(await slotInUse(findSlot("tts-polly")!)).toBe(false);
    expect(await slotInUse(findSlot("tts-gemini")!)).toBe(true);
    process.env.STT_PROVIDER = "elevenlabs";
    expect(await slotInUse(findSlot("stt-elevenlabs")!)).toBe(true);
    // The agents' speech service is set to Groq.
    expect(await slotInUse(findSlot("stt-groq")!)).toBe(true);
    expect(await slotInUse(findSlot("stt-mistral")!)).toBe(false);
  });
});
