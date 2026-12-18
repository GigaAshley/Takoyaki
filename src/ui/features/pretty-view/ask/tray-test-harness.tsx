// Test-only: the tray as the compose box holds it — picks kept in state
// outside the tray, read back as the next send would carry them.
import { useState } from "react";
import { vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { AskTray, type AskTrayProps } from "./AskTray";
import { parseAskBlock, type Ask } from "./ask-format";
import { anyAnswered, answersToSend, initialDraft, type Draft } from "./tray-helpers";

export function mountTray(body: string, extra: Partial<AskTrayProps> = {}) {
  const r = parseAskBlock(body);
  if (!r.ok) throw new Error(r.error);
  const ask: Ask = r.ask;
  const onSubmit = vi.fn();
  let current: Draft[] = ask.questions.map(initialDraft);
  function Harness({ disabled }: { disabled?: boolean }) {
    const [drafts, setDrafts] = useState<Draft[]>(() => ask.questions.map(initialDraft));
    current = drafts;
    return (
      <AskTray
        open={{ ask, eventId: "e1", replaced: [] }}
        drafts={drafts}
        onDrafts={setDrafts}
        onSubmit={onSubmit}
        hostName="box"
        {...extra}
        disabled={disabled ?? extra.disabled}
      />
    );
  }
  const view = render(<Harness />);
  const tray = within(screen.getByTestId("ask-tray"));
  return {
    ask,
    tray,
    view,
    onSubmit,
    /** What the next send would carry, one per question (null = unanswered). */
    answers: () => answersToSend(ask.questions, current),
    /** The picks as held, before any send filtering. */
    drafts: () => current,
    /** Something is picked, so Send would carry it. */
    sendable: () => anyAnswered(ask.questions, current),
    setDisabled: (disabled: boolean) => view.rerender(<Harness disabled={disabled} />),
  };
}
