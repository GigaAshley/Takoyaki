import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup, act } from "@testing-library/react";
import { useState } from "react";

const voice = {
  state: "idle" as "idle" | "starting" | "recording" | "transcribing",
  transcript: "spoken words",
};
vi.mock("../../useVoiceRecording", () => ({
  useVoiceRecording: () => {
    const [state, setState] = useState(voice.state);
    return {
      state,
      errorMessage: null,
      start: () => setState("recording"),
      cancel: async () => setState("idle"),
      endAppend: async () => {
        setState("idle");
        return { transcript: voice.transcript, glued: voice.transcript };
      },
      endSend: async () => null,
      readLevel: () => null,
      paused: false,
      togglePause: () => {},
    };
  },
}));

import { ReviewView } from "./ReviewView";

function Harness({ initial, onText }: { initial: string; onText: (t: string) => void }) {
  const [text, setText] = useState(initial);
  return (
    <ReviewView
      filename="draft.md"
      content={text}
      onChange={(t) => {
        setText(t);
        onText(t);
      }}
    />
  );
}

const items = (): HTMLElement[] => screen.getAllByTestId("review-item");

let onText: ReturnType<typeof vi.fn<(t: string) => void>>;
beforeEach(() => {
  onText = vi.fn();
  voice.transcript = "spoken words";
});
afterEach(() => cleanup());

describe("ReviewView", () => {
  it("opening and looking changes nothing", () => {
    render(<Harness initial={"# A\n\nb\n"} onText={onText} />);
    expect(items()).toHaveLength(2);
    expect(onText).not.toHaveBeenCalled();
  });

  it("the mic adds spoken words to the line's note", async () => {
    render(<Harness initial={"one\ntwo {>>already<<}\n"} onText={onText} />);
    const mic = within(items()[1]).getByTestId("review-note-mic");
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute("data-recording")).toBe("true"));
    await act(async () => {
      fireEvent.click(mic);
    });
    await waitFor(() => expect(onText).toHaveBeenLastCalledWith("one\ntwo {>>already spoken words<<}\n"));
    expect(within(items()[1]).getByTestId("review-note").textContent).toContain("already spoken words");
  });

  it("striking a reworded line sends the cut; putting it back brings the rewording back", () => {
    render(<Harness initial={"- one\n"} onText={onText} />);
    fireEvent.click(screen.getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "- uno" } });
    fireEvent.click(screen.getByTestId("review-edit-done"));
    expect(onText).toHaveBeenLastCalledWith("- {~~one~>uno~~}\n");
    fireEvent.click(screen.getByTestId("review-strike"));
    expect(onText).toHaveBeenLastCalledWith("- {--one--}\n");
    fireEvent.click(screen.getByTestId("review-strike"));
    expect(onText).toHaveBeenLastCalledWith("- {~~one~>uno~~}\n");
  });

  it("Original wording puts the line back as it was; Escape leaves the line, not the window", () => {
    const outer = vi.fn();
    render(
      <div onKeyDown={outer}>
        <Harness initial={"- {~~one~>uno~~}\n"} onText={onText} />
      </div>,
    );
    fireEvent.click(screen.getByTestId("review-item-text"));
    fireEvent.keyDown(screen.getByTestId("review-edit-text"), { key: "Escape" });
    expect(screen.queryByTestId("review-edit-text")).toBeNull();
    expect(outer).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("review-item-text"));
    fireEvent.click(screen.getByTestId("review-edit-original"));
    fireEvent.click(screen.getByTestId("review-edit-done"));
    expect(onText).toHaveBeenLastCalledWith("- one\n");
  });

  it("a code block is one item, cut whole without breaking it", () => {
    render(<Harness initial={"intro\n\n```\na\nb\n```\n"} onText={onText} />);
    expect(items()).toHaveLength(2);
    fireEvent.click(within(items()[1]).getByTestId("review-strike"));
    expect(onText).toHaveBeenLastCalledWith("intro\n\n{--\n```\na\nb\n```\n--}\n");
  });

  it("lines that would render as nothing show as written", () => {
    render(<Harness initial={"a\n\n---\n<!-- hidden -->\n>\n"} onText={onText} />);
    expect(items().map((li) => within(li).getByTestId("review-item-text").textContent)).toEqual(["a", "---", "<!-- hidden -->", ">"]);
  });

  it("Enter finishes a line's wording; Shift+Enter doesn't break it", () => {
    render(<Harness initial={"one\n"} onText={onText} />);
    fireEvent.click(screen.getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "two" } });
    fireEvent.keyDown(screen.getByTestId("review-edit-text"), { key: "Enter", shiftKey: true });
    expect(onText).toHaveBeenLastCalledWith("{~~one~>two~~}\n");
  });

  it("tapping a note opens its row with the cursor in the note; its ✕ only clears it", () => {
    render(<Harness initial={"one {>>too soon<<}\n"} onText={onText} />);
    fireEvent.click(screen.getByTestId("review-note-text"));
    const note = screen.getByTestId("review-edit-note");
    expect(document.activeElement).toBe(note);
    fireEvent.change(note, { target: { value: "much too soon" } });
    fireEvent.click(screen.getByTestId("review-edit-done"));
    expect(onText).toHaveBeenLastCalledWith("one {>>much too soon<<}\n");

    fireEvent.click(screen.getByLabelText("Clear the note"));
    expect(onText).toHaveBeenLastCalledWith("one\n");
    expect(screen.queryByTestId("review-edit-note")).toBeNull();
  });

  it("a note in a read-only review can't be opened", () => {
    render(<ReviewView filename="d.md" content={"one {>>n<<}\n"} onChange={onText} readOnly />);
    fireEvent.click(screen.getByTestId("review-note-text"));
    expect(screen.queryByTestId("review-edit-note")).toBeNull();
  });
});
