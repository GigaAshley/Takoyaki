import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import type http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../agent-services/admin/settings-store.js", () => ({
  setSetting: vi.fn(async () => {}),
  clearSetting: vi.fn(async () => {}),
}));
vi.mock("../database/db/index.js", () => ({ getDb: () => ({}) }));
vi.mock("./provider-calls.js", () => ({
  canTry: vi.fn(async (slot: { noTry?: string }) => (slot.noTry ? { ok: false, why: slot.noTry } : { ok: true })),
  slotInUse: vi.fn(async (slot: { id: string }) => slot.id !== "tts-polly"),
  listSlotModels: vi.fn(async () => ({ ok: true, models: ["a-model", "b-model"], live: true })),
  trySlotModel: vi.fn(async (_slot: string, model: string) =>
    model === "gone-model" ? { ok: false, gone: true, message: "404: does not exist" } : { ok: true, detail: "Got a written answer." },
  ),
}));

import { registerModelsAdminRoutes } from "./routes.js";
import { resetModelChoicesForTests } from "./choices.js";
import { trySlotModel } from "./provider-calls.js";

let server: http.Server;
let base: string;

beforeEach(async () => {
  resetModelChoicesForTests();
  delete process.env.TTS_MODEL;
  process.env.TTS_PROVIDER = "gemini";
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerModelsAdminRoutes(router, (req, res, next) => {
    if (req.header("x-test-user") !== "admin") return res.status(403).json({ error: "Not authorized" });
    (req as unknown as { userId: string }).userId = "admin";
    next();
  });
  app.use("/users", router);
  server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/users/admin/models`;
});

afterEach(() => {
  delete process.env.TTS_PROVIDER;
  delete process.env.TTS_MODEL;
  return new Promise<void>((r) => server.close(() => r()));
});

async function call(method: string, path: string, body?: unknown, as = "admin") {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-test-user": as },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

type Row = { id: string; model: string; source: string; inUse: boolean; tryUnavailable: string | null; fixedOptions: string[] | null };

describe("Admin → Models routes", () => {
  it("are admin-only", async () => {
    expect((await call("GET", "", undefined, "someone")).status).toBe(403);
    expect((await call("PUT", "/avatar-image", { model: "x" }, "someone")).status).toBe(403);
  });

  it("lists every model with what it's for, what it's set to, and where that comes from", async () => {
    process.env.TTS_MODEL = "gemini-env-tts";
    const { status, body } = await call("GET", "");
    expect(status).toBe(200);
    const rows = body.models as Row[];
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId["avatar-image"]).toMatchObject({ model: "gpt-image-2.6-flare", source: "default", inUse: true });
    // The server's own setting counts for the selected voice provider only.
    expect(byId["tts-gemini"]).toMatchObject({ model: "gemini-env-tts", source: "server" });
    expect(byId["tts-elevenlabs"]).toMatchObject({ model: "eleven_multilingual_v2", source: "default" });
    expect(byId["tts-polly"]).toMatchObject({ inUse: false, fixedOptions: expect.arrayContaining(["generative"]) });
    expect(byId["phone-speech"].tryUnavailable).toBe("Can only be tried on a real call.");
  });

  it("an admin's choice applies at once and wins; back to default undoes it", async () => {
    process.env.TTS_MODEL = "gemini-env-tts";
    const put = await call("PUT", "/tts-gemini", { model: "gemini-9-tts" });
    expect(put.status).toBe(200);
    expect(put.body.model).toMatchObject({ model: "gemini-9-tts", source: "admin" });
    const del = await call("DELETE", "/tts-gemini");
    expect(del.body.model).toMatchObject({ model: "gemini-env-tts", source: "server" });
  });

  it("refuses unknown models and names that aren't model names", async () => {
    expect((await call("PUT", "/no-such-slot", { model: "x" })).status).toBe(404);
    const bad = await call("PUT", "/phone-speech", { model: '"><Hangup/>' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/isn't a model name/);
    expect((await call("PUT", "/phone-speech", {})).status).toBe(400);
  });

  it("reads the provider's list, and tries a model without saving it", async () => {
    expect((await call("GET", "/avatar-drafter/options")).body).toEqual({ ok: true, models: ["a-model", "b-model"], live: true });
    const ok = await call("POST", "/avatar-drafter/try", { model: "gpt-6-mini" });
    expect(ok.body).toEqual({ ok: true, detail: "Got a written answer." });
    const gone = await call("POST", "/avatar-drafter/try", { model: "gone-model" });
    expect(gone.body).toMatchObject({ ok: false, gone: true });
    expect(vi.mocked(trySlotModel)).toHaveBeenCalledWith("avatar-drafter", "gone-model");
    // Trying doesn't change what's in use.
    const rows = (await call("GET", "")).body.models as Row[];
    expect(rows.find((r) => r.id === "avatar-drafter")?.model).toBe("gpt-5.4-mini");
  });
});
