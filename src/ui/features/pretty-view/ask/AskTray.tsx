// The tray above the compose box: the agent's open question, answered by tap,
// tick, order or fill-in (shape-interactive-responses). The app owns how each
// kind looks and behaves; the agent supplies only the content. The tray is
// only where you pick: the compose box holds the picks and its Send carries
// them, with any typed words as the note (shape-ask-tray-refinements). Look:
// ask.css.
import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronUp, Eye, EyeOff, FileText, KeyRound, MessageCircleQuestion } from "lucide-react";
import { cn } from "@/lib/utils";
import { fileNameOfPath } from "../file-url";
import { faceUrl, initialDraft, isAnswered, isPartlyDecided, isUntouchedDefault, numberProblem, secretMask, splitLeft, type Draft } from "./tray-helpers";
import { formatSlotTime, type AskOption, type AskQuestion } from "./ask-format";
import { formatMoney } from "./answer-format";
import type { OpenAsk } from "./open-ask";
import type { VoiceLogContext } from "../useVoiceRecording";
import { AskFieldMic } from "./AskFieldMic";
import "./ask.css";

export interface AskTrayProps {
  open: OpenAsk;
  /** The picks so far, one per question (null = not answered). Held by the compose box. */
  drafts: readonly Draft[];
  /** A pick changed. */
  onDrafts: (drafts: Draft[]) => void;
  /** Changes when saved picks arrive, so fields re-read them. */
  restoredGen?: number;
  /** Enter in one of the tray's own fields: send, as the compose box's Send would. */
  onSubmit: () => void;
  /** Target host, for picture and file option faces given as paths. */
  hostName?: string;
  /** Open a file option in the file window. */
  onOpenFile?: (url: string, filename: string) => void;
  /** Host and session for the Something-else mic's log lines. */
  voiceLogContext?: VoiceLogContext;
  disabled?: boolean;
}

const HINT_NOTHING = "Pick here, then Send below — anything you type goes along";

/** The tray's bottom line: what Send will do with what's picked. */
export function trayHint(questions: readonly AskQuestion[], drafts: readonly Draft[]): string {
  const done = questions.filter((q, i) => isAnswered(q, drafts[i] ?? null)).length;
  const partly = questions.filter((q, i) => isPartlyDecided(q, drafts[i] ?? null)).length;
  if (done === 0 && partly === 0) return HINT_NOTHING;
  if (questions.length === 1) {
    const d = drafts[0];
    if (partly > 0 && d?.kind === "decide") {
      return `${d.decided.length} of ${questions[0].options.length} decided · Send now and the rest go as not decided`;
    }
    const k = questions[0].kind;
    return k === "pick-one" || k === "pick-several" || k === "dropdown"
      ? "Picked · tap another to change, then Send below — anything you type goes along"
      : "Answered · Send below — anything you type goes along";
  }
  if (done < questions.length) {
    const rest = done + partly === questions.length ? "not decided" : partly > 0 ? "unanswered or not decided" : "unanswered";
    return `${done} of ${questions.length} answered${partly > 0 ? `, ${partly} partly` : ""} · Send now and the rest go as ${rest}`;
  }
  return "All answered · they go with your next Send, plus anything you type";
}

export function AskTray({ open, drafts, onDrafts, restoredGen = 0, onSubmit, hostName, onOpenFile, voiceLogContext, disabled }: AskTrayProps) {
  const { ask } = open;
  const multi = ask.questions.length > 1;
  const askKey = `${open.eventId}:${ask.id}`;
  // The tab is remembered per question; a new question starts on the first.
  const [tabFor, setTabFor] = useState<{ key: string; tab: number }>({ key: askKey, tab: 0 });
  const tab = tabFor.key === askKey ? tabFor.tab : 0;
  const setTab = (t: number) => setTabFor({ key: askKey, tab: t });
  // A collapse is remembered until the next question; a new one arrives open.
  const [collapsedFor, setCollapsedFor] = useState<string | null>(null);
  const collapsed = collapsedFor === open.eventId;

  const q = ask.questions[Math.min(tab, ask.questions.length - 1)];
  const draft = drafts[q.index] ?? null;
  // What goes with the next Send: a decide labelled only in part counts too.
  const answeredCount = ask.questions.filter((qq) => {
    const d = drafts[qq.index] ?? null;
    return isAnswered(qq, d) || isPartlyDecided(qq, d);
  }).length;

  function setDraft(i: number, d: Draft) {
    onDrafts(ask.questions.map((_, j) => (j === i ? d : drafts[j] ?? null)));
  }

  // A tap selects; tapping the chosen option again takes it back.
  function pickOne(option: AskOption) {
    const on = draft?.kind === "options" && draft.picked.some((p) => p.value === option.value);
    const d: Draft = on ? null : { kind: "options", picked: [option] };
    const next = ask.questions.map((_, j) => (j === q.index ? d : drafts[j] ?? null));
    onDrafts(next);
    if (!d) return;
    // Move on to the next question still to answer — one holding only the
    // agent's default counts, so a pre-filled answer is seen, not skipped.
    const after = ask.questions.findIndex((qq, j) => j > q.index && (!isAnswered(qq, next[j]) || isUntouchedDefault(qq, next[j])));
    if (after >= 0) setTab(after);
  }

  if (collapsed) {
    return (
      <div className="pv-ask pv-ask-collapsed" data-testid="ask-tray" data-collapsed="true">
        <button type="button" className="pv-ask-strip" onClick={() => setCollapsedFor(null)} aria-label="Show the question">
          <MessageCircleQuestion aria-hidden="true" />
          <span className="pv-ask-strip-label">Question waiting{answeredCount > 0 ? ` · ${answeredCount} picked — ${answeredCount === 1 ? "goes" : "go"} with your next Send` : ":"}</span>
          {answeredCount === 0 && (
            <span className="pv-ask-strip-q">{ask.questions[0].question}{multi ? ` (+${ask.questions.length - 1})` : ""}</span>
          )}
          <ChevronUp aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div className="pv-ask" data-testid="ask-tray" role="group" aria-label="Question from the agent">
      <div className="pv-ask-head">
        {multi ? (
          <div className="pv-ask-tabs" role="tablist">
            {ask.questions.map((qq) => {
              const done = isAnswered(qq, drafts[qq.index] ?? null);
              return (
                <button
                  key={qq.index}
                  type="button"
                  role="tab"
                  aria-selected={qq.index === q.index}
                  data-done={done ? "true" : undefined}
                  className="pv-ask-tab"
                  onClick={() => setTab(qq.index)}
                >
                  {done ? <Check aria-label="answered" /> : <span className="pv-ask-tab-n">{qq.index + 1}</span>}
                  <span>{qq.header}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <span className="pv-ask-kicker"><MessageCircleQuestion aria-hidden="true" /> Question</span>
        )}
        <button type="button" className="pv-ask-collapse" onClick={() => setCollapsedFor(open.eventId)} aria-label="Hide the question for now">
          <ChevronDown aria-hidden="true" />
        </button>
      </div>
      <div className="pv-ask-q">{q.question}</div>
      <div className="pv-ask-body">
        <QuestionBody
          key={`${askKey}:${q.index}:${restoredGen}`}
          q={q}
          draft={draft}
          multi={multi}
          hostName={hostName}
          onOpenFile={onOpenFile}
          onPickOne={pickOne}
          onDraft={(d) => setDraft(q.index, d)}
          onEnter={onSubmit}
          voiceLogContext={voiceLogContext}
          disabled={disabled}
        />
      </div>
      <div className="pv-ask-foot">
        <span className="pv-ask-hint" data-testid="ask-hint">{trayHint(ask.questions, drafts)}</span>
      </div>
    </div>
  );
}

interface BodyProps {
  q: AskQuestion;
  draft: Draft;
  multi: boolean;
  hostName?: string;
  onOpenFile?: (url: string, filename: string) => void;
  onPickOne: (o: AskOption) => void;
  onDraft: (d: Draft) => void;
  onEnter: () => void;
  voiceLogContext?: VoiceLogContext;
  disabled?: boolean;
}

function QuestionBody(props: BodyProps) {
  const { q, draft, multi, onDraft } = props;
  const [otherOpen, setOtherOpen] = useState(draft?.kind === "other");
  const body = otherOpen ? null : <KindBody {...props} />;
  const otherText = draft?.kind === "other" ? draft.text : "";
  return (
    <>
      {body}
      {/* A secret has no Something else: typed there it would go into the chat. */}
      {multi && q.kind !== "secret" && (
        <div className="pv-ask-other">
          {otherOpen ? (
            <AskFieldMic
              text={otherText}
              onText={(text) => onDraft({ kind: "other", text })}
              logContext={props.voiceLogContext}
              disabled={props.disabled}
            >
              <input
                className="pv-ask-input"
                autoFocus
                placeholder="Your answer to this one"
                aria-label="Something else"
                value={otherText}
                onChange={(e) => onDraft({ kind: "other", text: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    props.onEnter();
                  }
                }}
              />
            </AskFieldMic>
          ) : null}
          <button
            type="button"
            className="pv-ask-link"
            onClick={() => {
              if (otherOpen) {
                setOtherOpen(false);
                onDraft(initialDraft(q));
              } else {
                setOtherOpen(true);
                onDraft({ kind: "other", text: "" });
              }
            }}
          >
            {otherOpen ? "Back to the choices" : "Something else…"}
          </button>
        </div>
      )}
    </>
  );
}

function KindBody({ q, draft, hostName, onOpenFile, onPickOne, onDraft, onEnter, disabled, voiceLogContext }: BodyProps) {
  switch (q.kind) {
    case "pick-one":
    case "pick-several": {
      const several = q.kind === "pick-several";
      const picked = draft?.kind === "options" ? draft.picked : [];
      const isOn = (o: AskOption) => picked.some((p) => p.value === o.value);
      const press = (o: AskOption) => {
        if (!several) return onPickOne(o);
        const next = isOn(o) ? picked.filter((p) => p.value !== o.value) : [...picked, o];
        // Keep the agent's order, not the tap order.
        onDraft(next.length ? { kind: "options", picked: q.options.filter((x) => next.some((n) => n.value === x.value)) } : null);
      };
      return (
        <OptionSet
          q={q}
          isOn={isOn}
          onPress={press}
          several={several}
          hostName={hostName}
          onOpenFile={onOpenFile}
          disabled={disabled}
        />
      );
    }
    case "dropdown": {
      const value = draft?.kind === "options" ? draft.picked[0]?.value ?? "" : "";
      return (
        <select
          className="pv-ask-input"
          aria-label={q.question}
          value={value}
          onChange={(e) => {
            const o = q.options.find((x) => x.value === e.target.value);
            onDraft(o ? { kind: "options", picked: [o] } : null);
          }}
        >
          <option value="" disabled>Choose…</option>
          {q.options.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      );
    }
    case "order": {
      // Untouched, the agent's order shows but isn't an answer until something moves.
      const ordered = draft?.kind === "order" ? draft.ordered : q.options;
      const unset = draft?.kind !== "order";
      const move = (i: number, d: -1 | 1) => {
        const j = i + d;
        if (j < 0 || j >= ordered.length) return;
        const next = ordered.slice();
        [next[i], next[j]] = [next[j], next[i]];
        onDraft({ kind: "order", ordered: next });
      };
      return (
        <>
        {unset && <div className="pv-ask-unset" data-testid="ask-unset">Not set — move one to answer</div>}
        <ol className="pv-ask-order">
          {ordered.map((o, i) => (
            <li key={o.value} className="pv-ask-order-row">
              <span className="pv-ask-order-n">{i + 1}</span>
              <span className="pv-ask-order-label">
                {o.label}
                {o.description && <span className="pv-ask-desc">{o.description}</span>}
              </span>
              <button type="button" className="pv-ask-icon" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move ${o.label} up`}>
                <ArrowUp aria-hidden="true" />
              </button>
              <button type="button" className="pv-ask-icon" disabled={i === ordered.length - 1} onClick={() => move(i, 1)} aria-label={`Move ${o.label} down`}>
                <ArrowDown aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol>
        </>
      );
    }
    case "decide": {
      const decided = draft?.kind === "decide" ? draft.decided : [];
      const choiceOf = (o: AskOption) => decided.find((d) => d.item.value === o.value)?.choice;
      const set = (o: AskOption, choice: string) => {
        const rest = decided.filter((d) => d.item.value !== o.value);
        // Tapping the chosen label again takes it back.
        const next = choiceOf(o) === choice ? rest : [...rest, { item: o, choice }];
        // Keep the agent's item order — by value, since restored picks are copies.
        const at = (o: AskOption) => q.options.findIndex((x) => x.value === o.value);
        next.sort((a, b) => at(a.item) - at(b.item));
        onDraft(next.length ? { kind: "decide", decided: next } : null);
      };
      return (
        <div className="pv-ask-decide">
          {q.options.map((o) => (
            <div key={o.value} className="pv-ask-decide-row">
              <span className="pv-ask-decide-label">
                {o.label}
                {o.description && <span className="pv-ask-desc">{o.description}</span>}
              </span>
              <span className="pv-ask-seg" role="radiogroup" aria-label={o.label}>
                {q.choices.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="radio"
                    aria-checked={choiceOf(o) === c}
                    data-on={choiceOf(o) === c ? "true" : undefined}
                    onClick={() => set(o, c)}
                  >
                    {c}
                  </button>
                ))}
              </span>
            </div>
          ))}
        </div>
      );
    }
    case "text":
    case "long-text": {
      const text = draft?.kind === "text" ? draft.text : "";
      const common = {
        className: "pv-ask-input",
        "aria-label": q.question,
        placeholder: q.placeholder ?? "",
        value: text,
      };
      const field = q.kind === "text" ? (
        <input
          {...common}
          onChange={(e) => onDraft({ kind: "text", text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onEnter();
            }
          }}
        />
      ) : (
        <textarea
          {...common}
          rows={5}
          className="pv-ask-input pv-ask-textarea"
          onChange={(e) => onDraft({ kind: "text", text: e.target.value })}
        />
      );
      return (
        <AskFieldMic
          text={text}
          onText={(t) => onDraft({ kind: "text", text: t })}
          logContext={voiceLogContext}
          disabled={disabled}
          multiline={q.kind === "long-text"}
        >
          {field}
        </AskFieldMic>
      );
    }
    case "number":
    case "money":
      return <NumberField q={q} draft={draft} onDraft={onDraft} onEnter={onEnter} />;
    case "slider": {
      const min = q.min ?? 0;
      const max = q.max ?? 100;
      // Untouched: not an answer yet. The agent's starting value only places the handle.
      const unset = draft?.kind !== "number";
      const start = Number(q.default);
      const value = draft?.kind === "number" ? draft.value : q.default !== undefined && Number.isFinite(start) ? start : min;
      return (
        <div className="pv-ask-slider" data-unset={unset ? "true" : undefined}>
          <input
            type="range"
            min={min}
            max={max}
            step={q.step ?? 1}
            value={value}
            aria-label={q.question}
            onChange={(e) => onDraft({ kind: "number", value: Number(e.target.value) })}
            // Where an untouched slider's handle already sits, a click or key
            // fires no change: it still answers with that value.
            onPointerUp={(e) => { if (unset) onDraft({ kind: "number", value: Number(e.currentTarget.value) }); }}
            onKeyUp={(e) => { if (unset && e.key !== "Tab") onDraft({ kind: "number", value: Number(e.currentTarget.value) }); }}
          />
          <span className="pv-ask-slider-v">{unset ? "Not set — drag to answer" : q.unit ? `${value} ${q.unit}` : value}</span>
        </div>
      );
    }
    case "date": {
      const value = draft?.kind === "date" ? draft.value : "";
      return (
        <input
          type="date"
          className="pv-ask-input"
          aria-label={q.question}
          value={value}
          onChange={(e) => onDraft(e.target.value ? { kind: "date", value: e.target.value } : null)}
        />
      );
    }
    case "split":
      return <SplitField q={q} draft={draft} onDraft={onDraft} />;
    case "secret":
      return <SecretField q={q} draft={draft} onDraft={onDraft} onEnter={onEnter} disabled={disabled} />;
  }
}

/**
 * shape-tray-secrets: masked, multi-line, no dictation. Shift+Enter (or a
 * paste) keeps line breaks; Enter sends. Hidden, a short one-line secret
 * shows as dots and anything longer as how much is there. Once written onto
 * the machine, the field gives way to a note saying so, with Replace to type
 * a new one.
 */
function SecretField({ q, draft, onDraft, onEnter, disabled }: { q: AskQuestion; draft: Draft; onDraft: (d: Draft) => void; onEnter: () => void; disabled?: boolean }) {
  const [shown, setShown] = useState(false);
  const text = draft?.kind === "secret" ? draft.text : "";
  const delivered = draft?.kind === "secret-delivered";
  const mask = !shown && text !== "" ? secretMask(text) : null;
  const hint = <span className="pv-ask-secret-hint">Kept out of the chat — the agent gets a file, not the text.</span>;
  if (delivered) {
    return (
      <div className="pv-ask-secret">
        <div className="pv-ask-secret-done" data-testid="ask-secret-delivered">
          <KeyRound aria-hidden="true" />
          <span>On the agent&apos;s machine — goes with your next Send</span>
          <button type="button" className="pv-ask-link" onClick={() => onDraft(null)} disabled={disabled}>Replace</button>
        </div>
        {hint}
      </div>
    );
  }
  return (
    <div className="pv-ask-secret">
      <div className="pv-ask-secret-box" data-hidden={shown ? undefined : "true"} data-mask={mask?.kind}>
        <textarea
          className="pv-ask-input pv-ask-secret-input"
          aria-label={q.question}
          placeholder={q.placeholder ?? "Paste or type the secret"}
          value={text}
          rows={shown && text.includes("\n") ? 5 : 1}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore="true"
          data-lpignore="true"
          data-testid="ask-secret-input"
          disabled={disabled}
          onChange={(e) => onDraft(e.target.value === "" ? null : { kind: "secret", text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onEnter();
            }
          }}
        />
        {mask && (
          <span className="pv-ask-secret-mask" data-mask={mask.kind} aria-hidden="true" data-testid="ask-secret-summary">{mask.text}</span>
        )}
        <button
          type="button"
          className="pv-ask-secret-eye"
          aria-label={shown ? "Hide the secret" : "Show the secret"}
          aria-pressed={shown}
          onClick={() => setShown((v) => !v)}
        >
          {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </button>
      </div>
      {hint}
    </div>
  );
}

function NumberField({ q, draft, onDraft, onEnter }: { q: AskQuestion; draft: Draft; onDraft: (d: Draft) => void; onEnter: () => void }) {
  // The agent's default is already the draft (initialDraft), so it counts as
  // the answer even on a tab never opened.
  const [raw, setRaw] = useState(draft?.kind === "number" ? String(draft.value) : "");
  const money = q.kind === "money";
  const problem = numberProblem(q, raw);
  const prefix = money ? formatMoney(0, q.currency ?? "USD").replace(/[\d.,\s]/g, "") : "";
  return (
    <div className="pv-ask-number">
      {prefix && <span className="pv-ask-affix">{prefix}</span>}
      <input
        className="pv-ask-input"
        inputMode="decimal"
        aria-label={q.question}
        placeholder={q.placeholder ?? (money ? "0.00" : "")}
        value={raw}
        onChange={(e) => {
          const v = e.target.value;
          setRaw(v);
          const n = Number(v.replace(/[,\s$€£¥]/g, ""));
          onDraft(v.trim() !== "" && Number.isFinite(n) ? { kind: "number", value: money ? Math.round(n * 100) / 100 : n } : null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onEnter();
          }
        }}
      />
      {q.unit && <span className="pv-ask-affix">{q.unit}</span>}
      {(q.min !== undefined || q.max !== undefined) && (
        <span className="pv-ask-range">
          {q.min !== undefined && q.max !== undefined ? `${q.min}–${q.max}` : q.min !== undefined ? `at least ${q.min}` : `at most ${q.max}`}
        </span>
      )}
      {problem && <span className="pv-ask-problem" role="alert">{problem}</span>}
    </div>
  );
}

function SplitField({ q, draft, onDraft }: { q: AskQuestion; draft: Draft; onDraft: (d: Draft) => void }) {
  const total = q.total ?? 0;
  // The typed text per part, so "12." or a cleared field stays as typed.
  const [raws, setRaws] = useState<string[]>(() =>
    q.options.map((item) => {
      const p = draft?.kind === "split" ? draft.parts.find((x) => x.item.value === item.value) : undefined;
      return p && Number.isFinite(p.amount) && p.amount !== 0 ? String(p.amount) : "";
    }),
  );
  // Empty = 0; anything else must be a number of at least 0 (NaN blocks Send).
  const amountOf = (r: string): number => {
    const t = r.trim();
    if (t === "") return 0;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : Number.NaN;
  };
  const amounts = raws.map(amountOf);
  const allValid = amounts.every((a) => Number.isFinite(a));
  const left = splitLeft(total, amounts.map((a) => (Number.isFinite(a) ? a : 0)));
  const set = (i: number, r: string) => {
    const next = raws.map((x, j) => (j === i ? r : x));
    setRaws(next);
    onDraft({ kind: "split", parts: q.options.map((item, j) => ({ item, amount: amountOf(next[j]) })) });
  };
  return (
    <div className="pv-ask-split">
      {q.options.map((item, i) => (
        <label key={item.value} className="pv-ask-split-row">
          <span className="pv-ask-split-label">{item.label}</span>
          <input
            className="pv-ask-input"
            inputMode="decimal"
            aria-label={item.label}
            aria-invalid={Number.isFinite(amounts[i]) ? undefined : true}
            value={raws[i]}
            placeholder="0"
            onChange={(e) => set(i, e.target.value)}
          />
          {q.unit && <span className="pv-ask-affix">{q.unit}</span>}
        </label>
      ))}
      <div className="pv-ask-split-left" data-ok={allValid && left === 0 ? "true" : undefined}>
        {!allValid
          ? "Amounts must be numbers of 0 or more"
          : left === 0
            ? `Adds up to ${total}`
            : left > 0
              ? `${left} left to place of ${total}`
              : `${-left} over ${total}`}
      </div>
    </div>
  );
}

function OptionSet({
  q,
  isOn,
  onPress,
  several,
  hostName,
  onOpenFile,
  disabled,
}: {
  q: AskQuestion;
  isOn: (o: AskOption) => boolean;
  onPress: (o: AskOption) => void;
  several: boolean;
  hostName?: string;
  onOpenFile?: (url: string, filename: string) => void;
  disabled?: boolean;
}) {
  if (q.layout === "week") return <WeekGrid q={q} isOn={isOn} onPress={onPress} disabled={disabled} />;
  return (
    <div className={cn("pv-ask-opts", q.layout === "grid" && "pv-ask-grid")} role={several ? "group" : "radiogroup"}>
      {q.options.map((o, i) => (
        <OptionButton
          key={o.value}
          o={o}
          n={i + 1}
          on={isOn(o)}
          several={several}
          grid={q.layout === "grid"}
          hostName={hostName}
          onOpenFile={onOpenFile}
          onPress={() => onPress(o)}
          disabled={disabled}
        />
      ))}
    </div>
  );
}

function OptionButton({
  o,
  n,
  on,
  several,
  grid,
  hostName,
  onOpenFile,
  onPress,
  disabled,
}: {
  o: AskOption;
  n: number;
  on: boolean;
  several: boolean;
  grid: boolean;
  hostName?: string;
  onOpenFile?: (url: string, filename: string) => void;
  onPress: () => void;
  disabled?: boolean;
}) {
  const img = o.color ? null : faceUrl(o.image, hostName);
  const fileUrl = o.color || img ? null : faceUrl(o.file, hostName);
  const fileName = o.file ? fileNameOfPath(o.file) : "";
  return (
    <div className={cn("pv-ask-opt-wrap", grid && "pv-ask-opt-wrap-grid")}>
      <button
        type="button"
        role={several ? "checkbox" : "radio"}
        aria-checked={on}
        data-on={on ? "true" : undefined}
        className={cn("pv-ask-opt", grid && "pv-ask-opt-tile")}
        onClick={onPress}
        disabled={disabled}
      >
        {o.color ? (
          <span className="pv-ask-swatch" style={{ background: o.color }} aria-hidden="true" />
        ) : img ? (
          <img className="pv-ask-img" src={img} alt="" loading="lazy" />
        ) : fileUrl ? (
          <FileText className="pv-ask-fileicon" aria-hidden="true" />
        ) : !grid ? (
          <span className="pv-ask-n" aria-hidden="true">{several ? (on ? <Check /> : null) : n}</span>
        ) : null}
        <span className="pv-ask-opt-text">
          <span className="pv-ask-opt-label">
            {o.label}
            {o.recommended && <span className="pv-ask-rec">recommended</span>}
          </span>
          {o.description && <span className="pv-ask-desc">{o.description}</span>}
          {fileUrl && fileName && fileName !== o.label && <span className="pv-ask-desc">{fileName}</span>}
        </span>
        {(grid || o.color || img || fileUrl) && several && on && <Check className="pv-ask-tick" aria-hidden="true" />}
      </button>
      {fileUrl && onOpenFile && (
        <button type="button" className="pv-ask-link pv-ask-open" onClick={() => onOpenFile(fileUrl, fileName || o.label)}>
          Open
        </button>
      )}
    </div>
  );
}

function WeekGrid({
  q,
  isOn,
  onPress,
  disabled,
}: {
  q: AskQuestion;
  isOn: (o: AskOption) => boolean;
  onPress: (o: AskOption) => void;
  disabled?: boolean;
}) {
  const { days, times, cell } = useMemo(() => {
    const byKey = new Map<string, AskOption>();
    const daySet = new Set<string>();
    const timeSet = new Set<string>();
    for (const o of q.options) {
      const [d, t] = (o.time ?? "").split("T");
      daySet.add(d);
      timeSet.add(t);
      byKey.set(`${d}T${t}`, o);
    }
    return {
      days: [...daySet].sort(),
      times: [...timeSet].sort(),
      cell: (d: string, t: string) => byKey.get(`${d}T${t}`),
    };
  }, [q.options]);
  const dayLabel = (d: string) => {
    const [y, m, dd] = d.split("-").map(Number);
    const date = new Date(y, m - 1, dd);
    return {
      wd: date.toLocaleDateString("en-US", { weekday: "short" }),
      md: date.toLocaleDateString("en-US", { month: "short", day: "numeric" }),
    };
  };
  return (
    <div className="pv-ask-week" style={{ gridTemplateColumns: `auto repeat(${days.length}, minmax(52px, 1fr))` }}>
      <span />
      {days.map((d) => {
        const l = dayLabel(d);
        return (
          <span key={d} className="pv-ask-week-day">
            <b>{l.wd}</b>
            {l.md}
          </span>
        );
      })}
      {times.map((t) => (
        <WeekRow key={t} t={t} days={days} cell={cell} isOn={isOn} onPress={onPress} disabled={disabled} />
      ))}
    </div>
  );
}

function WeekRow({
  t,
  days,
  cell,
  isOn,
  onPress,
  disabled,
}: {
  t: string;
  days: string[];
  cell: (d: string, t: string) => AskOption | undefined;
  isOn: (o: AskOption) => boolean;
  onPress: (o: AskOption) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <span className="pv-ask-week-time">{formatSlotTime(`xT${t}`)}</span>
      {days.map((d) => {
        const o = cell(d, t);
        if (!o) return <span key={d} className="pv-ask-week-empty" />;
        return (
          <button
            key={d}
            type="button"
            className="pv-ask-week-slot"
            data-on={isOn(o) ? "true" : undefined}
            aria-pressed={isOn(o)}
            aria-label={o.label}
            title={o.description ?? o.label}
            onClick={() => onPress(o)}
            disabled={disabled}
          >
            {isOn(o) ? <Check aria-hidden="true" /> : formatSlotTime(`xT${t}`)}
          </button>
        );
      })}
    </>
  );
}
