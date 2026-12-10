/**
 * Admin → Models as an admin drives it: the list grouped by what each model
 * is for, one model deeper (the provider's list, typing a name, Try, Save,
 * Back to default), and back. The API is a small in-memory stand-in for the
 * server.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AdminModelRow, AdminModelTry } from "@/api/admin-models-api";

const server = vi.hoisted(() => ({
  rows: [] as AdminModelRow[],
  options: {} as Record<string, string[]>,
  tries: [] as Array<{ slot: string; model: string }>,
  tryAnswer: null as AdminModelTry | null,
}));

vi.mock("@/api/admin-models-api", () => ({
  listAdminModels: vi.fn(async () => structuredClone(server.rows)),
  getAdminModelOptions: vi.fn(async (slot: string) =>
    server.options[slot]
      ? { ok: true, models: server.options[slot], live: true }
      : { ok: false, message: "No key for this provider is set up here, so its list can't be read.", models: [] },
  ),
  setAdminModel: vi.fn(async (slot: string, model: string) => {
    const r = server.rows.find((x) => x.id === slot)!;
    Object.assign(r, { model, source: "admin", changedAt: new Date().toISOString() });
    return structuredClone(r);
  }),
  resetAdminModel: vi.fn(async (slot: string) => {
    const r = server.rows.find((x) => x.id === slot)!;
    Object.assign(r, { model: r.defaultModel, source: "default", changedAt: null });
    return structuredClone(r);
  }),
  tryAdminModel: vi.fn(async (slot: string, model: string) => {
    server.tries.push({ slot, model });
    return server.tryAnswer ?? { ok: true, detail: "Made a test picture." };
  }),
}));

import { AdminModelsPane, CurrentModels } from "./AdminModelsPane";
import { setAdminModel } from "@/api/admin-models-api";

function row(over: Partial<AdminModelRow>): AdminModelRow {
  return {
    id: "avatar-image",
    group: "pictures",
    groupLabel: "Pictures",
    label: "Role and agent pictures",
    provider: "openai",
    providerLabel: "OpenAI",
    model: "gpt-image-2.6-flare",
    source: "default",
    defaultModel: "gpt-image-2.6-flare",
    inUse: true,
    tryUnavailable: null,
    fixedOptions: null,
    changedAt: null,
    ...over,
  };
}

function Harness({ start = null }: { start?: string | null }) {
  const [selected, setSelected] = useState<string | null>(start);
  return <AdminModelsPane selected={selected} onSelect={setSelected} />;
}

beforeEach(() => {
  server.rows = [
    row({}),
    row({
      id: "tts-elevenlabs",
      group: "read-aloud",
      groupLabel: "Reading replies aloud",
      label: "Reading aloud with ElevenLabs",
      provider: "elevenlabs",
      providerLabel: "ElevenLabs",
      model: "eleven_multilingual_v2",
      defaultModel: "eleven_multilingual_v2",
      inUse: false,
    }),
    row({
      id: "phone-speech",
      group: "phone",
      groupLabel: "Phone calls",
      label: "Understanding the reply when someone answers a call",
      provider: "twilio",
      providerLabel: "Twilio",
      model: "googlev2_telephony",
      defaultModel: "googlev2_telephony",
      tryUnavailable: "Can only be tried on a real call.",
      fixedOptions: ["googlev2_telephony", "deepgram_nova-3"],
    }),
  ];
  server.options = {
    "avatar-image": ["gpt-image-2.5-flare", "gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-5.4-mini"],
    "phone-speech": ["googlev2_telephony", "deepgram_nova-3"],
  };
  server.tries = [];
  server.tryAnswer = null;
  vi.mocked(setAdminModel).mockClear();
});

describe("Admin → Models", () => {
  it("lists every model under what it's for, with the provider and what it's set to", async () => {
    render(<Harness />);
    const pictures = await screen.findByTestId("admin-models-group-pictures");
    expect(within(pictures).getByText("Pictures")).toBeTruthy();
    expect(within(pictures).getByText("OpenAI · gpt-image-2.6-flare · default")).toBeTruthy();
    expect(screen.getByTestId("admin-models-group-read-aloud")).toBeTruthy();
    expect(screen.getByTestId("admin-model-unused-tts-elevenlabs").textContent).toBe("Not in use here");
    expect(screen.queryByTestId("admin-model-unused-avatar-image")).toBeNull();
  });

  it("picks from the provider's list, tries it, saves it, and goes back to the default", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(await screen.findByTestId("admin-model-row-avatar-image"));
    await screen.findByTestId("admin-model-view-avatar-image");
    await user.click(await screen.findByTestId("admin-model-option-gpt-image-2.5-flare"));
    expect((screen.getByTestId("admin-model-input") as HTMLInputElement).value).toBe("gpt-image-2.5-flare");

    await user.click(screen.getByTestId("admin-model-try"));
    expect(server.tries).toEqual([{ slot: "avatar-image", model: "gpt-image-2.5-flare" }]);
    expect((await screen.findByTestId("admin-model-try-result")).textContent).toContain("It works.");
    // Trying didn't save anything.
    expect(setAdminModel).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("admin-model-save"));
    expect((await screen.findByTestId("admin-model-saved")).textContent).toContain("now uses gpt-image-2.5-flare");
    expect(screen.getByTestId("admin-model-current").textContent).toContain("chosen by an admin");

    await user.click(screen.getByTestId("admin-model-reset"));
    await waitFor(() => expect(screen.getByTestId("admin-model-current").textContent).toContain("gpt-image-2.6-flare (default"));
    expect(screen.queryByTestId("admin-model-reset")).toBeNull();
  });

  it("searches a long list, and takes a typed name the list doesn't have", async () => {
    const user = userEvent.setup();
    server.options["avatar-image"] = Array.from({ length: 30 }, (_, i) => `model-${i}`);
    render(<Harness start="avatar-image" />);
    await user.type(await screen.findByTestId("admin-model-search"), "model-2");
    const list = screen.getByTestId("admin-model-list");
    expect(within(list).getAllByRole("button").length).toBeGreaterThan(0);
    expect(within(list).queryByText("model-5")).toBeNull();

    const input = screen.getByTestId("admin-model-input");
    await user.clear(input);
    await user.type(input, "gpt-image-3-preview");
    await user.click(screen.getByTestId("admin-model-save"));
    expect(setAdminModel).toHaveBeenCalledWith("avatar-image", "gpt-image-3-preview");
  });

  it("shows a failed Try in the provider's words without blocking Save", async () => {
    const user = userEvent.setup();
    server.tryAnswer = { ok: false, gone: true, message: "400: The model 'gpt-image-1.5' does not exist." };
    render(<Harness start="avatar-image" />);
    const input = await screen.findByTestId("admin-model-input");
    await user.clear(input);
    await user.type(input, "gpt-image-1.5");
    await user.click(screen.getByTestId("admin-model-try"));
    const result = await screen.findByTestId("admin-model-try-result");
    expect(result.textContent).toContain("doesn't offer this model");
    expect(result.textContent).toContain("does not exist");
    expect((screen.getByTestId("admin-model-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("still lets a name be typed when the provider's list can't be read", async () => {
    render(<Harness start="tts-elevenlabs" />);
    expect((await screen.findByTestId("admin-model-options-error")).textContent).toContain("You can still type a name below.");
    expect(screen.getByTestId("admin-model-input")).toBeTruthy();
  });

  it("a model that can't be tried says why, and offers its fixed choices", async () => {
    render(<Harness start="phone-speech" />);
    await screen.findByTestId("admin-model-option-deepgram_nova-3");
    expect((screen.getByTestId("admin-model-try") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Can only be tried on a real call/)).toBeTruthy();
  });
});

describe("the current model on Services and System", () => {
  it("shows what each feature is on, and opens that model under Models", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<CurrentModels pick={(r) => r.group === "pictures"} onOpen={onOpen} testId="cm" />);
    const r = await screen.findByTestId("cm-avatar-image");
    expect(r.textContent).toContain("OpenAI · gpt-image-2.6-flare · default");
    expect(screen.queryByTestId("cm-tts-elevenlabs")).toBeNull();
    await user.click(r);
    expect(onOpen).toHaveBeenCalledWith("avatar-image");
  });
});
