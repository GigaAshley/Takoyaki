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
 * A table is wrapped with a blank line inside each mark (a table runs on to
 * the next blank line, so marks right against it would read as rows). Old
 * wording that itself holds "~>" is written as a cut then an addition,
 * {--old--} {++new++}, since the rewording mark would split at the wrong place.
 *
 * Reading marked text back gives the same items, so a file reopens with its
 * marks in place. An item nobody touched is written back exactly as it was
 * read, so opening a file and saving nothing changes nothing.
 *
 * Only these three marks, in these places, are understood. Any other
 * CriticMarkup (an agent's own suggestions, a mark mid-line) is ordinary text.
 *
 * Read literally (the editors that apply a review straight to the text),
 * no marks are understood at all: every line is ordinary text.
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
/** A rewording whose old wording holds "~>", written as a cut then an addition. */
const CUT_ADD_RE = /^\{--(.*)--\} ?\{\+\+(.*)\+\+\}$/;
const NOTE_LINE_RE = /^[ \t]*\{>>((?:(?!<<\}).)*)<<\}[ \t]*$/;
const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})/;
/** A table's delimiter row: | --- | :-: | (outer pipes optional). */
const TABLE_DELIM_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function isBlank(line: string): boolean {
  return line.trim() === "";
}

function lineItem(original: string, text: string, removed: boolean, note: string | null, raw: string): ReviewItem {
  return { kind: "line", original, text, removed, note, raw: [raw] };
}

/** Read one line, with any marks on it, into an item. `raw` is the line as stored. */
function readLine(line: string, raw: string): ReviewItem {
  let rest = line;
  let note: string | null = null;
  const noteMatch = NOTE_TAIL_RE.exec(rest);
  if (noteMatch && noteMatch.index > 0) {
    note = noteMatch[1].trim() || null;
    rest = rest.slice(0, noteMatch.index);
  }
  // Marks around the whole line (the prefix itself was reworded or cut).
  if (linePrefix(rest) === "") {
    const whole = CUT_ADD_RE.exec(rest) ?? SUB_RE.exec(rest);
    if (whole) return lineItem(whole[1], whole[2], false, note, raw);
    const wholeCut = CUT_RE.exec(rest);
    if (wholeCut && wholeCut[1] !== "") return lineItem(wholeCut[1], wholeCut[1], true, note, raw);
  }
  const prefix = linePrefix(rest);
  const body = rest.slice(prefix.length);
  const sub = CUT_ADD_RE.exec(body) ?? SUB_RE.exec(body);
  if (sub) return lineItem(prefix + sub[1], prefix + sub[2], false, note, raw);
  const cut = CUT_RE.exec(body);
  if (cut) return lineItem(prefix + cut[1], prefix + cut[1], true, note, raw);
  return lineItem(rest, rest, false, note, raw);
}

/** End (exclusive) of the block starting at `i`, and its kind; null if none starts there. */
function blockAt(lines: string[], i: number): { end: number; kind: ReviewBlockKind } | null {
  const line = lines[i];
  // Front matter: the file's first line, then key: value lines up to the closing line.
  if (i === 0 && line.trimEnd() === "---" && lines.length > 1 && /^[\w.-]+[ \t]*:/.test(lines[1])) {
    for (let j = 1; j < lines.length; j++) {
      const t = lines[j].trimEnd();
      if (t === "---" || t === "...") return { end: j + 1, kind: "frontmatter" };
      if (isBlank(t)) break;
    }
  }
  // A fenced code block, at any indent (code under a list item is indented).
  const fence = FENCE_RE.exec(line);
  if (fence && !(fence[2][0] === "`" && line.slice(fence[0].length).includes("`"))) {
    const ch = fence[2][0] === "`" ? "`" : "~";
    const close = new RegExp(`^[ \\t]*\\${ch}{${fence[2].length},}[ \\t]*$`);
    for (let j = i + 1; j < lines.length; j++) {
      if (close.test(lines[j])) return { end: j + 1, kind: "code" };
    }
    return { end: lines.length, kind: "code" };
  }
  // A table: a header row with a pipe, its delimiter row, then rows up to a
  // blank line or a line with no pipe.
  if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("-") && TABLE_DELIM_RE.test(lines[i + 1])) {
    let j = i + 2;
    while (j < lines.length && !isBlank(lines[j]) && lines[j].includes("|")) j++;
    return { end: j, kind: "table" };
  }
  return null;
}

function blockKindOf(text: string): ReviewBlockKind {
  return blockAt(text.split("\n"), 0)?.kind ?? "code";
}

/** Lines without their endings, and the lines as stored (a "\r" kept where it was). */
function splitLines(content: string): { lines: string[]; stored: string[] } {
  const stored = content.split("\n");
  const lines = stored.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  return { lines, stored };
}

/**
 * Read a markdown file (with or without review marks) into a review doc.
 * `literal`: read any marks as ordinary text.
 */
export function parseReview(content: string, { literal = false }: { literal?: boolean } = {}): ReviewDoc {
  const { lines, stored } = splitLines(content);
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
      pushGap(stored[i]);
      i++;
      continue;
    }

    // A block wrapped in marks on lines of their own.
    const opener = line.trim();
    if (!literal && (opener === "{--" || opener === "{~~")) {
      const parsed = readWrappedBlock(lines, i);
      if (parsed) {
        parsed.item.raw = stored.slice(i, parsed.end);
        segments.push(parsed.item);
        i = takeBlockNote(lines, stored, parsed.end, parsed.item);
        continue;
      }
    }

    const block = blockAt(lines, i);
    if (block) {
      const text = lines.slice(i, block.end).join("\n");
      const item: ReviewItem = { kind: block.kind, original: text, text, removed: false, note: null, raw: stored.slice(i, block.end) };
      segments.push(item);
      i = literal ? block.end : takeBlockNote(lines, stored, block.end, item);
      continue;
    }

    segments.push(literal ? lineItem(line, line, false, null, stored[i]) : readLine(line, stored[i]));
    i++;
  }
  return { segments };
}

/**
 * A note line straight after a block belongs to it. After a table there is
 * one blank line first (written that way so the note isn't read as a row).
 */
function takeBlockNote(lines: string[], stored: string[], i: number, item: ReviewItem): number {
  const at = item.kind === "table" && i < lines.length && isBlank(lines[i]) ? i + 1 : i;
  if (at >= lines.length) return i;
  const m = NOTE_LINE_RE.exec(lines[at]);
  if (!m) return i;
  item.note = m[1].trim() || null;
  item.raw = [...item.raw, ...stored.slice(i, at + 1)];
  return at + 1;
}

function skipBlank(lines: string[], i: number, max = 1): number {
  let n = 0;
  while (i < lines.length && n < max && isBlank(lines[i])) {
    i++;
    n++;
  }
  return i;
}

/**
 * The block inside wrapper marks, starting at `i`: read as a block first so
 * a line inside it that looks like a closing mark doesn't end it early; else
 * (wording that is no longer a block) every line up to `closer`.
 */
function wrappedInner(lines: string[], i: number, closer: string): { text: string; end: number } | null {
  const from = skipBlank(lines, i);
  const block = from < lines.length ? blockAt(lines, from) : null;
  if (block) {
    const after = skipBlank(lines, block.end);
    if (after < lines.length && lines[after].trim() === closer) {
      return { text: lines.slice(from, block.end).join("\n"), end: after };
    }
  }
  for (let j = i; j < lines.length; j++) {
    if (lines[j].trim() === closer) {
      const text = lines.slice(i, j).join("\n").replace(/^\n+|\n+$/g, "");
      return text === "" ? null : { text, end: j };
    }
  }
  return null;
}

function readWrappedBlock(lines: string[], start: number): { item: ReviewItem; end: number } | null {
  if (lines[start].trim() === "{--") {
    const inner = wrappedInner(lines, start + 1, "--}");
    if (!inner) return null;
    return {
      item: { kind: blockKindOf(inner.text), original: inner.text, text: inner.text, removed: true, note: null, raw: [] },
      end: inner.end + 1,
    };
  }
  const old = wrappedInner(lines, start + 1, "~>");
  if (!old) return null;
  const now = wrappedInner(lines, old.end + 1, "~~}");
  if (!now) return null;
  return {
    item: { kind: blockKindOf(old.text), original: old.text, text: now.text, removed: false, note: null, raw: [] },
    end: now.end + 1,
  };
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
  return text.replace(/[ \t]*\r?\n[ \t]*/g, " ");
}

function writeLine(item: ReviewItem): string {
  const prefix = linePrefix(item.original);
  const old = item.original.slice(prefix.length);
  let out: string;
  if (item.removed) {
    out = prefix + "{--" + old + "--}";
  } else if (item.text !== item.original) {
    const samePrefix = linePrefix(item.text) === prefix;
    const from = samePrefix ? old : item.original;
    const to = samePrefix ? item.text.slice(prefix.length) : item.text;
    // "~>" in the old wording would split the rewording in the wrong place
    // when read back: write it as a cut and an addition instead.
    const mark = from.includes("~>") ? `{--${from}--} {++${to}++}` : `{~~${from}~>${to}~~}`;
    out = (samePrefix ? prefix : "") + mark;
  } else {
    out = item.original;
  }
  const note = cleanNote(item.note);
  return note ? `${out} {>>${note}<<}` : out;
}

function writeBlock(item: ReviewItem): string[] {
  // A table runs on until a blank line, so marks after one sit past a blank
  // line; otherwise they'd be read as more rows.
  const pad = item.kind === "table" ? [""] : [];
  const out: string[] = [];
  if (item.removed) out.push("{--", ...pad, ...item.original.split("\n"), ...pad, "--}");
  else if (item.text !== item.original) {
    out.push("{~~", ...pad, ...item.original.split("\n"), ...pad, "~>", ...pad, ...item.text.split("\n"), ...pad, "~~}");
  } else out.push(...item.original.split("\n"));
  const note = cleanNote(item.note);
  if (note) {
    if (item.kind === "table" && !item.removed && item.text === item.original) out.push("");
    out.push(`{>>${note}<<}`);
  }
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

function stripCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** The item's line ending: "\r" if its source lines carried one. */
function crOf(item: ReviewItem): string {
  return item.raw[0]?.endsWith("\r") ? "\r" : "";
}

export function itemLines(item: ReviewItem): string[] {
  if (unchangedFromSource(item)) return item.raw;
  const cr = crOf(item);
  const lines = item.kind === "line" ? [writeLine(item)] : writeBlock(item);
  return cr ? lines.map((l) => l + cr) : lines;
}

/** The doc as marked text. Untouched items come back byte for byte. */
export function serializeReview(doc: ReviewDoc): string {
  const lines: string[] = [];
  for (const s of doc.segments) {
    if (s.kind === "gap") lines.push(...s.lines);
    else lines.push(...itemLines(s));
  }
  return lines.join("\n");
}

/**
 * The text with every change applied: cut items gone, rewordings in place,
 * notes left out. Blank lines are kept as they were, except that where an
 * item was cut, only one run of them is kept. With no changes it is the file
 * as it was, notes aside.
 */
export function cleanText(doc: ReviewDoc): string {
  const out: string[] = [];
  let pendingGap: string[] | null = null;
  let cutSeen = false;
  for (const s of doc.segments) {
    if (s.kind === "gap") {
      pendingGap = s.lines;
      continue;
    }
    if (s.removed) {
      cutSeen = true;
      continue;
    }
    if (pendingGap && (out.length || !cutSeen)) out.push(...pendingGap);
    pendingGap = null;
    // Untouched lines come back exactly as stored.
    if (s.raw.map(stripCr).join("\n") === s.text) {
      out.push(...s.raw);
      continue;
    }
    const cr = crOf(s);
    out.push(...s.text.split("\n").map((l) => l + cr));
  }
  if (pendingGap && out.length) out.push(...pendingGap);
  return out.join("\n");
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
