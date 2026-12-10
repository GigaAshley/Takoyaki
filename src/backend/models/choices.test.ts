import { describe, it, expect, vi, beforeEach } from "vitest";

const stored = new Map<string, string>();
vi.mock("../agent-services/admin/settings-store.js", () => ({
  setSetting: vi.fn(async (service: string, name: string, value: string) => {
    stored.set(`${service}/${name}`, value);
  }),
  clearSetting: vi.fn(async (service: string, name: string) => {
    stored.delete(`${service}/${name}`);
  }),
}));
vi.mock("../database/db/index.js", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: async () =>
          [...stored.entries()]
            .filter(([k]) => k.startsWith("models/"))
            .map(([k, value]) => ({ name: k.slice("models/".length), value, updatedAt: "2026-12-10T00:00:00Z", updatedBy: "u1" })),
      }),
    }),
  }),
}));

import {
  chosenModel,
  clearModelChoice,
  isValidModelName,
  loadModelChoices,
  modelFor,
  modelSource,
  resetModelChoicesForTests,
  setModelChoice,
} from "./choices.js";

beforeEach(() => {
  stored.clear();
  resetModelChoicesForTests();
});

describe("which model a slot uses", () => {
  it("follows the default until someone chooses", () => {
    expect(modelFor("avatar-image")).toBe("gpt-image-2.6-flare");
    expect(modelSource("avatar-image")).toBe("default");
  });

  it("an admin's choice wins over the server's setting, which wins over the default", async () => {
    expect(modelFor("tts-gemini", "gemini-from-env")).toBe("gemini-from-env");
    expect(modelSource("tts-gemini", "gemini-from-env")).toBe("server");
    await setModelChoice("tts-gemini", "gemini-9-tts", "u1");
    expect(modelFor("tts-gemini", "gemini-from-env")).toBe("gemini-9-tts");
    expect(modelSource("tts-gemini", "gemini-from-env")).toBe("admin");
  });

  it("applies at once and back to default undoes it", async () => {
    await setModelChoice("stt-groq", "whisper-large-v4", "u1");
    expect(modelFor("stt-groq")).toBe("whisper-large-v4");
    expect(stored.get("models/stt-groq")).toBe("whisper-large-v4");
    await clearModelChoice("stt-groq");
    expect(modelFor("stt-groq")).toBe("whisper-large-v3-turbo");
    expect(chosenModel("stt-groq")).toBeNull();
    expect(stored.has("models/stt-groq")).toBe(false);
  });

  it("survives a restart: choices are read back from the database", async () => {
    stored.set("models/avatar-drafter", "gpt-6-mini");
    stored.set("models/not-a-slot", "whatever");
    stored.set("models/phone-speech", 'bad"><Hangup/>');
    await loadModelChoices();
    expect(modelFor("avatar-drafter")).toBe("gpt-6-mini");
    // A stored value that isn't a model name is ignored, not sent anywhere.
    expect(modelFor("phone-speech")).toBe("googlev2_telephony");
  });

  it("refuses unknown slots and things that aren't model names", async () => {
    await expect(setModelChoice("no-such-slot", "x", null)).rejects.toThrow();
    await expect(setModelChoice("phone-speech", '"><Hangup/>', null)).rejects.toThrow();
  });
});

describe("model names", () => {
  it.each(["gpt-image-2.6-flare", "amazon.nova-2-sonic-v1:0", "canopylabs/orpheus-v1-english", "deepgram_nova-3", "models@2+x"])(
    "accepts %s",
    (n) => expect(isValidModelName(n)).toBe(true),
  );
  it.each(["", " gpt", "gpt image", 'a"b', "a<b", "-lead", "x".repeat(201)])("refuses %j", (n) =>
    expect(isValidModelName(n)).toBe(false),
  );
});
