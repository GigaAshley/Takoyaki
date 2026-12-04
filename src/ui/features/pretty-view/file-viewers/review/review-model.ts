/**
 * Markdown review — the model behind the file window's Review view.
 *
 * A markdown file is read as a run of items with the blank lines between
 * them kept as they are. An item is one line (heading, list item, quote,
 * paragraph line) or one whole block (a fenced code block, a table, the
 * front matter). The person reviewing can strike an item, reword it, or
 * leave a note on it; those changes are written into the text as
 * CriticMarkup so any reader sees what changed:
 *
 *   cut            - {--the line--}
 *   reworded       - {~~old wording~>new wording~~}
 *   note           - the line {>>the note<<}
 *
 * The list marker, heading marks and indentation stay outside the marks so
 * the line is still the same kind of markdown. A block is wrapped on lines of
 * its own, so a code block or table is never broken open:
 *
 *   {--            {~~            ```
 *   ```            old block      code
 *   code           ~>             ```
 *   ```            new block      {>>note on the block<<}
 *   --}            ~~}
 *
 * Reading marked text back gives the same items, so a file reopens with its
 * marks in place. An item nobody touched is written back exactly as it was
 * read, so opening a file and saving nothing changes nothing.
 *
 * Only these three marks, in these places, are understood. Any other
 * CriticMarkup (an agent's own suggestions, a mark mid-line) is ordinary text.
 */

export type ReviewBlockKind = "code" | "table" | "frontmatter";

export interface ReviewItem {
  /** "line" = one line of text; otherwise a block of several lines. */
  kind: "line" | ReviewBlockKind;
  /** The wording as it was before review (a block's lines joined by "\n"). */
  original: string;
  /** The wording now. Equal to `original` unless it was reworded. */
  text: string;
  removed: boolean;
  /** The note on this item, or null. */
  note: string | null;
  /**
   * The source lines this item was read from. Written back as they are
   * while the item is unchanged from how it was read.
   */
  raw: string[];
}

/** Blank lines between items, kept exactly. */
interface Gap {
  kind: "gap";
  lines: string[];
}

export type ReviewSegment = ReviewItem | Gap;

export interface ReviewDoc {
  segments: ReviewSegment[];
  /** The line ending the file used. */
  eol: "\n" | "\r\n";
}

export function isItem(s: ReviewSegment): s is ReviewItem {
  return s.kind !== "gap";
}

export function itemsOf(doc: ReviewDoc): ReviewItem[] {
  return doc.segments.filter(isItem);
}

// ---------------------------------------------------------------------------
// Line shape
// ---------------------------------------------------------------------------

/**
 * Indentation plus the markdown marks that make a line what it is: quote
 * marks, then a heading, list or numbered marker (and a task box).
 */
const PREFIX_RE = /^[ \t]*(?:>[ \t]?)*(?:#{1,6}[ \t]+|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?|\d{1,9}[.)][ \t]+(?:\[[ xX]\][ \t]+)?)?/;

/** The leading markdown marks of a line (may be ""). */
export function linePrefix(line: string): string {
  const m = PREFIX_RE.exec(line);
  const p = m ? m[0] : "";
  // A line that is only marks ("- ") keeps them as its wording.
  return p.length === line.length ? "" : p;
}

export interface LineShape {
  kind: "heading" | "bullet" | "number" | "text";
  level: number;
  marker: string;
  quote: boolean;
  /** Leading spaces/tabs, in columns. */
  indent: number;
  body: string;
}

export function lineShape(line: string): LineShape {
  const prefix = linePrefix(line);
  const body = line.slice(prefix.length);
  const indentMatch = /^[ \t]*/.exec(prefix)![0];
  const indent = indentMatch.replace(/\t/g, "    ").length;
  const rest = prefix.slice(indentMatch.length);
  const quote = /^>/.test(rest);
  const marks = rest.replace(/^(?:>[ \t]?)*/, "");
  const heading = /^(#{1,6})[ \t]+$/.exec(marks);
  if (heading) return { kind: "heading", level: heading[1].length, marker: "", quote, indent, body };
  const bullet = /^[-*+][ \t]+(\[[ xX]\][ \t]+)?$/.exec(marks);
  if (bullet) return { kind: "bullet", level: 0, marker: bullet[1] ? (/x/i.test(bullet[1]) ? "☑" : "☐") : "•", quote, indent, body };
  const num = /^(\d{1,9}[.)])[ \t]+/.exec(marks);
  if (num) return { kind: "number", level: 0, marker: num[1], quote, indent, body };
  return { kind: "text", level: 0, marker: "", quote, indent, body };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

const NOTE_TAIL_RE = /[ \t]?\{>>((?:(?!<<\}).)*)<<\}[ \t]*$/;
const CUT_RE = /^\{--(.*)--\}$/;
const SUB_RE = /^\{~~(.*?)~>(.*)~~\}$/;
const NOTE_LINE_RE = /^[ \t]*\{>>((?:(?!<<\}).)*)<<\}[ \t]*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function isTableLine(line: string): boolean {
  return /^[ \t]{0,3}\|/.test(line);
}

/** Read one line, with any marks on it, into an item. */
function readLine(line: string): ReviewItem {
  let rest = line;
  let note: string | null = null;
  const noteMatch = NOTE_TAIL_RE.exec(rest);
  if (noteMatch && noteMatch.index > 0) {
    note = noteMatch[1].trim() || null;
    rest = rest.slice(0, noteMatch.index);
  }
  // Marks around the whole line (the prefix itself was reworded).
  const whole = SUB_RE.exec(rest);
  if (whole && linePrefix(rest) === "") {
    return { kind: "line", original: whole[1], text: whole[2], removed: false, note, raw: [line] };
  }
  const wholeCut = CUT_RE.exec(rest);
  if (wholeCut && linePrefix(rest) === "" && wholeCut[1] !== "") {
    return { kind: "line", original: wholeCut[1], text: wholeCut[1], removed: true, note, raw: [line] };
  }
  const prefix = linePrefix(rest);
  const body = rest.slice(prefix.length);
  const cut = CUT_RE.exec(body);
  if (cut) {
    return { kind: "line", original: prefix + cut[1], text: prefix + cut[1], removed: true, note, raw: [line] };
  }
  const sub = SUB_RE.exec(body);
  if (sub) {
    return { kind: "line", original: prefix + sub[1], text: prefix + sub[2], removed: false, note, raw: [line] };
  }
  if (note === null) return { kind: "line", original: line, text: line, removed: false, note: null, raw: [line] };
  return { kind: "line", original: rest, text: rest, removed: false, note, raw: [line] };
}

/** End (exclusive) of the block starting at `i`, and its kind; null if none starts there. */
function blockAt(lines: string[], i: number): { end: number; kind: ReviewBlockKind } | null {
  const line = lines[i];
  if (i === 0 && line.trimEnd() === "---") {
    for (let j = 1; j < lines.length; j++) {
      const t = lines[j].trimEnd();
      if (t === "---" || t === "...") return { end: j + 1, kind: "frontmatter" };
    }
    return null;
  }
  const fence = FENCE_RE.exec(line);
  if (fence) {
    const ch = fence[1][0];
    const len = fence[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const close = new RegExp(`^[ \\t]{0,3}\\${ch}{${len},}[ \\t]*$`).exec(lines[j]);
      if (close) return { end: j + 1, kind: "code" };
    }
    return { end: lines.length, kind: "code" };
  }
  if (isTableLine(line) && i + 1 < lines.length && isTableLine(lines[i + 1])) {
    let j = i + 1;
    while (j < lines.length && isTableLine(lines[j])) j++;
    return { end: j, kind: "table" };
  }
  return null;
}

function blockKindOf(text: string): ReviewBlockKind {
  const lines = text.split("\n");
  const b = blockAt(lines, 0);
  return b?.kind ?? (isTableLine(lines[0] ?? "") ? "table" : "code");
}

function splitLines(content: string): { lines: string[]; eol: "\n" | "\r\n" } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  return { lines, eol };
}

/** Read a markdown file (with or without review marks) into a review doc. */
export function parseReview(content: string): ReviewDoc {
  const { lines, eol } = splitLines(content);
  const segments: ReviewSegment[] = [];
  const pushGap = (line: string) => {
    const last = segments[segments.length - 1];
    if (last && last.kind === "gap") last.lines.push(line);
    else segments.push({ kind: "gap", lines: [line] });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      pushGap(line);
      i++;
      continue;
    }

    // A block wrapped in marks on lines of their own.
    const opener = line.trim();
    if (opener === "{--" || opener === "{~~") {
      const parsed = readWrappedBlock(lines, i);
      if (parsed) {
        segments.push(parsed.item);
        i = parsed.end;
        i = takeBlockNote(lines, i, parsed.item);
        continue;
      }
    }

    const block = blockAt(lines, i);
    if (block) {
      const raw = lines.slice(i, block.end);
      const text = raw.join("\n");
      const item: ReviewItem = { kind: block.kind, original: text, text, removed: false, note: null, raw };
      segments.push(item);
      i = takeBlockNote(lines, block.end, item);
      continue;
    }

    segments.push(readLine(line));
    i++;
  }
  return { segments, eol };
}

/** A note line straight after a block belongs to it. */
function takeBlockNote(lines: string[], i: number, item: ReviewItem): number {
  if (i >= lines.length) return i;
  const m = NOTE_LINE_RE.exec(lines[i]);
  if (!m) return i;
  item.note = m[1].trim() || null;
  item.raw = [...item.raw, lines[i]];
  return i + 1;
}

function readWrappedBlock(lines: string[], start: number): { item: ReviewItem; end: number } | null {
  const opener = lines[start].trim();
  if (opener === "{--") {
    for (let j = start + 1; j < lines.length; j++) {
      if (lines[j].trim() === "--}") {
        const inner = lines.slice(start + 1, j).join("\n");
        if (inner === "") return null;
        return {
          item: { kind: blockKindOf(inner), original: inner, text: inner, removed: true, note: null, raw: lines.slice(start, j + 1) },
          end: j + 1,
        };
      }
    }
    return null;
  }
  let sep = -1;
  for (let j = start + 1; j < lines.length; j++) {
    const t = lines[j].trim();
    if (sep < 0 && t === "~>") sep = j;
    else if (sep >= 0 && t === "~~}") {
      const old = lines.slice(start + 1, sep).join("\n");
      const now = lines.slice(sep + 1, j).join("\n");
      if (old === "" || now === "") return null;
      return {
        item: { kind: blockKindOf(old), original: old, text: now, removed: false, note: null, raw: lines.slice(start, j + 1) },
        end: j + 1,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** One line of note text, safe inside the note marks. */
export function cleanNote(note: string | null): string | null {
  if (note === null) return null;
  const t = note.replace(/\s+/g, " ").trim().replace(/<<\}/g, "<< }");
  return t === "" ? null : t;
}

/** One line of wording (a line item can't hold a line break). */
export function cleanLineText(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, " ").replace(/\s+$/, "");
}

function writeLine(item: ReviewItem): string {
  const prefix = linePrefix(item.original);
  let out: string;
  if (item.removed) {
    out = prefix + "{--" + item.original.slice(prefix.length) + "--}";
  } else if (item.text !== item.original) {
    const nowPrefix = linePrefix(item.text);
    out =
      nowPrefix === prefix
        ? prefix + "{~~" + item.original.slice(prefix.length) + "~>" + item.text.slice(prefix.length) + "~~}"
        : "{~~" + item.original + "~>" + item.text + "~~}";
  } else {
    out = item.original;
  }
  const note = cleanNote(item.note);
  return note ? `${out} {>>${note}<<}` : out;
}

function writeBlock(item: ReviewItem): string[] {
  const out: string[] = [];
  if (item.removed) out.push("{--", ...item.original.split("\n"), "--}");
  else if (item.text !== item.original) out.push("{~~", ...item.original.split("\n"), "~>", ...item.text.split("\n"), "~~}");
  else out.push(...item.original.split("\n"));
  const note = cleanNote(item.note);
  if (note) out.push(`{>>${note}<<}`);
  return out;
}

/** True when the item still reads exactly as its source lines did. */
function unchangedFromSource(item: ReviewItem): boolean {
  const reread = parseReview(item.raw.join("\n"));
  const items = itemsOf(reread);
  if (items.length !== 1) return false;
  const r = items[0];
  return (
    r.original === item.original &&
    r.text === item.text &&
    r.removed === item.removed &&
    cleanNote(r.note) === cleanNote(item.note)
  );
}

export function itemLines(item: ReviewItem): string[] {
  if (unchangedFromSource(item)) return item.raw;
  return item.kind === "line" ? [writeLine(item)] : writeBlock(item);
}

/** The doc as marked text. Untouched items come back byte for byte. */
export function serializeReview(doc: ReviewDoc): string {
  const lines: string[] = [];
  for (const s of doc.segments) {
    if (s.kind === "gap") lines.push(...s.lines);
    else lines.push(...itemLines(s));
  }
  return lines.join(doc.eol);
}

/**
 * The text with every change applied: cut items gone, rewordings in place,
 * notes left out. Blank lines between kept items stay single.
 */
export function cleanText(doc: ReviewDoc): string {
  const out: string[] = [];
  let pendingGap = false;
  for (const s of doc.segments) {
    if (s.kind === "gap") {
      pendingGap = true;
      continue;
    }
    if (s.removed) continue;
    if (pendingGap && out.length) out.push("");
    pendingGap = false;
    out.push(...s.text.split("\n"));
  }
  return out.length ? out.join(doc.eol) + doc.eol : "";
}

// ---------------------------------------------------------------------------
// Counting and changing
// ---------------------------------------------------------------------------

export interface ReviewCounts {
  cut: number;
  reworded: number;
  notes: number;
}

export function reviewCounts(doc: ReviewDoc): ReviewCounts {
  const items = itemsOf(doc);
  return {
    cut: items.filter((i) => i.removed).length,
    reworded: items.filter((i) => !i.removed && i.text !== i.original).length,
    notes: items.filter((i) => cleanNote(i.note) !== null).length,
  };
}

/** True when the markdown carries any review mark this view understands. */
export function hasReviewMarks(content: string): boolean {
  // Cheap check first: no mark opener anywhere means no marks.
  if (!/\{(?:--|~~|>>)/.test(content)) return false;
  const c = reviewCounts(parseReview(content));
  return c.cut + c.reworded + c.notes > 0;
}

/** A copy of the doc with the n-th item (counting items only) changed. */
export function updateItem(doc: ReviewDoc, index: number, change: Partial<Pick<ReviewItem, "text" | "removed" | "note">>): ReviewDoc {
  let n = -1;
  const segments = doc.segments.map((s) => {
    if (s.kind === "gap") return s;
    n++;
    if (n !== index) return s;
    const next: ReviewItem = { ...s };
    if (change.removed !== undefined) next.removed = change.removed;
    if (change.text !== undefined) {
      const t = s.kind === "line" ? cleanLineText(change.text) : change.text.replace(/\r\n/g, "\n").replace(/\s+$/, "");
      // An item can't be emptied — that's what striking it is for.
      if (t.trim() !== "") next.text = t;
    }
    if (change.note !== undefined) next.note = cleanNote(change.note);
    return next;
  });
  return { ...doc, segments };
}
