/**
 * shape-harness-dialogs: while the agent has a dialog open, nothing leaves
 * the composer — typed words would land in the dialog (a lone digit picks a
 * menu option). The box stays typeable and keeps its text; a line says why.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "" }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));

import { ComposeBox, type ComposeBoxProps } from "./ComposeBox";

function baseProps(overrides: Partial<ComposeBoxProps> = {}): ComposeBoxProps {
  return {
    onSend: vi.fn(() => true),
    hostId: 1,
    tmuxSession: "s1",
    canSend: true,
    ...overrides,
  };
}

describe("ComposeBox — dialogOpen holds sending", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("disables Send and keeps the typed text", () => {
    render(<ComposeBox {...baseProps({ dialogOpen: true })} />);
    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    fireEvent.change(textarea, { target: { value: "1" } });
    expect((screen.getByLabelText("Send") as HTMLButtonElement).disabled).toBe(true);
    expect(textarea.value).toBe("1");
  });

  it("Enter doesn't send", () => {
    const onSend = vi.fn(() => true);
    render(<ComposeBox {...baseProps({ onSend, dialogOpen: true })} />);
    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "carry on" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe("carry on");
  });

  it("disables thumbs up", () => {
    render(<ComposeBox {...baseProps({ dialogOpen: true })} />);
    expect((screen.getByLabelText("Send 'thumbs up'") as HTMLButtonElement).disabled).toBe(true);
  });

  it("says why under the box", () => {
    render(<ComposeBox {...baseProps({ dialogOpen: true })} />);
    expect(screen.getByTestId("compose-dialog-hold").textContent).toMatch(/paused while the agent has a dialog open/);
  });

  it("sends normally once the dialog closes", () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ComposeBox {...baseProps({ onSend, dialogOpen: true })} />);
    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "now go" } });
    rerender(<ComposeBox {...baseProps({ onSend, dialogOpen: false })} />);
    expect(screen.queryByTestId("compose-dialog-hold")).toBeNull();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect((onSend.mock.calls[0] as unknown[])[0]).toBe("now go");
  });

  it("a dialog opening holds a send fired afterwards, and the box keeps its text", () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(<ComposeBox {...baseProps({ onSend })} />);
    const textarea = screen.getByPlaceholderText(/message/i) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "2 more things" } });
    rerender(<ComposeBox {...baseProps({ onSend, dialogOpen: true })} />);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea.value).toBe("2 more things");
  });
});
