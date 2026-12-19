/**
 * zoho-mail/mailbox.ts — the person's mailbox: which Zoho account it is,
 * their own addresses, folders and labels, and the look / tidy actions.
 */

import { fail, type OutsideSendGate, type ServiceResult } from "../../engine/types.js";
import type { ZohoMailInput } from "./input.js";
import { decodeEntities, htmlToText, looksLikeHtml, lower, parseAddressList, textToHtml, type Mailbox } from "./mail-text.js";
import { formatTime, fromZohoClock, parseTimeIn, zohoClock, zohoTime, zoneOk } from "../../zoho/times.js";
import { zid, type ZohoMailApi } from "./zoho-api.js";

/** The person's Zoho Mail account, as Zoho describes it. */
export interface MailAccount {
  accountId: string;
  /** Their main address. */
  main: string;
  /** Every confirmed address of theirs (main and aliases), lower-cased. */
  addresses: string[];
  displayName: string | null;
  /** Zoho's own idea of their zone: used only to talk to Zoho in its terms. */
  zohoTimeZone: string | null;
  vacation: Array<Record<string, unknown>>;
}

/** What every action gets. */
export interface MailCtx {
  api: ZohoMailApi;
  acct: MailAccount;
  /** The zone times are shown in, and why when it isn't the person's own. */
  zone: string;
  zoneNote: string | null;
  now(): number;
  /** Add an output file; its index in the answer's files. */
  addFile(ext: string, bytes: Buffer): number;
  /** Sends that may reach outside the organisation (ServiceContext.outside); absent in some tests. */
  outside?: OutsideSendGate;
}

export type Outcome = { ok: true; result: Record<string, unknown> } | Extract<ServiceResult<never>, { ok: false }>;
export const done = (result: Record<string, unknown>): Outcome => ({ ok: true, result });

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

/** Pick the person's own Zoho Mail account out of everything their sign-in reaches. */
export function pickAccount(data: unknown, connectedAddress: string | null): MailAccount | null {
  const list = (Array.isArray(data) ? data : []) as Raw[];
  const zoho = list.filter((a) => a.type === undefined || a.type === "ZOHO_ACCOUNT");
  const want = connectedAddress ? lower(connectedAddress) : null;
  const a =
    (want && zoho.find((x) => typeof x.primaryEmailAddress === "string" && lower(x.primaryEmailAddress) === want)) ||
    zoho[0];
  if (!a) return null;
  const accountId = str(a.accountId);
  const main = str(a.primaryEmailAddress) ?? str(a.mailboxAddress);
  if (!accountId || !main) return null;
  const addresses = new Set<string>([lower(main)]);
  for (const e of (Array.isArray(a.emailAddress) ? a.emailAddress : []) as Raw[]) {
    if (typeof e.mailId === "string" && e.isConfirmed !== false) addresses.add(lower(e.mailId));
  }
  return {
    accountId,
    main,
    addresses: [...addresses],
    displayName: str(a.displayName) ?? str(a.accountDisplayName),
    zohoTimeZone: str(a.timeZone),
    vacation: (Array.isArray(a.vacationResponse) ? a.vacationResponse : []) as Raw[],
  };
}

// ── folders and labels ──────────────────────────────────────────────────

export interface Folder {
  id: string;
  name: string;
  path: string;
  type: string;
}

export async function listFolders(m: MailCtx): Promise<Folder[]> {
  const data = await m.api.call<Raw[]>({ method: "GET", path: `/accounts/${m.acct.accountId}/folders` });
  return (Array.isArray(data) ? data : []).map((f) => ({
    id: str(f.folderId) ?? "",
    name: str(f.folderName) ?? "",
    path: (str(f.path) ?? str(f.folderName) ?? "").replace(/^\/+/, ""),
    type: str(f.folderType) ?? "",
  }));
}

/** A folder by id, path or name (case ignored); null when there's no such folder. */
export function findFolder(folders: Folder[], ref: string): Folder | null {
  if (/^\d+$/.test(ref)) return folders.find((f) => f.id === ref) ?? null;
  const want = lower(ref.replace(/^\/+|\/+$/g, ""));
  return folders.find((f) => lower(f.path) === want) ?? folders.find((f) => lower(f.name) === want) ?? null;
}

const noFolder = (ref: string) =>
  fail("unknown_folder", `there's no folder "${ref}" in this mailbox; the folders action lists them`);

/** A folder given by id, path or name, as its id; or the refusal. */
export async function folderIdOf(m: MailCtx, ref: string): Promise<{ ok: true; id: string } | { ok: false; out: Outcome }> {
  if (/^\d{1,30}$/.test(ref)) return { ok: true, id: ref };
  const f = findFolder(await listFolders(m), ref);
  return f ? { ok: true, id: f.id } : { ok: false, out: noFolder(ref) };
}

// ── message summaries ───────────────────────────────────────────────────

const FLAGS: Record<string, string> = { "0": "none", "1": "info", "2": "important", "3": "follow_up", flag_not_set: "none", info: "info", important: "important", followup: "follow_up" };

const mailbox = (m: Mailbox) => (m.name ? { name: m.name, address: m.address } : { address: m.address });

/** One message as list and search answers show it. */
export function summarize(raw: Raw, zone: string): Record<string, unknown> {
  const received = zohoTime(raw.receivedTime ?? raw.receivedtime);
  const status = str(raw.status);
  const from = parseAddressList(raw.fromAddress)[0];
  const senderName = typeof raw.sender === "string" ? decodeEntities(raw.sender).trim() : "";
  const out: Record<string, unknown> = {
    id: str(raw.messageId),
    folder: str(raw.folderId),
    thread: str(raw.threadId) && str(raw.threadId) !== "0" && str(raw.threadId) !== "1" ? str(raw.threadId) : null,
    from: from ? mailbox({ name: from.name ?? (senderName || null), address: from.address }) : null,
    subject: typeof raw.subject === "string" ? decodeEntities(raw.subject) : "",
    received: received ? formatTime(received, zone) : null,
    unread: status === "0" || status === "unread",
    flag: FLAGS[str(raw.flagid) ?? ""] ?? "none",
    has_attachments: str(raw.hasAttachment) === "1" || raw.hasAttachment === true,
    summary: typeof raw.summary === "string" ? decodeEntities(raw.summary) : "",
  };
  if (raw.toAddress !== undefined) out.to = parseAddressList(raw.toAddress).map(mailbox);
  if (raw.ccAddress !== undefined) out.cc = parseAddressList(raw.ccAddress).map(mailbox);
  return out;
}

const timesNote = (m: MailCtx) => ({ time_zone: m.zone, ...(m.zoneNote ? { time_zone_note: m.zoneNote } : {}) });

// ── read actions ────────────────────────────────────────────────────────

type In<A extends ZohoMailInput["action"]> = Extract<ZohoMailInput, { action: A }>;

function outOfOfficeTime(v: unknown, m: MailCtx): string | null {
  // Zoho reads back only the day (MM/DD/YYYY), not the time it was given.
  const day = typeof v === "string" ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v.trim()) : null;
  if (day) return `${day[3]}-${day[1]}-${day[2]}`;
  const zz = m.acct.zohoTimeZone && zoneOk(m.acct.zohoTimeZone) ? m.acct.zohoTimeZone : "UTC";
  const ms = fromZohoClock(v, zz);
  return ms === null ? null : formatTime(ms, m.zone);
}

export async function accountAction(m: MailCtx, level: string): Promise<Outcome> {
  const signatures = await m.api
    .call<Raw[] | Raw>({ method: "GET", path: "/accounts/signature" })
    .catch(() => null);
  const vac = m.acct.vacation[0];
  return done({
    main_address: m.acct.main,
    addresses: m.acct.addresses,
    display_name: m.acct.displayName,
    level,
    out_of_office: vac
      ? {
          on: true,
          subject: typeof vac.subject === "string" ? decodeEntities(vac.subject) : null,
          // Zoho writes these on the account's own clock; shown like every other time.
          from: outOfOfficeTime(vac.fromDate, m),
          to: outOfOfficeTime(vac.toDate, m),
          until_further_notice: vac.infiniteDate === true,
        }
      : { on: false },
    signatures: (Array.isArray(signatures) ? signatures : signatures ? [signatures] : []).map((s) => ({
      id: str(s.id),
      name: typeof s.name === "string" ? s.name.trim() : null,
      position: s.position === 1 ? "above_quote" : "below_quote",
      text: typeof s.content === "string" ? htmlToText(s.content) : "",
    })),
    ...timesNote(m),
  });
}

export async function foldersAction(m: MailCtx): Promise<Outcome> {
  const data = await m.api.call<Raw[]>({ method: "GET", path: `/accounts/${m.acct.accountId}/folders` });
  return done({
    folders: (Array.isArray(data) ? data : []).map((f) => ({
      id: str(f.folderId),
      name: str(f.folderName),
      path: (str(f.path) ?? "").replace(/^\/+/, ""),
      type: str(f.folderType),
      ...(f.unreadCount !== undefined ? { unread: Number(f.unreadCount) || 0 } : {}),
      ...(f.messageCount !== undefined ? { messages: Number(f.messageCount) || 0 } : {}),
    })),
  });
}

export async function labelsAction(m: MailCtx): Promise<Outcome> {
  const data = await m.api.call<Raw[]>({ method: "GET", path: `/accounts/${m.acct.accountId}/labels` });
  return done({
    labels: (Array.isArray(data) ? data : []).map((l) => ({
      id: str(l.labelId) ?? str(l.tagId),
      name: typeof l.displayName === "string" ? decodeEntities(l.displayName) : null,
      color: str(l.color),
    })),
  });
}

const PAGE = 200;

export async function listAction(m: MailCtx, input: In<"list">): Promise<Outcome> {
  const limit = input.limit ?? 20;
  let sinceMs: number | null = null;
  if (input.since) {
    const t = parseTimeIn(input.since, input.time_zone, "since");
    if (t.ok === false) return fail("bad_time", t.error);
    sinceMs = t.ms;
  }
  let folderId: string | undefined;
  if (input.folder !== undefined || input.thread === undefined) {
    const ref = input.folder ?? "Inbox";
    const folders = await listFolders(m);
    const f = findFolder(folders, ref) ?? (input.folder === undefined ? folders.find((x) => x.type === "Inbox") ?? null : null);
    if (!f) return noFolder(ref);
    folderId = f.id;
  }
  const out: Record<string, unknown>[] = [];
  let start = input.start ?? 1;
  let more = true;
  // Newest first: stop at the first message older than `since`.
  while (out.length < limit && more) {
    const pageSize = sinceMs === null ? Math.min(PAGE, limit - out.length) : PAGE;
    const page = await m.api.call<Raw[]>({
      method: "GET",
      path: `/accounts/${m.acct.accountId}/messages/view`,
      query: {
        folderId,
        threadId: input.thread,
        labelid: input.label,
        status: input.unread ? "unread" : undefined,
        flaggedMails: input.flagged || undefined,
        attachedMails: input.with_attachments || undefined,
        includearchive: input.include_archived || undefined,
        includeto: true,
        start,
        limit: pageSize,
      },
    });
    const rows = Array.isArray(page) ? page : [];
    for (const r of rows) {
      const t = zohoTime(r.receivedTime ?? r.receivedtime);
      if (sinceMs !== null && t !== null && t < sinceMs) {
        more = false;
        break;
      }
      out.push(summarize(r, m.zone));
      if (out.length >= limit) break;
    }
    if (rows.length < pageSize) more = false;
    start += rows.length;
  }
  return done({
    messages: out,
    ...(out.length >= limit ? { next_start: start } : {}),
    ...timesNote(m),
  });
}

export async function searchAction(m: MailCtx, input: In<"search">): Promise<Outcome> {
  let before: number | undefined;
  if (input.before) {
    const t = parseTimeIn(input.before, input.time_zone, "before");
    if (t.ok === false) return fail("bad_time", t.error);
    before = t.ms;
  }
  const q = input.query.trim();
  // Zoho's search terms look like word:value; plain words search everything.
  const searchKey = /^[a-zA-Z]+:/.test(q) ? q : `entire:${q}`;
  const limit = input.limit ?? 20;
  const rows = await m.api.call<Raw[]>({
    method: "GET",
    path: `/accounts/${m.acct.accountId}/messages/search`,
    query: { searchKey, receivedTime: before, start: input.start ?? 1, limit, includeto: true },
  });
  const list = Array.isArray(rows) ? rows : [];
  return done({
    messages: list.map((r) => summarize(r, m.zone)),
    ...(list.length >= limit ? { next_start: (input.start ?? 1) + list.length } : {}),
    ...timesNote(m),
  });
}

const BODY_INLINE_MAX = 50_000;

/** Header values (Zoho's JSON header form), first of each, by lower-case name. */
async function headersOf(m: MailCtx, folder: string, message: string): Promise<Record<string, string>> {
  const data = await m.api.call<{ headerContent?: Record<string, unknown> }>({
    method: "GET",
    path: `/accounts/${m.acct.accountId}/folders/${folder}/messages/${message}/header`,
    query: { raw: false },
  });
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data?.headerContent ?? {})) {
    const first = Array.isArray(v) ? v[0] : v;
    if (typeof first === "string") out[k.toLowerCase()] = first.replace(/\r?\n[ \t]+/g, " ").trim();
  }
  return out;
}

export interface MessageFacts {
  details: Raw;
  headers: Record<string, string>;
  html: string;
  attachments: Array<{ id: string; name: string; size: number; inline: boolean; cid?: string }>;
}

/** Everything about one message: Zoho needs four separate questions for it. */
export async function fetchMessage(m: MailCtx, folder: string, message: string): Promise<MessageFacts> {
  const base = `/accounts/${m.acct.accountId}/folders/${folder}/messages/${message}`;
  const [details, content, info, headers] = await Promise.all([
    m.api.call<Raw>({ method: "GET", path: `${base}/details` }),
    m.api.call<{ content?: unknown }>({ method: "GET", path: `${base}/content` }),
    m.api.call<{ attachments?: Raw[]; inline?: Raw[] }>({ method: "GET", path: `${base}/attachmentinfo`, query: { includeInline: true } }),
    headersOf(m, folder, message),
  ]);
  const attachments: MessageFacts["attachments"] = [];
  for (const [list, inline] of [
    [info?.attachments ?? [], false],
    [info?.inline ?? [], true],
  ] as const) {
    for (const a of list) {
      const aid = str(a.attachmentId);
      if (!aid) continue;
      attachments.push({
        id: aid,
        name: typeof a.attachmentName === "string" && a.attachmentName ? a.attachmentName : `attachment-${aid}`,
        size: Number(a.attachmentSize) || 0,
        inline,
        ...(typeof a.cid === "string" ? { cid: a.cid } : {}),
      });
    }
  }
  return { details: details ?? {}, headers, html: typeof content?.content === "string" ? content.content : "", attachments };
}

/**
 * A message's From, To or Cc: from its headers when Zoho gave them (an
 * absent Cc header means no Cc), else from its summary.
 */
export function addressesOf(f: MessageFacts, which: "from" | "to" | "cc"): Mailbox[] {
  return parseAddressList(rawAddresses(f, which));
}

/** The list as written, for the same choice of source. */
export function rawAddresses(f: MessageFacts, which: "from" | "to" | "cc" | "reply-to"): unknown {
  if (Object.keys(f.headers).length > 0 || which === "reply-to") return f.headers[which];
  return which === "from" ? f.details.fromAddress : which === "to" ? f.details.toAddress : f.details.ccAddress;
}

export async function readAction(m: MailCtx, input: In<"read">): Promise<Outcome> {
  const f = await fetchMessage(m, input.folder, input.message);
  const summary = summarize(f.details, m.zone);
  const isHtml = looksLikeHtml(f.html);
  const text = isHtml ? htmlToText(f.html) : f.html;
  const body: Record<string, unknown> = {};
  if (text.length <= BODY_INLINE_MAX) body.text = text;
  else body.text_file = { file: m.addFile("txt", Buffer.from(text, "utf8")), chars: text.length };
  if (isHtml) body.html_file = { file: m.addFile("html", Buffer.from(f.html, "utf8")) };
  const h = f.headers;
  return done({
    ...summary,
    to: addressesOf(f, "to").map(mailbox),
    cc: addressesOf(f, "cc").map(mailbox),
    ...(h["reply-to"] ? { reply_to: parseAddressList(h["reply-to"]).map(mailbox) } : {}),
    headers: {
      ...(h["message-id"] ? { message_id: h["message-id"] } : {}),
      ...(h["in-reply-to"] ? { in_reply_to: h["in-reply-to"] } : {}),
      ...(h["references"] ? { references: h["references"] } : {}),
      ...(h["date"] ? { date: h["date"] } : {}),
    },
    body,
    attachments: f.attachments,
    ...timesNote(m),
  });
}

export async function attachmentsAction(m: MailCtx, input: In<"attachments">): Promise<Outcome> {
  const base = `/accounts/${m.acct.accountId}/folders/${input.folder}/messages/${input.message}`;
  const info = await m.api.call<{ attachments?: Raw[]; inline?: Raw[] }>({
    method: "GET",
    path: `${base}/attachmentinfo`,
    query: { includeInline: true },
  });
  const all = [
    ...(info?.attachments ?? []).map((a) => ({ a, inline: false })),
    ...(info?.inline ?? []).map((a) => ({ a, inline: true })),
  ].filter(({ a }) => str(a.attachmentId));
  const wanted = input.only ? all.filter(({ a }) => input.only!.includes(str(a.attachmentId)!)) : all;
  if (input.only && wanted.length !== input.only.length) {
    return fail("not_found", "some of those attachment ids aren't on this message; the read action lists them");
  }
  const files: Record<string, unknown>[] = [];
  for (const { a, inline } of wanted) {
    const aid = str(a.attachmentId)!;
    const name = typeof a.attachmentName === "string" && a.attachmentName ? a.attachmentName : `attachment-${aid}`;
    const bytes =
      inline && typeof a.cid === "string"
        ? await m.api.bytes({ method: "GET", path: `${base}/inline`, query: { contentId: a.cid, fileName: name } })
        : await m.api.bytes({ method: "GET", path: `${base}/attachments/${aid}` });
    files.push({ id: aid, name, inline, size: bytes.length, file: m.addFile(extOf(name), bytes) });
  }
  return done({ attachments: files });
}

/** A safe file extension from a name ("bin" when it has none). */
export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name);
  return m ? m[1].toLowerCase() : "bin";
}

export async function originalAction(m: MailCtx, input: In<"original">): Promise<Outcome> {
  const data = await m.api.call<{ content?: unknown }>({
    method: "GET",
    path: `/accounts/${m.acct.accountId}/messages/${input.message}/originalmessage`,
  });
  const content = typeof data?.content === "string" ? data.content : "";
  if (!content) return fail("not_found", "Zoho has no original for that message");
  return done({ file: m.addFile("eml", Buffer.from(content, "utf8")), size: Buffer.byteLength(content) });
}

// ── organize actions ────────────────────────────────────────────────────

const ZOHO_FLAG: Record<string, string> = { important: "important", follow_up: "followup", info: "info", none: "flag_not_set" };

async function update(m: MailCtx, body: Record<string, unknown>): Promise<void> {
  await m.api.call({ method: "PUT", path: `/accounts/${m.acct.accountId}/updatemessage`, json: body });
}

const idList = (xs: string[]) => xs.map(zid);

export async function organizeAction(m: MailCtx, input: ZohoMailInput): Promise<Outcome> {
  switch (input.action) {
    case "mark":
      await update(m, { mode: input.as === "read" ? "markAsRead" : "markAsUnread", messageId: idList(input.messages) });
      return done({ marked: input.messages.length, as: input.as });
    case "flag":
      await update(m, { mode: "setFlag", flagid: ZOHO_FLAG[input.flag], messageId: idList(input.messages) });
      return done({ flagged: input.messages.length, flag: input.flag });
    case "archive":
    case "unarchive":
      await update(m, { mode: input.action === "archive" ? "archiveMails" : "unArchiveMails", messageId: idList(input.messages) });
      return done({ [input.action === "archive" ? "archived" : "unarchived"]: input.messages.length });
    case "spam":
    case "not_spam":
      await update(m, { mode: input.action === "spam" ? "moveToSpam" : "markNotSpam", messageId: idList(input.messages) });
      return done({ [input.action === "spam" ? "marked_spam" : "marked_not_spam"]: input.messages.length });
    case "move": {
      const f = findFolder(await listFolders(m), input.to_folder);
      if (!f) return noFolder(input.to_folder);
      await update(m, { mode: "moveMessage", destfolderId: zid(f.id), messageId: idList(input.messages) });
      return done({ moved: input.messages.length, to_folder: { id: f.id, path: f.path } });
    }
    case "label": {
      if (!input.add?.length && !input.remove?.length && !input.remove_all) {
        return fail("invalid_request", "say which labels to add or remove (add, remove or remove_all)");
      }
      if (input.remove_all) await update(m, { mode: "removeAllLabels", messageId: idList(input.messages) });
      if (input.remove?.length) await update(m, { mode: "removeLabel", labelId: idList(input.remove), messageId: idList(input.messages) });
      if (input.add?.length) await update(m, { mode: "applyLabel", labelId: idList(input.add), messageId: idList(input.messages) });
      return done({ messages: input.messages.length, added: input.add ?? [], removed: input.remove_all ? "all" : (input.remove ?? []) });
    }
    case "trash": {
      // A move into Trash, never a delete: it can't be permanent, wherever
      // the messages are now.
      const trash = (await listFolders(m)).find((f) => f.type === "Trash");
      if (!trash) return fail("unknown_folder", "this mailbox has no Trash folder");
      await update(m, { mode: "moveMessage", destfolderId: zid(trash.id), messageId: idList(input.messages) });
      return done({ moved_to_trash: input.messages.length });
    }
    case "create_folder": {
      let parentFolderId: ReturnType<typeof zid> | undefined;
      if (input.parent) {
        const p = findFolder(await listFolders(m), input.parent);
        if (!p) return noFolder(input.parent);
        parentFolderId = zid(p.id);
      }
      const data = await m.api.call<Raw>({
        method: "POST",
        path: `/accounts/${m.acct.accountId}/folders`,
        json: { folderName: input.name, ...(parentFolderId ? { parentFolderId } : {}) },
      });
      return done({ folder: { id: str(data?.folderId), path: (str(data?.path) ?? input.name).replace(/^\/+/, "") } });
    }
    case "rename_folder":
    case "move_folder": {
      const folders = await listFolders(m);
      const f = findFolder(folders, input.folder);
      if (!f) return noFolder(input.folder);
      if (input.action === "rename_folder") {
        await m.api.call({ method: "PUT", path: `/accounts/${m.acct.accountId}/folders/${f.id}`, json: { mode: "rename", folderName: input.name } });
        return done({ folder: { id: f.id }, renamed_to: input.name });
      }
      const p = findFolder(folders, input.parent);
      if (!p) return noFolder(input.parent);
      await m.api.call({ method: "PUT", path: `/accounts/${m.acct.accountId}/folders/${f.id}`, json: { mode: "move", parentFolderId: zid(p.id) } });
      return done({ folder: { id: f.id }, moved_under: { id: p.id, path: p.path } });
    }
    case "create_label": {
      const data = await m.api.call<Raw>({
        method: "POST",
        path: `/accounts/${m.acct.accountId}/labels`,
        json: { displayName: input.name, ...(input.color ? { color: input.color } : {}) },
      });
      return done({ label: { id: str(data?.labelId) ?? str(data?.tagId), name: input.name } });
    }
    case "update_label":
      if (input.name === undefined && input.color === undefined) return fail("invalid_request", "give a new name or color");
      await m.api.call({
        method: "PUT",
        path: `/accounts/${m.acct.accountId}/labels/${input.label}`,
        json: { ...(input.name ? { displayName: input.name } : {}), ...(input.color ? { color: input.color } : {}) },
      });
      return done({ label: { id: input.label }, updated: true });
    case "delete_label":
      await m.api.call({ method: "DELETE", path: `/accounts/${m.acct.accountId}/labels/${input.label}` });
      return done({ label: { id: input.label }, deleted: true });
    case "out_of_office":
      return outOfOffice(m, input);
    case "clear_out_of_office":
      if (m.acct.vacation.length === 0) return done({ out_of_office: { on: false }, changed: false });
      await m.api.call({ method: "PUT", path: `/accounts/${m.acct.accountId}`, json: { mode: "deleteVacationReply" } });
      return done({ out_of_office: { on: false }, changed: true });
    case "set_signature": {
      if ((input.text === undefined) === (input.html === undefined)) return fail("invalid_request", "give the signature as text or html (one of them)");
      const content = input.html ?? (input.text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
      const position = input.position === "above_quote" ? 1 : 0;
      // Never assignUsers: a signature here is only ever the person's own.
      const data = await m.api.call<Raw>({
        method: input.id ? "PUT" : "POST",
        path: "/accounts/signature",
        json: { name: input.name, content, position, ...(input.id ? { id: zid(input.id) } : {}) },
      });
      return done({ signature: { id: str(data?.id) ?? input.id ?? null, name: input.name }, [input.id ? "updated" : "added"]: true });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}

const AUDIENCE: Record<string, number> = { everyone: 0, inside: 1, outside: 2, outside_contacts: 3, outside_non_contacts: 4 };
const AUDIENCE_LABEL: Record<string, string> = {
  everyone: "Everyone who writes in",
  inside: "Senders inside the organisation",
  outside: "Senders outside the organisation",
  outside_contacts: "Senders outside the organisation who are in the contacts",
  outside_non_contacts: "Senders outside the organisation who aren't in the contacts",
};

async function outOfOffice(m: MailCtx, input: In<"out_of_office">): Promise<Outcome> {
  const from = parseTimeIn(input.from, input.time_zone, "from");
  if (from.ok === false) return fail("bad_time", from.error);
  const to = parseTimeIn(input.to, input.time_zone, "to");
  if (to.ok === false) return fail("bad_time", to.error);
  if (to.ms <= from.ms) return fail("bad_time", "to must be after from");
  if (to.ms <= m.now()) return fail("bad_time", "to is already past");
  // Zoho reads these on the account's own clock.
  const zz = m.acct.zohoTimeZone && zoneOk(m.acct.zohoTimeZone) ? m.acct.zohoTimeZone : "UTC";
  const existing = m.acct.vacation[0];
  // The reply goes to whoever writes in: held for the person when it answers senders outside.
  const audience = input.audience ?? "everyone";
  const held = await m.outside?.check({
    what: "Out-of-office reply",
    recipients: [{ kind: "Answers", address: AUDIENCE_LABEL[audience] ?? audience, outside: audience !== "inside" }],
    parts: [
      { label: "From", text: formatTime(from.ms, m.zone) },
      { label: "Until", text: formatTime(to.ms, m.zone) },
      { label: "Subject", text: input.subject },
      { label: "Text", text: input.text },
    ],
  });
  if (held) return held;
  const vacationResponse: Record<string, unknown> = {
    subject: input.subject,
    content: textToHtml(input.text),
    fromDate: zohoClock(from.ms, zz),
    toDate: zohoClock(to.ms, zz),
    sendingInt: 0,
    sendToInt: AUDIENCE[input.audience ?? "everyone"],
    ...(existing && str(existing.vacationId) ? { vacationId: zid(str(existing.vacationId)!) } : {}),
  };
  await m.api.call({
    method: "PUT",
    path: `/accounts/${m.acct.accountId}`,
    json: { mode: existing ? "updateVacationReply" : "addVacationReply", vacationResponse },
  });
  return done({
    out_of_office: { on: true, from: formatTime(from.ms, m.zone), to: formatTime(to.ms, m.zone), audience: input.audience ?? "everyone" },
    ...timesNote(m),
  });
}

export { timesNote, mailbox, headersOf };
