import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";

// In-process coverage for the composer while the agent works
// (shape-bell-by-orb): the main button is a dimmed Send — the done-bell sits by
// the orb — and the bell's picks go out through this box's quick send.

vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "" }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));
vi.mock("@/api/skills-api", () => ({
  listSkills: vi.fn().mockResolvedValue([]),
  createSkill: vi.fn(),
  SkillAlreadyExistsError: class SkillAlreadyExistsError extends Error {},
}));

import { ComposeBox, type ComposeBoxProps } from "./ComposeBox";

type QuickSend = ((text: string) => void) | null;

function baseProps(overrides: Partial<ComposeBoxProps> = {}): ComposeBoxProps {
  return {
    onSend: vi.fn(() => true),
    hostId: 1,
    tmuxSession: "s1",
    identityName: "garnet",
    canSend: true,
    agentWorking: true,
    ...overrides,
  };
}

const mainButton = (c: HTMLElement) => c.querySelector<HTMLButtonElement>('button[data-main="true"]')!;

describe("ComposeBox — while the agent works", () => {
  it("the main button is a dimmed Send — no bell, no thumbs-up", () => {
    const { container } = render(<ComposeBox {...baseProps()} />);
    const btn = mainButton(container);
    expect(btn.getAttribute("data-action")).toBe("send");
    expect(btn.getAttribute("aria-label")).toBe("Send");
    expect(btn.disabled).toBe(true);
    expect(screen.queryByTestId("done-bell-button")).toBeNull();
    expect(container.querySelector('[data-action="bell"]')).toBeNull();
    expect(screen.queryByLabelText("Send 'thumbs up'")).toBeNull();
  });

  it("tapping the dimmed Send sends nothing", () => {
    const onSend = vi.fn(() => true);
    const { container } = render(<ComposeBox {...baseProps({ onSend })} />);
    fireEvent.click(mainButton(container));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("lights up as soon as something is typed, and sends it", () => {
    const onSend = vi.fn(() => true);
    const { container } = render(<ComposeBox {...baseProps({ onSend })} />);
    fireEvent.change(screen.getByPlaceholderText("Write a message…"), { target: { value: "one more thing" } });
    const btn = mainButton(container);
    expect(btn.getAttribute("data-action")).toBe("send");
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect((onSend.mock.calls[0] as unknown[])[0]).toBe("one more thing");
  });

  it("back to the thumbs-up when the agent isn't working", () => {
    const { container } = render(<ComposeBox {...baseProps({ agentWorking: false })} />);
    expect(mainButton(container).getAttribute("data-action")).toBe("thumbs");
  });

  it("a relay room keeps its plain Send", () => {
    const { container } = render(<ComposeBox {...baseProps({ mode: "relay" })} />);
    expect(mainButton(container).getAttribute("data-action")).toBe("send");
    expect(container.querySelector('[data-action="bell"]')).toBeNull();
  });
});

describe("ComposeBox — the done-bell's send path", () => {
  it("sends the pick as a quick reply and jumps to the bottom, leaving typed words alone", () => {
    const onSend = vi.fn(() => true);
    const onGoodToGo = vi.fn();
    const ref = { current: null as QuickSend };
    render(<ComposeBox {...baseProps({ onSend, onGoodToGo, quickSendRef: ref })} />);
    const textarea = screen.getByPlaceholderText("Write a message…") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "half a thought" } });
    expect(ref.current).not.toBeNull();
    act(() => ref.current!("/notify-me"));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect((onSend.mock.calls[0] as unknown[])[0]).toBe("/notify-me");
    expect(onGoodToGo).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe("half a thought");
  });

  it("does nothing while the connection is coming back", () => {
    const onSend = vi.fn(() => true);
    const ref = { current: null as QuickSend };
    render(<ComposeBox {...baseProps({ onSend, reconnectingActive: true, quickSendRef: ref })} />);
    act(() => ref.current!("/call-me"));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("does nothing while an aside is up", () => {
    const onSend = vi.fn(() => true);
    const ref = { current: null as QuickSend };
    render(<ComposeBox {...baseProps({ onSend, asideActive: true, quickSendRef: ref })} />);
    act(() => ref.current!("/notify-me"));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("lets go when the box goes away", () => {
    const ref = { current: null as QuickSend };
    const { unmount } = render(<ComposeBox {...baseProps({ quickSendRef: ref })} />);
    expect(ref.current).not.toBeNull();
    unmount();
    expect(ref.current).toBeNull();
  });
});
