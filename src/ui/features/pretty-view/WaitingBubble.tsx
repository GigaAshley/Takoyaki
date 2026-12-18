// Harness-waiting state indicator for PrettyView.
//
// Shown while fleet-status reports the agent's harness as waiting on the user
// (status === "waiting"). Four forms:
//
//   - Permission prompt form: when the backend could read a Yes/No tool
//     permission prompt off the agent's screen (use-permission-prompt.ts +
//     permission-prompt-screen.ts), the bubble says in plain words what the
//     agent wants to do and why Claude Code is asking, with Allow / Deny
//     buttons. A click sends {type:"permission_answer"}; the backend types the
//     option's digit into the pane only if the same prompt is still on screen.
//     Claude Code auto-denies unattended prompts after a countdown; the bubble
//     shows it and the caller stops rendering the bubble once it runs out.
//
//   - Usage-limit form: Claude Code's "What do you want to do?" menu after a
//     plan limit is hit (harness-dialog-screen.ts). Says which limit and when
//     it resets (when the notice is on screen), with one OK button that picks
//     "Stop and wait for limit to reset". The menu's other options (usage
//     credits, upgrading) aren't offered.
//
//   - Dialog form: any other dialog read off the screen, shown as its own
//     text with a Dismiss button that backs out of it (Escape), so nobody is
//     left behind a dialog only the terminal view could answer.
//
//   - Presence form: the moment before the first probe answers, or a screen
//     with nothing readable — a single line naming what the harness reported.
//
// SECURITY: every string from the pane is rendered as a React text node
// (never dangerouslySetInnerHTML).

import { useState } from "react";
import { Hand } from "lucide-react";
import { cn } from "@/lib/utils";
import { KitButton } from "@/components/kit";
import type { HarnessDialogInfo, PermissionPromptInfo } from "../../api/claude-session-api";
import type { DialogAnswerState, PermissionAnswerState } from "./use-permission-prompt";

export interface WaitingBubbleProps {
  /**
   * The `waitingFor` string as the harness reports it (e.g. "permission
   * prompt", "dialog open"). Null or empty → "Waiting on you".
   */
  reason: string | null;
  /** Parsed on-screen permission prompt; null → presence form. */
  prompt?: PermissionPromptInfo | null;
  /** Whole seconds until Claude Code auto-denies, when it shows a countdown. */
  secondsLeft?: number | null;
  answer?: PermissionAnswerState | null;
  onAnswer?: (choice: "allow" | "deny") => void;
  /** Any other dialog read off the screen; used when `prompt` is null. */
  dialog?: HarnessDialogInfo | null;
  dialogAnswer?: DialogAnswerState | null;
  onDialogAnswer?: (action: "stop" | "dismiss") => void;
}

// The agent asking: an agent bubble in its colour (conversation.css
// .pv-bubble-agent), so it reads as the agent talking — not an alert.
const bubbleClass = cn("pv-bubble-agent pv-hue-surface", "text-[14px]");
const formBubbleClass = cn(bubbleClass, "max-w-[min(720px,86%)] flex flex-col gap-2.5 py-2.5!");
const primaryButtonClass =
  "h-8 rounded-full px-4 text-[13.5px] font-semibold bg-[color:var(--k-t1)] text-[#15161a] hover:bg-white cursor-pointer disabled:opacity-40 disabled:cursor-default";
const secondaryButtonClass =
  "h-8 rounded-full px-4 text-[13.5px] font-semibold bg-black/25 text-[color:var(--k-t1)] hover:bg-black/40 cursor-pointer disabled:opacity-40 disabled:cursor-default";
const screenTextClass =
  "whitespace-pre-wrap font-mono text-[12.5px] leading-[1.5] bg-[rgba(8,9,12,0.72)] border border-white/[0.07] rounded-[10px] px-3 py-2";

/** "wants to run a command" etc., from the prompt's title line. */
export function describeAction(title: string): string {
  if (/^bash\b/i.test(title)) return "wants to run a command";
  if (/edit/i.test(title)) return "wants to edit a file";
  if (/(create|write)/i.test(title)) return "wants to create a file";
  if (/search/i.test(title)) return "wants to search the web";
  if (/(fetch|web)/i.test(title)) return "wants to fetch a web page";
  return `wants to use a tool (${title})`;
}

/** Plain-words explanation of why Claude Code is asking. */
export function describeReason(reason: string | null): string {
  if (reason === null) return "Claude Code wants your OK before it goes ahead.";
  if (/^dangerous rm\b/i.test(reason)) {
    return "Claude Code flagged it as a possibly risky delete and wants your OK.";
  }
  if (/^hook pretooluse/i.test(reason)) {
    return "A safety check on this host asked for your OK.";
  }
  return "Claude Code flagged it as possibly risky and wants your OK.";
}

function formatCountdown(s: number): string {
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, "0")}`;
}

function answerText(answer: PermissionAnswerState): string {
  switch (answer.status) {
    case "sending":
      return answer.choice === "allow" ? "Allowing…" : "Denying…";
    case "sent":
      return answer.choice === "allow"
        ? "Allowed."
        : "Denied. The agent has stopped and is waiting for you to say what to do instead.";
    case "gone":
      return "This prompt had already closed.";
    case "error":
      return "Couldn't send that. Try again.";
  }
}

/** "The agent hit the weekly limit." — or a plain usage limit when unknown. */
export function describeLimit(limit: string | null): string {
  return limit ? `The agent hit the ${limit}.` : "The agent hit a usage limit.";
}

function dialogAnswerText(answer: DialogAnswerState): string {
  switch (answer.status) {
    case "sending":
      return answer.action === "stop" ? "Stopping…" : "Dismissing…";
    case "sent":
      return answer.action === "stop"
        ? "Stopped. The agent will wait until the limit resets."
        : "Dismissed.";
    case "gone":
      return "This dialog had already closed.";
    case "error":
      return "Couldn't send that. Try again.";
  }
}

function UsageLimitForm({
  dialog,
  answer,
  onAnswer,
}: {
  dialog: Extract<HarnessDialogInfo, { kind: "usage_limit" }>;
  answer: DialogAnswerState | null;
  onAnswer: (action: "stop") => void;
}) {
  const headline = describeLimit(dialog.limit);
  const locked = answer !== null && answer.status !== "error" && answer.status !== "gone";
  return (
    <div className={cn("flex", "justify-start")}>
      <div role="group" aria-label={`Usage limit: ${headline}`} data-testid="usage-limit-bubble" className={formBubbleClass}>
        <div className="flex items-start gap-2">
          <Hand className="h-4 w-4 shrink-0 mt-[3px]" aria-hidden="true" />
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="font-medium">{headline}</span>
            {dialog.resets && <span className="break-words">It resets {dialog.resets}.</span>}
            <span className="text-[color:var(--k-t2)]">OK stops the agent until the limit resets.</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <KitButton variant="primary" size="sm" disabled={locked} onClick={() => onAnswer("stop")}>
            OK
          </KitButton>
        </div>
        {answer !== null && (
          <span role="status" className="text-xs">
            {dialogAnswerText(answer)}
          </span>
        )}
      </div>
    </div>
  );
}

function DialogForm({
  dialog,
  answer,
  onAnswer,
}: {
  dialog: Extract<HarnessDialogInfo, { kind: "unknown" }>;
  answer: DialogAnswerState | null;
  onAnswer: (action: "dismiss") => void;
}) {
  const locked = answer !== null && (answer.status === "sending" || answer.status === "sent");
  return (
    <div className={cn("flex", "justify-start")}>
      <div role="group" aria-label="The agent is waiting on a dialog" data-testid="harness-dialog-bubble" className={formBubbleClass}>
        <div className="flex items-start gap-2">
          <Hand className="h-4 w-4 shrink-0 mt-[3px]" aria-hidden="true" />
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="font-medium">The agent is waiting on a dialog</span>
            <span className="text-[color:var(--k-t2)]">
              This one can't be answered here yet. Dismiss backs out of it.
            </span>
          </div>
        </div>
        <pre data-testid="harness-dialog-text" className={cn(screenTextClass, "break-words max-h-[18em] overflow-auto")}>
          {dialog.text}
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          <KitButton size="sm" disabled={locked} onClick={() => onAnswer("dismiss")}>
            Dismiss
          </KitButton>
        </div>
        {answer !== null && (
          <span role="status" className="text-xs">
            {dialogAnswerText(answer)}
          </span>
        )}
      </div>
    </div>
  );
}

export function WaitingBubble({
  reason,
  prompt = null,
  secondsLeft = null,
  answer = null,
  onAnswer,
  dialog = null,
  dialogAnswer = null,
  onDialogAnswer,
}: WaitingBubbleProps) {
  const [showDetails, setShowDetails] = useState(false);
  const displayReason = reason && reason.length > 0 ? reason : "Waiting on you";

  if (prompt === null && dialog !== null && onDialogAnswer) {
    return dialog.kind === "usage_limit" ? (
      <UsageLimitForm dialog={dialog} answer={dialogAnswer} onAnswer={onDialogAnswer} />
    ) : (
      <DialogForm dialog={dialog} answer={dialogAnswer} onAnswer={onDialogAnswer} />
    );
  }

  if (prompt === null || !onAnswer) {
    return (
      <div className={cn("flex", "justify-start")}>
        <div
          role="status"
          aria-label={`Harness waiting on you: ${displayReason}`}
          className={cn(bubbleClass, "flex items-center gap-2")}
        >
          {/* STATIC Hand — motion is WipBubble's channel. */}
          <Hand className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{displayReason}</span>
        </div>
      </div>
    );
  }

  // It's in the agent's own conversation: no need to name it.
  const headline = `The agent ${describeAction(prompt.title)}`;
  const locked = answer !== null && answer.status !== "error";

  return (
    <div className={cn("flex", "justify-start")}>
      <div
        role="group"
        aria-label={`Permission needed: ${headline}`}
        className={cn(bubbleClass, "max-w-[min(720px,86%)] flex flex-col gap-2.5 py-2.5!")}
      >
        <div className="flex items-start gap-2">
          <Hand className="h-4 w-4 shrink-0 mt-[3px]" aria-hidden="true" />
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="font-medium">{headline}</span>
            {prompt.description && (
              <span className="break-words">“{prompt.description}”</span>
            )}
            <span className="text-[color:var(--k-t2)]">{describeReason(prompt.reason)}</span>
          </div>
        </div>

        {/* The real command is always visible — the description is the
            agent's own summary, so approving on it alone would hide exactly
            what the safety check flagged. Show details un-clamps it and adds
            Claude Code's exact reason. */}
        {prompt.body.length > 0 && (
          <pre
            data-testid="permission-prompt-body"
            className={cn(screenTextClass, "break-all", !showDetails && "max-h-[4.5em] overflow-hidden")}
          >
            {prompt.body}
          </pre>
        )}
        {showDetails && prompt.reason && (
          <span className="text-xs opacity-80 break-words">{prompt.reason}</span>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={locked}
            onClick={() => onAnswer("allow")}
            className={primaryButtonClass}
          >
            Allow
          </button>
          <button
            type="button"
            disabled={locked}
            onClick={() => onAnswer("deny")}
            className={secondaryButtonClass}
          >
            Deny
          </button>
          <button
            type="button"
            onClick={() => setShowDetails((v) => !v)}
            className="h-8 px-2 rounded-full text-[12.5px] font-semibold text-[color:var(--k-t2)] hover:text-[color:var(--k-t1)] cursor-pointer"
          >
            {showDetails ? "Show less" : "Show details"}
          </button>
          {secondsLeft !== null && !locked && (
            <span className="text-[12.5px] text-[color:var(--k-t2)] ml-auto tabular-nums" aria-live="off">
              Auto-denies in {formatCountdown(secondsLeft)}
            </span>
          )}
        </div>

        {answer !== null && (
          <span role="status" className="text-xs">
            {answerText(answer)}
          </span>
        )}
      </div>
    </div>
  );
}
