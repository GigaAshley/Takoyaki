import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { outsideSafeComponents } from "@/features/outside-content/OutsideContent";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";
import { ArrowDownToLine, LoaderCircle, Mic, RotateCcw, X } from "lucide-react";
import { KitButton, KitTextarea } from "@/components/kit";
import { cn } from "@/lib/utils";
import { saveFile } from "@/lib/save-file";
import { useVoiceRecording } from "../../useVoiceRecording";
import {
  registerManualRecording,
  useManualRecordingAnywhere,
  useVoiceModeActiveAnywhere,
} from "../../voice-mode-registry";
import { appendTranscript } from "../../ask/AskFieldMic";
import {
  cleanText,
  itemsOf,
  lineShape,
  parseReview,
  reviewCounts,
  serializeReview,
  updateItem,
  type ReviewDoc,
  type ReviewItem,
} from "./review-model";

/**
 * Review — a markdown file shown one item at a time to cut down, reword and
 * annotate (see review-model.ts for what an item is and how the changes are
 * written as marks). Each change goes to the host as the file's new text, so
 * Save, the unsaved-changes guard and Plain text all work as for any edit.
 *
 * Read-only (a file pane, or reading before Edit): the marks show — cuts
 * struck through, rewordings, notes — and nothing can be changed.
 *
 * `applies` (the editors in other windows, which write their file straight
 * back): each change goes to the host as the clean text — cut lines gone,
 * rewordings in place — so no marks are ever written. Marks already in the
 * text are ordinary words there, the front matter is left to the window's
 * own controls (hidden), there are no notes, and the mic says a line's new
 * wording into its reword box.
 */

export interface ReviewViewProps {
  filename: string;
  content: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  /** Changes apply straight to the text; see above. */
  applies?: boolean;
}

const INLINE_ELEMENTS = ["p", "strong", "em", "del", "code", "a", "br", "span"];

const inlineComponents: Components = {
  p: ({ children }) => <>{children}</>,
  // A tap on the line rewords it; links show as links but don't navigate.
  a: ({ children }) => <span className="underline decoration-[var(--k-t3)] underline-offset-2">{children}</span>,
  code: ({ children }) => (
    <code className="rounded bg-[var(--k-s3)] px-1 py-0.5 font-mono text-[0.9em]">{children}</code>
  ),
};

function Inline({ text }: { text: string }): JSX.Element {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} allowedElements={INLINE_ELEMENTS} unwrapDisallowed skipHtml components={inlineComponents}>
      {text}
    </ReactMarkdown>
  );
}

const HEADING_SIZE = ["", "text-[1.45em]", "text-[1.25em]", "text-[1.1em]", "text-[1em]", "text-[1em]", "text-[1em]"];

/** Lines that would render as nothing here (a rule, an underline, a comment, a bare marker): show them as written. */
const SHOW_AS_WRITTEN_RE = /^[ \t]*(?:(?:[-*_=][ \t]*){3,}|<!--.*|>[ \t]*)$/;

function LineText({ text }: { text: string }): JSX.Element {
  const s = lineShape(text);
  if (SHOW_AS_WRITTEN_RE.test(text) || s.body.trim() === "" || /^<!--/.test(s.body)) {
    return <span className="block font-mono text-[12.5px] text-[var(--k-t3)]">{text}</span>;
  }
  let body: ReactNode;
  if (s.kind === "heading") {
    body = (
      <span className={cn("font-semibold", HEADING_SIZE[s.level])}>
        <Inline text={s.body} />
      </span>
    );
  } else if (s.kind === "bullet" || s.kind === "number") {
    body = (
      <span className="flex gap-2">
        <span className="shrink-0 text-[var(--k-t3)]">{s.marker}</span>
        <span className="min-w-0">
          <Inline text={s.body} />
        </span>
      </span>
    );
  } else {
    body = <Inline text={s.body} />;
  }
  return (
    <span
      className={cn("block", s.quote && "border-l-2 border-[var(--k-hair2)] pl-3 text-[var(--k-t2)]")}
      style={s.indent ? { paddingLeft: `${Math.min(s.indent, 16) * 0.35}rem` } : undefined}
    >
      {body}
    </span>
  );
}

function BlockText({ item, text }: { item: ReviewItem; text: string }): JSX.Element {
  if (item.kind === "table") {
    return (
      <div className="overflow-x-auto text-[13px] [&_td]:border [&_td]:border-[var(--k-hair2)] [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:border-[var(--k-hair2)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left">
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={outsideSafeComponents}>
          {text}
        </ReactMarkdown>
      </div>
    );
  }
  return (
    <pre className="overflow-x-auto whitespace-pre rounded-md bg-black/25 px-3 py-2 font-mono text-[12.5px] leading-relaxed">
      {text}
    </pre>
  );
}

type MicState = "idle" | "recording" | "transcribing" | "blocked";

interface RowProps {
  item: ReviewItem;
  index: number;
  gapBefore: boolean;
  locked: boolean;
  disabled: boolean;
  /** This row is open for rewording. */
  editing: boolean;
  /** The open box starts with the cursor in the note (it was opened from the note). */
  focusNote: boolean;
  /** The open row's wording and note ("" on every other row). */
  editText: string;
  editNote: string;
  mic: MicState;
  micBlockedTitle: string;
  /** Changes apply straight to the text: no notes; the mic sits in the reword box. */
  applies: boolean;
  actions: RowActions;
}

interface RowActions {
  strike: (index: number) => void;
  startEdit: (index: number, focusNote?: boolean) => void;
  setEditText: (text: string) => void;
  setEditNote: (text: string) => void;
  done: () => void;
  cancel: () => void;
  clearNote: (index: number) => void;
  mic: (index: number) => void;
}

/** One item. Re-renders only when its own props change, so typing in one row doesn't redraw the list. */
const ReviewRow = memo(function ReviewRow({
  item: it,
  index: i,
  gapBefore,
  locked,
  disabled,
  editing,
  focusNote,
  editText,
  editNote,
  mic,
  micBlockedTitle,
  applies,
  actions,
}: RowProps): JSX.Element {
  const isLine = it.kind === "line";
  const shown = it.removed ? it.original : it.text;
  const reworded = !it.removed && it.text !== it.original;

  function keys(e: KeyboardEvent<HTMLTextAreaElement>, multiline: boolean) {
    if (e.key === "Escape") {
      // Leaves the line, not the window.
      e.stopPropagation();
      e.preventDefault();
      actions.cancel();
      return;
    }
    // A line is one line: Enter finishes it. A block takes Ctrl/Cmd+Enter.
    if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      actions.done();
    }
  }

  const recording = mic === "recording";
  const transcribing = mic === "transcribing";
  const micLabel = applies
    ? recording
      ? "Stop and add to the wording"
      : transcribing
        ? "Writing it down…"
        : "Say the new wording"
    : recording
      ? "Stop and add to the note"
      : transcribing
        ? "Writing it down…"
        : "Say a note on this line";
  const micButton = (
    <button
      type="button"
      onClick={() => actions.mic(i)}
      aria-label={micLabel}
      title={mic === "blocked" ? micBlockedTitle : micLabel}
      // Its own recording can always be stopped.
      disabled={(disabled && !recording) || mic === "blocked" || transcribing}
      data-recording={recording ? "true" : undefined}
      data-testid={applies ? "review-wording-mic" : "review-note-mic"}
      className={cn(
        "grid size-9 shrink-0 place-items-center rounded-full text-[var(--k-t3)] hover:bg-[var(--k-s2)] hover:text-[var(--k-t1)] disabled:opacity-30",
        recording && "animate-pulse bg-[var(--k-danger)] text-white hover:bg-[var(--k-danger)] hover:text-white",
      )}
    >
      {transcribing ? (
        <LoaderCircle className="size-[18px] animate-spin" aria-hidden="true" />
      ) : recording ? (
        <ArrowDownToLine className="size-[18px]" aria-hidden="true" />
      ) : (
        <Mic className="size-[18px]" aria-hidden="true" />
      )}
    </button>
  );

  return (
    <li
      data-testid="review-item"
      data-removed={it.removed ? "true" : undefined}
      className={cn("group flex items-start gap-1 rounded-lg", gapBefore && "mt-3", editing && "bg-white/[0.04]")}
    >
      {locked ? null : (
        <button
          type="button"
          onClick={() => actions.strike(i)}
          disabled={disabled}
          aria-label={it.removed ? "Put this line back" : "Cut this line"}
          title={it.removed ? "Put back" : "Cut"}
          data-testid="review-strike"
          className={cn(
            "grid size-9 shrink-0 place-items-center rounded-full disabled:opacity-30",
            it.removed
              ? "text-[var(--k-acc-text)] hover:bg-[var(--k-acc-soft)]"
              : "text-[var(--k-t3)] hover:bg-[var(--k-danger-soft)] hover:text-[var(--k-danger-text)]",
          )}
        >
          {it.removed ? <RotateCcw className="size-4" aria-hidden="true" /> : <X className="size-[18px]" aria-hidden="true" />}
        </button>
      )}

      <div className={cn("min-w-0 flex-1 py-1.5", locked && "px-1")}>
        {editing ? (
          <div className="flex flex-col gap-1.5">
            <KitTextarea
              autoFocus={applies || !focusNote}
              value={editText}
              onChange={(e) => actions.setEditText(e.target.value)}
              onKeyDown={(e) => keys(e, !isLine)}
              mono
              rows={isLine ? Math.max(1, Math.ceil(editText.length / 70)) : Math.min(16, editText.split("\n").length + 1)}
              aria-label="Wording"
              data-testid="review-edit-text"
            />
            {applies ? null : (
              <KitTextarea
                autoFocus={focusNote}
                value={editNote}
                onChange={(e) => actions.setEditNote(e.target.value)}
                onKeyDown={(e) => keys(e, false)}
                rows={1}
                placeholder="Note (optional)"
                aria-label="Note"
                data-testid="review-edit-note"
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              {applies ? micButton : null}
              <KitButton size="sm" variant="primary" onClick={actions.done} disabled={disabled} data-testid="review-edit-done">
                Done
              </KitButton>
              <KitButton size="sm" variant="plain" onClick={actions.cancel}>
                Cancel
              </KitButton>
              {editText !== it.original ? (
                <KitButton
                  size="sm"
                  variant="plain"
                  className="ml-auto"
                  onClick={() => actions.setEditText(it.original)}
                  data-testid="review-edit-original"
                >
                  Original wording
                </KitButton>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            <div
              role={locked ? undefined : "button"}
              tabIndex={locked ? undefined : 0}
              onClick={() => actions.startEdit(i)}
              onKeyDown={(e) => {
                if (!locked && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  actions.startEdit(i);
                }
              }}
              data-testid="review-item-text"
              className={cn(
                "w-full text-left leading-relaxed",
                !locked && "cursor-text",
                it.removed && "text-[var(--k-t3)] line-through decoration-[var(--k-t3)]",
              )}
            >
              {isLine ? <LineText text={shown} /> : <BlockText item={it} text={shown} />}
              {reworded ? (
                <span className="ml-1 align-middle text-[11px] text-[var(--k-acc-text)] no-underline" title={`Was: ${it.original}`}>
                  reworded
                </span>
              ) : null}
            </div>
            {it.note && !applies ? (
              <div
                className={cn(
                  "mt-1 flex items-start gap-2 rounded-md bg-[rgba(217,160,63,0.12)] px-2 py-1 text-[13px] text-[#f1dcb2]",
                  it.removed && "opacity-60",
                )}
                data-testid="review-note"
              >
                {/* A tap on the note opens the row with the cursor in its note. */}
                <span
                  role={locked ? undefined : "button"}
                  tabIndex={locked ? undefined : 0}
                  onClick={() => actions.startEdit(i, true)}
                  onKeyDown={(e) => {
                    if (!locked && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      actions.startEdit(i, true);
                    }
                  }}
                  data-testid="review-note-text"
                  className={cn("flex-1", !locked && "cursor-text")}
                >
                  {it.note}
                </span>
                {locked ? null : (
                  <button
                    type="button"
                    onClick={() => actions.clearNote(i)}
                    disabled={disabled}
                    aria-label="Clear the note"
                    className="text-[#f1dcb2]/50 hover:text-[#f1dcb2]"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : null}
          </>
        )}
      </div>

      {locked || applies ? null : micButton}
    </li>
  );
});

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function ReviewView({ filename, content, onChange, disabled = false, readOnly, applies = false }: ReviewViewProps): JSX.Element {
  // Held here, not re-read from the text on every change, so a rewording
  // survives being struck and put back, and (when changes apply) a cut line
  // stays on screen to put back. Text from outside (a reload, an edit in
  // Plain text) is read in afresh.
  const read = useCallback((text: string) => parseReview(text, { literal: applies }), [applies]);
  const [doc, setDoc] = useState<ReviewDoc>(() => read(content));
  const docRef = useRef(doc);
  docRef.current = doc;
  const emitted = useRef(content);
  // Bumped when the text is read in afresh: an open reword box (and its
  // mic) belonged to the old text, so it closes (see the effect below).
  const [epoch, setEpoch] = useState(0);
  if (content !== emitted.current) {
    emitted.current = content;
    const next = read(content);
    docRef.current = next;
    setDoc(next);
    setEpoch((e) => e + 1);
  }

  const items = useMemo(() => itemsOf(doc), [doc]);
  const gaps = useMemo(() => gapsBefore(doc), [doc]);
  const counts = useMemo(() => reviewCounts(doc), [doc]);
  const firstShown = applies && items[0]?.kind === "frontmatter" ? 1 : 0;
  const locked = !!readOnly;

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lockedRef = useRef(locked || disabled);
  lockedRef.current = locked || disabled;

  const change = useCallback((index: number, patch: Parameters<typeof updateItem>[2]) => {
    // Nothing changes while the host is saving (or the view is read-only).
    if (lockedRef.current) return;
    const next = updateItem(docRef.current, index, patch);
    docRef.current = next;
    setDoc(next);
    const text = applies ? cleanText(next) : serializeReview(next);
    if (text !== emitted.current) {
      emitted.current = text;
      onChangeRef.current(text);
    }
  }, [applies]);

  // One row open for rewording at a time; its wording and note live here.
  const [editing, setEditing] = useState<number | null>(null);
  const [focusNote, setFocusNote] = useState(false);
  const [editText, setEditText] = useState("");
  const [editNote, setEditNote] = useState("");
  const editRef = useRef({ editing, editText, editNote });
  editRef.current = { editing, editText, editNote };

  // When changes apply, the wording in an open box is already in the text
  // (see setWording); this is what it said when the box opened, for Cancel.
  const openedWith = useRef("");
  const setWording = useCallback(
    (text: string) => {
      setEditText(text);
      const at = editRef.current.editing;
      if (applies && at !== null) change(at, { text });
    },
    [applies, change],
  );

  const saveEdit = useCallback(() => {
    const { editing: at, editText: text, editNote: note } = editRef.current;
    if (at === null) return;
    const it = itemsOf(docRef.current)[at];
    const patch: Parameters<typeof updateItem>[2] = {};
    if (text.trim() && text !== it.text) patch.text = text;
    if ((note.trim() || null) !== it.note) patch.note = note;
    setEditing(null);
    if (Object.keys(patch).length) change(at, patch);
  }, [change]);

  // One recorder for the whole list (one recording at a time, app-wide).
  const voice = useVoiceRecording();
  const [recIndex, setRecIndex] = useState<number | null>(null);
  const busy = voice.state !== "idle";
  const [token] = useState(() => Symbol("review-mic"));
  const micLog = applies ? "wording-mic" : "note-mic";
  // Set when a recording's words must not land (its box was cancelled, or the text moved on).
  const dropWords = useRef(false);
  useEffect(() => {
    if (!busy) return;
    return registerManualRecording(token);
  }, [busy, token]);
  const voiceModeAnywhere = useVoiceModeActiveAnywhere();
  const recordingAnywhere = useManualRecordingAnywhere();
  const blockedByOther = !busy && (voiceModeAnywhere || recordingAnywhere);
  useEffect(() => {
    if (voice.errorMessage && !busy) toast.error(voice.errorMessage);
  }, [voice.errorMessage, busy]);

  // Closing the file or leaving Review drops a recording still running, and
  // words still being written down, so they can't land on a file that moved on.
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (voiceRef.current.state !== "idle") {
        console.info(`[review] ${micLog}-drop reason=closed state=${voiceRef.current.state} file=${filename}`);
        void voiceRef.current.cancel({ silent: true });
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const recIndexRef = useRef(recIndex);
  recIndexRef.current = recIndex;
  const onMic = useCallback(
    (index: number) => {
      const v = voiceRef.current;
      if (v.state === "recording" && recIndexRef.current === index) {
        console.info(`[review] ${micLog}-stop file=${filename} item=${index}`);
        dropWords.current = false;
        void v.endAppend("").then((result) => {
          setRecIndex(null);
          if (dropWords.current) {
            dropWords.current = false;
            console.info(`[review] ${micLog}-drop reason=cancelled-while-transcribing file=${filename} item=${index}`);
            return;
          }
          if (!mountedRef.current) {
            console.info(`[review] ${micLog}-drop reason=closed-while-transcribing file=${filename}`);
            return;
          }
          const words = result?.transcript.trim();
          if (!words) return;
          if (editRef.current.editing === index) {
            if (applies) setWording(appendTranscript(editRef.current.editText, words));
            else setEditNote((n) => appendTranscript(n, words));
          } else {
            // The row was closed while the words were being written down:
            // they still land where they were said.
            const now = itemsOf(docRef.current)[index];
            if (now && applies) change(index, { text: appendTranscript(now.text, words) });
            else if (now) change(index, { note: appendTranscript(now.note ?? "", words) });
          }
        });
        return;
      }
      if (v.state !== "idle") return;
      console.info(`[review] ${micLog}-start file=${filename} item=${index}`);
      setRecIndex(index);
      // No await before start() — iOS only grants the mic from the tap itself.
      v.start();
    },
    [change, filename, applies, micLog, setWording],
  );

  // Text read in afresh (a reload, a revert): close the open box, and drop a
  // recording or words still being written down for it.
  useEffect(() => {
    if (epoch === 0 || editRef.current.editing === null) return;
    console.info(`[review] reword-box-closed reason=text-replaced file=${filename}`);
    setEditing(null);
    const v = voiceRef.current;
    if (v.state === "transcribing") dropWords.current = true;
    else if (v.state === "recording") {
      setRecIndex(null);
      void v.cancel({ silent: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epoch]);

  // When changes apply, the mic lives in the reword box: closing the box
  // finishes its recording (Done keeps the words, Cancel drops them).
  const closeRowMic = useCallback(
    (keep: boolean) => {
      const at = editRef.current.editing;
      const v = voiceRef.current;
      if (!applies || at === null || recIndexRef.current !== at) return;
      if (keep) {
        if (v.state === "recording") onMic(at);
        return;
      }
      if (v.state === "transcribing") {
        // Already being written down: let it finish, but don't use the words.
        dropWords.current = true;
        return;
      }
      if (v.state !== "recording") return;
      console.info(`[review] ${micLog}-drop reason=cancelled file=${filename} item=${at}`);
      setRecIndex(null);
      void v.cancel({ silent: true });
    },
    [applies, onMic, filename, micLog],
  );

  const actions = useMemo<RowActions>(
    () => ({
      strike: (index) => {
        const it = itemsOf(docRef.current)[index];
        if (it) change(index, { removed: !it.removed });
      },
      startEdit: (index, toNote = false) => {
        if (lockedRef.current) return;
        if (editRef.current.editing !== null) {
          closeRowMic(true);
          saveEdit();
        }
        const it = itemsOf(docRef.current)[index];
        openedWith.current = it.text;
        setFocusNote(toNote && !applies);
        setEditing(index);
        setEditText(it.text);
        setEditNote(it.note ?? "");
      },
      setEditText: setWording,
      setEditNote,
      done: () => {
        // Saving: the box stays open with its words.
        if (lockedRef.current) return;
        closeRowMic(true);
        saveEdit();
      },
      cancel: () => {
        closeRowMic(false);
        const at = editRef.current.editing;
        if (applies && at !== null) change(at, { text: openedWith.current });
        setEditing(null);
      },
      clearNote: (index) => change(index, { note: null }),
      mic: onMic,
    }),
    [change, saveEdit, onMic, closeRowMic, setWording, applies],
  );

  const clean = useCallback(() => cleanText(docRef.current), []);

  function copy() {
    if (!navigator.clipboard) {
      toast.error("Couldn't copy here. Use Download instead.");
      return;
    }
    navigator.clipboard.writeText(clean()).then(
      () => toast.success("Copied with your changes applied"),
      (err: unknown) => {
        console.warn(`[review] copy failed file=${filename}: ${(err as Error)?.message}`);
        toast.error("Couldn't copy here. Use Download instead.");
      },
    );
  }

  function download() {
    saveFile({ filename, source: { blob: new Blob([clean()], { type: "text/markdown" }) } });
  }

  const micBlockedTitle = voiceModeAnywhere ? "Voice mode is on" : "A mic is recording";
  const micFor = (i: number): MicState => {
    if (recIndex === i && busy) return voice.state === "transcribing" ? "transcribing" : "recording";
    if (busy || blockedByOther) return "blocked";
    return "idle";
  };

  return (
    <div className="flex min-h-full flex-col" data-testid="review-view">
      <div
        className="sticky top-0 z-[1] -mx-1 mb-2 flex flex-wrap items-center gap-2 rounded-md bg-[var(--k-s1)] px-2.5 py-1.5"
        data-testid="review-bar"
      >
        <span className="mr-auto text-[12.5px] text-[var(--k-t2)]" data-testid="review-counts">
          {plural(counts.cut, "cut", "cut")} · {plural(counts.reworded, "reworded", "reworded")}
          {applies ? null : <> · {plural(counts.notes, "note", "notes")}</>}
        </span>
        {applies ? null : (
          <>
            <KitButton size="sm" onClick={copy} title="Copy the text with your changes applied" data-testid="review-copy">
              Copy
            </KitButton>
            <KitButton size="sm" onClick={download} title="Download the text with your changes applied" data-testid="review-download">
              Download
            </KitButton>
          </>
        )}
      </div>
      {locked ? null : (
        <p className="mb-2 px-1 text-[12.5px] text-[var(--k-t3)]">
          {applies
            ? "Tap ✕ to cut a line, or tap a line to reword it."
            : "Tap ✕ to cut a line, tap a line to reword it or add a note, or tap the mic to say a note."}
        </p>
      )}

      <ol className="flex flex-col" data-testid="review-items">
        {items.map((it, i) =>
          // Front matter belongs to the window's own controls here.
          applies && it.kind === "frontmatter" ? null : (
          <ReviewRow
            key={i}
            item={it}
            index={i}
            gapBefore={i > firstShown && gaps[i]}
            locked={locked}
            disabled={disabled}
            editing={editing === i}
            focusNote={editing === i && focusNote}
            editText={editing === i ? editText : ""}
            editNote={editing === i ? editNote : ""}
            mic={locked ? "idle" : micFor(i)}
            micBlockedTitle={micBlockedTitle}
            applies={applies}
            actions={actions}
          />
          ),
        )}
      </ol>
    </div>
  );
}

/** For each item, whether blank lines sit just before it. */
function gapsBefore(doc: ReviewDoc): boolean[] {
  const out: boolean[] = [];
  let gap = false;
  for (const s of doc.segments) {
    if (s.kind === "gap") {
      gap = true;
      continue;
    }
    out.push(gap);
    gap = false;
  }
  return out;
}
