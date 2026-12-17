// useAgentCondense — shared across every surface showing the same agent
// (shape-memory-off-pill): a request in flight from one greys out the others,
// and the last reading is held through frames that come without one.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";

vi.mock("@/main-axios", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, authApi: { post: vi.fn(), get: vi.fn() } };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { authApi } from "@/main-axios";
import { useAgentCondense, __resetAgentCondenseForTests } from "./use-agent-condense";
import { __resetCompactRequestsForTests } from "@/state/compact-request-store";
import {
  __setSessionContextPctForTests,
  __resetSessionContextPctForTests,
} from "@/api/fleet-status-client";

const postMock = authApi.post as unknown as ReturnType<typeof vi.fn>;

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

  it("a request in flight from one surface shows on the other, which sends nothing more", async () => {
    autoAnswerKitDialogs({ confirm: true });
    let answer: (v: unknown) => void = () => {};
    postMock.mockReturnValue(new Promise((r) => (answer = r)));
    const menu = renderHook(() => useAgentCondense(1, "willow", "willow"));
    const window = renderHook(() => useAgentCondense(1, "willow", "willow"));
    act(() => {
      void menu.result.current.condense();
    });
    await waitFor(() => expect(window.result.current.inFlight).toBe(true));
    await act(async () => {
      await window.result.current.condense();
    });
    expect(postMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer({ status: 200, data: { ok: true } });
    });
    await waitFor(() => expect(window.result.current.inFlight).toBe(false));
    expect(window.result.current.condensing).toBe(true);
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
});
