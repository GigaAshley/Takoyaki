import { createContext } from "react";
import { KitSegmented } from "@/components/kit";
import { useMarkdownEditorMode, type MarkdownEditorMode } from "./markdown-editor-mode-preference";

/**
 * Review on the switch (file window and file pane only): a third choice
 * that's about one open file, never remembered. Picking Formatted or Plain
 * text while reviewing leaves Review and sets that preference as usual.
 */
export interface MarkdownReviewChoice {
  /** The file is showing in Review now. */
  active: boolean;
  onReview: () => void;
  onLeave: () => void;
}

/**
 * The "Formatted | Plain text" switch for markdown files.
 *
 * Where it sits:
 *   - In a file window or file pane, the host puts it in its header beside
 *     the other view switches. The host provides MarkdownSwitchHostContext;
 *     editors inside then draw no switch of their own and report when the
 *     formatted view can't show the file.
 *   - Anywhere else (agent file, role file, About you, …) the editor draws
 *     it at the end of its own toolbar row.
 *
 * The choice is one per-browser preference, so every switch and editor
 * follows a change at once. The file window adds a third choice, Review
 * (see MarkdownReviewChoice), which is never part of that preference.
 */

export interface MarkdownSwitchHost {
  /** The editor fell back to plain text: this file can't be shown formatted. */
  onFormattedUnavailable: (unavailable: boolean) => void;
  /** What the last editor here reported (a rebuilt editor starts from it). */
  formattedUnavailable?: () => boolean;
}

export const MarkdownSwitchHostContext = createContext<MarkdownSwitchHost | null>(null);

/**
 * True around an editor whose text holds review marks: it shows plain text
 * whatever the preference, since the formatted view can't show the marks.
 */
export const MarkdownPlainOnlyContext = createContext(false);

export const FORMATTED_UNAVAILABLE_COPY =
  "This file has markup the formatted view can't show, so it opens as plain text.";

type SwitchValue = MarkdownEditorMode | "review";

const OPTIONS: ReadonlyArray<{ value: SwitchValue; label: string; title: string }> = [
  { value: "formatted", label: "Formatted", title: "Show formatting (headings, bold, lists)" },
  { value: "plain", label: "Plain text", title: "Show the markdown source text" },
];

const REVIEW_OPTION = {
  value: "review" as const,
  label: "Review",
  title: "Go through it line by line: cut, reword, or leave notes",
};

export function MarkdownModeSwitch({
  formattedUnavailable = false,
  size,
  review,
}: {
  formattedUnavailable?: boolean;
  size?: "sm";
  review?: MarkdownReviewChoice;
}): JSX.Element {
  const [mode, setMode] = useMarkdownEditorMode();
  const current: SwitchValue = review?.active ? "review" : formattedUnavailable ? "plain" : mode;
  const options = review ? [...OPTIONS, REVIEW_OPTION] : OPTIONS;
  const onValueChange = (next: SwitchValue): void => {
    if (next === "review") {
      review?.onReview();
      return;
    }
    setMode(next);
    review?.onLeave();
  };
  // A greyed-out segment takes no pointer, so its own hover text can't show:
  // the reason rides on the whole switch instead.
  return (
    <span className="inline-flex" title={formattedUnavailable ? FORMATTED_UNAVAILABLE_COPY : undefined} data-testid="markdown-mode-switch">
    <KitSegmented
      aria-label="Markdown view"
      size={size}
      value={current}
      onValueChange={onValueChange}
      testIdPrefix="markdown-mode"
      options={options.map((o) => {
        const off = o.value === "formatted" && formattedUnavailable;
        return { value: o.value, label: o.label, disabled: off, title: off ? FORMATTED_UNAVAILABLE_COPY : o.title };
      })}
    />
    </span>
  );
}
