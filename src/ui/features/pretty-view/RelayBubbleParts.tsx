import React, { useState } from "react";
import { Volume2, Loader2, Pause, Play, ChevronRight, Mail } from "lucide-react";
import { partyText, type RelayAddressing, type RelayParty } from "./relay-addressing";
import type { SpeakState } from "./useSpeakPlayback";
import { QUOTE_NAME_ATTR, QUOTE_SOURCE_ATTR } from "./quote-selection";

// Shared chrome for the two relay bubbles (RelayInboundBubble /
// RelayOutboundBubble). Three shapes (shape-conversation-view):
//
//   RelayDmCard      — agents messaging each other, seen in an agent's own
//                      conversation: a quiet neutral card, "Aster → Tina" plus
//                      a one-line preview; tap to open.
//   RelayToYouBubble — the agent messaging YOU over the relay: an ordinary
//                      agent bubble, always open, marked with the sidebar's red
//                      envelope (it also reached the user's phone).
//   RelayChatBubble  — a relay room the user opened themselves: the room IS
//                      the pane, so the sender's name over its bubble.
//
// Everything user-facing reads as plain language: no room ids, shell
// variables, file paths, transport names — and no "DM" tag.
// Styles: conversation.css.

/** Unresolved senders land on a cool blue so they still read as "someone". */
export const FALLBACK_HUE = 210;

export function RelaySpeakButton({
  speakState,
  onClick,
}: {
  speakState: SpeakState;
  onClick: (e: React.MouseEvent) => void;
}) {
  // The column runs the bubble's height so the button can stay in view
  // while the corner is scrolled away (conversation.css).
  return (
    <span className="pv-speak-col">
      <button
        type="button"
        onClick={onClick}
        aria-label={
          speakState === "playing"
            ? "Pause speaking"
            : speakState === "paused"
              ? "Resume speaking"
              : "Speak message"
        }
        data-active={speakState === "playing" || speakState === "paused" ? "true" : undefined}
        className="pv-speak-btn"
      >
        {speakState === "loading" ? (
          <Loader2 size={16} className="animate-spin" />
        ) : speakState === "playing" ? (
          <Pause size={16} />
        ) : speakState === "paused" ? (
          <Play size={16} />
        ) : (
          <Volume2 size={16} />
        )}
      </button>
    </span>
  );
}

function initialOf(name: string): string {
  const ch = name.trim()[0];
  return ch ? ch.toUpperCase() : "?";
}

function RelayAvatar({
  name,
  hue,
  avatarUrl,
}: {
  name: string;
  hue: number;
  avatarUrl?: string | null;
}) {
  // A broken image falls back to the initial rather than a broken-image glyph.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = !!avatarUrl && failedUrl !== avatarUrl;
  return (
    <span
      aria-hidden="true"
      data-testid="relay-avatar"
      className="pv-relay-avatar"
      style={{
        background: `linear-gradient(150deg, hsl(${hue},65%,55%), hsl(${hue},60%,38%))`,
      }}
    >
      {showImage ? (
        <img
          src={avatarUrl}
          alt=""
          data-testid="relay-avatar-img"
          className="w-full h-full object-cover"
          draggable={false}
          onError={() => {
            console.warn(`[relay-avatar] image failed; falling back to initial name=${name} url=${avatarUrl}`);
            setFailedUrl(avatarUrl);
          }}
        />
      ) : (
        initialOf(name)
      )}
    </span>
  );
}

/**
 * "⚠ not sent" — tap (or focus + Enter) to read why; the reason was only a
 * hover title before, out of reach on touch and for screen readers.
 */
function NotSent({ reason }: { reason: string }) {
  const [open, setOpen] = useState(false);
  return (
    <span data-testid="relay-not-sent-reason" className="pv-relay-notsent block mt-1" data-pv-no-quote="">
      <button
        type="button"
        className="underline decoration-dotted underline-offset-2 cursor-pointer"
        aria-expanded={open}
        title={reason}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => e.stopPropagation()}
      >
        ⚠ not sent
      </button>
      {open && <span className="block whitespace-normal">{reason}</span>}
    </span>
  );
}

/** An agent by its task line (cut to fit), its name in brackets; a person by name. */
function PartyName({ party }: { party: RelayParty }) {
  const task = party.task?.trim();
  // The card can cut the line further with an ellipsis, so the hover always has it whole.
  return <b title={task ? `${task} (${party.name})` : party.name}>{partyText(party)}</b>;
}

/** "Relay fix (Aster) → Pantheon: setup plan (Tina)" / "… → group with …" / "… sent a DM". */
function WhoLine({
  sender,
  addressing,
  failed,
}: {
  sender: RelayParty;
  addressing: RelayAddressing;
  /** The send failed (error text, shown on hover): a "not sent" marker. */
  failed?: string | null;
}) {
  // In the card's header (itself the open/close control) just the mark; the
  // reason shows in the opened card.
  const notSent = failed ? (
    <span data-testid="relay-not-sent" title={failed} className="pv-relay-notsent">
      ⚠ not sent
    </span>
  ) : null;
  const arrow = <span aria-hidden="true">→</span>;
  return (
    <span data-testid="relay-who-line" className="pv-agent-card-who">
      <PartyName party={sender} />
      {addressing.kind === "dm" ? (
        <>
          {arrow}
          <PartyName party={addressing.to} />
          {notSent}
        </>
      ) : addressing.kind === "group" ? (
        <>
          {arrow}
          <span className="truncate">
            group with{" "}
            {addressing.to.map((p, i) => (
              <React.Fragment key={`${p.name}-${i}`}>
                {i > 0 && ", "}
                <PartyName party={p} />
              </React.Fragment>
            ))}
          </span>
          {notSent}
        </>
      ) : (
        <>
          <span>sent a DM</span>
          {notSent}
        </>
      )}
    </span>
  );
}

export interface RelayDmCardProps {
  /** testid prefix — "relay-inbound" | "relay-outbound". */
  testIdPrefix: string;
  sender: RelayParty;
  addressing: RelayAddressing;
  /** Folded one-liner; empty hides the preview row. */
  preview: string;
  /** Exact timestamp as a hover title (not shown inline). */
  ts?: number;
  open: boolean;
  onToggle: () => void;
  /** Opened content — rendered only while open. */
  children: React.ReactNode;
  speak?: { speakState: SpeakState; onClick: (e: React.MouseEvent) => void } | null;
  /** Error text when the send failed; the card then reads "not sent". */
  failed?: string | null;
}

export function RelayDmCard({
  testIdPrefix,
  sender,
  addressing,
  preview,
  ts,
  open,
  onToggle,
  children,
  speak,
  failed = null,
}: RelayDmCardProps) {
  const hue = sender.hue ?? FALLBACK_HUE;
  return (
    <div className="flex justify-start" data-testid={`${testIdPrefix}-wrap`}>
      <div
        data-testid={`${testIdPrefix}-bubble`}
        data-bubble-hue={hue}
        title={ts !== undefined ? new Date(ts).toLocaleString() : undefined}
        className="pv-agent-card"
      >
        <div
          role="button"
          tabIndex={0}
          data-testid={`${testIdPrefix}-header`}
          aria-expanded={open}
          aria-label={open ? "Collapse message" : "Expand message"}
          onClick={onToggle}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onToggle();
            }
          }}
          className="pv-agent-card-head"
        >
          <RelayAvatar name={sender.name} hue={hue} avatarUrl={sender.avatarUrl} />
          <span className="min-w-0 block">
            <WhoLine sender={sender} addressing={addressing} failed={failed} />
            {!open && preview && (
              <span data-testid={`${testIdPrefix}-preview`} className="pv-agent-card-preview">
                {preview}
              </span>
            )}
          </span>
          <ChevronRight aria-hidden="true" />
        </div>
        {open && (
          <div data-testid={`${testIdPrefix}-body`} className="pv-agent-card-body">
            {children}
            {failed && <NotSent reason={failed} />}
            {speak && <RelaySpeakButton speakState={speak.speakState} onClick={speak.onClick} />}
          </div>
        )}
      </div>
    </div>
  );
}

export interface RelayToYouBubbleProps {
  testIdPrefix: string;
  sender: RelayParty;
  ts?: number;
  children: React.ReactNode;
  speak?: { speakState: SpeakState; onClick: (e: React.MouseEvent) => void } | null;
  /** The send failed (error text, shown on hover): no envelope — the user
   *  was never notified — and a "not sent" mark instead. */
  failed?: string | null;
}

/**
 * The agent notified YOU (a one-on-one relay DM): an agent bubble in the
 * sidebar's notified red (not the sender's colour), always open, with the
 * sidebar's red envelope on its corner. Never folded — even a failed send
 * stays readable; a failed one keeps the sender's colour, since the user was
 * never notified.
 */
export function RelayToYouBubble({ testIdPrefix, sender, ts, children, speak, failed = null }: RelayToYouBubbleProps) {
  const hue = sender.hue ?? FALLBACK_HUE;
  const when = ts !== undefined ? ` · ${new Date(ts).toLocaleString()}` : "";
  return (
    <div className="flex justify-start" data-testid={`${testIdPrefix}-wrap`}>
      <div
        data-testid={`${testIdPrefix}-bubble`}
        data-bubble-hue={hue}
        data-to-you={failed ? undefined : "true"}
        // shape-quote-reply: quotable like any agent bubble; no name — it's
        // the user's own conversation.
        {...{ [QUOTE_SOURCE_ATTR]: "" }}
        // Notified: no pv-hue-surface, so the gold / neutral looks of
        // multi-role and roleless panes can't paint over the red.
        className={`pv-bubble-agent ${failed ? "pv-hue-surface" : "pv-bubble-notified"} whitespace-pre-wrap [overflow-wrap:anywhere]`}
        style={{ ["--pv-b-hue" as string]: String(hue) }}
      >
        {failed ? null : (
          <span
            className="pv-envelope"
            role="img"
            aria-label={`Notified you${when}`}
            title={`Notified you${when}`}
            data-testid="relay-envelope"
          >
            <Mail aria-hidden="true" />
          </span>
        )}
        <div data-testid={`${testIdPrefix}-body`}>{children}</div>
        {failed && <NotSent reason={failed} />}
        {speak && <RelaySpeakButton speakState={speak.speakState} onClick={speak.onClick} />}
      </div>
    </div>
  );
}

export interface RelayChatBubbleProps {
  testIdPrefix: string;
  sender: RelayParty;
  ts?: number;
  children: React.ReactNode;
  speak?: { speakState: SpeakState; onClick: (e: React.MouseEvent) => void } | null;
  /** Who a quote from this bubble names (shape-quote-reply). Defaults to the
   *  sender's name; pass it for "You", which means nothing to the room. */
  quoteName?: string | null;
}

/** Relay-room view: the pane is the conversation, so the bubble is just chat. */
export function RelayChatBubble({ testIdPrefix, sender, ts, children, speak, quoteName }: RelayChatBubbleProps) {
  const hue = sender.hue ?? FALLBACK_HUE;
  const quotedAs = quoteName !== undefined ? quoteName : sender.you ? null : sender.name;
  return (
    <div className="flex justify-start" data-testid={`${testIdPrefix}-wrap`}>
      <div
        data-testid={`${testIdPrefix}-bubble`}
        data-bubble-hue={hue}
        // shape-quote-reply: a quote from a room bubble names who said it.
        {...{ [QUOTE_SOURCE_ATTR]: "" }}
        {...(quotedAs ? { [QUOTE_NAME_ATTR]: quotedAs } : {})}
        title={ts !== undefined ? new Date(ts).toLocaleString() : undefined}
        className="pv-bubble-agent [overflow-wrap:anywhere]"
        style={{ ["--pv-b-hue" as string]: String(hue) }}
      >
        <div data-testid={`${testIdPrefix}-header`} className="pv-bubble-name" data-pv-no-quote="">
          {sender.name}
        </div>
        <div data-testid={`${testIdPrefix}-body`} className="whitespace-pre-wrap">
          {children}
        </div>
        {speak && <RelaySpeakButton speakState={speak.speakState} onClick={speak.onClick} />}
      </div>
    </div>
  );
}
