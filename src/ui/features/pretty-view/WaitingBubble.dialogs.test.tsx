/**
 * shape-harness-dialogs — WaitingBubble's usage-limit and dialog forms.
 */

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WaitingBubble, describeLimit } from "./WaitingBubble";
import type { HarnessDialogInfo } from "../../api/claude-session-api";

const limit: HarnessDialogInfo = {
  kind: "usage_limit",
  limit: "weekly limit",
  resets: "3pm (America/New_York)",
  stopKey: "1",
  fingerprint: "fpL",
};
const other: HarnessDialogInfo = { kind: "unknown", text: "Select model\n  1. Default", fingerprint: "fpU" };

describe("WaitingBubble — usage limit", () => {
  it("says which limit and when it resets, and OK picks stop and wait", () => {
    const onDialogAnswer = vi.fn();
    render(<WaitingBubble reason="dialog open" dialog={limit} onDialogAnswer={onDialogAnswer} />);
    expect(screen.getByText("The agent hit the weekly limit.")).toBeTruthy();
    expect(screen.getByText("It resets 3pm (America/New_York).")).toBeTruthy();
    // Only one button: the other menu options aren't offered.
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(onDialogAnswer).toHaveBeenCalledWith("stop");
  });

  it("falls back to a plain usage limit when the notice isn't on screen", () => {
    expect(describeLimit(null)).toBe("The agent hit a usage limit.");
    render(
      <WaitingBubble reason="dialog open" dialog={{ ...limit, limit: null, resets: null }} onDialogAnswer={vi.fn()} />,
    );
    expect(screen.getByText("The agent hit a usage limit.")).toBeTruthy();
    expect(screen.queryByText(/It resets/)).toBeNull();
  });

  it("locks OK once sent and says what happened", () => {
    render(
      <WaitingBubble
        reason="dialog open"
        dialog={limit}
        dialogAnswer={{ fingerprint: "fpL", action: "stop", status: "sent" }}
        onDialogAnswer={vi.fn()}
      />,
    );
    expect((screen.getByRole("button", { name: "OK" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Stopped. The agent will wait until the limit resets.")).toBeTruthy();
  });
});

describe("WaitingBubble — other dialogs", () => {
  it("shows the dialog's own text and a Dismiss button", () => {
    const onDialogAnswer = vi.fn();
    render(<WaitingBubble reason="dialog open" dialog={other} onDialogAnswer={onDialogAnswer} />);
    expect(screen.getByTestId("harness-dialog-text").textContent).toBe("Select model\n  1. Default");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDialogAnswer).toHaveBeenCalledWith("dismiss");
  });

  it("a permission prompt wins over a dialog", () => {
    render(
      <WaitingBubble
        reason="permission prompt"
        prompt={{
          title: "Bash command",
          description: null,
          body: "rm x",
          reason: null,
          autoDenySeconds: null,
          yesKey: "1",
          noKey: "2",
          fingerprint: "p",
        }}
        onAnswer={vi.fn()}
        dialog={other}
        onDialogAnswer={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });
});
