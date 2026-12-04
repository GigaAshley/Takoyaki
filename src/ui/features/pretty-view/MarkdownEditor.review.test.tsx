/**
 * Review in the markdown editors outside the file window (agent file, role
 * file, skills, project file, About you): a third choice on the editor's own
 * switch, whose changes apply straight to the text — cut lines gone,
 * rewordings in place, never any marks. Front matter is hidden and kept;
 * marks already in the text are ordinary words; no notes; the mic says a
 * line's new wording; the choice isn't remembered.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup, act } from "@testing-library/react";
import { useState } from "react";

vi.mock("@mdxeditor/editor", async () => (await import("./file-window.test-mocks")).mdxEditor());
vi.mock("./CodeEditorImpl", async () => (await import("./file-window.test-mocks")).codeEditor());

const voice: { transcript: string; release: null | (() => void) } = { transcript: "spoken words", release: null };
vi.mock("./useVoiceRecording", () => ({
  useVoiceRecording: () => {
    const [state, setState] = useState<"idle" | "recording" | "transcribing">("idle");
    return {
      state,
      errorMessage: null,
      start: () => setState("recording"),
      cancel: async () => setState("idle"),
      endAppend: async () => {
        // Held (still being written down) until the test releases it.
        if (voice.release === null) {
          setState("transcribing");
          await new Promise<void>((r) => (voice.release = r));
        }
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

import { MarkdownEditor } from "./MarkdownEditor";
import { MARKDOWN_MODE_STORAGE_KEY } from "./markdown-editor-mode-preference";
import { MarkdownSwitchHostContext } from "./markdown-mode-switch";

const FILE = "---\nname: tabitha\ncolor: blue\n---\n\n# Tabitha\n\n- Keeps the box healthy.\n- Checks disk daily.\n\nEnds here.\n";

let last: string | null = null;
let replaceText: (t: string) => void = () => {};
function Harness({ initial, readOnly, disabled }: { initial: string; readOnly?: boolean; disabled?: boolean }) {
  const [text, setText] = useState(initial);
  replaceText = setText;
  return (
    <MarkdownEditor
      filename="identity.md"
      content={text}
      readOnly={readOnly}
      disabled={disabled}
      onChange={(t) => {
        last = t;
        setText(t);
      }}
    />
  );
}

const rows = (): HTMLElement[] => screen.getAllByTestId("review-item");
const rowWith = (text: string): HTMLElement => rows().find((r) => r.textContent?.includes(text))!;
const pressed = (el: HTMLElement): string | null => el.getAttribute("aria-pressed");

async function openReview(): Promise<void> {
  fireEvent.click(await screen.findByTestId("markdown-mode-review"));
  await screen.findByTestId("review-view");
}

beforeEach(() => {
  window.localStorage.clear();
  last = null;
  voice.transcript = "spoken words";
  // Words come back at once unless a test holds them.
  voice.release = () => {};
});
afterEach(() => cleanup());

describe("Review in an editor outside the file window", () => {
  it("sits on the switch beside Formatted and Plain text, and opening it changes nothing", async () => {
    render(<Harness initial={FILE} />);
    const toolbar = await screen.findByTestId("mdx-toolbar");
    expect(within(toolbar).getByTestId("markdown-mode-review")).toBeTruthy();
    await openReview();
    expect(pressed(screen.getByTestId("markdown-mode-review"))).toBe("true");
    // Front matter is the window's own: not a row here.
    expect(rows().map((r) => r.textContent)).toEqual(
      expect.arrayContaining([expect.stringContaining("Tabitha"), expect.stringContaining("Ends here.")]),
    );
    expect(rows().some((r) => r.textContent?.includes("name: tabitha"))).toBe(false);
    expect(rows()).toHaveLength(4);
    expect(last).toBeNull();
  });

  it("a cut applies at once; the line stays struck to put back; Plain text shows it gone", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Checks disk daily.")).getByTestId("review-strike"));
    expect(last).toBe(FILE.replace("- Checks disk daily.\n", ""));
    expect(rowWith("Checks disk daily.").getAttribute("data-removed")).toBe("true");
    expect(screen.getByTestId("review-counts").textContent).toBe("1 cut · 0 reworded");

    // Put it back: the file is as it was.
    fireEvent.click(within(rowWith("Checks disk daily.")).getByTestId("review-strike"));
    expect(last).toBe(FILE);

    fireEvent.click(within(rowWith("Checks disk daily.")).getByTestId("review-strike"));
    fireEvent.click(screen.getByTestId("markdown-mode-plain"));
    const code = (await screen.findByTestId("code-editor")) as HTMLTextAreaElement;
    expect(code.value).toBe(FILE.replace("- Checks disk daily.\n", ""));
    expect(code.value).not.toMatch(/\{--|--\}/);

    // Back in Review: a fresh start from the text as it is now.
    await openReview();
    expect(rows().some((r) => r.textContent?.includes("Checks disk daily."))).toBe(false);
  });

  it("a rewording applies as plain text, keeping the list marker", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Keeps the box")).getByTestId("review-item-text"));
    const box = screen.getByTestId("review-edit-text");
    fireEvent.change(box, { target: { value: "- Keeps every box healthy." } });
    fireEvent.click(screen.getByTestId("review-edit-done"));
    expect(last).toBe(FILE.replace("Keeps the box healthy.", "Keeps every box healthy."));
    expect(screen.getByTestId("review-counts").textContent).toBe("0 cut · 1 reworded");
  });

  it("has no notes, no Copy or Download", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    expect(screen.queryByTestId("review-copy")).toBeNull();
    expect(screen.queryByTestId("review-download")).toBeNull();
    expect(screen.queryByTestId("review-note-mic")).toBeNull();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    expect(screen.queryByTestId("review-edit-note")).toBeNull();
  });

  it("the mic in the reword box says the new wording", async () => {
    voice.transcript = "and then stops";
    render(<Harness initial={FILE} />);
    await openReview();
    expect(screen.queryByTestId("review-wording-mic")).toBeNull();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    fireEvent.click(screen.getByTestId("review-wording-mic"));
    fireEvent.click(screen.getByTestId("review-wording-mic"));
    await waitFor(() =>
      expect((screen.getByTestId("review-edit-text") as HTMLTextAreaElement).value).toBe("Ends here. and then stops"),
    );
    fireEvent.click(screen.getByTestId("review-edit-done"));
    expect(last).toBe(FILE.replace("Ends here.", "Ends here. and then stops"));
  });

  it("Done while the mic is still recording keeps the words in the line", async () => {
    voice.transcript = "for now";
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    fireEvent.click(screen.getByTestId("review-wording-mic"));
    fireEvent.click(screen.getByTestId("review-edit-done"));
    await waitFor(() => expect(last).toBe(FILE.replace("Ends here.", "Ends here. for now")));
  });

  it("Cancel while the mic is recording drops the words", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    fireEvent.click(screen.getByTestId("review-wording-mic"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await new Promise((r) => setTimeout(r, 0));
    expect(last).toBeNull();
  });

  it("text that looks like review marks is ordinary words, kept as written", async () => {
    const marked = "# Notes\n\n{--an agent's own line--}\nkeep {>>this<<}\n\ndrop me\n";
    render(<Harness initial={marked} />);
    await openReview();
    expect(screen.getByTestId("review-counts").textContent).toBe("0 cut · 0 reworded");
    expect(rows().some((r) => r.getAttribute("data-removed") === "true")).toBe(false);
    fireEvent.click(within(rowWith("drop me")).getByTestId("review-strike"));
    expect(last).toBe("# Notes\n\n{--an agent's own line--}\nkeep {>>this<<}\n");
  });

  it("keeps Windows line endings and the front matter exactly", async () => {
    const crlf = FILE.replace(/\n/g, "\r\n");
    render(<Harness initial={crlf} />);
    await openReview();
    fireEvent.click(within(rowWith("Checks disk daily.")).getByTestId("review-strike"));
    expect(last).toBe(crlf.replace("- Checks disk daily.\r\n", ""));
  });

  it("isn't remembered: the preference stays Formatted, and a new editor opens formatted", async () => {
    const { unmount } = render(<Harness initial={FILE} />);
    await openReview();
    expect(window.localStorage.getItem(MARKDOWN_MODE_STORAGE_KEY)).not.toBe("review");
    unmount();
    render(<Harness initial={FILE} />);
    expect(await screen.findByTestId("mdxeditor")).toBeTruthy();
    expect(screen.queryByTestId("review-view")).toBeNull();
  });

  it("works from Plain text too, and goes back to it", async () => {
    window.localStorage.setItem(MARKDOWN_MODE_STORAGE_KEY, "plain");
    render(<Harness initial={FILE} />);
    await screen.findByTestId("code-editor");
    await openReview();
    fireEvent.click(screen.getByTestId("markdown-mode-plain"));
    expect(await screen.findByTestId("code-editor")).toBeTruthy();
  });

  it("isn't offered in a read-only editor, nor inside a file window (which has its own)", async () => {
    render(<Harness initial={FILE} readOnly />);
    await screen.findByTestId("markdown-mode-formatted");
    expect(screen.queryByTestId("markdown-mode-review")).toBeNull();
    cleanup();
    render(
      <MarkdownSwitchHostContext.Provider value={{ onFormattedUnavailable: () => {} }}>
        <Harness initial={FILE} />
      </MarkdownSwitchHostContext.Provider>,
    );
    await screen.findByTestId("mdxeditor");
    expect(screen.queryByTestId("markdown-mode-review")).toBeNull();
  });

  it("wording typed in the box is in the text at once, so leaving Review keeps it", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "Ends there." } });
    expect(last).toBe(FILE.replace("Ends here.", "Ends there."));
    fireEvent.click(screen.getByTestId("markdown-mode-plain"));
    expect(((await screen.findByTestId("code-editor")) as HTMLTextAreaElement).value).toContain("Ends there.");
  });

  it("Cancel in the box puts the line back as it was", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "Ends there." } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(last).toBe(FILE);
  });

  it("Cancel while the words are still being written down drops them", async () => {
    voice.release = null;
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    fireEvent.click(screen.getByTestId("review-wording-mic"));
    fireEvent.click(screen.getByTestId("review-wording-mic"));
    await waitFor(() => expect(voice.release).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    voice.release!();
    await new Promise((r) => setTimeout(r, 0));
    expect(last).toBeNull();
    expect(rowWith("Ends here.").textContent).not.toContain("spoken words");
  });

  it("text replaced from outside (a reload) closes the open box", async () => {
    render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    expect(screen.getByTestId("review-edit-text")).toBeTruthy();
    act(() => replaceText(FILE.replace("- Keeps the box healthy.\n", "")));
    await waitFor(() => expect(screen.queryByTestId("review-edit-text")).toBeNull());
    expect(screen.getAllByTestId("review-item")).toHaveLength(3);
  });

  it("while saving, nothing changes and the open box can't be finished", async () => {
    const { rerender } = render(<Harness initial={FILE} />);
    await openReview();
    fireEvent.click(within(rowWith("Ends here.")).getByTestId("review-item-text"));
    rerender(<Harness initial={FILE} disabled />);
    expect((screen.getByTestId("review-edit-done") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "Ends there." } });
    fireEvent.keyDown(screen.getByTestId("review-edit-text"), { key: "Enter" });
    expect(screen.getByTestId("review-edit-text")).toBeTruthy();
    expect(last).toBeNull();
  });
});
