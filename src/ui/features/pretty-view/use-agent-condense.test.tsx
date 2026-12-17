// useAgentCondense — Compact conversation for the agent window's Memory
// button: asks first, posts with no guidance, says why when it fails. Shared
// across every window showing the same agent (a request in flight from one
// greys out the others), and the last reading is held through frames that
// come without one.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests, type KitConfirmOptions } from "@/components/kit";

vi.mock("@/main-axios", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, authApi: { post: vi.fn(), get: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { authApi } from "@/main-axios";
import { toast } from "sonner";
import { useAgentCondense, __resetAgentCondenseForTests } from "./use-agent-condense";
import { __resetCompactRequestsForTests } from "@/state/compact-request-store";
import {
  __setSessionContextPctForTests,
  __resetSessionContextPctForTests,
} from "@/api/fleet-status-client";

const postMock = authApi.post as unknown as ReturnType<typeof vi.fn>;
const toastError = toast.error as unknown as ReturnType<typeof vi.fn>;

async function condenseNow(result: { current: ReturnType<typeof useAgentCondense> }) {
  await act(async () => {
    await result.current.condense();
  });
}

describe("useAgentCondense", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    __resetAgentCondenseForTests();
    __resetCompactRequestsForTests();
    __resetKitDialogsForTests();
    __resetSessionContextPctForTests();
  });

  it("a request in flight from one window shows on the other, which sends nothing more", async () => {
    autoAnswerKitDialogs({ confirm: true });
    let answer: (v: unknown) => void = () => {};
    postMock.mockReturnValue(new Promise((r) => (answer = r)));
    const first = renderHook(() => useAgentCondense(1, "willow", "willow"));
    const second = renderHook(() => useAgentCondense(1, "willow", "willow"));
    act(() => {
      void first.result.current.condense();
    });
    await waitFor(() => expect(second.result.current.inFlight).toBe(true));
    await act(async () => {
      await second.result.current.condense();
    });
    expect(postMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer({ status: 200, data: { ok: true } });
    });
    await waitFor(() => expect(second.result.current.inFlight).toBe(false));
    expect(second.result.current.condensing).toBe(true);
  });

  it("holds the last reading through a frame without one, even for a surface mounted later", () => {
    __setSessionContextPctForTests("1", "willow", 70);
    const first = renderHook(() => useAgentCondense(1, "willow", "willow"));
    expect(first.result.current.pct).toBe(70);
    act(() => __setSessionContextPctForTests("1", "willow", null));
    expect(first.result.current.pct).toBe(70);
    const later = renderHook(() => useAgentCondense(1, "willow", "willow"));
    expect(later.result.current.pct).toBe(70);
  });

  it("asks first, without any typed-text line; a dismissed confirm requests nothing", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    const { result } = renderHook(() => useAgentCondense(1, "willow", "willow"));
    await condenseNow(result);
    expect(dialogs.calls).toHaveLength(1);
    const opts = dialogs.calls[0].opts as KitConfirmOptions;
    expect(String(opts.title)).toBe("Compact this conversation?");
    expect(String(opts.body)).not.toContain("typed");
    expect(postMock).not.toHaveBeenCalled();
  });

  it("accepted: posts the request with no guidance and reads as compacting", async () => {
    autoAnswerKitDialogs({ confirm: true });
    postMock.mockResolvedValue({ status: 200, data: { ok: true } });
    const { result } = renderHook(() => useAgentCondense(1, "willow", "willow"));
    await condenseNow(result);
    expect(postMock).toHaveBeenCalledWith("/identities/willow/condense", { hostId: 1 });
    expect(result.current.condensing).toBe(true);
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("Network Error"), "Not connected — try again in a moment"],
    [Object.assign(new Error("500"), { response: { status: 500 } }), "Couldn't compact — something went wrong. Try again in a moment."],
    [Object.assign(new Error("504"), { response: { status: 504 } }), "Couldn't reach this agent's host — try again in a moment"],
  ])("a failed request says why in a toast and claims no compaction (%#)", async (err, words) => {
    autoAnswerKitDialogs({ confirm: true });
    postMock.mockRejectedValue(err);
    const { result } = renderHook(() => useAgentCondense(1, "willow", "willow"));
    await condenseNow(result);
    expect(toastError).toHaveBeenCalledWith(words);
    expect(result.current.condensing).toBe(false);
  });

  it("an answer without ok is a failure too", async () => {
    autoAnswerKitDialogs({ confirm: true });
    postMock.mockResolvedValue({ status: 200, data: {} });
    const { result } = renderHook(() => useAgentCondense(1, "willow", "willow"));
    await condenseNow(result);
    expect(toastError).toHaveBeenCalled();
    expect(result.current.condensing).toBe(false);
  });
});
