import { afterEach, describe, expect, it, vi } from "vitest";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));

import { ModelGoneError, OPEN_ADMIN_MODELS_EVENT, modelGoneFrom, notifyModelGone, offerAdminModelFix, setViewerIsAdmin } from "./model-gone";

const GONE = { slot: "avatar-image", message: "Pictures for roles and agents can't be made right now: OpenAI no longer offers the model this is set to. An admin can change it under Models." };

afterEach(() => {
  setViewerIsAdmin(false);
  toastError.mockClear();
});

describe("model gone", () => {
  it("reads the server's answer", () => {
    expect(modelGoneFrom({ reason: "model_gone", ...GONE, error: "TTS error" })).toEqual(GONE);
    expect(modelGoneFrom({ error: "TTS error" })).toBeNull();
    expect(modelGoneFrom(null)).toBeNull();
    expect(new ModelGoneError(GONE).slot).toBe("avatar-image");
  });

  it("everyone sees the message; only admins get Change model, which opens Admin → Models on that model", () => {
    notifyModelGone("Couldn't make a picture", GONE);
    expect(toastError).toHaveBeenLastCalledWith("Couldn't make a picture", expect.not.objectContaining({ action: expect.anything() }));

    setViewerIsAdmin(true);
    notifyModelGone("Couldn't make a picture", GONE);
    const opts = toastError.mock.lastCall![1] as { description: string; action: { label: string; onClick: () => void } };
    expect(opts.description).toBe(GONE.message);
    expect(opts.action.label).toBe("Change model");
    const opened = vi.fn();
    window.addEventListener(OPEN_ADMIN_MODELS_EVENT, (e) => opened((e as CustomEvent).detail));
    opts.action.onClick();
    expect(opened).toHaveBeenCalledWith({ slot: "avatar-image" });
  });

  it("where the message already shows, only admins get the extra notice", () => {
    offerAdminModelFix("Couldn't turn your speech into text", GONE);
    expect(toastError).not.toHaveBeenCalled();
    setViewerIsAdmin(true);
    offerAdminModelFix("Couldn't turn your speech into text", GONE);
    expect(toastError).toHaveBeenCalledTimes(1);
  });
});
