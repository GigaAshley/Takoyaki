import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { HeldSend } from "@/api/outside-sends-api";

const decide = vi.hoisted(() =>
  vi.fn(async () => ({ state: "sent", summary: "You sent: x" })),
);
vi.mock("@/api/outside-sends-api", () => ({ decideHeldSend: decide }));
vi.mock("@/state/held-sends-store", () => ({ refreshHeldSends: vi.fn() }));

import { ApprovalCard } from "./ApprovalCard";
import { DecidedLine } from "./DecidedLine";

const held = (id: string, what = "Email"): HeldSend => ({
  id,
  hostId: 1,
  conversation: "scout",
  state: "waiting",
  summary: `${what} to jo@client.com`,
  createdAt: "2026-12-19T10:00:00Z",
  decidedAt: null,
  shown: {
    what,
    from: "me@inside.org",
    recipients: [
      { kind: "To", address: "sam@inside.org", outside: false },
      { kind: "Bcc", address: "jo@client.com", outside: true },
    ],
    parts: [
      { label: "Subject", text: "Q3" },
      { label: "Text", text: "the numbers\nline two" },
    ],
    files: [{ slot: "file1", name: "q3.pdf", ext: "pdf", size: 2048 }],
    otherFiles: [{ name: "old.txt" }],
  },
});

beforeEach(() => {
  vi.useFakeTimers();
  decide.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("approval card", () => {
  it("shows every recipient by kind, the text and the files, from the held send", () => {
    const open = vi.fn();
    render(<ApprovalCard waiting={[held("a"), held("b")]} onOpenFile={open} />);
    expect(screen.getByText("Waiting for your approval")).toBeTruthy();
    expect(screen.getByText("1 of 2")).toBeTruthy();
    expect(screen.getByText("Bcc")).toBeTruthy();
    expect(screen.getByText("jo@client.com")).toBeTruthy();
    expect(screen.getByText("outside")).toBeTruthy();
    expect(screen.getByText(/the numbers/)).toBeTruthy();
    fireEvent.click(screen.getByText("q3.pdf"));
    expect(open).toHaveBeenCalledWith(
      expect.stringContaining("/file/.held-send/a/file1/q3.pdf"),
      "q3.pdf",
    );
    expect(screen.getByText("old.txt")).toBeTruthy();
  });

  it("can't be pressed until it has been on screen a moment, then sends that one", async () => {
    render(<ApprovalCard waiting={[held("a")]} />);
    const send = screen.getByTestId("approval-send") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    expect(send.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(send);
    });
    expect(decide).toHaveBeenCalledWith("a", true);
  });

  it("a card replacing another says so and waits again", async () => {
    const { rerender } = render(<ApprovalCard waiting={[held("a")]} />);
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    rerender(<ApprovalCard waiting={[held("b", "Forward")]} />);
    expect(screen.getByText(/A different send/)).toBeTruthy();
    expect(
      (screen.getByTestId("approval-send") as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("Don't send declines that card", async () => {
    render(<ApprovalCard waiting={[held("a")]} />);
    await act(async () => {
      vi.advanceTimersByTime(1600);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("approval-dont-send"));
    });
    expect(decide).toHaveBeenCalledWith("a", false);
  });
});

describe("decided line", () => {
  it("shows what the person did", () => {
    render(
      <DecidedLine
        state="not_sent"
        summary="You didn't send: Email to jo@client.com"
        ts={0}
      />,
    );
    expect(screen.getByTestId("decided-line").textContent).toContain(
      "You didn't send",
    );
  });
});
