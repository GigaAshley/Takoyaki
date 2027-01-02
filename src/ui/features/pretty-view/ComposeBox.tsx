import { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createLogDedup } from "@/lib/log-dedup";
import { AudioLines, Paperclip, RefreshCw, ThumbsUp, X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  flushComposeDraftKeepalive,
  getComposeDraft,
  putComposeDraft,
} from "@/api/compose-drafts-api";
import { flushAskPicksKeepalive, getAskPicks, putAskPicks } from "@/api/ask-picks-api";
import { deliverAskSecret } from "@/api/ask-secrets-api";
import { stampIdentitySendLog } from "@/api/identity-send-log-api";
import { seedSessionLastMessageAt } from "@/state/session-working-store";
import type { StagedAttachmentLike } from "./AttachmentChipStrip";
import { AttachmentTileRow } from "./AttachmentTileRow";
// Quick 260823-8ji: attachment-path awaits the batch outcome to gate the
// compose textarea + attachment-chip clear on a genuine success signal.
import type { BatchOutcome } from "./use-pretty-view-uploads";
import { useVoiceRecording } from "./useVoiceRecording";
import { LOST_PIECE_MARKER, useVoiceMode, type VoiceModeMessage, type VoiceModePhase } from "./useVoiceMode";
import {
  registerManualRecording,
  useManualRecordingAnywhere,
  useVoiceModeActiveAnywhere,
  VoiceModePaneContext,
} from "./voice-mode-registry";
import { MicButton } from "./MicButton";
import { SkillActionsButton } from "./SkillActionsButton";
import { SlashSkillMenu } from "./SlashSkillMenu";
import { useSkillActions } from "./skill-actions-store";
import { rankSkills } from "./skill-match";
import { MicPill } from "./MicPill";
import { appendVoiceLabel } from "./voice-label";
import { AskTray } from "./ask/AskTray";
import { isSkillCommand, parseAnswerMessage, trayWrapReply } from "./ask/answer-format";
import { anyAnswered, answersToSend, initialDraft, pendingSecrets, picksForSaving, type Draft } from "./ask/tray-helpers";
import type { OpenAsk } from "./ask/open-ask";
import { blockedCommandIn, COMMAND_REFUSED_MESSAGE, isBlockedSkillName } from "@/types/blocked-commands";
import { markTextAreaSend, type TextAreaSendKind } from "./text-area-sends";
import { appendQuote, COMPOSE_PRIMARY_ATTR } from "./quote-selection";

// Compose-and-send box for the pretty view.
//
// Design decisions (per plan 02-02 and D-46 through D-58):
//
// 1. Enter-sends, Shift-Enter-newlines (COMPOSE-02 per D-48).
//    handleKeyDown only intercepts plain Enter; Shift-Enter falls
//    through to browser default textarea behavior (newline insertion).
//    On touch devices Enter never sends — it always inserts a newline,
//    and the Send button is the only send path.
//
// 2. Paste behavior satisfied by browser default — no custom paste
//    handler attached (COMPOSE-05 per D-58/D-60). The "[pasted N lines]"
//    collapse avoidance happens downstream: the send path uses WS
//    input events, not terminal paste, so Claude Code's Ink REPL
//    treats it as typed input.
//
// 3. Text selection intentionally unrestricted (RENDER-04 defense in
//    depth — do NOT add user-select restrictions here).
//
// 4. Optimistic display on send (Phase 50 D-18 — was HARD LOCK; reversed.
//    See .planning/phases/50-optimistic-message-bubbles/50-CONTEXT.md
//    D-01/D-18/D-19). handleSend now fires onOptimisticSend synchronously
//    with the WS write so PrettyView seeds a pending bubble that shows an
//    inline spinner until a matching kind:"message" role:"user" WS frame
//    arrives. On success: clear textarea. On failure: keep text and show
//    error (PrettyView also flips the pending bubble to red per D-20).
//
// 5. Newlines normalized on send: LF preserved, CR eliminated (Ink
//    safety). Supersedes D-50's collapse-to-spaces — see
//    normalizeNewlinesForSend for the full rationale.
//
// 6. Draft body persistence (patch #57).
//
// Voice input: the mic sits beside the main button (`showMicButton`). While
// it records, the mic grows into the dictation pill (MicPill): cancel, live
// trace, pause, add to text — and the main button is Send, which stops the
// recording and sends the words with whatever else is in the box. While
// `voice.state === "transcribing"`, the send button renders disabled.
//
// handleSend accepts an optional `overridePayload?: string` (D-16-05): when
// provided, it is used as the send payload instead of the current `text` state.
// This lets voice.endSend pass the glued transcript synchronously without
// fighting React's async setState batching. ALL handleSend behavior (attachment
// branching, newline normalization, Phase 50 D-18 optimistic-bubble seeding)
// still applies.
//
// Sync-getUserMedia constraint (D-16-02): the hook's `start()` is a plain
// function that calls getUserMedia as its FIRST statement — ComposeBox simply
// passes `voice.start` directly to MicButton's onClick so no await is inserted.
//
//    Body is autosaved to the server on every keystroke via a 400ms
//    debounced PUT /compose-drafts, mirroring MessageQueueDrawer's
//    autosave/flush/retry machinery (patches #39/#49/#55). onBlur
//    flushes immediately. pagehide + visibilitychange fire a
//    fetch(keepalive:true) so a mid-typing tab close survives. A 10s
//    setInterval retries any dirty body after failed saves. Successful
//    send (Send or go-ahead) clears the persisted
//    draft.
//
//    NO ERROR UI on failed autosave — mirrors the same "no ghost UI that
//    lies about state" posture that Phase 50 D-19 keeps for the autosave
//    path (autosave has no optimistic surface, only the send path does).
//    The retry loop is the recovery mechanism.

const DEBOUNCE_MS = 400;

// Phase 31 D-17: module-scoped dedup for [tap] events — tap events fire
// frequently on scroll/pointer flicker so we suppress repeats within 3s
// windows (N=5, W=3000ms — slightly higher N than default because tap volume
// is chatter, shorter W because taps cluster in bursts).
const tapDedup = createLogDedup({ N: 5, W: 3000 });

// Patch #119 — draft-loss belt-and-suspenders: localStorage mirror for the
// compose draft body. Survives any server-side failure mode (bad load key,
// DB not ready, auth, container recreate mid-typing). Hydrate path: if
// server returns empty AND localStorage has content, restore from ls and
// schedule an autosave so the server catches up. Diagnostic console.warns
// on save/load help narrow the still-unknown root cause of post-restart
// draft loss.
//
// Key is namespaced by the currently-logged-in user. A draft typed by
// user A must not be visible when user B logs into the same browser
// (session content is already shared across users with host access, but a
// draft is unsent-private "what I was going to say" content). getCurrentUser()
// reads localStorage.skynet_auth which is set by storeAuth() on login and
// cleared by clearStoredAuth() on logout. Fallback to "__anon" is defensive:
// compose box is only mounted when logged in, so in practice this branch is
// unreachable; the fallback exists so a race between logout and the save
// debounce cannot write an un-ownerable key.
import { getCurrentUser } from "@/state/user-scoped-cache";
import { KitButton } from "@/components/kit";
import { countMarkers, gapFilled, keptConversationKey, placeRecoveredWords } from "./kept-recordings";
import { useKeptRecordings } from "./useKeptRecordings";
import { KeptRecordingsList } from "./KeptRecordingsList";

function composeDraftLsKey(
  hostId: number,
  tmuxSessionKey: string | null | undefined,
): string {
  const user = getCurrentUser() ?? "__anon";
  return `skynet:compose-draft:${user}:${hostId}:${tmuxSessionKey ?? ""}`;
}

// Queued messages saved before "Queue a message" was retired join the body:
// body first, then each queued message, blank ones dropped, a blank line
// between each.
function foldQueueSlotsIntoBody(body: string, slots: readonly unknown[]): string {
  const slotTexts = slots.map((slot) => {
    const text = slot !== null && typeof slot === "object" ? (slot as { text?: unknown }).text : undefined;
    return typeof text === "string" ? text : "";
  });
  return [body, ...slotTexts].filter((part) => part.trim() !== "").join("\n\n");
}

// ============================================================================
// Quick 260823-8ji: attachment-path outcome-failure → user-facing string.
//
// Mapping keeps the compose surface's language consistent with the non-
// attachment path's "Not connected — try again in a moment" convention
// while distinguishing between the four failure reasons so the user knows
// whether to check their connection, wait, or expect an upload retry.
//
// The "superseded" reason returns "" and is never surfaced — the branch
// that would have called this helper for a superseded outcome returns
// early (a newer send is already driving the UI state; stomping it with
// an error would confuse the user).
// ============================================================================
type BatchFailureReasonForCompose = Exclude<BatchOutcome, { ok: true }>["reason"];

function getBatchFailureUserMessage(reason: BatchFailureReasonForCompose): string {
  switch (reason) {
    case "upload_failed":
      return "Upload failed — try again.";
    case "timeout":
      return "Upload timed out — check connection and try again.";
    case "ws_not_open":
      return "Not connected — try again in a moment.";
    case "ws_send_threw":
      return "Connection dropped — try again.";
    case "superseded":
      // never surfaced — the branch that would call this returns early.
      return "";
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return "Send failed — try again.";
    }
  }
}

export interface ComposeBoxProps {
  // Called when the user presses Enter (no shift) with non-empty text.
  // The caller normalizes newlines before calling onSend (CR eliminated, LF
  // preserved), so this may receive a MULTI-LINE payload containing LFs but
  // never a CR.
  // Return true if the send WAS DISPATCHED to the underlying transport;
  // return false if the transport was unavailable (e.g., WS disconnected).
  // The component uses the return to decide whether to clear the textarea
  // (true) or preserve the text and show an inline error (false).
  //
  // Phase 50 D-18 (Blocker #4 pre-req): the second `mqid` arg carries the
  // ComposeBox-generated optimistic-send identifier so PrettyView →
  // IdentitySessionPane → pvSendInputRef → backend armPvSendWatchdog all
  // key their state under the SAME mqid. Optional at the prop-type level
  // for back-compat with existing test doubles that pass `(text) => true`
  // and for any caller that doesn't participate in the pending-bubble
  // flow.
  onSend: (text: string, mqid?: string) => boolean;
  // Phase 50 D-01/D-03: called synchronously from handleSend just before
  // onSend (immediateFailure:false), and again after onSend returns false
  // (immediateFailure:true, D-20 immediate-red-bubble on WS unavailable).
  // The same mqid flows into both calls so PrettyView can track a single
  // PendingSend record and just update its state on the second call.
  // Optional so read-only or non-PrettyView callers stay backward-compat.
  //
  // Phase 80 D-16: optional attachments field for attachment-carrying
  // pending seeds. Text-only funnel callsites (useComposeSend at L471 /
  // L487) omit the field — backward-compat by construction. The seed for
  // attachment sends does NOT fire from ComposeBox at all (per RESEARCH.md
  // § Option B): it fires from PrettyView's onUploadReadyToInject closure
  // in Plan 02, which passes attachments through to handleOptimisticSend.
  // The prop-type widening here is what lets that Plan-02 call typecheck
  // against the shared callback contract.
  onOptimisticSend?: (args: {
    payload: string;
    mqid: string;
    immediateFailure: boolean;
    attachments?: Array<{
      filename: string;
      size: number;
      mimetype: string;
    }>;
  }) => void;
  // Phase 50 D-03 failure-path repopulate surface. When this prop
  // transitions from null/undefined → non-empty string, the useEffect
  // populates the textarea with the value AND fires onOverrideTextConsumed
  // in the same effect (Warning #6 resolution: an ack callback lets the
  // parent transition composeOverrideText back to null cleanly without
  // the effect re-firing on unchanged references).
  overrideText?: string | null;
  // Phase 50 D-03 / Warning #6: ack callback for the overrideText one-way
  // trigger. Fires synchronously in the same useEffect as the setText
  // call. Parent (PrettyView) uses this to clear composeOverrideText
  // back to null so a subsequent parent re-render doesn't force-repopulate
  // the textarea with the same value.
  onOverrideTextConsumed?: () => void;
  // Patch #96: invoked by the ThumbsUp "good to go" button BEFORE dispatching
  // the message text. Jumps scrollTop to bottom and enters Slack-follow mode
  // so the reply comes in stuck to the tail without waiting for the JSONL echo.
  // Optional: omitted when PrettyView is read-only (no onSend prop supplied).
  onGoodToGo?: () => void;
  // shape-interrupt-button: words handed back by a cancelled send. Applied
  // once per id, into the primary box — above anything the user has typed
  // since (never overwriting it). onRestoreApplied then reports the box
  // ("primary") so the caller puts the cancelled message's attachments there.
  // `notice`, when set, is shown under the box (a send the server refused).
  restoreRequest?: { id: string; text: string; notice?: string } | null;
  onRestoreApplied?: (id: string, target: string) => void;
  // shape-quote-reply: quoted lines from the Quote button. Applied once per
  // id, into the primary box — added after whatever is typed (never
  // replacing it), the caret left below the quote ready for the reply.
  quoteRequest?: { id: string; text: string } | null;
  onQuoteApplied?: (id: string) => void;
  // When false, Enter is still accepted for typing (textarea not disabled)
  // but Send button is visually disabled. The send attempt will fail and
  // show the inline error — the component does not need to pre-emptively
  // block the attempt since onSend returns false when WS is not ready.
  canSend?: boolean;
  // Patch #57: identity of the pane the compose box belongs to. Draft
  // body is persisted server-side keyed on (userId, hostId, tmuxSession)
  // — tmuxSession null for non-tmux SSH hosts (Windows / no-tmux).
  hostId: number;
  tmuxSession?: string | null;
  // Optional: pane's registered identity displayName (e.g. "Tina"). Threaded
  // to the send funnel for stamped-log identity attribution + present/empty
  // gating (see useComposeSend). No longer feeds the textarea placeholder —
  // that copy is now universal ("Write a message…") since the identity badge
  // + project breadcrumb carry the who/where context.
  identityName?: string;
  // ============================================================
  // Phase 05 upload wiring — all optional so existing read-only /
  // no-uploads callers stay backward-compatible.
  // ============================================================
  // The staged attachments to render as chips above the textarea.
  // When absent or empty, the chip strip does not mount at all.
  stagedAttachments?: StagedAttachmentLike[];
  // Called when the × on a chip is clicked. The parent hook
  // (usePrettyViewUploads) removes the entry and emits upload_abort
  // if the file was in flight.
  onRemoveAttachment?: (tempId: string) => void;
  // Gates whether the paperclip attach button renders in the aux row.
  // Independent of `isTouchDevice`; either or both may be true.
  // Threaded from PrettyView. Patch #123 decoupled paperclip visibility
  // from the touch-target row-height gate so desktop can also show the
  // paperclip in a compact row (post-#121 aux row has room).
  showPaperclip?: boolean;
  /**
   * Phase 93 D-11: compose chrome mode. When "relay", the Row 1 instrument
   * bar (meter/reset/queue/stop/thumbs-up) AND the Paperclip attach
   * button are HIDDEN monolithically. Textarea + Send visual shell unchanged
   * per D-12. Default "harness" preserves today's behavior at every call site.
   */
  mode?: "harness" | "relay";
  /**
   * The relay room this composer writes to (relay mode): recordings that
   * couldn't be transcribed are kept per conversation, and every relay pane
   * shares hostId 0.
   */
  relayRoomId?: string | null;
  /**
   * Relay rooms that can take files: shows the paperclip in relay mode too.
   * A staged file that can't go (status "error" — e.g. too big for the
   * room) holds Send until it's removed.
   */
  relayFiles?: boolean;
  // Gates the Row 1 top-row min-h between `min-h-[44px]` (touch, WCAG
  // 2.5.5 touch-target compliance) and `min-h-8` (desktop compact).
  // Sourced from PrettyView's useIsTouchDevice() call (patch #102 — the
  // SOLE mobile-vs-desktop discriminator, pointer:coarse + hover:none).
  // Independent of `showPaperclip` — see patch #123 for the decoupling
  // rationale.
  isTouchDevice?: boolean;
  // One callback for BOTH entry points (paperclip picker + textarea
  // paste). The parent hook's stageAttachments handler consumes this.
  onAttachFiles?: (files: File[]) => void;
  // Called instead of onSend when Send is clicked and at least one
  // attachment is staged. The caller (PrettyView) invokes
  // usePrettyViewUploads.startBatch(caption). Send remains ENABLED
  // when attachments are staged even if caption text is empty
  // (UPLOAD-13).
  //
  // Quick 260823-8ji: return shape widened from `void` to
  // `Promise<BatchOutcome>` so handleSend's attachment branch can await
  // a genuine success signal from the batch lifecycle before clearing the
  // compose textarea + attachment chips. On outcome.ok the compose state
  // clears; on !outcome.ok the state is PRESERVED (textarea keeps its
  // value, chips stay on-screen) and an inline error surfaces via
  // setErrorMessage(). Mirrors the non-attachment path's Phase 50 D-20 /
  // D-56 failure-preservation posture so user never loses a compose
  // draft to a silent-clear on WS drop / upload_failed / timeout again.
  // `textArea` marks the caption as typed in the text area (so the server
  // checks it for blocked commands); null for a button's own message.
  onSendWithAttachments?: (caption: string, textArea: TextAreaSendKind | null) => Promise<BatchOutcome>;
  // Called when the user clicks the Retry button that appears when at
  // least one chip has status='error'. Parent hook re-issues the
  // batch. Empty batches or all-complete batches do not surface this
  // button (parent hook returns null in those cases, but the button
  // wouldn't have been visible anyway).
  onRetryBatch?: () => void;
  // ============================================================
  // Phase 14 (plain-language-translation-asides) Wave 3 Task 2 —
  // interface-only extension. Body consumption (button gates + Send→X
  // morph + lucide-react X import) is Wave 4 (14-04) — see CONTEXT.md
  // § ComposeBox morph for semantics. Split into two waves per plan-
  // checker W3 so PrettyView (Wave 3 Task 3) can pass these props
  // typesafely; Wave 4 then implements only the body without any
  // interface risk.
  // ============================================================
  //
  // asideActive — when true, ComposeBox is in ASIDE-DISPLAYED mode per
  // ASIDE-06. Wave 4 will (a) extend each aux-button `disabled`
  // predicate to also gate on this flag being true, and (b) morph the
  // Send button to X (Resume) with the id-hue tint. Textarea remains
  // editable per CONTEXT.md § ComposeBox morph — Wave 4 must NOT
  // gate the textarea on this.
  //
  // Doc-comment note: negative-grep gate on the plan verify block
  // deliberately checks for the literal expression that Wave 4 will
  // add to the disable predicates. This comment describes the future
  // Wave 4 edit in prose, without using the literal comparison
  // expression itself, so the grep gate stays clean here. Precedent:
  // 14-02-SUMMARY.md § Deviations #2 (same doc-comment-vs-negative-
  // grep rewrite pattern from Wave 2).
  asideActive?: boolean;
  // onAsideDismiss — fired when the user clicks the morphed X (Resume)
  // affordance. Wave 4 will wire the Send button's onClick to call
  // this instead of handleSend when asideActive is true. Parent
  // (PrettyView Task 3) supplies the callback that optimistically
  // clears the aside display and WS-sends {type:'aside_dismissed',
  // hostId, tmuxSession} per CONTEXT.md § Dismiss.
  onAsideDismiss?: () => void;
  // Pretty-view WS reconnect window (patch #148 auto-retry between an old
  // socket's onclose and a fresh session frame). During that ~2s window the
  // WS is not open so onSend would no-op silently; disable Send +
  // ThumbsUp + Queue (Send stays Send, unlike asideActive's morph).
  // Textarea, mic, and attach stay usable (mic records locally; attach
  // stores locally until Send).
  //
  // Value from PrettyView: `status === "error"`.
  reconnectingActive?: boolean;
  // The agent has a dialog open (a permission prompt, the usage-limit menu,
  // anything else): sending is held exactly as in the reconnect window — text
  // stays typeable and is kept, but nothing goes out, since a message typed
  // into an open menu would land in the menu (a lone digit picks an option).
  // A line under the box says why. Value from PrettyView: waitingFor !== null.
  dialogOpen?: boolean;
  /**
   * Hands-free voice mode feed (2026-10-06). When supplied, the aux row shows
   * the voice-mode button and its pill (see useVoiceMode, VoiceModeControl).
   * PrettyView supplies it for harness panes only.
   *   isWorking — agent-working signal (turn-end chime).
   *   messages  — pane message stream; new assistant replies are spoken.
   *   voices    — voice candidates, identity → role → fallback ([] = provider default).
   */
  /**
   * The agent is working (the work indicator is up). The main button is then
   * a dimmed Send instead of 👍 while nothing is typed — the done-bell sits by
   * the orb (shape-bell-by-orb).
   */
  agentWorking?: boolean;
  /**
   * shape-bell-by-orb: filled with this box's quick send, so the done-bell by
   * the orb sends Notify me / Call me exactly as the Skills menu would (jump
   * to the bottom, optimistic bubble). Does nothing while an aside is up or
   * the connection is coming back — the same times 👍 is disabled.
   */
  quickSendRef?: React.MutableRefObject<((text: string) => void) | null>;
  voiceModeFeed?: {
    isWorking: boolean;
    messages: ReadonlyArray<VoiceModeMessage>;
    voices: readonly string[];
  };
  // Phase 56 (2026-08-23): the former dormancy-gate boolean prop was
  // DELETED. Compose stays enabled on dormant panes — send triggers invisible
  // wake at the backend send-path (Plan 56-01) with widened watchdog (Plan
  // 56-02). Dormancy is now invisible to the user; ComposeBox has no
  // dormancy-awareness.
  className?: string;
  // shape-interactive-responses: the agent's open question. Shown in the tray
  // above the composer; a tray answer sends with the typed text as its note,
  // and a typed send while it is open tells the agent it was answered in words.
  openAsk?: OpenAsk | null;
  // shape-tray-secrets: the agent's own name (its folder on the machine),
  // where a secret answered in the tray is written. Null outside an agent's
  // own conversation — a secret can't be given there.
  agentKey?: string | null;
  // A send waiting for the person's approval: shown in the tray's place, and
  // never tied to the compose box (its own Send and Don't send).
  approvalCard?: ReactNode;
  // Target host name — the tray resolves picture / file options given as paths.
  hostName?: string;
  onOpenAskFile?: (url: string, filename: string) => void;
  /**
   * A conversation that hasn't started yet (the new-conversation pane). The
   * box then starts the conversation instead of sending into one: Send (or
   * Enter, a dictation, a skill) calls `onStart` with what's typed. Where
   * words can be typed, Send waits for some, as in any conversation; where
   * they can't (`allowText` false), Send starts it with nothing. Send is the
   * main button throughout and waits for `canStart`. While `busy` the box is
   * cleared (the words show as the pane's bubble) and locked — text, mic,
   * skills and Send; when `busy` ends without the pane going (it failed),
   * the words come back for a retry. Nothing is saved as a draft.
   */
  starter?: {
    placeholder: string;
    /** False → nothing can be typed (what's typed would go nowhere). */
    allowText?: boolean;
    canStart: boolean;
    busy: boolean;
    onStart: (text: string) => void;
  };
}

// ============================================================================
// Phase 68 Plan 01 D-01: co-located send-funnel hook.
//
// Extracts the core send transport from handleSend's text-only branch:
//   mqid generation → onOptimisticSend seed (pre-send + failure) → onSend
//   dispatch → submit-entry / submit-success / submit-failed logs.
//
// What the hook does NOT own (stays with each caller per PATTERNS.md §
// "Contract boundary"): setText, clearAfterSend, attachment branching,
// textarea focus, draft persistence, per-trigger UI cleanup.
//
// D-02: optional bubbleTextOverride — when provided, the optimistic bubble
// renders this text instead of the send payload. onSend always receives the
// original payload (e.g. the actual command text), not the override. Rationale:
// thumbs-up renders a 👍 icon; the bubble should show that from birth rather
// than "thumbs up" → icon flip.
//
// D-03: mqid is ALWAYS generated and threaded through — even for callers
// whose bubble will be render-blacklisted (reset). The backend Phase 56 wake
// gate fires on pretty-view submit shape (mqid presence); render-blacklist is
// honored by the render layer downstream, not by omitting the mqid here.
// ============================================================================
function useComposeSend(deps: {
  hostId: number;
  tmuxSession: string | null | undefined;
  identityName?: string;
  onSend: ComposeBoxProps["onSend"];
  onOptimisticSend: ComposeBoxProps["onOptimisticSend"];
}) {
  const { hostId, tmuxSession, identityName, onSend, onOptimisticSend } = deps;
  const send = useCallback(
    (
      payload: string,
      options?: { bubbleTextOverride?: string; trigger?: string; textArea?: TextAreaSendKind },
    ): boolean => {
      const trigger = options?.trigger ?? "unknown";
      const bubbleText = options?.bubbleTextOverride ?? payload;

      // Phase 31 D-02: compose submit instrumentation — normal send path.
      // Format is verbatim from the pre-refactor handleSend L1493 so existing
      // test assertions on the log string continue to pass unmodified.
      console.info(
        `[compose] submit-entry hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} bodyLen=${payload.length} attachmentCount=0 trigger=${trigger}`,
      );

      // Phase 85 (D-03/D-04/D-05/D-06): fire the universal send-log stamp.
      // (a) Backend POST to /identity-send-log/stamp — fire-and-forget so
      //     attempts count regardless of delivery success (D-05).
      // (b) Client-side optimistic advance of session-working-store so the
      //     row reorders instantly on this device (D-06), before the next
      //     fleet-status poll cadence would surface the backend change.
      // Guard: neither call fires when identityName or tmuxSession is
      // missing — the identity concept only applies inside a tmux session
      // and requires the identity name as the D-02 store key.
      if (identityName != null && identityName !== "" && tmuxSession != null) {
        const stampTs = Date.now();
        stampIdentitySendLog(identityName, stampTs);
        seedSessionLastMessageAt(hostId, tmuxSession, stampTs);
        console.info({
          operation: "compose_send_log_stamped",
          hostId,
          tmuxSession,
          identityName,
          ts: stampTs,
        });
      } else {
        console.info({
          operation: "compose_send_log_skipped",
          hostId,
          tmuxSession,
          identityName: identityName ?? null,
          reason:
            identityName == null || identityName === ""
              ? "missing_identity_name"
              : "missing_tmux_session",
        });
      }

      // Phase 50 D-01/D-18: generate the mqid ONCE per send. Pattern is
      // `pv-optim-<ms>-<8hex>` — deterministic-enough for FIFO ordering +
      // unique enough that concurrent sends don't collide.
      const mqid = `pv-optim-${Date.now()}-${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`;

      // Phase 50 D-01: fire the optimistic-bubble seed BEFORE the WS send so
      // PrettyView renders the pending bubble on the same React frame as the
      // send dispatches. D-02: pass bubbleText (may be the override) to the
      // bubble; the raw payload goes to onSend unchanged.
      onOptimisticSend?.({ payload: bubbleText, mqid, immediateFailure: false });

      // Sends out of the text area are marked so the server checks them for
      // blocked commands; button sends never are.
      if (options?.textArea) markTextAreaSend(mqid, options.textArea);

      // D-03: mqid ALWAYS passed regardless of bubbleTextOverride or render-blacklist.
      const dispatched = onSend(payload, mqid);

      if (dispatched) {
        console.info(
          `[compose] submit-success hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} bodyLen=${payload.length}`,
        );
      } else {
        console.warn(
          `[compose] submit-failed hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} bodyLen=${payload.length} err="not-connected"`,
        );
        // Phase 50 D-20: fire a SECOND onOptimisticSend with immediateFailure
        // so PrettyView flips the just-seeded pending bubble to red state
        // immediately (no waiting on the 20s timer for the WS-not-open case).
        onOptimisticSend?.({ payload: bubbleText, mqid, immediateFailure: true });
      }

      return dispatched;
    },
    [hostId, tmuxSession, identityName, onSend, onOptimisticSend],
  );

  return { send };
}

const EMPTY_VOICE_MODE_MESSAGES: ReadonlyArray<VoiceModeMessage> = [];
const EMPTY_VOICE_MODE_VOICES: readonly string[] = [];

// Screen-reader status for the voice-mode pill (it shows no words).
const VOICE_MODE_LABEL: Record<VoiceModePhase, string> = {
  off: "",
  starting: "Starting",
  listening: "Listening",
  hearing: "Hearing",
  transcribing: "Sending",
  speaking: "Speaking",
  paused: "Paused",
};

/** Tooltip on mics disabled because voice mode is on. */
const VOICE_MODE_ON_TITLE = "Voice mode is on";
/** Tooltip on the voice-mode button while voice mode is on in another pane. */
const VOICE_MODE_SWITCH_TITLE = "Switch voice mode here";
/** Tooltip on voice-mode buttons disabled because a mic is recording somewhere. */
const MIC_RECORDING_TITLE = "A mic is recording";

/**
 * Voice mode in the composer row. Off: an icon button that starts it. On:
 * the button grows into the voice-mode pill — end, live trace (the mic, or
 * the reply while one is read aloud), pause, skip.
 */
function VoiceModeControl({
  phase,
  disabled,
  disabledTitle,
  startTitle = "Start voice mode",
  onStart,
  onStop,
  paused,
  onTogglePause,
  onSkip,
  canSkip,
  skipDiscards,
  readLevel,
}: {
  phase: VoiceModePhase;
  disabled: boolean;
  /** Tooltip shown instead of `startTitle` when disabled. */
  disabledTitle?: string;
  /** Tooltip while enabled ("Start voice mode", or the switch wording). */
  startTitle?: string;
  onStart: () => void;
  onStop: () => void;
  paused: boolean;
  onTogglePause: () => void;
  onSkip: () => void;
  canSkip: boolean;
  /** Skip would discard the user's unsent words. */
  skipDiscards: boolean;
  readLevel: () => number | null;
}) {
  if (phase === "off") {
    return (
      <button
        type="button"
        className="pv-cbtn"
        onClick={onStart}
        disabled={disabled}
        aria-label="Start voice mode"
        title={disabled ? disabledTitle ?? "Start voice mode" : startTitle}
        data-testid="voice-mode-button"
        data-phase="off"
      >
        <AudioLines aria-hidden="true" />
      </button>
    );
  }
  return (
    <div data-testid="voice-mode-button" data-phase={phase} data-paused={paused ? "true" : undefined} className="contents">
      <MicPill
        kind="voice"
        readLevel={readLevel}
        onEnd={onStop}
        paused={paused}
        onTogglePause={onTogglePause}
        busy={phase === "starting" || phase === "transcribing"}
        speaking={phase === "speaking"}
        onSkip={onSkip}
        skipEnabled={canSkip}
        skipDiscards={skipDiscards}
      />
    </div>
  );
}

export function ComposeBox({
  onSend,
  onOptimisticSend,
  overrideText,
  onOverrideTextConsumed,
  canSend,
  hostId,
  tmuxSession,
  identityName,
  onGoodToGo,
  restoreRequest,
  onRestoreApplied,
  quoteRequest,
  onQuoteApplied,
  stagedAttachments,
  onRemoveAttachment,
  showPaperclip,
  relayFiles = false,
  mode = "harness",
  relayRoomId = null,
  isTouchDevice,
  onAttachFiles,
  onSendWithAttachments,
  onRetryBatch,
  asideActive,
  onAsideDismiss,
  reconnectingActive: reconnectingProp,
  dialogOpen = false,
  agentWorking = false,
  quickSendRef,
  voiceModeFeed,
  className,
  openAsk = null,
  approvalCard = null,
  agentKey = null,
  hostName,
  onOpenAskFile,
  starter,
}: ComposeBoxProps) {
  // Nothing can go out right now: between sockets, or a dialog is open.
  const sendHeld = reconnectingProp === true || dialogOpen;
  // Live value for sends that land after a wait (dictation's transcription):
  // a dialog can open in between.
  const dialogOpenRef = useRef(dialogOpen);
  dialogOpenRef.current = dialogOpen;
  /** True (and logged) when a dialog is open, so the send must not go. */
  const heldByDialog = (trigger: string): boolean => {
    if (!dialogOpenRef.current) return false;
    console.info(`[compose] send-held reason=dialog_open hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} trigger=${trigger}`);
    return true;
  };
  // Drafts are kept per conversation; a relay room or a conversation that
  // hasn't started yet has none to keep them under.
  const keepsDraft = mode !== "relay" && starter === undefined;
  const hasStarter = starter !== undefined;
  // Phase 05 — hidden file input driven by the paperclip button. When the
  // input's change event fires, we normalize the FileList to a plain array
  // and hand it to onAttachFiles (which the parent hook's stageAttachments
  // then consumes). Clearing input.value after selection allows the same
  // file to be re-picked later — some browsers otherwise no-op a repeat
  // selection because the "value hasn't changed."
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handleOpenFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);
  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      if (files.length > 0) onAttachFiles?.(files);
      // Reset so the same file can be picked again in the same session.
      e.target.value = "";
    },
    [onAttachFiles],
  );
  // Phase 05 — clipboard paste of file-shaped payloads (screenshots,
  // dragged-from-Files.app, etc.). Text pastes fall through to the
  // browser default so the existing "[pasted N lines]" collapse-
  // avoidance path (COMPOSE-05) is unchanged.
  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length > 0) {
        e.preventDefault();
        onAttachFiles?.(files);
      }
    },
    [onAttachFiles],
  );

  // Phase 16 — voice recording state machine. Owns MediaRecorder lifecycle,
  // fetch to /voice/transcribe, and transcript-to-text glue rule.
  // Pass logContext so voice log lines carry hostId/sessionId per D-12.
  // shape-keep-failed-recordings: a recording that couldn't be transcribed is
  // kept for this conversation and listed under the box.
  const keptConversation = keptConversationKey(hostId, tmuxSession, mode === "relay" ? relayRoomId : null);
  const voiceKeep = useMemo(() => ({ conversation: keptConversation }), [keptConversation]);
  const voice = useVoiceRecording({ hostId: hostId ?? undefined, sessionId: tmuxSession ?? undefined }, voiceKeep);

  // Phase 05 — derived state for the Send-routing decision + Retry button.
  const hasAttachments = (stagedAttachments?.length ?? 0) > 0;
  const relaySendBlocked =
    mode === "relay" && (stagedAttachments ?? []).some((a) => a.status === "error");
  const hasErroredChip = !!stagedAttachments?.some((a) => a.status === "error");
  const [text, setText] = useState("");
  // Phase 50 D-03 failure-path repopulate surface. Warning #6 (checker
  // feedback iteration 1): onOverrideTextConsumed acks the one-way
  // overrideText trigger so the parent (PrettyView) can transition
  // composeOverrideText back to null without the useEffect re-firing on
  // unchanged references. Fires ONLY when overrideText is a non-empty
  // string; null / undefined / "" no-op.
  useEffect(() => {
    if (typeof overrideText === "string" && overrideText.length > 0) {
      setTextProgrammatic(overrideText);
      onOverrideTextConsumed?.();
    }
  }, [overrideText, onOverrideTextConsumed]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Slash skill list (shape slash-skill-menu). Open while the text starts
  // with a slash, the caret sits inside that first word, and the user typed
  // the text themselves (a restored draft, a dictation or an override never
  // pops it open). Escape, a click away, or the caret leaving the word
  // dismisses it until the text changes. Only where the lightning-bolt menu
  // lives (never relay) and only while the box can send.
  // Skills belong to a machine; a conversation not started yet has one only
  // once something is picked.
  const skillsHere =
    mode !== "relay" && (starter === undefined || (hostId > 0 && starter.allowText !== false));
  const slashSkills = useSkillActions(hostId, skillsHere);
  const [slashCaret, setSlashCaret] = useState<{ start: number; end: number } | null>(null);
  const [slashTypedText, setSlashTypedText] = useState<string | null>(null);
  const [slashDismissedText, setSlashDismissedText] = useState<string | null>(null);
  // The highlight belongs to one query; a new query starts back at the top.
  const [slashHighlight, setSlashHighlight] = useState<{ query: string; index: number }>({ query: "", index: 0 });
  const slashMenuId = useId();
  const slashPendingCaretRef = useRef<number | null>(null);
  const slashToken = text.startsWith("/") ? text.slice(0, /\s/.exec(text)?.index ?? text.length) : null;
  const slashQuery = slashToken?.slice(1) ?? "";
  const slashEligible =
    skillsHere &&
    canSend !== false &&
    asideActive !== true &&
    sendHeld !== true &&
    slashToken !== null &&
    slashTypedText === text &&
    slashDismissedText !== text &&
    slashCaret !== null &&
    slashCaret.start === slashCaret.end &&
    slashCaret.start >= 1 &&
    slashCaret.start <= slashToken.length;
  // Names the text area refuses to send (Claude Code's own commands, the
  // identity loader) are left out: filling one in would only end in a refusal.
  const slashMatches = slashEligible
    ? rankSkills((slashSkills ?? []).filter((s) => !isBlockedSkillName(s.name)), slashQuery)
    : [];
  const slashOpen = slashMatches.length > 0;
  const slashIndex = slashOpen
    ? Math.min(slashHighlight.query === slashQuery ? slashHighlight.index : 0, slashMatches.length - 1)
    : 0;

  const slashOpenLoggedRef = useRef(false);
  useEffect(() => {
    if (slashOpen === slashOpenLoggedRef.current) return;
    slashOpenLoggedRef.current = slashOpen;
    console.info(`[slash-skills] ${slashOpen ? "open" : "close"} hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} count=${slashMatches.length}`);
  }, [slashOpen, slashMatches.length, hostId, tmuxSession]);

  // A pick rewrites the text; put the caret after the filled-in name once
  // the new value is in the box. A quote uses the same hand-off to leave the
  // caret below the quoted lines.
  useLayoutEffect(() => {
    const pos = slashPendingCaretRef.current;
    const el = textareaRef.current;
    if (pos === null || !el) return;
    slashPendingCaretRef.current = null;
    if (document.activeElement !== el) el.focus();
    el.setSelectionRange(pos, pos);
  }, [text]);

  // Text set by code — a send clearing the box, a restored draft or
  // interrupted message, dictation — is not typing: the slash list stays shut
  // and any earlier dismissal is forgotten.
  function setTextProgrammatic(next: string) {
    setText(next);
    setSlashTypedText(null);
    setSlashDismissedText(null);
  }

  // Not started yet: what the box held when it started the conversation.
  // Starting clears the box (the words show as the pane's bubble); if it
  // ends without the pane going — it failed — they come back for a retry.
  const startedTextRef = useRef<string | null>(null);
  const starterBusy = starter?.busy === true;
  // Layout effect: the box empties / refills in the same paint as the
  // pane's bubble / failure line, never a frame apart.
  useLayoutEffect(() => {
    if (starterBusy) {
      if (startedTextRef.current !== null) setTextProgrammatic("");
      return;
    }
    const back = startedTextRef.current;
    startedTextRef.current = null;
    if (back !== null) {
      console.info(`[compose] start ended without starting — words back in the box len=${back.length}`);
      setTextProgrammatic(back);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [starterBusy]);

  function noteSlashCaret(el: HTMLTextAreaElement) {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    // Only slash-led text needs the caret; skip the re-render otherwise.
    if (el.value.startsWith("/")) {
      setSlashCaret((c) => (c && c.start === start && c.end === end ? c : { start, end }));
    }
    // The caret leaving the name (typing the space after it, clicking or
    // arrowing past it) closes the list like Escape does.
    if (slashOpen) {
      const value = el.value;
      const tokenLen = value.startsWith("/") ? (/\s/.exec(value)?.index ?? value.length) : 0;
      if (start !== end || start < 1 || start > tokenLen) {
        console.info(`[slash-skills] dismiss hostId=${hostId} reason=caret`);
        setSlashDismissedText(value);
      }
    }
  }

  function dismissSlash(reason: "escape" | "blur") {
    console.info(`[slash-skills] dismiss hostId=${hostId} reason=${reason}`);
    setSlashDismissedText(text);
  }

  function pickSlashSkill(name: string, via: "enter" | "tab" | "click") {
    if (slashToken === null) return;
    const head = `/${name}`;
    const rest = text.slice(slashToken.length);
    const next = /^\s/.test(rest) ? head + rest : `${head} ${rest}`;
    const caret = head.length + 1;
    console.info(`[slash-skills] pick hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} skill=${name} via=${via} query="${slashQuery}"`);
    setSlashCaret({ start: caret, end: caret });
    if (next === text) {
      // Same text (the name was already complete): no re-render will place
      // the caret, so place it now.
      textareaRef.current?.setSelectionRange(caret, caret);
      return;
    }
    slashPendingCaretRef.current = caret;
    handleTextChange(next);
  }

  /** Keys the slash list takes while it shows. True when the key was used. */
  function handleSlashKey(e: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!slashOpen) return false;
    if (e.nativeEvent.isComposing || e.keyCode === 229) return false;
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    const n = slashMatches.length;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        if (e.shiftKey) return false;
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setSlashHighlight({ query: slashQuery, index: (slashIndex + step + n) % n });
        return true;
      }
      case "Tab":
        if (e.shiftKey) return false;
        e.preventDefault();
        pickSlashSkill(slashMatches[slashIndex].name, "tab");
        return true;
      case "Escape":
        e.preventDefault();
        dismissSlash("escape");
        return true;
      case "Enter": {
        if (e.shiftKey) return false;
        const top = slashMatches[slashIndex];
        // Already the full name: Enter sends (the normal Enter path), rather
        // than only adding a space. Phones never send on Enter.
        if (isTouchDevice !== true && top.name === slashQuery) {
          console.info(`[slash-skills] exact-send hostId=${hostId} skill=${top.name}`);
          return false;
        }
        e.preventDefault();
        pickSlashSkill(top.name, "enter");
        return true;
      }
      default:
        return false;
    }
  }
  const composeRootRef = useRef<HTMLDivElement>(null);
  // Quick 260802-wxy: refs + state for the overlaid chip strip inside the
  // primary textarea wrapper. The strip is absolutely positioned at top-0
  // and the textarea's paddingTop grows to accommodate its rendered height
  // so composed text never underlaps the chips. ResizeObserver drives the
  // measurement (chips wrap when the strip's flex-wrap runs out of width).
  const chipStripRef = useRef<HTMLDivElement | null>(null);
  const [chipStripHeight, setChipStripHeight] = useState(0);
  // Patch #135: cache of the 6-row height cap (px), computed once on mount
  // from getComputedStyle(el).lineHeight × 6. Null until first useLayoutEffect
  // pass consults the DOM. 144px fallback (24 × 6) covers the JSDOM `normal`
  // keyword branch where parseFloat resolves to NaN.
  const maxHeightPxRef = useRef<number | null>(null);

  // Patch #181: press feedback on every composebox button. Delegated
  // handler on the compose root adds `.pv-btn-pressed` to whatever
  // <button> was tapped for a fixed 250ms window, regardless of how long
  // the tap is held or when :active drops. Rationale: pretty-view buttons
  // like ThumbsUp ("thumbs up") produce message bubbles asynchronously —
  // the underlying session decides when the message lands — so user
  // needs an immediate local ack that her tap registered. The `:active`
  // pseudo-class alone drops the moment the finger releases (very short
  // on mobile), so we drive the styling from a JS-added class with a
  // fixed decay window. Skip disabled buttons — no action fired, no
  // reason to flash.
  //
  // PATCH #339 (textarea-tap-coordinate-mismatch-ios-diag arc):
  // Original patch #181 listener used `pointerdown` at CAPTURE phase.
  // Diagnostic (patch #338) confirmed a shared iOS PWA symptom class
  // with tanya's context-menu-item-first-tap-suppressed-on-ios bug:
  // capture-phase mousedown/pointerdown listeners at parent scope cause
  // iOS Safari to silently drop the native tap→action synthesis (caret
  // positioning for textareas; click synthesis for buttons/menu items)
  // some percentage of the time (30% no-op rate captured across 20
  // pointerdowns on the compose textarea). Fix: move to `pointerup` at
  // BUBBLE phase — fires AFTER iOS has already committed its native
  // tap action, so it can't sit in the intercept path. Flash timing
  // shifts from press-down (pointerdown) to press-release (pointerup),
  // a delta of typically 50-150ms — indistinguishable from the caller's
  // perspective for the "immediate ack" use case since :active from
  // browser default still fires on press-down as usual. Same delegation
  // pattern, same 250ms fixed decay, same button.closest + disabled
  // guard — only the event name + capture flag change.
  useEffect(() => {
    const root = composeRootRef.current;
    if (!root) return;
    const onUp = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target || typeof target.closest !== "function") return;
      const btn = target.closest("button") as HTMLButtonElement | null;
      if (!btn || !root.contains(btn)) return;
      if (btn.disabled) return;
      btn.classList.add("pv-btn-pressed");
      window.setTimeout(() => {
        btn.classList.remove("pv-btn-pressed");
      }, 250);
    };
    root.addEventListener("pointerup", onUp);
    return () => {
      root.removeEventListener("pointerup", onUp);
    };
  }, []);

  // Patch #57 persistence refs.
  // dirtyBodyRef: null = no pending save; string (including "") = the
  // most-recent unsaved value that needs to reach the server. Mirrors
  // MessageQueueDrawer's dirtyBodiesRef per-item semantics but scoped
  // to the single draft this component owns.
  const dirtyBodyRef = useRef<string | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Mirror of `text` so async callbacks (interval tick, pagehide handler)
  // can read the latest value without stale-closure surprises.
  const latestBodyRef = useRef<string>("");
  latestBodyRef.current = text;
  // Which conversation's stored draft is in the box (or has none to wait
  // for): recovered words can go in without the draft landing on top of them.
  const [draftReadyFor, setDraftReadyFor] = useState<string | null>(null);
  const keptConversationRef = useRef(keptConversation);
  keptConversationRef.current = keptConversation;
  useEffect(() => {
    if (!keepsDraft) setDraftReadyFor(keptConversation);
  }, [keepsDraft, keptConversation]);

  // Normalize the nullable prop for storage-boundary calls.
  const tmuxSessionKey: string | null = tmuxSession ?? null;

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  // Flush the pending dirty body (if any). Best-effort — on error, re-queue
  // the LATEST body (prefer latestBodyRef over the captured dirty snapshot;
  // user may have typed more while the request was in flight) so the next
  // flush chance retries with the freshest content.
  //
  // Every save sends `queueSlots: []` so a row still carrying queued
  // messages from before "Queue a message" was retired is cleared (the
  // route keeps the stored value when the field is omitted).
  const flushDirty = useCallback(async () => {
    if (dirtyBodyRef.current === null) return;
    // Phase 97 UAT follow-up (2026-09-10): relay-source panes have no
    // hostId + no tmuxSession, so a PUT to /compose-drafts would 400 with
    // "hostId is required". Skip the persist attempt in relay mode; clear
    // the dirty flag so we don't accumulate. (Relay-source drafts, if
    // needed, would use a separate storage key — separate design.)
    if (!keepsDraft) {
      dirtyBodyRef.current = null;
      return;
    }
    const body = dirtyBodyRef.current;
    dirtyBodyRef.current = null;
    // Patch #119 — draft-loss belt-and-suspenders diagnostic. One
    // console.warn per attempted server save so the next post-restart
    // repro reveals whether the server-side save fired at all.
    console.warn(`[compose] draft-save hostId=${hostId} tmuxSession=${tmuxSessionKey ?? "null"} bodyLen=${body.length}`);
    try {
      await putComposeDraft(hostId, tmuxSessionKey, body, []);
      // Patch #119 — mirror the confirmed-saved body to localStorage so ls
      // stays in sync with the server after every successful autosave.
      try {
        localStorage.setItem(composeDraftLsKey(hostId, tmuxSessionKey), JSON.stringify({ body }));
      } catch {
        // localStorage can throw on quota / private browsing — non-fatal.
      }
    } catch {
      // Re-queue latest — prefer newer edits over the snapshot we just
      // tried to send. No error UI on the AUTOSAVE path — send path
      // optimistic bubbles live on PrettyView per Phase 50 D-01.
      dirtyBodyRef.current = latestBodyRef.current;
    }
  }, [hostId, tmuxSessionKey, keepsDraft]);

  const scheduleAutosave = useCallback(
    (nextBody: string) => {
      if (!keepsDraft) return;
      dirtyBodyRef.current = nextBody;
      // Patch #119 — draft-loss belt-and-suspenders: mirror every
      // keystroke to localStorage as a {body} payload so the draft
      // survives any server-side failure mode.
      try {
        localStorage.setItem(composeDraftLsKey(hostId, tmuxSessionKey), JSON.stringify({ body: nextBody }));
      } catch {}
      clearDebounce();
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void flushDirty();
      }, DEBOUNCE_MS);
    },
    [clearDebounce, flushDirty, hostId, tmuxSessionKey, keepsDraft],
  );

  // shape-interrupt-button: give a cancelled send's words back. Applied once
  // per request id, always into the primary box: on their own when it is
  // empty, otherwise above what the user has typed since, a blank line between.
  const appliedRestoreIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!restoreRequest || appliedRestoreIdsRef.current.has(restoreRequest.id)) return;
    appliedRestoreIdsRef.current.add(restoreRequest.id);
    const current = latestBodyRef.current;
    const words = restoreRequest.text.trimEnd();
    // A files-only send has no words to give back; the draft stays as typed.
    const merged = words.trim() === "" ? current : current.trim() === "" ? words : `${words}\n\n${current}`;
    setTextProgrammatic(merged);
    latestBodyRef.current = merged;
    scheduleAutosave(merged);
    if (restoreRequest.notice !== undefined) setErrorMessage(restoreRequest.notice);
    console.info(
      `[interrupt-restore] applied id=${restoreRequest.id} target=primary textLen=${words.length} draftLen=${current.length} hadAttachments=${hasAttachments}`,
    );
    onRestoreApplied?.(restoreRequest.id, "primary");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restoreRequest]);

  // Quotes applied since the per-key reset while the draft load is still in
  // flight (null once it has landed, or when there's no load).
  const quotesBeforeLoadRef = useRef<string[] | null>(null);

  // Load-on-mount: seed text from the persisted draft for this
  // (hostId, tmuxSession). On a key change (host or session switches),
  // flush the previous key's dirty body via keepalive BEFORE loading the new
  // key — otherwise a mid-typing switch would silently drop the draft.
  // Any load error silently keeps the empty seed.
  //
  // A draft saved before "Queue a message" was retired may still carry
  // queued messages (server `queueSlots`, or `queueSlots` in the
  // localStorage {body, queueSlots} payload). Their text is folded into the
  // body and the draft is saved back without them, so nothing is lost.
  useEffect(() => {
    let cancelled = false;

    // Reset per-key local state. A conversation not started yet keeps its
    // words: its machine changes as roles are picked, and what was typed
    // before that is still the first message.
    if (!hasStarter) {
      setTextProgrammatic("");
      latestBodyRef.current = "";
    }
    clearDebounce();
    dirtyBodyRef.current = null;
    quotesBeforeLoadRef.current = keepsDraft ? [] : null;
    const loadingFor = keptConversationRef.current;
    if (keepsDraft) setDraftReadyFor(null);

    // Phase 97 UAT follow-up (2026-09-10): relay-source panes have no
    // hostId + no tmuxSession, so a compose-drafts fetch always 400s with
    // "hostId is required" and pollutes the console tape. Skip the fetch
    // in relay mode — relay-source panes don't have per-tmux draft
    // persistence today (if that becomes a requirement, it'd be a
    // separate design with its own storage key, not this endpoint).
    if (!keepsDraft) {
      return;
    }

    getComposeDraft(hostId, tmuxSessionKey)
      .then((data) => {
        if (cancelled) return;
        const seed = data.body ?? "";
        const seedSlots: readonly unknown[] = data.queueSlots ?? [];

        // Patch #119 — draft-loss belt-and-suspenders hydrate. Cross-
        // check localStorage against the server seed. The LS payload is
        // {body} ({body, queueSlots} in older entries); a bare string is
        // also read as the body.
        let lsRaw: string | null = null;
        try {
          lsRaw = localStorage.getItem(composeDraftLsKey(hostId, tmuxSessionKey));
        } catch {
          lsRaw = null;
        }

        let lsBody: string = "";
        let lsSlots: readonly unknown[] = [];
        if (lsRaw && lsRaw.length > 0) {
          try {
            const parsed = JSON.parse(lsRaw);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              lsBody = typeof parsed.body === "string" ? parsed.body : "";
              lsSlots = Array.isArray(parsed.queueSlots) ? parsed.queueSlots : [];
            }
          } catch {
            // Legacy-string fallback: older LS entries stored the body as a
            // bare string.
            lsBody = lsRaw;
          }
        }

        // Server non-empty wins; otherwise use LS.
        const serverHasContent = seed !== "" || seedSlots.length > 0;
        const restoreFromLs = !serverHasContent && (lsBody.length > 0 || lsSlots.length > 0);
        const rawBody = restoreFromLs ? lsBody : seed;
        const rawSlots = restoreFromLs ? lsSlots : seedSlots;
        const hydratedBody = rawSlots.length > 0 ? foldQueueSlotsIntoBody(rawBody, rawSlots) : rawBody;

        if (serverHasContent) {
          // Server has content → mirror to LS so it stays fresh.
          try {
            localStorage.setItem(composeDraftLsKey(hostId, tmuxSessionKey), JSON.stringify({ body: hydratedBody }));
          } catch {}
        }

        console.warn(`[compose] draft-load hostId=${hostId} tmuxSession=${tmuxSessionKey ?? "null"} serverBodyLen=${seed.length} serverSlotsLen=${seedSlots.length} lsBodyLen=${lsBody.length} lsSlotsLen=${lsSlots.length}`);
        if (rawSlots.length > 0) {
          console.info(
            `[compose] queue-slots-folded operation=compose_draft_queue_slots_folded hostId=${hostId} tmuxSession=${tmuxSessionKey ?? "null"} source=${restoreFromLs ? "localStorage" : "server"} slotCount=${rawSlots.length} bodyLen=${rawBody.length} foldedLen=${hydratedBody.length}`,
          );
        }

        // shape-quote-reply: quotes added while the draft was loading go
        // after it, and the merged text is saved — the quote-only text queued
        // for saving must never replace the stored draft.
        const quotedEarly = quotesBeforeLoadRef.current;
        quotesBeforeLoadRef.current = null;
        const loadedBody = quotedEarly && quotedEarly.length > 0
          ? quotedEarly.reduce((body, q) => appendQuote(body, q), hydratedBody)
          : hydratedBody;
        setTextProgrammatic(loadedBody);
        latestBodyRef.current = loadedBody;
        if (loadedBody !== hydratedBody) slashPendingCaretRef.current = loadedBody.length;

        // Restored from LS, folded queued messages in, or early quotes added:
        // save so the server catches up (and drops the queued messages).
        if (restoreFromLs || rawSlots.length > 0 || loadedBody !== hydratedBody) {
          scheduleAutosave(loadedBody);
        }
        setDraftReadyFor(loadingFor);
      })
      .catch(() => {
        if (!cancelled) setDraftReadyFor(loadingFor);
        quotesBeforeLoadRef.current = null;
        // Silent — the empty seed is a safe default; the 10s retry
        // loop won't fire until the user actually types (dirtyBodyRef
        // stays null).
      });

    // The pagehide / visibilitychange / interval effects capture the
    // SAME hostId/tmuxSessionKey via their own closures, so when this
    // effect re-runs on key change, those effects also re-run and
    // capture the new key. This cleanup fires BEFORE the new run of
    // those effects, flushing any dirty state under the OLD key.
    return () => {
      cancelled = true;
      // Phase 97 UAT follow-up: skip keepalive in relay mode — the
      // endpoint requires hostId which is 0 for relay panes.
      if (keepsDraft && dirtyBodyRef.current !== null) {
        flushComposeDraftKeepalive(hostId, tmuxSessionKey, dirtyBodyRef.current, []);
        dirtyBodyRef.current = null;
      }
      clearDebounce();
    };
    // Phase 97 UAT follow-up: `mode` added so the effect re-runs when a
    // pane switches between harness / relay — the relay early-return
    // above must re-evaluate on mode change.
  }, [hostId, tmuxSessionKey, clearDebounce, scheduleAutosave, mode]);

  // shape-quote-reply: put quoted lines at the end of the box and the caret
  // below them (the pending-caret layout effect focuses the box and places
  // it once the new text is in). Declared after the draft load so its
  // per-key reset can't wipe a quote applied in the same commit.
  const appliedQuoteIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!quoteRequest || appliedQuoteIdsRef.current.has(quoteRequest.id)) return;
    appliedQuoteIdsRef.current.add(quoteRequest.id);
    const current = latestBodyRef.current;
    const merged = appendQuote(current, quoteRequest.text);
    quotesBeforeLoadRef.current?.push(quoteRequest.text);
    setTextProgrammatic(merged);
    latestBodyRef.current = merged;
    scheduleAutosave(merged);
    slashPendingCaretRef.current = merged.length;
    console.info(
      `[quote] applied id=${quoteRequest.id} target=primary quoteLen=${quoteRequest.text.length} draftLen=${current.length}`,
    );
    onQuoteApplied?.(quoteRequest.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteRequest]);

  // pagehide + visibilitychange keepalive flush. Fires only when there's
  // a dirty body pending — idle panes cost zero unload-time bandwidth.
  useEffect(() => {
    const onPageHide = () => {
      // Phase 97 UAT follow-up: skip keepalive in relay mode — the
      // endpoint requires hostId which is 0 for relay panes. Same
      // rationale as the load-on-mount + flushDirty early-returns.
      if (!keepsDraft) return;
      if (dirtyBodyRef.current !== null) {
        flushComposeDraftKeepalive(hostId, tmuxSessionKey, dirtyBodyRef.current, []);
        dirtyBodyRef.current = null;
      }
    };
    const onVisChange = () => {
      if (document.visibilityState === "hidden") onPageHide();
    };
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [hostId, tmuxSessionKey, mode]);

  // 10s retry loop. Debounced saves that fail re-queue into dirtyBodyRef
  // with no pending timer; without this interval, the only recovery paths
  // are another keystroke or unload.
  useEffect(() => {
    const interval = setInterval(() => {
      if (dirtyBodyRef.current !== null) {
        void flushDirty();
      }
    }, 10000);
    return () => clearInterval(interval);
  }, [flushDirty]);

  // Auto-focus on mount so user can start typing immediately after
  // flipping to pretty mode (COMPOSE-01 ergonomic requirement).
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  // Phase 31 D-02: log aside-morph transitions (false→true and true→false).
  // asideActive is a prop, so we use useEffect + ref to detect edges.
  const prevAsideActiveRef = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const prev = prevAsideActiveRef.current;
    const next = asideActive ?? false;
    if (prev !== undefined && prev !== next) {
      console.info(`[compose] aside-morph edge=${prev}→${next} hostId=${hostId} tmuxSession=${tmuxSession ?? "null"}`);
    }
    prevAsideActiveRef.current = next;
  }, [asideActive, hostId, tmuxSession]);

  // PATCH #338 DIAG (TEMPORARY): textarea-tap-coordinate-mismatch-ios-diag.
  // user reports 3 correlated iOS PWA symptoms: (a) bottom 2 of 5 lines
  // dismiss the keyboard on tap-to-reposition, (b) cursor lands INSIDE a
  // letter on multi-line, (c) single-line ignores tap-to-reposition but
  // keeps the keyboard open. All point to a coordinate-system mismatch
  // between iOS's tap-to-caret math and the textarea's actual rendered
  // box. Passive listeners only — NO preventDefault, NO state writes.
  // Logs go through the console-forwarder (patch #146) → durable path at
  // /opt/skynet/console-forward-logs/console-forward.log (patch #326).
  // Revert after user reproduces + we have data on the actual offset.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    // Post-tap snapshots are cancelled on unmount — one firing after the
    // textarea is gone reads layout off a torn-down document.
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    };
    const snap = () => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const vv = typeof window !== "undefined" ? window.visualViewport : null;
      return {
        rect: { t: Math.round(r.top), l: Math.round(r.left), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) },
        styleH: el.style.height,
        compH: cs.height,
        scrollH: el.scrollHeight,
        lh: cs.lineHeight,
        fs: cs.fontSize,
        pt: cs.paddingTop,
        pb: cs.paddingBottom,
        lines: (el.value.match(/\n/g)?.length ?? 0) + 1,
        textLen: el.value.length,
        sel: [el.selectionStart, el.selectionEnd],
        vv: vv ? { w: Math.round(vv.width), h: Math.round(vv.height), ot: Math.round(vv.offsetTop), ol: Math.round(vv.offsetLeft), pt: Math.round(vv.pageTop), pl: Math.round(vv.pageLeft), scale: vv.scale } : null,
        scrollY: Math.round(window.scrollY),
        docFocus: document.activeElement === el,
      };
    };
    const onPointerDown = (e: PointerEvent) => {
      const targetTag = (e.target as Element | null)?.tagName ?? "?";
      const s = snap();
      // Phase 31 D-13: tap-diag prefix renamed to [tap], flattened key=value shape per D-11.
      // D-17: dedup opt-in — tap events fire frequently on scroll/pointer flicker.
      const pdKey = `tap:pointerdown:${e.pointerType}:${targetTag}`;
      // eslint-disable-next-line no-console
      if (tapDedup.shouldEmit(pdKey, () => `[tap] pointerdown x=${Math.round(e.clientX)} y=${Math.round(e.clientY)} pointerType=${e.pointerType} targetTag=${targetTag} selfTarget=${e.target === el} rectT=${s.rect.t} rectL=${s.rect.l} rectW=${s.rect.w} rectH=${s.rect.h} textLen=${s.textLen} scrollY=${s.scrollY}`).emit) {
        console.log(`[tap] pointerdown x=${Math.round(e.clientX)} y=${Math.round(e.clientY)} pointerType=${e.pointerType} targetTag=${targetTag} selfTarget=${e.target === el} rectT=${s.rect.t} rectL=${s.rect.l} rectW=${s.rect.w} rectH=${s.rect.h} textLen=${s.textLen} scrollY=${s.scrollY}`);
      }
      later(() => {
        const s30 = snap();
        const p30Key = `tap:post-30ms:${e.pointerType}`;
        // eslint-disable-next-line no-console
        if (tapDedup.shouldEmit(p30Key, () => `[tap] post-30ms pointerType=${e.pointerType} rectT=${s30.rect.t} rectH=${s30.rect.h} scrollH=${s30.scrollH} sel=${s30.sel[0]},${s30.sel[1]} docFocus=${s30.docFocus}`).emit) {
          console.log(`[tap] post-30ms pointerType=${e.pointerType} rectT=${s30.rect.t} rectH=${s30.rect.h} scrollH=${s30.scrollH} sel=${s30.sel[0]},${s30.sel[1]} docFocus=${s30.docFocus}`);
        }
      }, 30);
      later(() => {
        const s300 = snap();
        const p300Key = `tap:post-300ms:${e.pointerType}`;
        // eslint-disable-next-line no-console
        if (tapDedup.shouldEmit(p300Key, () => `[tap] post-300ms pointerType=${e.pointerType} rectT=${s300.rect.t} rectH=${s300.rect.h} scrollH=${s300.scrollH} sel=${s300.sel[0]},${s300.sel[1]} docFocus=${s300.docFocus}`).emit) {
          console.log(`[tap] post-300ms pointerType=${e.pointerType} rectT=${s300.rect.t} rectH=${s300.rect.h} scrollH=${s300.scrollH} sel=${s300.sel[0]},${s300.sel[1]} docFocus=${s300.docFocus}`);
        }
      }, 300);
    };
    const onFocus = () => {
      const s = snap();
      const focusKey = "tap:focus";
      // eslint-disable-next-line no-console
      if (tapDedup.shouldEmit(focusKey, () => `[tap] focus rectT=${s.rect.t} rectH=${s.rect.h} textLen=${s.textLen} sel=${s.sel[0]},${s.sel[1]}`).emit) {
        console.log(`[tap] focus rectT=${s.rect.t} rectH=${s.rect.h} textLen=${s.textLen} sel=${s.sel[0]},${s.sel[1]}`);
      }
    };
    const onBlur = () => {
      const s = snap();
      const blurKey = "tap:blur";
      // eslint-disable-next-line no-console
      if (tapDedup.shouldEmit(blurKey, () => `[tap] blur rectT=${s.rect.t} rectH=${s.rect.h} textLen=${s.textLen} sel=${s.sel[0]},${s.sel[1]}`).emit) {
        console.log(`[tap] blur rectT=${s.rect.t} rectH=${s.rect.h} textLen=${s.textLen} sel=${s.sel[0]},${s.sel[1]}`);
      }
    };
    const onSelChange = () => {
      if (document.activeElement !== el) return;
      const selKey = `tap:selchange:${el.selectionStart},${el.selectionEnd}`;
      // eslint-disable-next-line no-console
      if (tapDedup.shouldEmit(selKey, () => `[tap] selchange sel=${el.selectionStart},${el.selectionEnd}`).emit) {
        console.log(`[tap] selchange sel=${el.selectionStart},${el.selectionEnd}`);
      }
    };
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("focus", onFocus);
    el.addEventListener("blur", onBlur);
    document.addEventListener("selectionchange", onSelChange);
    return () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("focus", onFocus);
      el.removeEventListener("blur", onBlur);
      document.removeEventListener("selectionchange", onSelChange);
    };
  }, []);


  // Clear body local state and persisted body draft after a successful primary send.
  // Best-effort: the PUT is fire-and-forget; the 10s retry loop will recover if
  // it fails. latestBodyRef is updated so any interval tick between now and the
  // next render sees the empty body.
  const clearAfterSend = useCallback(() => {
    clearDebounce();
    dirtyBodyRef.current = null;
    latestBodyRef.current = "";
    if (!keepsDraft) return;
    try {
      localStorage.setItem(composeDraftLsKey(hostId, tmuxSessionKey), JSON.stringify({ body: "" }));
    } catch {}
    putComposeDraft(hostId, tmuxSessionKey, "", []).catch(() => {
      // Best-effort; on failure the next flushDirty tick will re-try
      // once the user types again OR the next 10s tick fires.
    });
  }, [clearDebounce, hostId, tmuxSessionKey, keepsDraft]);

  // shape-ask-tray-refinements: the tray's picks live here, keyed to the exact
  // question, so every send can carry them. They are saved with the draft so a
  // half-answered tray comes back after leaving, reloading or on another
  // device; a different question never takes them (picks only apply to the
  // question whose key they carry, and picking on a new question replaces
  // them). They are not cleared on send: once the reply lands the question is
  // closed and they never apply again, while a send that fails or is
  // cancelled brings the question back with the picks still there.
  const openAskKey = openAsk ? `${openAsk.eventId}:${openAsk.ask.id}` : null;
  const [trayPicks, setTrayPicks] = useState<{ key: string; drafts: Draft[] } | null>(null);
  // Bumped when saved picks arrive, so tray fields that keep their own typed
  // text (numbers, splits, Something else) show what came back.
  const [picksRestoredGen, setPicksRestoredGen] = useState(0);
  const trayDrafts: Draft[] = openAsk
    ? trayPicks && trayPicks.key === openAskKey
      ? trayPicks.drafts
      : openAsk.ask.questions.map(initialDraft)
    : [];
  const hasPicks = openAsk !== null && anyAnswered(openAsk.ask.questions, trayDrafts);
  const trayDraftsRef = useRef(trayDrafts);
  trayDraftsRef.current = trayDrafts;
  const picksSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The picks still waiting on their debounced save, so leaving the
  // conversation (or the page) can send them at once.
  const picksSavePendingRef = useRef<{ key: string; drafts: Draft[] } | null>(null);
  const savePicks = useCallback(
    (picks: { key: string; drafts: Draft[] } | null, immediate = false) => {
      if (!keepsDraft) return;
      if (picksSaveTimerRef.current) clearTimeout(picksSaveTimerRef.current);
      picksSaveTimerRef.current = null;
      const put = () => {
        picksSavePendingRef.current = null;
        putAskPicks(hostId, tmuxSessionKey, picks).catch(() => {
          console.warn(`[ask] picks-save-failed hostId=${hostId} tmuxSession=${tmuxSessionKey ?? "null"}`);
        });
      };
      if (immediate || !picks) put();
      else {
        picksSavePendingRef.current = picks;
        picksSaveTimerRef.current = setTimeout(put, DEBOUNCE_MS);
      }
    },
    [hostId, tmuxSessionKey, keepsDraft],
  );
  const setPicks = (drafts: Draft[]) => {
    if (!openAskKey) return;
    const next = { key: openAskKey, drafts };
    setTrayPicks(next);
    // A typed secret stays in this tab only — never saved on the server.
    savePicks({ key: openAskKey, drafts: picksForSaving(drafts) });
  };
  // Saved picks for this conversation come back when it opens.
  useEffect(() => {
    setTrayPicks(null);
    if (!keepsDraft) return;
    let cancelled = false;
    getAskPicks(hostId, tmuxSessionKey)
      .then((saved) => {
        if (cancelled || !saved) return;
        console.info(`[ask] picks-load hostId=${hostId} tmuxSession=${tmuxSessionKey ?? "null"} key=${saved.key} questions=${saved.drafts.length}`);
        // Picks made while the saved ones were loading win.
        setTrayPicks((prev) => prev ?? { key: saved.key, drafts: saved.drafts as Draft[] });
        setPicksRestoredGen((g) => g + 1);
      })
      .catch(() => {});
    // Leaving this conversation or the page: picks still waiting go now.
    const flushPending = () => {
      const pending = picksSavePendingRef.current;
      if (!pending) return;
      if (picksSaveTimerRef.current) clearTimeout(picksSaveTimerRef.current);
      picksSaveTimerRef.current = null;
      picksSavePendingRef.current = null;
      flushAskPicksKeepalive(hostId, tmuxSessionKey, pending);
    };
    window.addEventListener("pagehide", flushPending);
    return () => {
      cancelled = true;
      window.removeEventListener("pagehide", flushPending);
      flushPending();
    };
  }, [hostId, tmuxSessionKey, keepsDraft]);

  const funnel = useComposeSend({ hostId, tmuxSession, identityName, onSend, onOptimisticSend });
  // shape-interactive-responses + shape-ask-tray-refinements: every send while
  // a question is open — typed, queued, voice, quick reply, with or without
  // files — carries the tray's picks, with its words as the note; with nothing
  // picked it is a reply in words. A skill command goes alone and leaves the
  // picks waiting. Read through refs so long-lived callbacks (voice mode) see
  // the current question and picks.
  const openAskRef = useRef(openAsk);
  openAskRef.current = openAsk;
  const trayWrap = (payload: string): string => {
    const open = openAskRef.current;
    if (!open) return payload;
    const answers = answersToSend(open.ask.questions, trayDraftsRef.current);
    const wrapped = trayWrapReply(payload, open.ask, open.replaced, answers);
    if (wrapped !== payload && parseAnswerMessage(wrapped) !== null) {
      const answered = answers.filter((a) => a !== null).length;
      console.info(`[ask] answer hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} ask=${open.ask.id} questions=${open.ask.questions.length} answered=${answered} noteLen=${payload.trim().length}`);
    } else if (isSkillCommand(payload) && answers.some((a) => a !== null)) {
      console.info(`[ask] picks-kept reason=skill_command hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} ask=${open.ask.id}`);
    }
    return wrapped;
  };
  // shape-tray-secrets: a typed secret is written onto the agent's machine
  // before anything is sent; the answer then names only where it landed. If
  // any write fails nothing is sent, the line under the box says which, and
  // the typed secret stays in the tray for another try.
  const secretsBusyRef = useRef(false);
  // handleSend is a function declaration (hoisted), so this always holds this render's.
  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;
  const [secretsBusy, setSecretsBusy] = useState(false);
  const hasPendingSecrets = (): boolean => {
    const open = openAskRef.current;
    return !!open && pendingSecrets(open.ask.questions, trayDraftsRef.current).length > 0;
  };
  const deliverSecrets = async (): Promise<boolean> => {
    const open = openAskRef.current;
    if (!open) return true;
    const key = `${open.eventId}:${open.ask.id}`;
    const pending = pendingSecrets(open.ask.questions, trayDraftsRef.current);
    if (pending.length === 0) return true;
    if (!agentKey) {
      setErrorMessage("A secret can only be given in an agent's own conversation — nothing was sent");
      return false;
    }
    secretsBusyRef.current = true;
    setSecretsBusy(true);
    const drafts = trayDraftsRef.current.slice();
    const commit = () => {
      trayDraftsRef.current = drafts;
      setTrayPicks({ key, drafts });
      savePicks({ key, drafts: picksForSaving(drafts) }, true);
    };
    try {
      for (const i of pending) {
        const d = drafts[i];
        if (d?.kind !== "secret") continue;
        const q = open.ask.questions[i];
        try {
          const path = await deliverAskSecret({
            hostId,
            identityName: agentKey,
            askId: open.ask.id,
            questionIndex: i,
            questionCount: open.ask.questions.length,
            value: d.text,
          });
          drafts[i] = { kind: "secret-delivered", path };
          console.info(`[ask] secret-delivered hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} ask=${open.ask.id} question=${i + 1}`);
        } catch (err) {
          const reason = err instanceof Error ? err.message : "the write failed";
          console.warn(`[ask] secret-failed hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} ask=${open.ask.id} question=${i + 1} reason=${reason}`);
          commit();
          const which = open.ask.questions.length > 1 ? ` for "${q.header}"` : "";
          setErrorMessage(`Couldn't put the secret${which} on the agent's machine (${reason}) — nothing was sent`);
          return false;
        }
      }
      // A newer question took the tray while the secrets were written: its
      // answer isn't this one, so nothing goes.
      const now = openAskRef.current;
      if (!now || `${now.eventId}:${now.ask.id}` !== key) {
        setErrorMessage("A newer question arrived while the secret was being saved — nothing was sent");
        return false;
      }
      commit();
      return true;
    } finally {
      secretsBusyRef.current = false;
      setSecretsBusy(false);
    }
  };
  const funnelSend: typeof funnel.send = (payload, opts) => {
    // Every text send ends here; a dialog open on the agent's screen would
    // swallow the keystrokes, so nothing leaves while one is. (handleSend and
    // handleQuickSend check first, so the box keeps its text.)
    if (heldByDialog(opts?.trigger ?? "unknown")) return false;
    // Quick replies and voice mode come straight here. The secrets go first;
    // if they can't, words that were sent come back to an empty box.
    if (hasPendingSecrets()) {
      if (secretsBusyRef.current) return false;
      void deliverSecrets().then((ok) => {
        // A dialog may have opened while the secrets were written.
        if (ok && !heldByDialog(opts?.trigger ?? "unknown")) funnel.send(trayWrap(payload), opts);
        else if (payload.trim()) setText((t) => (t === "" ? payload : t));
      });
      return true;
    }
    return funnel.send(trayWrap(payload), opts);
  };

  // Patch #135: auto-grow the textarea with its CONTENTS (not just newlines).
  // The prior newline-count `rows` heuristic left long single-line messages
  // clipped because wrapped visual lines never added a \n. We set height
  // imperatively from scrollHeight, capped at 15 line-heights (bumped from 6
  // on user request 2026-09-28 — long messages felt cramped in the old cap),
  // with overflow-y switching to 'auto' once the text no longer fits.
  // Setting height='auto' first is REQUIRED — without it, scrollHeight only
  // grows (never shrinks) as text is deleted.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (maxHeightPxRef.current === null) {
      const lh = parseFloat(getComputedStyle(el).lineHeight);
      maxHeightPxRef.current = Number.isFinite(lh) && lh > 0 ? lh * 15 : 360;
    }
    el.style.height = "auto";
    const clamped = Math.min(el.scrollHeight, maxHeightPxRef.current);
    el.style.height = clamped + "px";
    // Scroll whenever the text doesn't fit as drawn — the stylesheet's
    // max-height (a share of the window) can cut in below the 15-line cap.
    const shown = el.clientHeight || clamped;
    el.style.overflowY = el.scrollHeight > shown + 1 ? "auto" : "hidden";
  }, [text, chipStripHeight]);

  // Quick 260802-wxy: measure the overlaid chip strip's rendered height so
  // the textarea's paddingTop can grow to accommodate it (the row is one
  // line, but the failure-reason line under it comes and goes — a static
  // padding value would clip it). Keyed on stagedAttachments.length so the
  // observer is attached while something is staged and torn down when
  // nothing is.
  const stagedAttachmentsCount = stagedAttachments?.length ?? 0;
  useLayoutEffect(() => {
    const el = chipStripRef.current;
    // The wrapper stays mounted when nothing is attached (only the row
    // inside it goes away), and its own top padding still measures — so
    // key off the count, not the element, or the empty composer gets
    // that padding as extra space above the text.
    if (!el || stagedAttachmentsCount === 0) {
      setChipStripHeight(0);
      return;
    }
    // Prime with an immediate measurement so the first paint carries
    // paddingTop; ResizeObserver will only fire on subsequent size
    // changes (chip add/remove, viewport width changes that trigger
    // wrap).
    setChipStripHeight(Math.ceil(el.getBoundingClientRect().height));
    // JSDOM does not implement ResizeObserver — guard so tests don't crash.
    if (typeof ResizeObserver === "undefined") return;
    // Measure the same box as the priming read (padding included) so the
    // textarea's padding doesn't settle a few pixels after the row appears.
    const observer = new ResizeObserver(() => {
      setChipStripHeight(Math.ceil(el.getBoundingClientRect().height));
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [stagedAttachmentsCount]);

  function handleTextChange(next: string) {
    setText(next);
    setSlashTypedText(next);
    // A dismissal lasts until the next edit.
    setSlashDismissedText((d) => (d === next ? d : null));
    scheduleAutosave(next);
    // A refusal stays up until the words are changed or something is sent.
    setErrorMessage((m) => (m === COMMAND_REFUSED_MESSAGE ? null : m));
  }

  function handleBlur() {
    if (slashOpen) dismissSlash("blur");
    clearDebounce();
    void flushDirty();
  }

  // Newline policy helper: preserve LF, eliminate CR. Ink safety.
  //
  // Supersedes the original D-50 rule (collapse ALL newlines to spaces,
  // 2026-07-17). D-50's stated hazard was Ink's REPL treating an embedded
  // *CR* as a mid-message submit, and it landed BEFORE patch #118
  // (2026-07-22) made the transport multi-line-safe by dispatching Enter as
  // a real key event over a separate `tmux send-keys` exec channel. Since
  // #118, terminal.ts:680-683 has stated that internal CRs/LFs survive in
  // the body write so a multi-line message arrives as one submit. The
  // frontend collapse was never revisited and had become vestigial for LF.
  //
  // Re-verified empirically 2026-09-16 against live claude v2.1.150 on
  // tmux 3.4: an LF-bearing body sent via `send-keys -l` renders as real
  // lines in the composer with NO premature submit, and a following
  // separate `send-keys Enter` submits it as ONE message. A bare CR does
  // the opposite — it fires a submit at the CR, splitting one user message
  // into two. So CR is the actual hazard and LF is safe.
  //
  // Hence: map CRLF and lone CR to LF, leave LF alone. The trailing-CR
  // submit sentinel is NOT affected — it is appended downstream at
  // IdentitySessionPane.tsx:369 (`send(text + "\r", mqid)`), after this
  // transform, and the backend split gate reads it there
  // (claude-session-server.ts:3227). This helper only ever sees interior
  // newlines.
  function normalizeNewlinesForSend(s: string): string {
    return s.replace(/\r\n?/g, "\n");
  }

  // overridePayload: Phase 16 D-16-05 — voice.endSend passes the glued
  // transcript here so it reaches the send path synchronously, bypassing
  // React's async setState batching on text. When present it is used in place
  // of the current `text` state. All other handleSend logic (attachment
  // branching, newline normalization, Phase 50 D-18 optimistic-bubble
  // seeding) still applies.
  // `textArea` says where the words came from: "typed" (the text area itself),
  // "spoken" (dictation sent straight from the mic), or null — a button's own
  // message (the answer tray, anything future), never checked for commands.
  function handleSend(
    overridePayload: string | undefined,
    trigger: "enter-key" | "send-button" | "queue-item" | "skill-menu" | "unknown",
    textArea: TextAreaSendKind | null,
  ) {
    // D-16-05: use override payload if provided (voice send path), otherwise
    // derive from current text state (normal typed-send path).
    const trimmed = overridePayload !== undefined ? overridePayload.trim() : text.trim();

    // A dialog is open on the agent's screen: nothing goes (attachments
    // included) and the box keeps everything.
    if (!starter && heldByDialog(trigger)) return;

    // A relay room's staged file that can't be sent (too big for the room)
    // holds the whole send until the user removes it — nothing is skipped.
    if (relaySendBlocked) {
      console.info(`[compose] send-held reason=attachment_cannot_send trigger=${trigger} attachmentCount=${stagedAttachments?.length ?? 0}`);
      return;
    }

    // The text area only carries Skynet's own commands; a refused message
    // never leaves and the words stay in the box. (Dictation is checked before
    // it lands in the box — see handleVoiceSend.) Relay rooms carry chat text
    // to Matrix, never into a harness, so they aren't checked.
    if (textArea !== null && mode !== "relay") {
      const blocked = blockedCommandIn(trimmed);
      if (blocked !== null) {
        console.info(`[compose] command-refused hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} command=${blocked} source=${textArea} trigger=${trigger} attachmentCount=${stagedAttachments?.length ?? 0}`);
        setErrorMessage(COMMAND_REFUSED_MESSAGE);
        return;
      }
    }

    // Not started yet: the words (and any attached files) start the
    // conversation. Empty only with files attached, or where nothing can be
    // typed (a shell).
    if (starter) {
      if (!starter.canStart || starter.busy) return;
      if (trimmed === "" && starter.allowText !== false && !hasAttachments) return;
      setErrorMessage(null);
      console.info(`[compose] start hostId=${hostId} bodyLen=${trimmed.length} attachmentCount=${stagedAttachments?.length ?? 0} trigger=${trigger}`);
      startedTextRef.current = overridePayload ?? text;
      starter.onStart(normalizeNewlinesForSend(trimmed));
      return;
    }

    // shape-tray-secrets: secrets in the tray are written onto the machine
    // first; this same send then runs again with them in place. The words
    // and files stay in the box until it does.
    if (hasPendingSecrets()) {
      if (secretsBusyRef.current) return;
      setErrorMessage(null);
      // The latest handleSend: it sends what the box holds once the
      // secrets have landed.
      void deliverSecrets().then((ok) => {
        if (ok) handleSendRef.current(overridePayload, trigger, textArea);
      });
      return;
    }

    // Phase 05 — attachment path: Send routes to onSendWithAttachments
    // whenever at least one attachment is staged. Empty caption is
    // permitted (UPLOAD-13); the caption we pass is `trimmed` (may be
    // empty string).
    //
    // Quick 260823-8ji: attachment path is no longer fire-and-forget. The
    // onSendWithAttachments prop returns a Promise<BatchOutcome> (see the
    // prop's JSDoc + `BatchOutcome` in ./use-pretty-view-uploads.ts).
    // handleSend's outer signature stays synchronous (existing consumers
    // — queue-cadence + voice — call it without awaiting; changing that
    // is out of scope for this bug), so we extract the await into an
    // inner async closure that:
    //   - awaits the outcome Promise;
    //   - on outcome.ok: logs submit-success with path=attachment marker,
    //     clears the textarea + calls clearAfterSend() (mirrors today's
    //     silent-clear behavior — but only on genuine success);
    //   - on !outcome.ok (excluding "superseded" which returns early to
    //     avoid stomping a newer send's UI state): logs submit-failed at
    //     WARN with path=attachment + reason + message, calls
    //     setErrorMessage with a reason-specific user-facing string,
    //     and DELIBERATELY does NOT clear text or attachments so the
    //     user can retry without re-typing or re-attaching.
    //
    // The path=attachment marker on the log lines distinguishes them from
    // the non-attachment path's submit-entry/submit-success/submit-failed
    // lines (which do not carry a `path=` field — preserving the existing
    // log-assertion contracts across 7+ sibling tests).
    if (hasAttachments && onSendWithAttachments) {
      setErrorMessage(null);
      const captionPayload = normalizeNewlinesForSend(trimmed);
      // Phase 31 D-02 + quick-260823-8ji: compose submit instrumentation —
      // attachment path. mqid isn't known until the batch is minted inside
      // the hook; the submit-entry line logs mqid=pending and the follow-up
      // submit-success / submit-failed lines carry hostId + tmuxSession +
      // bodyLen for correlation.
      console.info(`[compose] submit-entry hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} bodyLen=${trimmed.length} attachmentCount=${stagedAttachments?.length ?? 0} trigger=${trigger} path=attachment mqid=pending`);
      const runAttachmentSend = async (): Promise<void> => {
        // Definitely defined here — guarded by hasAttachments && onSendWithAttachments above.
        const outcome = await onSendWithAttachments!(trayWrap(captionPayload), textArea);
        if (outcome.ok) {
          console.info(`[compose] submit-success hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} bodyLen=${trimmed.length} path=attachment`);
          setTextProgrammatic("");
          clearAfterSend();
          return;
        }
        if (outcome.reason === "superseded") {
          // A newer send superseded this one — the newer send is driving
          // the UI state; do not stomp it with a stale error message.
          return;
        }
        const userMessage = getBatchFailureUserMessage(outcome.reason);
        console.warn(`[compose] submit-failed hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} bodyLen=${trimmed.length} path=attachment reason=${outcome.reason} message=${outcome.message ?? ""}`);
        setErrorMessage(userMessage);
        // Deliberately DO NOT clear text or attachments — user may want
        // to retry the send with the same caption + same files (mirrors
        // the non-attachment path's Phase 50 D-20 / D-56 posture).
      };
      void runAttachmentSend();
      return;
    }

    // Picks in the tray are something to send even with no words.
    if (!trimmed && !hasPicks) return;

    setErrorMessage(null); // clear any prior error

    // Newline policy: preserve LF, eliminate CR on send. Ink safety.
    const payload = normalizeNewlinesForSend(trimmed);

    // Phase 68 Plan 01: delegate to the co-located useComposeSend hook.
    // The funnel handles mqid generation, onOptimisticSend seed (pre-send +
    // failure), onSend dispatch, and the three submit-entry/success/failed log
    // lines — all byte-identical to the pre-refactor inline code. Caller keeps
    // only the per-trigger UI cleanup (setText, clearAfterSend, setErrorMessage
    // on failure per PATTERNS.md § Contract boundary). The trigger label flows
    // through so the submit-entry log line carries the correct trigger field.
    const dispatched = funnelSend(payload, { trigger, ...(textArea !== null ? { textArea } : {}) });
    // Clear the composebox on BOTH dispatched=true and dispatched=false.
    // The red-bordered failed bubble in the transcript is the record of
    // the send in either case — no need to also keep the text in the
    // textarea (user 2026-09-02, reversing Phase 50 D-20 / D-56 which
    // preserved the draft on WS-not-open for edit-and-resend).
    setTextProgrammatic("");
    clearAfterSend();
    if (!dispatched) {
      setErrorMessage("Not connected — try again in a moment");
    }
  }

  // Voice handlers — the dictation pill's ✕ and add-to-text, and Send (or
  // Enter) while dictating. Each delegates to voice.* and handles the result.

  function handleVoiceCancel() {
    // Drop the audio clip and return to idle — no textarea change, no fetch.
    void voice.cancel();
  }

  // The primary box can change while a transcription is in flight (a
  // cancelled send's words coming back). Re-apply whatever endAppend/endSend
  // glued onto baseText to the box as it is now, so nothing is overwritten.
  function rebaseGluedOnPrimary(glued: string, baseText: string): string {
    const current = latestBodyRef.current;
    if (current === baseText || !glued.startsWith(baseText)) return glued;
    console.info(`[compose] voice-rebase baseLen=${baseText.length} currentLen=${current.length}`);
    return current + glued.slice(baseText.length);
  }

  async function handleVoiceAppend() {
    // Stop recording, transcribe, append the result to the textarea.
    const baseText = text;
    const result = await voice.endAppend(baseText);
    if (result) {
      // Empty transcript + empty baseText → do not dirty the textarea with a
      // lone trailing space. Error sound already played inside voice.endAppend.
      if (result.transcript === "" && baseText === "") {
        return;
      }
      // Trailing space so the next dictation chunk joins without needing a manual space.
      const appended = rebaseGluedOnPrimary(result.glued, baseText) + " ";
      setTextProgrammatic(appended);
      scheduleAutosave(appended);
      setErrorMessage((m) => (m === COMMAND_REFUSED_MESSAGE ? null : m));
    }
    // On null result: voice.errorMessage is set by the hook; no change.
  }

  async function handleVoiceSend() {
    // Stop recording, transcribe, then send through handleSend.
    const baseText = text;
    const result = await voice.endSend(baseText);
    if (result) {
      // Empty transcript + empty baseText → do not send an empty payload
      // (staged files still go). Error sound already played inside voice.endSend.
      if (result.transcript === "" && baseText === "" && !hasAttachments) {
        return;
      }
      const glued = rebaseGluedOnPrimary(result.glued, baseText);
      // A dictated blocked command is dropped: the box keeps what it holds
      // now and the line says why.
      if (!sendHeld && mode !== "relay" && blockedCommandIn(glued) !== null) {
        console.info(`[compose] command-refused hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} command=${blockedCommandIn(glued)} source=spoken trigger=queue-item`);
        setErrorMessage(COMMAND_REFUSED_MESSAGE);
        return;
      }
      setTextProgrammatic(glued);
      scheduleAutosave(glued);
      // Reconnect window: text lands, no auto-send while WS is between sockets.
      if (!sendHeld) {
        // D-16-05: route through the SAME handleSend — attachment branching,
        // newline normalization, Phase 50 D-18 optimistic-bubble seeding
        // all still apply.
        handleSend(glued, "queue-item", "spoken");
      }
    }
    // On null result: voice.errorMessage is set by the hook; no send.
  }

  // beginRecord: calls voice.start() synchronously from
  // the mic's tap — NO await before voice.start() (D-16-02 iOS Safari
  // constraint). The pill shows at once ("starting"), then records.
  function beginRecord() {
    voice.start();
  }

  // Quick-reply: fires a canned message through the funnel without touching
  // the compose textarea's text/focus state. Independent of what the user is
  // currently composing.
  //
  // Phase 68 Plan 02 D-02: accepts optional { bubbleTextOverride } so the
  // thumbs-up caller can seed a "👍" bubble instead of "thumbs up". onSend
  // always receives the literal payload (e.g. "thumbs up"); only the bubble
  // renders the override.
  //
  // The persisted DRAFT is still cleared on successful dispatch: user
  // may have been composing something in the textarea, then decided to
  // fire "go ahead" instead. Textarea `text` state is untouched (the
  // user's in-progress composition stays visible) but the persisted
  // draft resets to '' so a reload doesn't resurrect it. Failed
  // dispatch leaves both intact.
  function handleQuickSend(rawQuickText: string, options?: { bubbleTextOverride?: string }) {
    if (!starter && heldByDialog("quick-reply")) return;
    setErrorMessage(null);
    // Not started yet: a skill starts the conversation with it. Words already
    // in the box go along after it, as the skill's words — the box is about
    // to be emptied and the pane replaced, so they'd be lost otherwise.
    if (starter) {
      if (!starter.canStart || starter.busy) return;
      const typed = normalizeNewlinesForSend(text.trim());
      const startWith = typed !== "" && rawQuickText.startsWith("/") ? `${rawQuickText} ${typed}` : rawQuickText;
      console.info(`[compose] start hostId=${hostId} quick=${rawQuickText.split(/\s/, 1)[0]} withTyped=${typed !== ""}`);
      startedTextRef.current = text;
      starter.onStart(startWith);
      return;
    }
    const quickText = rawQuickText;
    // Phase 68 Plan 02: route through the funnel so quick-replies carry an
    // mqid (D-03 invariant) and seed an optimistic bubble (D-01). The
    // bubbleTextOverride flows through so the thumbs-up wire site can pass
    // "👍" and have the pending bubble display that from birth (D-02).
    const dispatched = funnelSend(quickText, { trigger: "quick-reply", bubbleTextOverride: options?.bubbleTextOverride });
    if (dispatched) {
      // NOTE: intentionally does NOT setText("") — the user's typed
      // draft stays visible for continued editing (the quick reply
      // fires independently of composed text). But the persisted
      // draft still clears per plan spec so a reload doesn't
      // surface stale content user abandoned in favour of the
      // canned reply.
      clearAfterSend();
    } else {
      setErrorMessage("Not connected — try again in a moment");
    }
    // Patch #313: skip re-focus on touch devices — .focus() on a textarea
    // pops the on-screen keyboard, which is exactly what user doesn't
    // want after tapping ThumbsUp (quick-replies are meant to fire
    // WITHOUT dragging the user into text composition). Desktop keeps the
    // re-focus so a mouse click doesn't lose the caret from an in-progress
    // draft.
    if (isTouchDevice !== true) textareaRef.current?.focus();
  }

  // A skill fired from the Skills menu. With words in the box it goes out as
  // "/<skill> <words>" exactly as if that line had been typed and sent —
  // attachments included, box cleared. An empty box (or a conversation not
  // started yet) takes the quick-send path, which leaves the box alone.
  function handleSkillFire(skillName: string) {
    const typed = text.trim();
    if (starter || typed === "") {
      handleQuickSend(`/${skillName}`);
      return;
    }
    console.info(`[compose] skill-fire hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} skill=${skillName} withTyped=true attachmentCount=${stagedAttachments?.length ?? 0}`);
    handleSend(`/${skillName} ${typed}`, "skill-menu", "typed");
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Reconnect window: Send is disabled (via sendDisabled below) but the
    // textarea stays typeable; swallow Enter so it can't slip past.
    if (sendHeld) return;
    if (handleSlashKey(e)) return;
    // Touch devices: Enter inserts a newline (browser default); Send button sends.
    if (isTouchDevice === true) return;

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault(); // suppress default newline insertion on plain Enter
      // Dictating: Enter is Send — stop, add the words, send it all (and
      // nothing while the mic is still opening).
      if (voice.state === "recording") void handleVoiceSend();
      else if (voice.state === "idle") handleSend(undefined, "enter-key", "typed");
    }
    // Shift-Enter: do NOT preventDefault. Browser default inserts a newline,
    // which is exactly the COMPOSE-02 behavior.
    //
    // Do NOT stopPropagation on any event — the AppShell document-capture-
    // phase hooks (Ctrl+Shift+O, Ctrl+Shift+L, Ctrl+Shift+;) intercept
    // before this handler and MUST continue to work while the compose
    // textarea is focused.
  }

  // showTranscribingSend: during the STT round-trip, the existing send
  //   button renders disabled so rapid-tap cannot double-fire (T-16-16
  //   mitigation).
  const isPrimaryTranscribing = voice.state === "transcribing";
  const showTranscribingSend = isPrimaryTranscribing;

  // Patch #129: inside-textarea Send button disabled predicate. Locked with
  // user 2026-07-23 (console-iterated visual). Truth table:
  //   - canSend === false && !hasAttachments → disabled (text-only send
  //     would fail with no transport; attachment path routes independently
  //     via onSendWithAttachments so it survives a canSend===false WS state).
  //     STRICT === false (not `!canSend`): canSend is optional and defaults
  //     to undefined at the read-only PrettyView call sites; treating undefined
  //     as "not sendable" would over-disable. Matches every other button in
  //     this file (see `disabled={canSend === false}` on the aux-row buttons).
  //   - text.trim() === "" && !hasAttachments → disabled (nothing to send).
  // A conversation being made: the words already went with Send, so the
  // box, the mic and skills wait — anything added now would go nowhere.
  const starting = starter?.busy === true;
  const sendDisabled = starter
    ? !starter.canStart || starter.busy || (starter.allowText !== false && text.trim() === "" && !hasAttachments)
    : relaySendBlocked ||
    sendHeld === true ||
    (canSend === false && !hasAttachments) ||
    (text.trim() === "" && !hasAttachments && !hasPicks);

  // Hands-free voice mode (2026-10-06). Runs alongside — never instead of —
  // the normal compose: it has its own mic stream and sends each transcript
  // straight through the funnel, leaving the textarea, attachments and Send
  // untouched. While it is on every mic is disabled (see
  // voiceModeAnywhere below); `suspended` remains as a fallback.
  const voiceMode = useVoiceMode({
    hostId,
    tmuxSession,
    keptConversation,
    countGapMarkers: () => countMarkers(latestBodyRef.current, LOST_PIECE_MARKER),
    voices: voiceModeFeed?.voices ?? EMPTY_VOICE_MODE_VOICES,
    isWorking: voiceModeFeed?.isWorking ?? false,
    messages: voiceModeFeed?.messages ?? EMPTY_VOICE_MODE_MESSAGES,
    suspended: voice.state !== "idle",
    send: (transcript, heardNote) => {
      // Same gate as handleVoiceSend's auto-send: no dispatch while the pane
      // is between sockets — onUndelivered parks the words.
      if (sendHeld) return false;
      const payload = normalizeNewlinesForSend(transcript.trim());
      if (!payload) return true;
      // A refused command is dropped (no sound, voice mode carries on); the
      // line under the box says why.
      const blocked = mode === "relay" ? null : blockedCommandIn(payload);
      if (blocked !== null) {
        console.info(`[compose] command-refused hostId=${hostId} tmuxSession=${tmuxSession ?? "null"} command=${blocked} source=spoken trigger=voice-mode`);
        setErrorMessage(COMMAND_REFUSED_MESSAGE);
        return "refused";
      }
      setErrorMessage((m) => (m === COMMAND_REFUSED_MESSAGE ? null : m));
      return funnelSend(appendVoiceLabel(payload, heardNote), { trigger: "voice-mode", textArea: "spoken" });
    },
    onUndelivered: (transcript, message) => {
      // Only time voice mode writes to the compose box: a transcript that
      // couldn't be sent, or what was transcribed before voice mode gave up,
      // is appended so it is never lost.
      const cur = latestBodyRef.current;
      const next = cur && !/\s$/.test(cur) ? `${cur} ${transcript}` : `${cur}${transcript}`;
      latestBodyRef.current = next;
      setTextProgrammatic(next);
      scheduleAutosave(next);
      setErrorMessage(message ?? "Voice mode couldn't send — your words are in the compose box");
    },
  });

  // Recordings that couldn't be transcribed: listed under the box; recovered
  // words go into it (filling a voice-mode gap where its marker still is),
  // never sent.
  const kept = useKeptRecordings({
    conversation: keptConversation,
    connected: reconnectingProp !== true,
    ready: draftReadyFor === keptConversation,
    // A dictation's words on their way into a send would take recovered
    // words along with them.
    hold: voice.state === "transcribing",
    onRecovered: (words, rec) => {
      const { text: next, filled } = placeRecoveredWords(latestBodyRef.current, words, rec.gap, LOST_PIECE_MARKER);
      if (filled && rec.gap) gapFilled(rec.conversation, rec.gap.markerIndex);
      console.info(`[compose] kept-recording-recovered id=${rec.id} source=${rec.source} gap=${rec.gap ? "yes" : "no"} filled=${filled} wordsLen=${words.length} hostId=${hostId} tmuxSession=${tmuxSession ?? "null"}`);
      latestBodyRef.current = next;
      setTextProgrammatic(next);
      scheduleAutosave(next);
    },
    onNoWords: () => setErrorMessage("Couldn't make out any words in that recording"),
  });

  // 2026-10-10: one voice mode at a time. While it is on in ANY pane (this one
  // included) every mic is disabled; another pane's voice-mode button switches
  // voice mode over to that pane.
  const voiceModeAnywhere = useVoiceModeActiveAnywhere();
  // ...and the reverse: a manual recording in any pane blocks starting voice
  // mode anywhere.
  const manualRecordingAnywhere = useManualRecordingAnywhere();
  const manualRecordingHere = voice.state !== "idle";
  useEffect(() => {
    if (!manualRecordingHere) return;
    return registerManualRecording(Symbol("manual-recording"));
  }, [manualRecordingHere]);

  // Mic open on this composer: the mic has grown into the dictation pill (a
  // transcript round-trip is not "recording": Send shows its spinner then).
  const recordingHere = voice.state === "starting" || voice.state === "recording";
  const voiceModeHere = voiceMode.phase !== "off";

  // Tell this pane's speak buttons whether voice mode can start here (the
  // same conditions that leave the voice-mode button pressable, below) and
  // whether it's on here: playing a bubble while voice mode is on in another
  // pane switches it over here.
  const voiceModePane = useContext(VoiceModePaneContext);
  const voiceModeStartable =
    voiceModeFeed !== undefined && !recordingHere && asideActive !== true && sendHeld !== true;
  useLayoutEffect(() => {
    if (!voiceModePane) return;
    voiceModePane.current = { start: voiceModeStartable ? voiceMode.start : null, on: voiceModeHere };
  }, [voiceModePane, voiceModeStartable, voiceMode.start, voiceModeHere]);
  useLayoutEffect(() => {
    if (!voiceModePane) return;
    return () => {
      voiceModePane.current = { start: null, on: false };
    };
  }, [voiceModePane]);

  // A pill closing takes its focused button with it: if focus fell to the
  // page, hand it back to the button the pill grew out of.
  const openPillRef = useRef<"dictate" | "voice" | null>(null);
  const openPill = recordingHere ? "dictate" : voiceModeHere ? "voice" : null;
  useEffect(() => {
    const was = openPillRef.current;
    openPillRef.current = openPill;
    if (!was || openPill) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    // Next tick: the button comes back disabled for one more render (the
    // app-wide "a mic is recording" flag clears in its own effect).
    const timer = setTimeout(() => {
      const now = document.activeElement;
      if (now && now !== document.body && now.isConnected) return;
      composeRootRef.current
        ?.querySelector<HTMLButtonElement>(
          was === "dictate" ? 'button[aria-label="Record voice"]' : 'button[data-testid="voice-mode-button"]',
        )
        ?.focus();
    }, 0);
    return () => clearTimeout(timer);
  }, [openPill]);

  // The mic sits beside the main button unless: the browser has no mic
  // (JSDOM guard too), an aside owns the row, it has grown into the pill, a
  // transcript is on its way back, or voice mode is open here (its pill
  // takes the place).
  const showMicButton =
    typeof navigator !== "undefined" &&
    navigator.mediaDevices != null &&
    !recordingHere &&
    !isPrimaryTranscribing &&
    !voiceModeHere &&
    !asideActive &&
    starter?.allowText !== false;

  // Phase 16: merge voice.errorMessage into the existing displayError. The error
  // display block renders only one message at a time; voice errors are transient
  // (cleared when recording starts again), so they coexist safely with compose errors.
  // A newer voice or voice-mode error replaces a standing command refusal
  // rather than hiding behind it.
  useEffect(() => {
    if (voice.errorMessage != null || voiceMode.errorMessage != null) {
      setErrorMessage((m) => (m === COMMAND_REFUSED_MESSAGE ? null : m));
    }
  }, [voice.errorMessage, voiceMode.errorMessage]);
  const displayError = errorMessage ?? voice.errorMessage ?? voiceMode.errorMessage;

  // Layout (shape-conversation-view): one card — the text on top, every
  // control on one row under it. Left: attach, skills (harness only). Right:
  // voice mode, the mic (either grows into its pill while open), and the
  // round main button, which does the likely next thing — Send while there's
  // something to send or the mic is dictating, a dimmed Send while the agent
  // works (the done-bell is by the orb, shape-bell-by-orb) and 👍 when it
  // doesn't (Resume while an aside is up).
  // Relay rooms get only the mic and Send. No Stop here (shape-stop-on-orb): the working orb is the Stop.
  const harness = mode !== "relay";
  const hasDraft = text.trim() !== "" || hasAttachments || showTranscribingSend || hasPicks;
  const quickDisabled = asideActive === true || sendHeld === true;
  const mainAction: "resume" | "send" | "thumbs" = asideActive
    ? "resume"
    : hasDraft || !harness || recordingHere || starter || agentWorking
      ? "send"
      : "thumbs";
  const fireThumbs = () => {
    onGoodToGo?.();
    handleQuickSend("thumbs up");
  };
  // shape-bell-by-orb: the done-bell by the orb sends through here. Refilled
  // every render so it always sees the current box.
  useLayoutEffect(() => {
    if (!quickSendRef) return;
    quickSendRef.current = (quickText: string) => {
      if (quickDisabled) {
        console.info(`[compose] quick-send-ref refused hostId=${hostId} reason=${asideActive ? "aside" : dialogOpen ? "dialog_open" : "reconnecting"}`);
        return;
      }
      onGoodToGo?.();
      handleQuickSend(quickText);
    };
    return () => {
      quickSendRef.current = null;
    };
  });
  const renderThumbs = () => (
    <button
      key="thumbs"
      type="button"
      className="pv-cbtn"
      data-main="true"
      data-action="thumbs"
      onClick={fireThumbs}
      disabled={quickDisabled}
      aria-label="Send 'thumbs up'"
      title="Send 'thumbs up'"
    >
      <ThumbsUp aria-hidden="true" />
    </button>
  );

  return (
    <>
    {approvalCard}
    {!approvalCard && openAsk && (
      <AskTray
        open={openAsk}
        drafts={trayDrafts}
        restoredGen={picksRestoredGen}
        onDrafts={setPicks}
        onSubmit={() => handleSend(undefined, "enter-key", "typed")}
        hostName={hostName}
        onOpenFile={onOpenAskFile}
        voiceLogContext={{ hostId: hostId ?? undefined, sessionId: tmuxSession ?? undefined }}
        disabled={sendHeld === true || canSend === false || secretsBusy}
      />
    )}
    <div
      ref={composeRootRef}
      // Patch #181: `.pv-composebox` also identifies the compose root for the
      // delegated pointerdown listener (see the useEffect above) that adds a
      // 250ms `.pv-btn-pressed` window to any button tapped inside.
      className={cn("pv-composebox", className)}
      data-mode={mode}
      data-touch={isTouchDevice === true ? "true" : undefined}
    >
      {/* Phase 05: retry affordance surfaces only when at least one chip is
          in the error state. Clicking re-issues the upload batch via the
          parent hook's retryBatch. */}
      {hasErroredChip && onRetryBatch && (
        <div className="px-1 pt-1">
          <KitButton
            size="sm"
            onClick={onRetryBatch}
            aria-label="Retry upload"
            title="Retry failed upload"
          >
            <RefreshCw />
            Retry upload
          </KitButton>
        </div>
      )}
      {/* Phase 05: hidden file input driven by the paperclip. */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInputChange}
        data-testid="compose-file-picker"
        aria-hidden="true"
        tabIndex={-1}
      />
      <div className="pv-compose-field" data-testid="compose-primary-wrapper">
        {/* Quick 260802-wxy: chip strip overlaid at the top of the field so
            chips attach to the message being composed; the textarea's top
            padding grows with the strip's measured height. Only captures
            pointer events while it has chips. */}
        <div
          ref={chipStripRef}
          className={cn(
            "absolute top-0 left-0 right-0 z-10 px-2 pt-2",
            (stagedAttachments?.length ?? 0) === 0 ? "pointer-events-none" : "pointer-events-auto",
          )}
        >
          <AttachmentTileRow
            attachments={stagedAttachments ?? []}
            onRemove={onRemoveAttachment}
          />
        </div>
        <textarea
          ref={textareaRef}
          {...{ [COMPOSE_PRIMARY_ATTR]: "" }}
          value={text}
          onChange={(e) => {
            handleTextChange(e.target.value);
            noteSlashCaret(e.target);
          }}
          onSelect={(e) => noteSlashCaret(e.currentTarget)}
          onBlur={handleBlur}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          enterKeyHint={isTouchDevice === true ? "enter" : "send"}
          placeholder={starter?.placeholder ?? "Write a message…"}
          disabled={starter?.allowText === false || starting}
          rows={1}
          style={chipStripHeight > 0 ? { paddingTop: `${chipStripHeight + 12}px` } : undefined}
          className="pv-compose-text"
          aria-autocomplete="list"
          aria-controls={slashOpen ? slashMenuId : undefined}
          aria-activedescendant={slashOpen ? `${slashMenuId}-${slashIndex}` : undefined}
          // Not disabled when canSend===false — the user can compose during a
          // transient disconnect and send when the socket reconnects.
        />
        {slashOpen && (
          <SlashSkillMenu
            id={slashMenuId}
            skills={slashMatches}
            highlighted={slashIndex}
            touch={isTouchDevice === true}
            onHighlight={(index) => setSlashHighlight({ query: slashQuery, index })}
            onPick={(name) => pickSlashSkill(name, "click")}
          />
        )}
      </div>
      <div className="pv-compose-row" data-testid="compose-row">
        {showPaperclip && (harness || relayFiles) && (
          <button
            type="button"
            className="pv-cbtn"
            onClick={handleOpenFilePicker}
            disabled={canSend === false || asideActive === true}
            aria-label="Attach file"
            title="Attach file"
          >
            <Paperclip aria-hidden="true" />
          </button>
        )}
        {/* Skill-actions menu: a skill fires through the same quick-send path,
            same disabled gates. Renders nothing until the host is known to
            have skills; never in relay panes. */}
        <SkillActionsButton
          hostId={hostId}
          enabled={harness && skillsHere}
          disabled={quickDisabled || starting}
          onFire={(skillName) => { onGoodToGo?.(); handleSkillFire(skillName); }}
          buttonClassName="pv-cbtn"
        />
        <div className="pv-compose-spacer" aria-hidden="true" />
        {/* Hands-free voice mode (harness only). Steps aside while this
            composer is dictating — a second mic can't open then anyway. */}
        {voiceModeFeed && !recordingHere && (
          <VoiceModeControl
            phase={voiceMode.phase}
            // voice.state: no second mic capture while dictating (iOS would
            // end the manual recording's track).
            // Voice mode on in another pane doesn't disable it: starting
            // here switches that one off (handOverVoiceMode).
            disabled={asideActive === true || sendHeld === true || manualRecordingAnywhere}
            disabledTitle={manualRecordingAnywhere ? MIC_RECORDING_TITLE : undefined}
            startTitle={voiceModeAnywhere ? VOICE_MODE_SWITCH_TITLE : undefined}
            onStart={voiceMode.start}
            onStop={voiceMode.stop}
            paused={voiceMode.paused}
            onTogglePause={voiceMode.togglePause}
            onSkip={voiceMode.skipSpeech}
            canSkip={voiceMode.canSkip}
            skipDiscards={voiceMode.skipTarget === "draft"}
            readLevel={voiceMode.readLevel}
          />
        )}
        {recordingHere && (
          // Dictating: the mic has grown into its pill. Attach, skills, the
          // text box and Send all stay usable.
          <MicPill
            kind="dictate"
            readLevel={voice.readLevel}
            onEnd={handleVoiceCancel}
            paused={voice.paused}
            onTogglePause={voice.togglePause}
            pauseDisabled={voice.state !== "recording"}
            appendDisabled={voice.state !== "recording"}
            busy={voice.state === "starting"}
            onAppend={() => { void handleVoiceAppend(); }}
          />
        )}
        {showMicButton && (
          <MicButton
            onClick={beginRecord}
            // manualRecordingAnywhere: another mic (the question tray's
            // Something-else mic, another pane) already has the microphone.
            disabled={voice.state !== "idle" || voiceModeAnywhere || manualRecordingAnywhere || starting}
            title={voiceModeAnywhere ? VOICE_MODE_ON_TITLE : manualRecordingAnywhere && voice.state === "idle" ? MIC_RECORDING_TITLE : undefined}
          />
        )}
        {mainAction === "thumbs" && renderThumbs()}
        {(mainAction === "send" || mainAction === "resume") && (
          // Phase 14: SAME button morphs to Resume while an aside is up
          // (DOM identity preserved across the morph). Phase 16: disabled
          // with a spinner during this textarea's STT round-trip.
          <button
            type="button"
            className="pv-cbtn"
            data-main="true"
            data-action={asideActive ? "resume" : "send"}
            onClick={
              asideActive
                ? () => onAsideDismiss?.()
                : recordingHere
                  // Dictating: stop, add the words to what's in the box, send it all.
                  ? () => { void handleVoiceSend(); }
                  : () => handleSend(undefined, "send-button", "typed")
            }
            disabled={
              asideActive
                ? false
                : recordingHere
                  ? voice.state !== "recording" || sendHeld === true
                  : (sendDisabled || showTranscribingSend)
            }
            aria-label={asideActive ? "Resume" : starter ? (starter.busy ? "Starting the conversation" : "Start the conversation") : "Send"}
            title={asideActive ? "Resume" : starter ? "Start the conversation" : "Send"}
          >
            {asideActive ? (
              <X strokeWidth={2.25} aria-hidden="true" />
            ) : showTranscribingSend || starter?.busy ? (
              // Twin 90° arcs 180° apart — rotationally symmetric, so the
              // spinner doesn't wobble.
              <svg
                className="animate-spin"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M21 12 A9 9 0 0 0 12 3" />
                <path d="M3 12 A9 9 0 0 0 12 21" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" />
              </svg>
            )}
          </button>
        )}
      </div>
      {/* The open mic's state in words, for screen readers (the pills show
          none). Always mounted so changes are announced. */}
      <span aria-live="polite" className="sr-only" data-testid="mic-status">
        {recordingHere
          ? voice.state === "starting" ? "Starting" : voice.paused ? "Paused" : "Recording"
          : VOICE_MODE_LABEL[voiceMode.phase]}
      </span>
      {/* Phase 16: displayError merges compose errors and voice errors. */}
      {dialogOpen && (
        <div className="pv-compose-hold" data-testid="compose-dialog-hold">
          Sending is paused while the agent has a dialog open.
        </div>
      )}
      <KeptRecordingsList
        recordings={kept.recordings}
        retrying={kept.retrying}
        onRetry={kept.retry}
        onDiscard={(id) => void kept.discard(id)}
      />
      {displayError && <div className="pv-compose-error">{displayError}</div>}
    </div>
    </>
  );
}
