import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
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
 */

export interface ReviewViewProps {
  filename: string;
  content: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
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

function LineText({ text }: { text: string }): JSX.Element {
  const s = lineShape(text);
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
        <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml>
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

/** One recording at a time, app-wide; the words go onto the item's note. */
function NoteMic({
  label,
  disabled,
  onWords,
}: {
  label: string;
  disabled?: boolean;
  onWords: (words: string) => void;
}): JSX.Element {
  const voice = useVoiceRecording();
  const busyHere = voice.state !== "idle";
  const [token] = useState(() => Symbol("review-note-mic"));
  useEffect(() => {
    if (!busyHere) return;
    return registerManualRecording(token);
  }, [busyHere, token]);
  const voiceModeAnywhere = useVoiceModeActiveAnywhere();
  const recordingAnywhere = useManualRecordingAnywhere();
  const blockedByOther = !busyHere && (voiceModeAnywhere || recordingAnywhere);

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
        console.info(`[review] note-mic-drop reason=closed state=${voiceRef.current.state}`);
        void voiceRef.current.cancel({ silent: true });
      }
    };
  }, []);

  useEffect(() => {
    if (voice.errorMessage && !busyHere) toast.error(voice.errorMessage);
  }, [voice.errorMessage, busyHere]);

  async function stop() {
    console.info(`[review] note-mic-stop item="${label}"`);
    const result = await voice.endAppend("");
    if (!mountedRef.current) {
      console.info(`[review] note-mic-drop reason=closed-while-transcribing`);
      return;
    }
    if (result && result.transcript.trim()) onWords(result.transcript.trim());
  }

  function onClick() {
    if (voice.state === "starting") return;
    if (voice.state === "recording") {
      void stop();
      return;
    }
    if (voice.state !== "idle") return;
    console.info(`[review] note-mic-start item="${label}"`);
    // No await before start() — iOS only grants the mic from the tap itself.
    voice.start();
  }

  const recording = voice.state === "recording" || voice.state === "starting";
  const transcribing = voice.state === "transcribing";
  const aria = recording ? "Stop and add to the note" : transcribing ? "Writing it down…" : "Say a note on this line";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={aria}
      title={blockedByOther ? (voiceModeAnywhere ? "Voice mode is on" : "A mic is recording") : aria}
      disabled={(disabled && !recording) || blockedByOther || transcribing}
      data-recording={recording ? "true" : undefined}
      data-testid="review-note-mic"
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
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function ReviewView({ filename, content, onChange, disabled, readOnly }: ReviewViewProps): JSX.Element {
  // Held here, not re-read from the text on every change, so a rewording
  // survives being struck and put back. Text from outside (a reload, an edit
  // in Plain text) is read in afresh.
  const [doc, setDoc] = useState<ReviewDoc>(() => parseReview(content));
  const docRef = useRef(doc);
  docRef.current = doc;
  const emitted = useRef(content);
  if (content !== emitted.current) {
    emitted.current = content;
    const next = parseReview(content);
    docRef.current = next;
    setDoc(next);
  }

  const items = useMemo(() => itemsOf(doc), [doc]);
  const gaps = useMemo(() => gapsBefore(doc), [doc]);
  const counts = useMemo(() => reviewCounts(doc), [doc]);
  const locked = !!readOnly;

  const change = useCallback(
    (index: number, patch: Parameters<typeof updateItem>[2]) => {
      const next = updateItem(docRef.current, index, patch);
      docRef.current = next;
      setDoc(next);
      const text = serializeReview(next);
      if (text !== emitted.current) {
        emitted.current = text;
        onChange(text);
      }
    },
    [onChange],
  );

  const [editing, setEditing] = useState<number | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const [editText, setEditText] = useState("");
  const [editNote, setEditNote] = useState("");

  function startEdit(index: number) {
    if (locked || disabled) return;
    if (editing !== null) saveEdit();
    const it = itemsOf(docRef.current)[index];
    setEditing(index);
    setEditText(it.text);
    setEditNote(it.note ?? "");
  }

  function saveEdit() {
    if (editing === null) return;
    const it = itemsOf(docRef.current)[editing];
    const patch: Parameters<typeof updateItem>[2] = {};
    if (editText.trim() && editText !== it.text) patch.text = editText;
    if ((editNote.trim() || null) !== it.note) patch.note = editNote;
    setEditing(null);
    if (Object.keys(patch).length) change(editing, patch);
  }

  function editKeys(e: KeyboardEvent<HTMLTextAreaElement>, multiline: boolean) {
    if (e.key === "Escape") {
      // Leaves the line, not the window.
      e.stopPropagation();
      e.preventDefault();
      setEditing(null);
      return;
    }
    if (e.key === "Enter" && (multiline ? e.metaKey || e.ctrlKey : !e.shiftKey)) {
      e.preventDefault();
      saveEdit();
    }
  }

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

  return (
    <div className="flex min-h-full flex-col" data-testid="review-view">
      <div
        className="sticky top-0 z-[1] -mx-1 mb-2 flex flex-wrap items-center gap-2 rounded-md bg-[var(--k-s1)] px-2.5 py-1.5"
        data-testid="review-bar"
      >
        <span className="mr-auto text-[12.5px] text-[var(--k-t2)]" data-testid="review-counts">
          {plural(counts.cut, "cut", "cut")} · {plural(counts.reworded, "reworded", "reworded")} ·{" "}
          {plural(counts.notes, "note", "notes")}
        </span>
        <KitButton size="sm" onClick={copy} title="Copy the text with your changes applied" data-testid="review-copy">
          Copy
        </KitButton>
        <KitButton size="sm" onClick={download} title="Download the text with your changes applied" data-testid="review-download">
          Download
        </KitButton>
      </div>
      {locked ? null : (
        <p className="mb-2 px-1 text-[12.5px] text-[var(--k-t3)]">
          Tap ✕ to cut a line, tap a line to reword it or add a note, or tap the mic to say a note.
        </p>
      )}

      <ol className="flex flex-col" data-testid="review-items">
        {items.map((it, i) => {
          const isLine = it.kind === "line";
          const shown = it.removed ? it.original : it.text;
          const reworded = !it.removed && it.text !== it.original;
          const gapBefore = i > 0 && gaps[i];
          return (
            <li
              key={i}
              data-testid="review-item"
              data-removed={it.removed ? "true" : undefined}
              className={cn(
                "group flex items-start gap-1 rounded-lg",
                gapBefore && "mt-3",
                editing === i && "bg-white/[0.04]",
              )}
            >
              {locked ? null : (
                <button
                  type="button"
                  onClick={() => change(i, { removed: !it.removed })}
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
                {editing === i ? (
                  <div className="flex flex-col gap-1.5">
                    <KitTextarea
                      autoFocus
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      onKeyDown={(e) => editKeys(e, !isLine)}
                      mono
                      rows={isLine ? Math.max(1, Math.ceil(editText.length / 70)) : Math.min(16, editText.split("\n").length + 1)}
                      aria-label="Wording"
                      data-testid="review-edit-text"
                    />
                    <KitTextarea
                      value={editNote}
                      onChange={(e) => setEditNote(e.target.value)}
                      onKeyDown={(e) => editKeys(e, false)}
                      rows={1}
                      placeholder="Note (optional)"
                      aria-label="Note"
                      data-testid="review-edit-note"
                    />
                    <div className="flex flex-wrap gap-2">
                      <KitButton size="sm" variant="primary" onClick={saveEdit} data-testid="review-edit-done">
                        Done
                      </KitButton>
                      <KitButton size="sm" variant="plain" onClick={() => setEditing(null)}>
                        Cancel
                      </KitButton>
                      {editText !== it.original ? (
                        <KitButton size="sm" variant="plain" className="ml-auto" onClick={() => setEditText(it.original)} data-testid="review-edit-original">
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
                      onClick={() => startEdit(i)}
                      onKeyDown={(e) => {
                        if (!locked && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          startEdit(i);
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
                    {it.note ? (
                      <div
                        className={cn(
                          "mt-1 flex items-start gap-2 rounded-md bg-[rgba(217,160,63,0.12)] px-2 py-1 text-[13px] text-[#f1dcb2]",
                          it.removed && "opacity-60",
                        )}
                        data-testid="review-note"
                      >
                        <span className="flex-1">{it.note}</span>
                        {locked ? null : (
                          <button
                            type="button"
                            onClick={() => change(i, { note: null })}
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

              {locked ? null : (
                <NoteMic
                  label={`${i}`}
                  disabled={disabled}
                  onWords={(words) => {
                    const now = itemsOf(docRef.current)[i];
                    if (!now) return;
                    if (editingRef.current === i) setEditNote((n) => appendTranscript(n, words));
                    else change(i, { note: appendTranscript(now.note ?? "", words) });
                  }}
                />
              )}
            </li>
          );
        })}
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
