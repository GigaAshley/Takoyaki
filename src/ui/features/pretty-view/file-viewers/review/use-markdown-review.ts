import { useMemo, useState } from "react";
import type { MarkdownReviewChoice } from "../../markdown-mode-switch";
import { hasReviewMarks } from "./review-model";

/**
 * Review for one open markdown file, in a file window or file pane.
 *
 * Review is chosen per file and never remembered. Until someone picks a
 * view, a file that already holds review marks shows in Review (so a second
 * pass starts where the first left off) and any other file shows as usual.
 * While the text holds marks, Formatted is off: the marks only read right in
 * Review or Plain text.
 */
export function useMarkdownReview({
  filename,
  loaded,
  draft,
  offerAlways,
  onPick,
}: {
  filename: string;
  /** The file's text as loaded, or null while it isn't. */
  loaded: string | null;
  /** The text as it stands now, edits included. */
  draft: string;
  /** Offer Review on any markdown file (false: only on one that has marks, e.g. a view-only pane). */
  offerAlways: boolean;
  /** Called when Review is picked, e.g. to leave reading for editing. */
  onPick?: () => void;
}): {
  /** Show the file in Review now. */
  active: boolean;
  /** The text as it stands holds marks: keep Formatted off. */
  marked: boolean;
  /** For the view switch; undefined when Review isn't offered. */
  choice: MarkdownReviewChoice | undefined;
  /** Forget the pick (after Cancel): back to the file's own default. */
  reset: () => void;
} {
  const isMarkdown = /\.md$/i.test(filename);
  const [picked, setPicked] = useState<{ filename: string; review: boolean } | null>(null);
  const loadedMarked = useMemo(() => isMarkdown && loaded !== null && hasReviewMarks(loaded), [isMarkdown, loaded]);
  const draftMarked = useMemo(() => isMarkdown && draft !== "" && hasReviewMarks(draft), [isMarkdown, draft]);

  const pick = picked && picked.filename === filename ? picked.review : null;
  const active = isMarkdown && loaded !== null && (pick ?? loadedMarked);
  const offered = isMarkdown && loaded !== null && (offerAlways || loadedMarked);

  const choice = useMemo<MarkdownReviewChoice | undefined>(
    () =>
      offered
        ? {
            active,
            onReview: () => {
              console.info(`[review] open file=${filename}`);
              setPicked({ filename, review: true });
              onPick?.();
            },
            onLeave: () => setPicked({ filename, review: false }),
          }
        : undefined,
    [offered, active, filename, onPick],
  );

  return {
    active,
    marked: draftMarked || (draft === "" && loadedMarked),
    choice,
    reset: () => setPicked(null),
  };
}
