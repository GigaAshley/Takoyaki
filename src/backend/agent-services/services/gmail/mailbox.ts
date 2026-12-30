/**
 * gmail/mailbox.ts — the person's Gmail: their own addresses, labels,
 * messages and conversations, and the look / tidy / settings actions.
 *
 * Nothing here deletes for good: Trash only (Gmail empties it itself after
 * 30 days). Rules (filters) never forward, and an out-of-office reply below
 * Send anywhere answers people in the organisation only.
 */

import { fail, type OutsideSendGate, type ServiceResult } from "../../engine/types.js";
import type { GmailInput } from "./input.js";
import { htmlToText, looksLikeHtml, lower, parseAddressList, textToHtml, unreadableAddresses, type Mailbox } from "../zoho-mail/mail-text.js";
import { formatTime, parseTimeIn } from "../../zoho/times.js";
import { domainOf, isOpenDomain } from "../../zoho/domains.js";
import { fromB64url, GmailError, type GmailApi } from "./gmail-api.js";

type Raw = Record<string, unknown>;
type In<A extends GmailInput["action"]> = Extract<GmailInput, { action: A }>;

/** One of the person's send-as addresses, as Gmail lists it. */
export interface SendAs {
  address: string;
  name: string | null;
  primary: boolean;
  isDefault: boolean;
  signature: string;
}

/** The person's mailbox, as Gmail describes it. */
export interface MailAccount {
  /** Their Google account's own address. */
  main: string;
  /** Every send-as address of theirs Gmail has confirmed (main first), lower-cased. */
  addresses: string[];
  sendAs: SendAs[];
}

/** What every action gets. */
export interface MailCtx {
  api: GmailApi;
  acct: MailAccount;
  /** "read", "organize", "send_inside" or "send_anywhere". */
  level: string;
  /** Inside the organisation: domains. */
  inside: Set<string>;
  zone: string;
  zoneNote: string | null;
  now(): number;
  addFile(ext: string, bytes: Buffer): number;
  outside?: OutsideSendGate;
}

export type Outcome = { ok: true; result: Record<string, unknown> } | Extract<ServiceResult<never>, { ok: false }>;
export const done = (result: Record<string, unknown>): Outcome => ({ ok: true, result });
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

/** The person's addresses: their Google address and the send-as addresses Gmail has confirmed. */
export async function loadAccount(api: GmailApi, connectedAddress: string | null): Promise<MailAccount> {
  const [profile, sendAsList] = await Promise.all([
    api.call<{ emailAddress?: unknown }>({ method: "GET", path: "/profile" }),
    api.call<{ sendAs?: Raw[] }>({ method: "GET", path: "/settings/sendAs" }),
  ]);
  const main = str(profile.emailAddress) ?? connectedAddress ?? "";
  const sendAs: SendAs[] = [];
  for (const s of sendAsList.sendAs ?? []) {
    const address = str(s.sendAsEmail);
    if (!address) continue;
    // Addresses added in Gmail but not yet confirmed can't be sent from.
    if (s.isPrimary !== true && s.verificationStatus !== undefined && s.verificationStatus !== "accepted") continue;
    sendAs.push({
      address: lower(address),
      name: str(s.displayName) || null,
      primary: s.isPrimary === true,
      isDefault: s.isDefault === true,
      signature: str(s.signature) ?? "",
    });
  }
  if (main && !sendAs.some((s) => s.address === lower(main))) sendAs.unshift({ address: lower(main), name: null, primary: true, isDefault: sendAs.length === 0, signature: "" });
  sendAs.sort((a, b) => Number(b.primary) - Number(a.primary));
  return { main: lower(main), addresses: sendAs.map((s) => s.address), sendAs };
}

/** Whether the account is a Google Workspace one (the only kind with "people in my organisation only"). */
export const isWorkspace = (acct: MailAccount) => {
  const d = domainOf(acct.main);
  return d !== "" && d !== "gmail.com" && d !== "googlemail.com" && !isOpenDomain(d);
};

const timesNote = (m: MailCtx) => ({ time_zone: m.zone, ...(m.zoneNote ? { time_zone_note: m.zoneNote } : {}) });

/** Up to `n` at a time, in order. */
async function inTurns<T, R>(items: readonly T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

// ── labels ──────────────────────────────────────────────────────────────

export interface Label {
  id: string;
  name: string;
  type: "system" | "user";
}

/** Labels, asked of Gmail once per request. */
export function labelBook(m: MailCtx) {
  let got: Promise<Label[]> | null = null;
  const all = () =>
    (got ??= m.api.call<{ labels?: Raw[] }>({ method: "GET", path: "/labels" }).then((d) =>
      (d.labels ?? []).flatMap((l) => {
        const id = str(l.id);
        const name = str(l.name);
        return id && name ? [{ id, name, type: l.type === "system" ? ("system" as const) : ("user" as const) }] : [];
      }),
    ));
  return {
    all,
    /** A label by id, or by name (any case). */
    async find(ref: string): Promise<Label | null> {
      const list = await all();
      return list.find((l) => l.id === ref) ?? list.find((l) => l.name === ref) ?? list.find((l) => lower(l.name) === lower(ref)) ?? null;
    },
    async names(ids: readonly string[]): Promise<string[]> {
      const list = await all();
      return ids.map((i) => list.find((l) => l.id === i)?.name ?? i);
    },
  };
}
export type LabelBook = ReturnType<typeof labelBook>;

async function labelIds(book: LabelBook, refs: readonly string[] | undefined): Promise<{ ok: true; ids: string[] } | { ok: false; out: Outcome }> {
  const ids: string[] = [];
  for (const ref of refs ?? []) {
    const l = await book.find(ref);
    if (!l) return { ok: false, out: fail("unknown_label", `there's no label "${ref}"; the labels action lists them`) };
    ids.push(l.id);
  }
  return { ok: true, ids };
}

export async function labelsAction(m: MailCtx): Promise<Outcome> {
  const d = await m.api.call<{ labels?: Raw[] }>({ method: "GET", path: "/labels" });
  return done({
    labels: (d.labels ?? []).map((l) => {
      const c = (l.color ?? {}) as Raw;
      return {
        id: str(l.id),
        name: str(l.name),
        type: l.type === "system" ? "system" : "user",
        ...(c.backgroundColor ? { text_color: str(c.textColor), background_color: str(c.backgroundColor) } : {}),
      };
    }),
  });
}

// ── messages ────────────────────────────────────────────────────────────

interface Part {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: Part[];
}

export interface MessageFacts {
  id: string;
  threadId: string;
  labelIds: string[];
  snippet: string;
  internalDate: number | null;
  sizeEstimate: number;
  /** First of each header, by lower-case name. */
  headers: Record<string, string>;
  text: string | null;
  html: string | null;
  attachments: Array<{ part: string; name: string; type: string; size: number; inline: boolean; attachmentId: string | null; data: string | null }>;
}

function headerMap(list: Part["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of list ?? []) {
    const k = h.name?.toLowerCase();
    if (k && typeof h.value === "string" && out[k] === undefined) out[k] = h.value.replace(/\r?\n[ \t]+/g, " ").trim();
  }
  return out;
}

/** Text in its own character set (Gmail gives bodies as they were written), UTF-8 when unnamed or unknown. */
export function decodeText(bytes: Buffer, contentType: string | undefined): string {
  const charset = /charset\s*=\s*"?([A-Za-z0-9._:-]+)"?/i.exec(contentType ?? "")?.[1]?.toLowerCase();
  if (charset && charset !== "utf-8" && charset !== "utf8" && charset !== "us-ascii") {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // A character set Node doesn't know: read it as UTF-8.
    }
  }
  return bytes.toString("utf8");
}

/** Everything about one message, from Gmail's full form. */
export function messageFacts(raw: Raw): MessageFacts {
  const payload = (raw.payload ?? {}) as Part;
  let text: string | null = null;
  let html: string | null = null;
  const attachments: MessageFacts["attachments"] = [];
  const walk = (p: Part) => {
    const h = headerMap(p.headers);
    const disposition = (h["content-disposition"] ?? "").toLowerCase();
    const type = (p.mimeType ?? "").toLowerCase();
    const isFile = Boolean(p.filename) || disposition.startsWith("attachment") || (Boolean(p.body?.attachmentId) && !type.startsWith("text/"));
    if (p.parts?.length) {
      p.parts.forEach(walk);
      return;
    }
    if (isFile) {
      attachments.push({
        part: p.partId ?? "",
        name: p.filename || `attachment-${p.partId ?? attachments.length + 1}`,
        type,
        size: p.body?.size ?? 0,
        inline: disposition.startsWith("inline") || Boolean(h["content-id"]),
        attachmentId: p.body?.attachmentId ?? null,
        data: p.body?.data ?? null,
      });
      return;
    }
    const data = p.body?.data ? decodeText(fromB64url(p.body.data), h["content-type"]) : null;
    if (data === null) return;
    if (type === "text/plain" && text === null) text = data;
    else if (type === "text/html" && html === null) html = data;
  };
  walk(payload);
  const internal = Number(raw.internalDate);
  return {
    id: str(raw.id) ?? "",
    threadId: str(raw.threadId) ?? "",
    labelIds: Array.isArray(raw.labelIds) ? (raw.labelIds as unknown[]).filter((x): x is string => typeof x === "string") : [],
    snippet: str(raw.snippet) ?? "",
    internalDate: Number.isFinite(internal) && internal > 0 ? internal : null,
    sizeEstimate: Number(raw.sizeEstimate) || 0,
    headers: headerMap(payload.headers),
    text,
    html,
    attachments,
  };
}

export async function fetchMessage(m: MailCtx, id: string): Promise<MessageFacts> {
  return messageFacts(await m.api.call<Raw>({ method: "GET", path: `/messages/${id}`, query: { format: "full" } }));
}

const mailbox = (b: Mailbox) => (b.name ? { name: b.name, address: b.address } : { address: b.address });
export const addressesOf = (f: MessageFacts, which: "from" | "to" | "cc" | "bcc" | "reply-to"): Mailbox[] => parseAddressList(f.headers[which]);
export const unreadableOf = (f: MessageFacts, which: "from" | "to" | "cc" | "bcc" | "reply-to"): string[] => unreadableAddresses(f.headers[which]);

async function summarize(m: MailCtx, book: LabelBook, f: MessageFacts): Promise<Record<string, unknown>> {
  const from = addressesOf(f, "from")[0];
  return {
    id: f.id,
    thread: f.threadId,
    from: from ? mailbox(from) : null,
    to: addressesOf(f, "to").map(mailbox),
    ...(f.headers.cc ? { cc: addressesOf(f, "cc").map(mailbox) } : {}),
    subject: f.headers.subject ?? "",
    date: f.internalDate !== null ? formatTime(f.internalDate, m.zone) : null,
    unread: f.labelIds.includes("UNREAD"),
    starred: f.labelIds.includes("STARRED"),
    labels: await book.names(f.labelIds),
    snippet: f.snippet,
  };
}

const META = ["From", "To", "Cc", "Subject", "Date"];

async function metaMessage(m: MailCtx, id: string): Promise<MessageFacts> {
  return messageFacts(await m.api.call<Raw>({ method: "GET", path: `/messages/${id}`, query: { format: "metadata", metadataHeaders: META } }));
}

export async function listAction(m: MailCtx, book: LabelBook, input: In<"list">): Promise<Outcome> {
  const words = [input.query, input.unread ? "is:unread" : undefined, input.starred ? "is:starred" : undefined, input.with_attachments ? "has:attachment" : undefined].filter(Boolean);
  const ids = await labelIds(book, input.labels);
  if (ids.ok === false) return ids.out;
  // With no search and no labels, the inbox, as Gmail opens.
  const labelFilter = ids.ids.length > 0 ? ids.ids : words.length === 0 ? ["INBOX"] : undefined;
  const query = {
    q: words.length > 0 ? words.join(" ") : undefined,
    labelIds: labelFilter,
    includeSpamTrash: input.include_spam_trash || undefined,
    maxResults: input.limit ?? 20,
    pageToken: input.page,
  };
  if (input.threads) {
    const d = await m.api.call<{ threads?: Raw[]; nextPageToken?: unknown }>({ method: "GET", path: "/threads", query });
    const threads = await inTurns(d.threads ?? [], 8, async (t) => {
      const full = await m.api.call<{ id?: unknown; messages?: Raw[] }>({ method: "GET", path: `/threads/${str(t.id)}`, query: { format: "metadata", metadataHeaders: META } });
      const msgs = (full.messages ?? []).map(messageFacts);
      const first = msgs[0];
      const latest = msgs.at(-1);
      const people = [...new Set(msgs.flatMap((x) => addressesOf(x, "from").map((b) => b.name ?? b.address)))];
      return {
        id: str(t.id),
        subject: first?.headers.subject ?? "",
        messages: msgs.length,
        people,
        latest: latest?.internalDate ? formatTime(latest.internalDate, m.zone) : null,
        unread: msgs.some((x) => x.labelIds.includes("UNREAD")),
        labels: await book.names([...new Set(msgs.flatMap((x) => x.labelIds))]),
        snippet: str(t.snippet) ?? latest?.snippet ?? "",
      };
    });
    return done({ threads, ...(str(d.nextPageToken) ? { next_page: str(d.nextPageToken) } : {}), ...timesNote(m) });
  }
  const d = await m.api.call<{ messages?: Raw[]; nextPageToken?: unknown }>({ method: "GET", path: "/messages", query });
  const facts = await inTurns(d.messages ?? [], 8, (x) => metaMessage(m, str(x.id)!));
  const messages = [];
  for (const f of facts) messages.push(await summarize(m, book, f));
  return done({ messages, ...(str(d.nextPageToken) ? { next_page: str(d.nextPageToken) } : {}), ...timesNote(m) });
}

const BODY_INLINE_MAX = 50_000;

/** A message in full, for read and thread. */
async function shown(m: MailCtx, book: LabelBook, f: MessageFacts): Promise<Record<string, unknown>> {
  const textBody = f.text ?? (f.html !== null ? htmlToText(f.html) : "");
  const body: Record<string, unknown> = {};
  if (textBody.length <= BODY_INLINE_MAX) body.text = textBody;
  else body.text_file = { file: m.addFile("txt", Buffer.from(textBody, "utf8")), chars: textBody.length };
  if (f.html !== null) body.html_file = { file: m.addFile("html", Buffer.from(f.html, "utf8")) };
  const h = f.headers;
  return {
    ...(await summarize(m, book, f)),
    ...(h["reply-to"] ? { reply_to: addressesOf(f, "reply-to").map(mailbox) } : {}),
    ...(h.bcc ? { bcc: addressesOf(f, "bcc").map(mailbox) } : {}),
    headers: {
      ...(h["message-id"] ? { message_id: h["message-id"] } : {}),
      ...(h["in-reply-to"] ? { in_reply_to: h["in-reply-to"] } : {}),
      ...(h.references ? { references: h.references } : {}),
      ...(h.date ? { date: h.date } : {}),
    },
    body,
    attachments: f.attachments.map((a) => ({ part: a.part, name: a.name, type: a.type, size: a.size, inline: a.inline })),
  };
}

export async function readAction(m: MailCtx, book: LabelBook, input: In<"read">): Promise<Outcome> {
  return done({ ...(await shown(m, book, await fetchMessage(m, input.message))), ...timesNote(m) });
}

export async function threadAction(m: MailCtx, book: LabelBook, input: In<"thread">): Promise<Outcome> {
  const t = await m.api.call<{ messages?: Raw[] }>({ method: "GET", path: `/threads/${input.thread}`, query: { format: "full" } });
  const messages = [];
  for (const raw of t.messages ?? []) messages.push(await shown(m, book, messageFacts(raw)));
  return done({ thread: input.thread, messages, ...timesNote(m) });
}

/** A file's bytes: in the message itself when small, else asked for. */
export async function attachmentBytes(m: MailCtx, messageId: string, a: MessageFacts["attachments"][number]): Promise<Buffer> {
  if (a.data) return fromB64url(a.data);
  if (!a.attachmentId) return Buffer.alloc(0);
  const d = await m.api.call<{ data?: unknown }>({ method: "GET", path: `/messages/${messageId}/attachments/${a.attachmentId}` });
  return typeof d.data === "string" ? fromB64url(d.data) : Buffer.alloc(0);
}

export async function attachmentsAction(m: MailCtx, input: In<"attachments">): Promise<Outcome> {
  const f = await fetchMessage(m, input.message);
  const wanted = input.only ? f.attachments.filter((a) => input.only!.includes(a.part)) : f.attachments;
  if (input.only && wanted.length !== new Set(input.only).size) {
    return fail("not_found", "some of those parts aren't attachments on this message; the read action lists them");
  }
  const files = [];
  for (const a of wanted) {
    const bytes = await attachmentBytes(m, f.id, a);
    files.push({ part: a.part, name: a.name, inline: a.inline, size: bytes.length, file: m.addFile(extOf(a.name), bytes) });
  }
  return done({ attachments: files });
}

/** A safe file extension from a name ("bin" when it has none). */
export function extOf(name: string): string {
  const x = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return x ? x[1].toLowerCase() : "bin";
}

export async function originalAction(m: MailCtx, input: In<"original">): Promise<Outcome> {
  const d = await m.api.call<{ raw?: unknown }>({ method: "GET", path: `/messages/${input.message}`, query: { format: "raw" } });
  if (typeof d.raw !== "string") return fail("not_found", "Gmail has no original for that message");
  const bytes = fromB64url(d.raw);
  return done({ file: m.addFile("eml", bytes), size: bytes.length });
}

export async function draftsAction(m: MailCtx, book: LabelBook, input: In<"drafts">): Promise<Outcome> {
  const d = await m.api.call<{ drafts?: Raw[]; nextPageToken?: unknown }>({
    method: "GET",
    path: "/drafts",
    query: { q: input.query, maxResults: input.limit ?? 20, pageToken: input.page },
  });
  const drafts = await inTurns(d.drafts ?? [], 8, async (x) => {
    const full = await m.api.call<{ id?: unknown; message?: Raw }>({ method: "GET", path: `/drafts/${str(x.id)}`, query: { format: "metadata" } });
    const f = messageFacts(full.message ?? {});
    return { draft: str(full.id), ...(await summarize(m, book, f)), ...(f.headers.bcc ? { bcc: addressesOf(f, "bcc").map(mailbox) } : {}) };
  });
  return done({ drafts, ...(str(d.nextPageToken) ? { next_page: str(d.nextPageToken) } : {}), ...timesNote(m) });
}

// ── rules (filters) ─────────────────────────────────────────────────────

export async function filtersAction(m: MailCtx, book: LabelBook): Promise<Outcome> {
  const d = await m.api.call<{ filter?: Raw[] }>({ method: "GET", path: "/settings/filters" });
  const filters = [];
  for (const f of d.filter ?? []) {
    const c = (f.criteria ?? {}) as Raw;
    const a = (f.action ?? {}) as Raw;
    const add = Array.isArray(a.addLabelIds) ? (a.addLabelIds as string[]) : [];
    const remove = Array.isArray(a.removeLabelIds) ? (a.removeLabelIds as string[]) : [];
    filters.push({
      id: str(f.id),
      match: {
        ...(c.from ? { from: c.from } : {}),
        ...(c.to ? { to: c.to } : {}),
        ...(c.subject ? { subject: c.subject } : {}),
        ...(c.query ? { query: c.query } : {}),
        ...(c.negatedQuery ? { not_query: c.negatedQuery } : {}),
        ...(c.hasAttachment ? { has_attachment: true } : {}),
        ...(c.excludeChats ? { exclude_chats: true } : {}),
        ...(c.size ? { [c.sizeComparison === "smaller" ? "size_under" : "size_over"]: c.size } : {}),
      },
      then: {
        ...(add.length ? { add_labels: await book.names(add) } : {}),
        ...(remove.length ? { remove_labels: await book.names(remove) } : {}),
        // Rules made in Gmail itself may forward; this service never makes one that does.
        ...(a.forward ? { forwards_to: a.forward } : {}),
      },
    });
  }
  return done({ filters });
}

async function createFilter(m: MailCtx, book: LabelBook, input: In<"create_filter">): Promise<Outcome> {
  const c = input.match;
  if (Object.keys(c).length === 0) return fail("invalid_request", "give at least one thing in match the mail must have");
  if (c.size_over !== undefined && c.size_under !== undefined) return fail("invalid_request", "give size_over or size_under, not both");
  const t = input.then;
  const add = await labelIds(book, t.add_labels);
  if (add.ok === false) return add.out;
  const remove = await labelIds(book, t.remove_labels);
  if (remove.ok === false) return remove.out;
  const addIds = new Set(add.ids);
  const removeIds = new Set(remove.ids);
  if (t.archive) removeIds.add("INBOX");
  if (t.mark_read) removeIds.add("UNREAD");
  if (t.star) addIds.add("STARRED");
  if (t.important === true) addIds.add("IMPORTANT");
  if (t.important === false) removeIds.add("IMPORTANT");
  if (t.trash) addIds.add("TRASH");
  if (t.never_spam) removeIds.add("SPAM");
  if (addIds.size === 0 && removeIds.size === 0) return fail("invalid_request", "give at least one thing in then for the rule to do");
  const d = await m.api.call<Raw>({
    method: "POST",
    path: "/settings/filters",
    json: {
      criteria: {
        ...(c.from ? { from: c.from } : {}),
        ...(c.to ? { to: c.to } : {}),
        ...(c.subject ? { subject: c.subject } : {}),
        ...(c.query ? { query: c.query } : {}),
        ...(c.not_query ? { negatedQuery: c.not_query } : {}),
        ...(c.has_attachment ? { hasAttachment: true } : {}),
        ...(c.exclude_chats ? { excludeChats: true } : {}),
        ...(c.size_over ? { size: c.size_over, sizeComparison: "larger" } : {}),
        ...(c.size_under ? { size: c.size_under, sizeComparison: "smaller" } : {}),
      },
      // Never a forward: a rule that sends mail on would reach people with nobody approving it.
      action: { ...(addIds.size ? { addLabelIds: [...addIds] } : {}), ...(removeIds.size ? { removeLabelIds: [...removeIds] } : {}) },
    },
  });
  return done({ filter: str(d.id), created: true });
}

// ── tidying ─────────────────────────────────────────────────────────────

/** Change labels on messages (all in one) or conversations (one at a time). */
async function relabel(m: MailCtx, input: { messages?: string[]; threads?: string[] }, add: string[], remove: string[]): Promise<Outcome> {
  if (input.messages) {
    await m.api.call({ method: "POST", path: "/messages/batchModify", json: { ids: input.messages, ...(add.length ? { addLabelIds: add } : {}), ...(remove.length ? { removeLabelIds: remove } : {}) } });
    return done({ messages: input.messages.length, changed: true });
  }
  await inTurns(input.threads!, 5, (t) =>
    m.api.call({ method: "POST", path: `/threads/${t}/modify`, json: { ...(add.length ? { addLabelIds: add } : {}), ...(remove.length ? { removeLabelIds: remove } : {}) } }),
  );
  return done({ threads: input.threads!.length, changed: true });
}

async function toTrash(m: MailCtx, input: { messages?: string[]; threads?: string[] }, back: boolean): Promise<Outcome> {
  const kind = input.messages ? "messages" : "threads";
  const list = input.messages ?? input.threads!;
  await inTurns(list, 5, (x) => m.api.call({ method: "POST", path: `/${kind}/${x}/${back ? "untrash" : "trash"}` }));
  return done({ [kind]: list.length, [back ? "restored" : "trashed"]: true });
}

const labelColor = (input: { text_color?: string; background_color?: string }) =>
  input.text_color || input.background_color
    ? { color: { textColor: (input.text_color ?? "#000000").toLowerCase(), backgroundColor: (input.background_color ?? "#ffffff").toLowerCase() } }
    : {};
const LABEL_LIST = { show: "labelShow", show_if_unread: "labelShowIfUnread", hide: "labelHide" } as const;
const MESSAGE_LIST = { show: "show", hide: "hide" } as const;

export async function organizeAction(m: MailCtx, book: LabelBook, input: GmailInput): Promise<Outcome> {
  if ("messages" in input || "threads" in input) {
    const t = input as { messages?: string[]; threads?: string[] };
    if ((t.messages === undefined) === (t.threads === undefined)) return fail("invalid_request", "give messages or threads (one of them)");
  }
  const t = input as { messages?: string[]; threads?: string[] };
  switch (input.action) {
    case "mark":
      return input.as === "read" ? relabel(m, t, [], ["UNREAD"]) : relabel(m, t, ["UNREAD"], []);
    case "star":
      return input.on ? relabel(m, t, ["STARRED"], []) : relabel(m, t, [], ["STARRED"]);
    case "important":
      return input.on ? relabel(m, t, ["IMPORTANT"], []) : relabel(m, t, [], ["IMPORTANT"]);
    case "label": {
      if (!input.add?.length && !input.remove?.length) return fail("invalid_request", "give labels to add or remove");
      const add = await labelIds(book, input.add);
      if (add.ok === false) return add.out;
      const remove = await labelIds(book, input.remove);
      if (remove.ok === false) return remove.out;
      return relabel(m, t, add.ids, remove.ids);
    }
    case "archive":
      return relabel(m, t, [], ["INBOX"]);
    case "unarchive":
      return relabel(m, t, ["INBOX"], []);
    case "spam":
      return relabel(m, t, ["SPAM"], ["INBOX"]);
    case "not_spam":
      return relabel(m, t, ["INBOX"], ["SPAM"]);
    case "trash":
      return toTrash(m, t, false);
    case "untrash":
      return toTrash(m, t, true);
    case "create_label": {
      const d = await m.api.call<Raw>({
        method: "POST",
        path: "/labels",
        json: {
          name: input.name,
          labelListVisibility: LABEL_LIST[input.show_in_label_list ?? "show"],
          messageListVisibility: MESSAGE_LIST[input.show_in_message_list ?? "show"],
          ...labelColor(input),
        },
      });
      return done({ label: { id: str(d.id), name: str(d.name) }, created: true });
    }
    case "update_label": {
      const l = await book.find(input.label);
      if (!l) return fail("unknown_label", `there's no label "${input.label}"; the labels action lists them`);
      if (l.type === "system") return fail("system_label", "Gmail's own labels (Inbox, Sent, Starred, …) can't be changed");
      const d = await m.api.call<Raw>({
        method: "PATCH",
        path: `/labels/${l.id}`,
        json: {
          ...(input.name ? { name: input.name } : {}),
          ...(input.show_in_label_list ? { labelListVisibility: LABEL_LIST[input.show_in_label_list] } : {}),
          ...(input.show_in_message_list ? { messageListVisibility: MESSAGE_LIST[input.show_in_message_list] } : {}),
          ...labelColor(input),
        },
      });
      return done({ label: { id: str(d.id) ?? l.id, name: str(d.name) ?? input.name ?? l.name }, updated: true });
    }
    case "delete_label": {
      const l = await book.find(input.label);
      if (!l) return fail("unknown_label", `there's no label "${input.label}"; the labels action lists them`);
      if (l.type === "system") return fail("system_label", "Gmail's own labels (Inbox, Sent, Starred, …) can't be deleted");
      // Gmail takes the label off its mail; the mail itself stays.
      await m.api.call({ method: "DELETE", path: `/labels/${l.id}` });
      return done({ label: { id: l.id, name: l.name }, deleted: true, mail_kept: true });
    }
    case "create_filter":
      return createFilter(m, book, input);
    case "delete_filter":
      await m.api.call({ method: "DELETE", path: `/settings/filters/${input.filter}` });
      return done({ filter: input.filter, deleted: true });
    case "out_of_office":
      return outOfOffice(m, input);
    case "clear_out_of_office": {
      const now = await m.api.call<Raw>({ method: "GET", path: "/settings/vacation" });
      if (now.enableAutoReply !== true) return done({ out_of_office: { on: false }, changed: false });
      await m.api.call({ method: "PUT", path: "/settings/vacation", json: { ...now, enableAutoReply: false } });
      return done({ out_of_office: { on: false }, changed: true });
    }
    case "set_signature": {
      if ((input.text === undefined) === (input.html === undefined)) return fail("invalid_request", "give the signature as text or html (one of them)");
      const address = input.address ? lower(input.address) : m.acct.addresses[0];
      if (!m.acct.addresses.includes(address)) {
        return fail("from_not_theirs", `"${input.address}" isn't one of this person's send-as addresses`, { your_addresses: m.acct.addresses });
      }
      const signature = input.html ?? (input.text ? textToHtml(input.text) : "");
      await m.api.call({ method: "PATCH", path: `/settings/sendAs/${encodeURIComponent(address)}`, json: { signature } });
      return done({ signature: { address }, updated: true });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}

// ── out of office ───────────────────────────────────────────────────────

const AUDIENCE_LABEL = {
  inside: "Senders inside the organisation",
  contacts: "Senders in the person's contacts (inside or outside the organisation)",
  everyone: "Everyone who writes in",
} as const;

export async function vacationState(m: MailCtx): Promise<Record<string, unknown>> {
  const v = await m.api.call<Raw>({ method: "GET", path: "/settings/vacation" });
  if (v.enableAutoReply !== true) return { on: false };
  const start = Number(v.startTime);
  const end = Number(v.endTime);
  return {
    on: true,
    subject: str(v.responseSubject) ?? "",
    text: str(v.responseBodyPlainText) ?? (str(v.responseBodyHtml) ? htmlToText(str(v.responseBodyHtml)!) : ""),
    audience: v.restrictToDomain === true ? "inside" : v.restrictToContacts === true ? "contacts" : "everyone",
    ...(start > 0 ? { from: formatTime(start, m.zone) } : {}),
    ...(end > 0 ? { to: formatTime(end, m.zone) } : {}),
  };
}

async function outOfOffice(m: MailCtx, input: In<"out_of_office">): Promise<Outcome> {
  if ((input.text === undefined) === (input.html === undefined)) return fail("invalid_request", "give the reply as text or html (one of them)");
  const anywhere = m.level === "send_anywhere";
  // An out-of-office reply sends agent-written text to whoever writes in, so
  // one that can answer outside senders needs Send anywhere.
  const audience = input.audience ?? (anywhere ? "everyone" : "inside");
  if (audience !== "inside" && !anywhere) {
    return fail("not_allowed", "an out-of-office reply that can answer senders outside the organisation needs Send anywhere; at this level the audience can only be inside");
  }
  if (audience === "inside" && !isWorkspace(m.acct)) {
    return fail(
      anywhere ? "not_available" : "not_allowed",
      anywhere
        ? "only Google Workspace accounts can limit an out-of-office reply to their organisation; this is a personal Gmail account, so use audience contacts or everyone"
        : "only Google Workspace accounts can limit an out-of-office reply to their organisation, and this is a personal Gmail account: setting one here needs Send anywhere",
    );
  }
  let from: number | null = null;
  let to: number | null = null;
  if (input.from) {
    const t = parseTimeIn(input.from, input.time_zone, "from");
    if (t.ok === false) return fail("bad_time", t.error);
    from = t.ms;
  }
  if (input.to) {
    const t = parseTimeIn(input.to, input.time_zone, "to");
    if (t.ok === false) return fail("bad_time", t.error);
    to = t.ms;
  }
  if (from !== null && to !== null && to <= from) return fail("bad_time", "to must be after from");
  if (to !== null && to <= m.now()) return fail("bad_time", "to is already past");

  // The reply goes to whoever writes in: held for the person when it can answer senders outside.
  const held = await m.outside?.check({
    what: "Out-of-office reply",
    recipients: [{ kind: "Answers", address: AUDIENCE_LABEL[audience], outside: audience !== "inside" }],
    parts: [
      { label: "From", text: from !== null ? formatTime(from, m.zone) : "Now" },
      { label: "Until", text: to !== null ? formatTime(to, m.zone) : "Until it's turned off" },
      { label: "Subject", text: input.subject ?? "" },
      { label: "Text", text: input.html !== undefined ? htmlToText(input.html) : input.text! },
      ...(input.html !== undefined ? [{ label: "Written as HTML", text: input.html }] : []),
    ],
  });
  if (held) return held;

  const settings = {
    enableAutoReply: true,
    responseSubject: input.subject ?? "",
    ...(input.html !== undefined ? { responseBodyHtml: input.html } : { responseBodyPlainText: input.text }),
    restrictToContacts: audience === "contacts",
    restrictToDomain: audience === "inside",
    ...(from !== null ? { startTime: String(from) } : {}),
    ...(to !== null ? { endTime: String(to) } : {}),
  };
  const back = await m.api.call<Raw>({ method: "PUT", path: "/settings/vacation", json: settings });
  // Gmail ignores "organisation only" where it doesn't apply: never leave a reply on that answers more than allowed.
  if (audience === "inside" && back.restrictToDomain !== true) {
    await m.api.call({ method: "PUT", path: "/settings/vacation", json: { ...settings, enableAutoReply: false } });
    return fail("not_available", "Gmail wouldn't limit the reply to the organisation for this account, so it was switched off again; nothing answers anyone");
  }
  return done({
    out_of_office: {
      on: true,
      audience,
      ...(from !== null ? { from: formatTime(from, m.zone) } : {}),
      ...(to !== null ? { to: formatTime(to, m.zone) } : { to: "until it's turned off" }),
    },
    ...timesNote(m),
  });
}

export async function accountAction(m: MailCtx): Promise<Outcome> {
  return done({
    address: m.acct.main,
    addresses: m.acct.sendAs.map((s) => ({ address: s.address, ...(s.name ? { name: s.name } : {}), main: s.primary, default: s.isDefault, ...(s.signature ? { signature: htmlToText(s.signature) } : {}) })),
    workspace: isWorkspace(m.acct),
    level: m.level,
    inside_domains: [...m.inside],
    out_of_office: await vacationState(m),
    ...timesNote(m),
  });
}

export { timesNote, mailbox, looksLikeHtml, GmailError };
