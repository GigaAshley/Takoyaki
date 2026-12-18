import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { HarnessDialogInfo } from "../../api/claude-session-api";
import { usePermissionPrompt } from "./use-permission-prompt";

const limit: HarnessDialogInfo = { kind: "usage_limit", limit: "weekly limit", resets: null, stopKey: "1", fingerprint: "fpL" };
const other: HarnessDialogInfo = { kind: "unknown", text: "Pick one", fingerprint: "fpU" };
const state = (dialog: HarnessDialogInfo | null) =>
  ({ type: "permission_prompt_state", prompt: null, dialog }) as const;

describe("usePermissionPrompt — other dialogs", () => {
  it("takes the dialog from the probe reply and answers it by fingerprint", () => {
    const send = vi.fn(() => true);
    const { result } = renderHook(() => usePermissionPrompt(true, send));
    act(() => result.current.handleFrame(state(limit)));
    expect(result.current.dialog).toEqual(limit);
    act(() => result.current.onDialogAnswer("stop"));
    expect(send).toHaveBeenLastCalledWith({ type: "dialog_answer", action: "stop", fingerprint: "fpL" });
    expect(result.current.dialogAnswer?.status).toBe("sending");
    // A second click while in flight sends nothing more.
    act(() => result.current.onDialogAnswer("stop"));
    const sent = (send.mock.calls as unknown as Array<[{ type: string }]>).filter((c) => c[0].type === "dialog_answer");
    expect(sent).toHaveLength(1);
  });

  it("keeps an answered stop shown after the menu closes, until the pane stops waiting", () => {
    const { result, rerender } = renderHook(({ w }) => usePermissionPrompt(w, () => true), { initialProps: { w: true } });
    act(() => result.current.handleFrame(state(limit)));
    act(() => result.current.onDialogAnswer("stop"));
    act(() => result.current.handleFrame({ type: "dialog_answer_result", action: "stop", fingerprint: "fpL", status: "sent" }));
    act(() => result.current.handleFrame(state(null)));
    expect(result.current.dialog).toEqual(limit);
    expect(result.current.dialogAnswer?.status).toBe("sent");
    rerender({ w: false });
    expect(result.current.dialog).toBeNull();
    expect(result.current.dialogAnswer).toBeNull();
  });

  it("re-arms Dismiss when the dialog is still open after one", () => {
    const { result } = renderHook(() => usePermissionPrompt(true, () => true));
    act(() => result.current.handleFrame(state(other)));
    act(() => result.current.onDialogAnswer("dismiss"));
    act(() => result.current.handleFrame({ type: "dialog_answer_result", action: "dismiss", fingerprint: "fpU", status: "sent" }));
    act(() => result.current.handleFrame(state(other)));
    expect(result.current.dialogAnswer).toBeNull();
  });

  it("refuses stop on a dialog that isn't the usage-limit menu", () => {
    const send = vi.fn(() => true);
    const { result } = renderHook(() => usePermissionPrompt(true, send));
    act(() => result.current.handleFrame(state(other)));
    send.mockClear();
    act(() => result.current.onDialogAnswer("stop"));
    expect(send).not.toHaveBeenCalled();
  });

  it("an unanswered dialog goes when the screen no longer shows it", () => {
    const { result } = renderHook(() => usePermissionPrompt(true, () => true));
    act(() => result.current.handleFrame(state(other)));
    act(() => result.current.handleFrame(state(null)));
    expect(result.current.dialog).toBeNull();
  });

  it("reports screenIdle after two probes in a row see only the input box", () => {
    const { result } = renderHook(() => usePermissionPrompt(true, () => true));
    const idle = { type: "permission_prompt_state", prompt: null, dialog: null, idle: true } as const;
    act(() => result.current.handleFrame(idle));
    expect(result.current.screenIdle).toBe(false);
    act(() => result.current.handleFrame(idle));
    expect(result.current.screenIdle).toBe(true);
    act(() => result.current.handleFrame(state(other)));
    expect(result.current.screenIdle).toBe(false);
  });

  it("re-arms OK when the same menu is still there two probes after it was sent", () => {
    const { result } = renderHook(() => usePermissionPrompt(true, () => true));
    act(() => result.current.handleFrame(state(limit)));
    act(() => result.current.onDialogAnswer("stop"));
    act(() => result.current.handleFrame({ type: "dialog_answer_result", action: "stop", fingerprint: "fpL", status: "sent" }));
    act(() => result.current.handleFrame(state(limit)));
    expect(result.current.dialogAnswer?.status).toBe("sent");
    act(() => result.current.handleFrame(state(limit)));
    expect(result.current.dialogAnswer).toBeNull();
  });
});
