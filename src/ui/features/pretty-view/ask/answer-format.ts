// The answer the tray sends: an ordinary user message holding a fenced
// ```answer block (YAML) that names the ask, restates each question in full and
// gives the answer — labels for people, `value` for the agent when it differs —
// followed by the note typed in the compose box, if any. Also the one-line
// [tray] notices that tell the agent the user replied in words, or that an
// earlier question was replaced before it was answered. The app draws an
// answer message as an answer bubble and hides the notices.
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Ask, AskOption, AskQuestion } from "./ask-format.js";
import { parseInjectedUserTurn } from "../../../api/pretty-view-upload-protocol.js";

export type QuestionAnswer =
  | { kind: "other"; text: string }
  | { kind: "options"; picked: AskOption[] } // pick-one / pick-several / dropdown
  | { kind: "order"; ordered: AskOption[] }
  | { kind: "decide"; decided: Array<{ item: AskOption; choice: string }> }
  | { kind: "text"; text: string }
  | { kind: "number"; value: number }
  | { kind: "date"; value: string } // YYYY-MM-DD
  | { kind: "split"; parts: Array<{ item: AskOption; amount: number }> }
  // A secret as typed: lives only in the open tab, never saved or sent.
  | { kind: "secret"; text: string }
  // A secret already written onto the agent's machine: only where it is.
  | { kind: "secret-delivered"; path: string };

/** What the answer says for a secret — the user's bubble shows it too. */
export const SECRET_ANSWER = "Secret provided — kept out of the chat";
/** Told to the agent with every secret it gets. */
export const SECRET_HANDLING =
  "The secret is in this file, not in this conversation. Use it without printing or reading it out: anything you print lands in the conversation. " +
  "When you're done, move it to where it belongs or delete the file. If you'll need it again, you can keep using the file.";

export const TRAY_NOTICE_PREFIX = "[tray] ";

function titleOf(ask: Ask): string {
  // One line: a notice must stay a single [tray] line so it strips cleanly.
  return ask.questions.map((q) => q.question.replace(/\s+/g, " ").trim()).join(" / ");
}

export function wordsNotice(ask: Ask): string {
  const s = ask.questions.length > 1 ? "s" : "";
  return `${TRAY_NOTICE_PREFIX}I replied in words instead of using the tray for your question${s} "${titleOf(ask)}" (ask ${ask.id}).`;
}

export function replacedNotice(ask: Ask): string {
  return `${TRAY_NOTICE_PREFIX}Your earlier question "${titleOf(ask)}" (ask ${ask.id}) was replaced by a newer one before I answered it.`;
}

/** Leading [tray] notice lines removed — what the user's bubble shows. */
export function stripTrayNotices(content: string): string {
  if (!content.startsWith(TRAY_NOTICE_PREFIX)) return content;
  const lines = content.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].startsWith(TRAY_NOTICE_PREFIX)) i++;
  while (i < lines.length && lines[i].trim() === "") i++;
  return lines.slice(i).join("\n");
}

// "/name" then a space or the end — not a path like "/etc/hosts".
const SKILL_COMMAND_RE = /^\/[A-Za-z0-9][\w.:-]*(?:\s|$)/;

/** A skill command: a command to the agent, not a reply — it goes alone. */
export function isSkillCommand(text: string): boolean {
  return SKILL_COMMAND_RE.test(text.trimStart());
}

/** A typed message sent while a question was open: the notices go on top. */
export function withWordsNotice(text: string, open: Ask, replaced: readonly Ask[]): string {
  // Slash commands must stay first on the line or the harness won't run them.
  if (isSkillCommand(text)) return text;
  const notices = [...replaced.map(replacedNotice), wordsNotice(open)];
  return `${notices.join("\n")}\n\n${text}`;
}

/**
 * What a send carries while a question is open. A skill command goes alone,
 * and a message already carrying an answer or notices goes as is. With
 * anything picked in the tray, the send is the answer — picked questions
 * answered, the rest marked unanswered — with the words as its note.
 * Otherwise it is a reply in words, with the notices on top.
 */
export function trayWrapReply(
  text: string,
  open: Ask,
  replaced: readonly Ask[],
  answers: ReadonlyArray<QuestionAnswer | null> = [],
): string {
  if (isSkillCommand(text)) return text;
  if (text.startsWith(TRAY_NOTICE_PREFIX) || parseAnswerMessage(text) !== null) return text;
  if (answers.some((a) => a !== null)) return buildAnswerMessage(open, answers, text, replaced);
  return withWordsNotice(text, open, replaced).trim();
}

const MONEY_SYMBOL: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", CAD: "$", AUD: "$" };

export function formatMoney(value: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(value);
  } catch {
    return `${MONEY_SYMBOL[currency] ?? ""}${value.toFixed(2)}`;
  }
}

export function formatNumber(value: number, unit?: string): string {
  return unit ? `${value} ${unit}` : String(value);
}

export function formatDate(value: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return value;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

/** The YAML entry for one answered question: answer (people) + value (agent, when different). */
function answerEntry(q: AskQuestion, a: QuestionAnswer): Record<string, unknown> {
  const e: Record<string, unknown> = { question: q.question };
  const sameAll = (opts: AskOption[]) => opts.every((o) => o.value === o.label);
  switch (a.kind) {
    case "other":
      e.answer = a.text;
      e.other = true;
      break;
    case "options": {
      const single = q.kind !== "pick-several";
      e.answer = single ? a.picked[0]?.label ?? "" : a.picked.map((o) => o.label);
      if (!sameAll(a.picked)) e.value = single ? a.picked[0]?.value ?? "" : a.picked.map((o) => o.value);
      break;
    }
    case "order":
      e.answer = a.ordered.map((o) => o.label);
      if (!sameAll(a.ordered)) e.value = a.ordered.map((o) => o.value);
      e.ranked = true;
      break;
    case "decide": {
      const human: Record<string, string> = {};
      const machine: Record<string, string> = {};
      for (const d of a.decided) {
        human[d.item.label] = d.choice;
        machine[d.item.value] = d.choice;
      }
      e.answer = human;
      if (!sameAll(a.decided.map((d) => d.item))) e.value = machine;
      // Sent with only some items labelled: name the rest for the agent.
      const left = q.options.filter((o) => !a.decided.some((d) => d.item.value === o.value));
      if (left.length > 0) e.undecided = left.map((o) => o.label);
      break;
    }
    case "text":
      e.answer = a.text;
      break;
    case "number":
      if (q.kind === "money") {
        e.answer = formatMoney(a.value, q.currency ?? "USD");
        e.value = a.value;
      } else if (q.unit) {
        e.answer = formatNumber(a.value, q.unit);
        e.value = a.value;
      } else {
        e.answer = a.value;
      }
      break;
    case "date":
      e.answer = formatDate(a.value);
      e.value = a.value;
      break;
    case "split": {
      const human: Record<string, number> = {};
      const machine: Record<string, number> = {};
      for (const p of a.parts) {
        human[p.item.label] = p.amount;
        machine[p.item.value] = p.amount;
      }
      e.answer = human;
      if (!sameAll(a.parts.map((p) => p.item))) e.value = machine;
      break;
    }
    case "secret":
      // The typed value never goes into a message: it must be written onto
      // the machine first (secret-delivered) or not sent at all.
      throw new Error("a secret must be delivered before it is answered");
    case "secret-delivered":
      e.answer = SECRET_ANSWER;
      e.file = a.path;
      e.handling = SECRET_HANDLING;
      break;
  }
  return e;
}

/** A question left unanswered: restated and marked so for the agent. */
function unansweredEntry(q: AskQuestion): Record<string, unknown> {
  return { question: q.question, unanswered: true };
}

export function buildAnswerMessage(
  ask: Ask,
  answers: ReadonlyArray<QuestionAnswer | null>,
  note: string,
  replaced: readonly Ask[] = [],
): string {
  const doc: Record<string, unknown> = { ask: ask.id };
  const entryOf = (q: AskQuestion, a: QuestionAnswer | null | undefined) => (a ? answerEntry(q, a) : unansweredEntry(q));
  if (ask.questions.length === 1) {
    Object.assign(doc, entryOf(ask.questions[0], answers[0]));
  } else {
    doc.answers = ask.questions.map((q, i) => entryOf(q, answers[i]));
  }
  const yaml = stringifyYaml(doc, { lineWidth: 0 }).trimEnd();
  const notices = replaced.map(replacedNotice);
  const head = notices.length > 0 ? `${notices.join("\n")}\n\n` : "";
  const tail = note.trim() ? `\n\n${note.trim()}` : "";
  return `${head}\`\`\`answer\n${yaml}\n\`\`\`${tail}`;
}

/** One answered question as the answer bubble shows it. */
export interface AnswerView {
  question: string;
  chips: string[];
  other: boolean;
  ordered: boolean;
  /** Skipped when the rest were sent. */
  unanswered: boolean;
}

export interface ParsedAnswerMessage {
  askId: string;
  answers: AnswerView[];
  note: string;
}

const ANSWER_RE = /^```answer[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?:\r?\n([\s\S]*))?$/;

function chipsOf(answer: unknown): { chips: string[] } {
  if (Array.isArray(answer)) return { chips: answer.map((x) => String(x)) };
  if (answer && typeof answer === "object") {
    return { chips: Object.entries(answer as Record<string, unknown>).map(([k, v]) => `${k} → ${String(v)}`) };
  }
  if (answer === undefined || answer === null) return { chips: [] };
  return { chips: [String(answer)] };
}

function viewOf(entry: Record<string, unknown>): AnswerView {
  const unanswered = entry.unanswered === true;
  const { chips } = unanswered ? { chips: [] } : chipsOf(entry.answer);
  if (!unanswered && Array.isArray(entry.undecided)) chips.push(...entry.undecided.map((x) => `${String(x)} → not decided`));
  return {
    question: typeof entry.question === "string" ? entry.question : "",
    chips,
    other: entry.other === true,
    ordered: entry.ranked === true,
    unanswered,
  };
}

/** A user message that is a tray answer, read back for the answer bubble; null otherwise. */
export function parseAnswerMessage(content: string): ParsedAnswerMessage | null {
  const body = stripTrayNotices(content);
  if (!body.startsWith("```answer")) return null;
  const m = ANSWER_RE.exec(body.trimEnd());
  if (!m) return null;
  let doc: unknown;
  try {
    doc = parseYaml(m[1]);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  const askId = typeof d.ask === "string" ? d.ask : String(d.ask ?? "");
  const entries = Array.isArray(d.answers) ? d.answers : [d];
  const answers = entries
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e))
    .map((e) => viewOf(e));
  if (answers.length === 0) return null;
  return { askId, answers, note: (m[2] ?? "").trim() };
}

/** What became of a question, as its line in the agent's bubble says it. */
export type AskOutcome =
  | { kind: "waiting" }
  | { kind: "replaced" }
  | { kind: "words" }
  | { kind: "picked"; answers: string[]; withNote: boolean };

/** The outcome told by the user message that answered the open question. */
export function outcomeOfReply(content: string): AskOutcome {
  // A send with files carries the answer as the caption above the file list.
  const injected = parseInjectedUserTurn(content);
  const parsed = parseAnswerMessage(injected ? injected.caption : content);
  if (!parsed) return { kind: "words" };
  return {
    kind: "picked",
    answers: parsed.answers.map((a) => (a.unanswered ? "not answered" : a.chips.join(", "))),
    withNote: parsed.note.length > 0,
  };
}
