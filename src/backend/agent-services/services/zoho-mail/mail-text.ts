/**
 * zoho-mail/mail-text.ts — addresses and message text: Zoho's HTML-coded
 * address lists, plain text from HTML bodies, and quoting for replies.
 */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Decode HTML character references (&lt; &#39; &#x27; …). */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const EMAIL_RE = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;

/** A bare address agents may give, e.g. jane@example.com. */
export function isAddress(s: string): boolean {
  return EMAIL_RE.test(s) && s.length <= 254;
}

export interface Mailbox {
  name: string | null;
  address: string;
}

/**
 * An address list as Zoho or a header gives it ("Jane" <jane@x.com>,
 * bob@y.com; HTML-coded or not). "Not Provided" is empty. Entries without
 * an address are dropped.
 */
export function parseAddressList(raw: unknown): Mailbox[] {
  return splitAddressList(raw).boxes;
}

/** The entries of an address list that aren't a readable address. */
export function unreadableAddresses(raw: unknown): string[] {
  return splitAddressList(raw).unreadable;
}

function splitAddressList(raw: unknown): { boxes: Mailbox[]; unreadable: string[] } {
  const unreadable: string[] = [];
  if (typeof raw !== "string") return { boxes: [], unreadable };
  const s = decodeEntities(raw).trim();
  if (!s || s === "Not Provided") return { boxes: [], unreadable };
  const out: Mailbox[] = [];
  // Split on commas outside quotes and angle brackets.
  let cur = "";
  let quote = false;
  let angle = false;
  const items: string[] = [];
  for (const ch of s) {
    if (ch === '"') quote = !quote;
    else if (ch === "<" && !quote) angle = true;
    else if (ch === ">" && !quote) angle = false;
    if ((ch === "," || ch === ";") && !quote && !angle) {
      items.push(cur);
      cur = "";
    } else cur += ch;
  }
  items.push(cur);
  for (const item of items) {
    const t = item.trim();
    if (!t) continue;
    const m = /^(.*?)<([^<>]+)>\s*$/.exec(t);
    const address = (m ? m[2] : t).trim();
    if (!isAddress(address)) {
      unreadable.push(t.slice(0, 200));
      continue;
    }
    const name = m ? m[1].trim().replace(/^"(.*)"$/, "$1").trim() : "";
    out.push({ name: name || null, address });
  }
  return { boxes: out, unreadable };
}

export const formatMailbox = (m: Mailbox) => (m.name ? `${m.name} <${m.address}>` : m.address);
export const lower = (a: string) => a.trim().toLowerCase();
export const domainOf = (a: string) => lower(a).slice(lower(a).lastIndexOf("@") + 1);

/** Readable plain text from an HTML body. */
export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<a\b[^>]*\bhref\s*=\s*("([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi, (_w, _q, h1, h2, inner: string) => {
    const href = decodeEntities(h1 ?? h2 ?? "").trim();
    const text = inner.replace(/<[^>]+>/g, "").trim();
    if (!href || href.startsWith("mailto:") || decodeEntities(text) === href || /^(#|javascript:)/i.test(href)) return inner;
    return `${inner} (${href})`;
  });
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<li\b[^>]*>/gi, "\n- ");
  s = s.replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote|pre|section|article|header|footer)\s*>/gi, "\n");
  s = s.replace(/<(p|div|h[1-6]|tr|table|ul|ol|blockquote|pre|section|article|header|footer)\b[^>]*>/gi, "\n");
  s = s.replace(/<\/t[dh]\s*>/gi, "\t");
  s = s.replace(/<[^>]+>/g, "");
  s = decodeEntities(s).replace(/ /g, " ");
  s = s
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/g, "").replace(/^[ ]+/, ""))
    .join("\n");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

/** Whether a body is HTML rather than plain text. */
export const looksLikeHtml = (s: string) => /<\/?[a-z][\s\S]*?>/i.test(s);

/** Plain text as simple HTML, line breaks kept. */
export const textToHtml = (text: string) => `<div>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</div>`;

/** "On <date>, <who> wrote:" and the earlier text quoted, for a plain-text reply. */
export function quoteText(intro: string, earlierText: string): string {
  const quoted = earlierText
    .split("\n")
    .map((l) => (l ? `> ${l}` : ">"))
    .join("\n");
  return `${intro}\n${quoted}`;
}

/** The same for an HTML reply. */
export function quoteHtml(intro: string, earlierHtml: string): string {
  return `<div>${escapeHtml(intro)}</div><blockquote style="margin:0 0 0 0.8ex;border-left:1px solid #ccc;padding-left:1ex">${earlierHtml}</blockquote>`;
}

/** Subject with a prefix (Re:, Fwd:) unless it already starts with one. */
export function prefixSubject(prefix: "Re:" | "Fwd:", subject: string): string {
  const s = subject.trim();
  const has = prefix === "Re:" ? /^re:/i.test(s) : /^(fwd?|fw):/i.test(s);
  return has ? s : `${prefix} ${s}`.trim();
}
