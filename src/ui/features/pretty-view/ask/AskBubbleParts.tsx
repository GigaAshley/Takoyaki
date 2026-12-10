// What an ask leaves in the conversation history: in the agent's bubble a
// quiet "Asked you: …" line where the block was (never controls) with what
// became of the question under it, and on your side an answer bubble — the question quoted small, your choices as chips,
// your note beneath. A block the app can't read shows as plain text.
import { MessageCircleQuestion } from "lucide-react";
import { askMarkerLabel, askMarkerQuestions, askSpeech, parseAskBlock } from "./ask-format";
import type { AskOutcome, ParsedAnswerMessage } from "./answer-format";
import { SPEAK_SKIP_ATTR } from "../speakable-text";
import "./ask.css";

/** The line under the question: what became of it. */
export function outcomeText(outcome: AskOutcome): string {
  switch (outcome.kind) {
    case "waiting":
      return "Waiting for your answer";
    case "replaced":
      return "Replaced by a newer question";
    case "words":
      return "You replied in words";
    case "picked":
      return `You picked: ${outcome.answers.join(" · ")}${outcome.withNote ? " · with a note" : ""}`;
  }
}

export function AskMarker({ body, trayShown = true, outcome }: { body: string; trayShown?: boolean; outcome?: AskOutcome }) {
  const res = parseAskBlock(body);
  if (!res.ok || !trayShown) {
    // Unreadable, or nowhere to answer it (relay rooms have no tray): show
    // what was asked so it can be answered in words.
    return (
      <div className="pv-ask-fallback" data-testid="ask-fallback">
        {body.replace(/\n$/, "")}
      </div>
    );
  }
  return (
    // Never part of a quote (shape-quote-reply).
    <div className="pv-ask-marker" data-testid="ask-marker" data-pv-no-quote="">
      <MessageCircleQuestion aria-hidden="true" />
      <span>
        <span aria-hidden="true" {...{ [SPEAK_SKIP_ATTR]: "" }}>
          {askMarkerLabel(res.ask)}:{" "}
          <b>{askMarkerQuestions(res.ask)}</b>
        </span>
        {/* Read aloud (speak button, voice mode) hears the whole question. */}
        <span className="sr-only">Asked you: {askSpeech(res.ask)}</span>
        {outcome && (
          <span className="pv-ask-outcome" data-kind={outcome.kind} data-testid="ask-outcome" {...{ [SPEAK_SKIP_ATTR]: "" }}>
            {outcome.kind === "picked" ? (
              <>
                You picked: <b>{outcome.answers.join(" · ")}</b>
                {outcome.withNote ? " · with a note" : ""}
              </>
            ) : (
              outcomeText(outcome)
            )}
          </span>
        )}
      </span>
    </div>
  );
}

export function AnswerBubbleBody({ answer }: { answer: ParsedAnswerMessage }) {
  return (
    <div className="pv-answer" data-testid="answer-bubble">
      {answer.answers.map((a, i) => (
        <div key={i} className="pv-answer-item">
          {a.question && <div className="pv-answer-q">{a.question}</div>}
          <ul className="pv-answer-chips">
            {a.unanswered && (
              <li className="pv-answer-chip" data-unanswered="true">Not answered</li>
            )}
            {a.chips.map((c, j) => (
              <li key={j} className="pv-answer-chip">
                {a.ordered && <span className="pv-answer-chip-n">{j + 1}.</span>}
                {c}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {answer.note && <div className="pv-answer-note">{answer.note}</div>}
    </div>
  );
}
