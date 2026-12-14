// Pure helpers behind the tray: starting answers, when a question counts as
// answered, and where a picture or file option loads from.
import { buildSkynetFileUrl, isSkynetFileUrl } from "../file-url";
import type { AskQuestion } from "./ask-format";
import type { QuestionAnswer } from "./answer-format";

export type Draft = QuestionAnswer | null;

/**
 * The starting answer: the agent's default, or nothing. An ordering question
 * or a slider isn't answered until moved — a slider's default only places the
 * handle — since neither can be taken back: the tray never answers for you.
 */
export function initialDraft(q: AskQuestion): Draft {
  if (q.kind === "order" || q.kind === "slider") return null;
  const d = q.default;
  if (d === undefined || d === "") return null;
  if (q.kind === "text" || q.kind === "long-text") return { kind: "text", text: String(d) };
  if (q.kind === "date") return /^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? { kind: "date", value: String(d) } : null;
  if (q.kind === "number" || q.kind === "money") {
    const n = typeof d === "number" ? d : Number(String(d).replace(/[,\s$€£¥]/g, ""));
    return Number.isFinite(n) ? { kind: "number", value: n } : null;
  }
  return null;
}

/** Still just the agent's default, untouched — worth a look, so the tray doesn't skip past it. */
export function isUntouchedDefault(q: AskQuestion, d: Draft): boolean {
  const start = initialDraft(q);
  return start !== null && d !== null && JSON.stringify(start) === JSON.stringify(d);
}

/** A split adds up when its parts reach the total (to a millionth). */
export function splitLeft(total: number, amounts: number[]): number {
  return Math.round((total - amounts.reduce((s, a) => s + a, 0)) * 1e6) / 1e6;
}

export function isAnswered(q: AskQuestion, d: Draft): boolean {
  if (!d) return false;
  switch (d.kind) {
    case "other":
    case "text":
      return d.text.trim().length > 0;
    case "options":
      return d.picked.length > 0;
    case "order":
      return d.ordered.length === q.options.length;
    case "decide":
      return d.decided.length === q.options.length;
    case "number":
      return Number.isFinite(d.value) && (q.min === undefined || d.value >= q.min) && (q.max === undefined || d.value <= q.max);
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(d.value);
    case "split":
      return d.parts.every((p) => Number.isFinite(p.amount) && p.amount >= 0) && splitLeft(q.total ?? 0, d.parts.map((p) => p.amount)) === 0;
  }
}

/** A same-origin URL for a picture or file face: a Skynet file URL, or an absolute path on the agent's host. */
export function faceUrl(ref: string | undefined, hostName?: string): string | null {
  if (!ref) return null;
  if (/^https?:\/\//.test(ref)) return isSkynetFileUrl(ref) ? ref : null;
  if (ref.startsWith("/") && hostName) return buildSkynetFileUrl(hostName, ref);
  return null;
}


/** At least one question has an answer, so the next send carries the picks. */
export function anyAnswered(questions: readonly AskQuestion[], drafts: readonly Draft[]): boolean {
  return questions.some((q, i) => isAnswered(q, drafts[i] ?? null));
}

/** What the next send carries: each answered question's answer, null for the rest. */
export function answersToSend(questions: readonly AskQuestion[], drafts: readonly Draft[]): Array<QuestionAnswer | null> {
  return questions.map((q, i) => {
    const d = drafts[i] ?? null;
    return d && isAnswered(q, d) ? d : null;
  });
}

/** Why a typed number won't count yet, or null when it's fine (or empty). */
export function numberProblem(q: AskQuestion, raw: string): string | null {
  const t = raw.trim();
  if (t === "") return null;
  const n = Number(t.replace(/[,\s$€£¥]/g, ""));
  const tail = " — this one won't count until it is";
  if (!Number.isFinite(n)) return `That isn't a number${tail}`;
  const { min, max } = q;
  if (min !== undefined && max !== undefined && (n < min || n > max)) return `Must be between ${min} and ${max}${tail}`;
  if (min !== undefined && max === undefined && n < min) return `Must be at least ${min}${tail}`;
  if (max !== undefined && min === undefined && n > max) return `Must be at most ${max}${tail}`;
  return null;
}
