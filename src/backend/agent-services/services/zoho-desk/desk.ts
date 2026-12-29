/**
 * zoho-desk/desk.ts — what each action does in the person's Desk.
 *
 * - Reading never changes anything.
 * - Every change names one record. Deleting only ever moves a record to
 *   Desk's Recycle Bin; nothing here empties it or deletes for good.
 * - Anything a customer sees (an email reply, a public comment or
 *   attachment, a chat message, Desk's own email about a closure or a
 *   resolution, a published article) needs Work and reply, waits for the
 *   person's approval while the instance requires it, and counts against the
 *   hourly cap. At Work, Desk is told not to send its closure and resolution
 *   emails.
 */

import { fail, type OutsideSendGate, type ServiceResult } from "../../engine/types.js";
import type { OutsideSend, OutsideSendRecipient } from "../../outside-sends/describe.js";
import { domainOf, plainAddress } from "../../zoho/domains.js";
import { htmlToText } from "../zoho-mail/mail-text.js";
import type { SendLog } from "../../zoho/send-log.js";
import { ZohoError, type DeskApi } from "./desk-api.js";
import { GET_PATHS, LEVELS, LIST_PATHS, RELATED_PATHS, SEARCH_PATHS, type In, type Level, type ZohoDeskInput } from "./input.js";

/** Desk's own limit on one attachment. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The most this service downloads in one go. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

export interface DeskCtx {
  api: DeskApi;
  userId: string;
  level: string;
  requestCap: number;
  requestsUsed: () => number;
  /** What reaches customers, per person per hour. */
  replyCap: number;
  replies: SendLog;
  /** Files sent with the request, in the order given. */
  sentFiles: { bytes: Buffer; name: string; slot: string }[];
  /** The person's own domain and the ones an admin listed: inside the organisation. */
  insideDomains: readonly string[];
  /** Sends that reach outside the organisation (ServiceContext.outside). */
  outside?: OutsideSendGate;
  now: () => number;
  /** Adds an output file; returns its place in the answer's files. */
  addFile: (ext: string, bytes: Buffer) => number;
}

export type Outcome = { ok: true; result: unknown } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: unknown): Outcome => ({ ok: true, result });

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Json[]) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

const atLeast = (have: string, need: Level) => LEVELS.indexOf(have as Level) >= LEVELS.indexOf(need);
/** Refused when the person's level is below `need`, saying what it was for. */
function needs(m: DeskCtx, need: Level, what: string): Outcome | null {
  if (atLeast(m.level, need)) return null;
  return fail("not_allowed", `${what} needs the ${need === "work_reply" ? "Work and reply" : "Work"} level; this person is at ${m.level === "work" ? "Work" : "Read"}`);
}

export async function runAction(m: DeskCtx, input: ZohoDeskInput): Promise<Outcome> {
  switch (input.action) {
    case "me":
      return me(m);
    case "list":
      return listOf(m, input);
    case "get":
      return getOne(m, input);
    case "search":
      return search(m, input);
    case "related":
      return related(m, input);
    case "thread":
      return thread(m, input);
    case "article":
      return article(m, input);
    case "download":
      return download(m, input);
    case "from_addresses":
      return fromAddresses(m, input);
    case "create":
      return create(m, input);
    case "update":
      return update(m, input);
    case "comment":
      return comment(m, input);
    case "update_comment":
      return updateComment(m, input);
    case "attach":
      return attach(m, input);
    case "tag":
    case "untag":
      return tag(m, input);
    case "add_time":
      return addTime(m, input);
    case "update_time":
      return updateTime(m, input);
    case "timer":
      return timer(m, input);
    case "resolution":
      return resolution(m, input);
    case "follow":
    case "unfollow":
      return follow(m, input);
    case "move":
      return move(m, input);
    case "request_approval":
      return requestApproval(m, input);
    case "answer_approval":
      return answerApproval(m, input);
    case "transition":
      return transition(m, input);
    case "draft_reply":
      return draftReply(m, input);
    case "link":
    case "unlink":
      return link(m, input);
    case "delete":
      return trash(m, input);
    case "restore":
      return restore(m, input);
    case "write_article":
      return writeArticle(m, input);
    case "reply":
      return reply(m, input);
    case "chat_message":
      return chatMessage(m, input);
  }
}

// ── read ────────────────────────────────────────────────────────────────

async function me(m: DeskCtx): Promise<Outcome> {
  const u = await m.api.call({ method: "GET", path: "/myinfo", query: { include: "profile,role,associatedDepartments" } });
  return done({
    id: str(u.id),
    name: str(u.name),
    email: str(u.emailId),
    role: str((u.role as Json | undefined)?.name),
    profile: str((u.profile as Json | undefined)?.name),
    time_zone: str(u.timeZone),
    departments: list(u.associatedDepartments).map((d) => ({ id: str(d.id), name: str(d.name) })),
    level: m.level,
    requests_per_day: m.requestCap,
    requests_left_today: Math.max(0, m.requestCap - m.requestsUsed()),
    ...(m.level === "work_reply" ? { customer_sends_per_hour: m.replyCap } : {}),
  });
}

type Params = Record<string, string | number | boolean> | undefined;

async function listOf(m: DeskCtx, input: In<"list">): Promise<Outcome> {
  if ((input.kind === "fields" || input.kind === "views") && !input.params?.module) {
    return fail("invalid_request", `${input.kind} needs params.module, e.g. {"module":"tickets"}`);
  }
  const r = await m.api.call({ method: "GET", path: LIST_PATHS[input.kind], query: input.params });
  return done({ kind: input.kind, ...r });
}

async function getOne(m: DeskCtx, input: In<"get">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: `${GET_PATHS[input.kind]}/${input.id}`, query: input.params });
  return done({ kind: input.kind, record: r });
}

async function search(m: DeskCtx, input: In<"search">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: SEARCH_PATHS[input.kind], query: input.params });
  return done({ kind: input.kind, ...r });
}

/** Lists Desk won't give without saying how many. */
const DEFAULT_LIMITS: Record<string, number> = { threads: 100, conversations: 100, comments: 100, messages: 50 };

async function related(m: DeskCtx, input: In<"related">): Promise<Outcome> {
  const lists = RELATED_PATHS[input.kind] as Record<string, string>;
  const seg = lists[input.what];
  if (!seg) return fail("invalid_request", `${input.kind} has no "${input.what}"; it has ${Object.keys(lists).join(", ")}`);
  const base = (GET_PATHS as Record<string, string>)[input.kind];
  const params: Params = { ...(DEFAULT_LIMITS[input.what] ? { limit: DEFAULT_LIMITS[input.what] } : {}), ...input.params };
  const r = await m.api.call({ method: "GET", path: `${base}/${input.id}/${seg}`, query: params });
  return done({ kind: input.kind, id: input.id, what: input.what, ...r });
}

async function thread(m: DeskCtx, input: In<"thread">): Promise<Outcome> {
  const r = await m.api.call({
    method: "GET",
    path: `/tickets/${input.ticket}/threads/${input.thread}`,
    query: input.plain_text === false ? undefined : { include: "plainText" },
  });
  return done({ thread: r });
}

async function article(m: DeskCtx, input: In<"article">): Promise<Outcome> {
  const path = input.locale ? `/articles/${input.article}/translations/${input.locale}` : `/articles/${input.article}`;
  return done({ article: await m.api.call({ method: "GET", path }) });
}

/** The file addresses Desk hands out: attachments' content and threads' whole text. */
const FILE_PATH = /^\/api\/v1\/[A-Za-z0-9_/-]+\/(content|fullContent|originalContent)$|^\/api\/v1\/im\/sessions\/\d+\/attachments\/\d+$/;

/** A safe extension for an output file, from the name Desk gives. */
function extOf(disposition: string | null, type: string | null): string {
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? "")?.[1] ?? "";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  if (/^[a-z0-9]{1,8}$/.test(ext)) return ext;
  if (type?.startsWith("text/html")) return "html";
  if (type?.startsWith("text/plain")) return "txt";
  return "bin";
}

async function download(m: DeskCtx, input: In<"download">): Promise<Outcome> {
  let url: URL;
  try {
    url = new URL(input.href);
  } catch {
    return fail("invalid_request", "href must be a file address from an answer");
  }
  if (url.origin !== m.api.host || !FILE_PATH.test(url.pathname)) {
    return fail("invalid_request", "href must be a file address on this person's Desk, as an answer gave it (an attachment's href, or a thread's fullContentURL)");
  }
  const query = Object.fromEntries([...url.searchParams].filter(([k]) => k !== "orgId"));
  const got = await m.api.bytes({ method: "GET", path: url.pathname.slice("/api/v1".length), query }, MAX_DOWNLOAD_BYTES);
  return done({ file: m.addFile(extOf(got.disposition, got.type), got.bytes), size: got.bytes.byteLength });
}

interface FromAddress {
  address: string;
  name: string | null;
  default: boolean;
}

async function replyAddresses(m: DeskCtx, department: string): Promise<FromAddress[]> {
  const r = await m.api.call({ method: "GET", path: "/mailReplyAddress", query: { departmentId: department, isActive: true, limit: 100 } });
  return list(r.data)
    .map((a) => ({ address: plainAddress(str(a.address) ?? "") ?? "", name: str(a.displayName), default: a.isDepartmentDefault === true }))
    .filter((a) => a.address !== "");
}

async function fromAddresses(m: DeskCtx, input: In<"from_addresses">): Promise<Outcome> {
  return done({ department: input.department, from_addresses: await replyAddresses(m, input.department), customer_sends_per_hour: m.replyCap });
}

// ── reaching customers ──────────────────────────────────────────────────

const outsideOf = (m: DeskCtx) => (a: string) => !m.insideDomains.includes(domainOf(a));

/** Everyone a ticket's public side reaches: its contact and its secondary contacts (by address when Desk has one). */
async function ticketAudience(m: DeskCtx, ticket: string): Promise<{ ticket: Json; recipients: OutsideSendRecipient[] }> {
  const t = await m.api.call({ method: "GET", path: `/tickets/${ticket}`, query: { include: "contacts" } });
  const isOutside = outsideOf(m);
  const addr = plainAddress(str(t.email) ?? "") ?? plainAddress(str((t.contact as Json | undefined)?.email) ?? "");
  const recipients: OutsideSendRecipient[] = addr
    ? [{ kind: "Contact", address: addr, outside: isOutside(addr) }]
    : [{ kind: "Contact", address: "The ticket's contact (Desk has no email address for them)", outside: true }];
  const secondary = (Array.isArray(t.secondaryContacts) ? t.secondaryContacts : []).map(str).filter((x): x is string => x !== null && /^\d{1,30}$/.test(x));
  if (secondary.length > 0) {
    const r = await m.api.call({ method: "GET", path: "/contacts/contactsByIds", query: { ids: secondary.slice(0, 20).join(",") } });
    const found = list(r.data);
    for (const c of found) {
      const a = plainAddress(str(c.email) ?? "");
      recipients.push(a ? { kind: "Secondary contact", address: a, outside: isOutside(a) } : { kind: "Secondary contact", address: "A secondary contact with no email address", outside: true });
    }
    if (secondary.length > found.length) recipients.push({ kind: "Secondary contact", address: `${secondary.length - found.length} more secondary contacts`, outside: true });
  }
  return { ticket: t, recipients };
}

const ticketLabel = (t: Json, id: string) => `#${str(t.ticketNumber) ?? id}${str(t.subject) ? ` ${str(t.subject)}` : ""}`;

/**
 * Something a customer sees: held for the person's approval while the
 * instance requires it, then under the hourly cap, then done. A clear
 * refusal from Desk gives its place under the cap back; an unclear failure
 * keeps it (it may have gone out).
 */
async function reachOut(m: DeskCtx, send: OutsideSend, go: () => Promise<Outcome>): Promise<Outcome> {
  if (m.outside) {
    const held = await m.outside.check(send);
    if (held) return held;
  }
  const at = m.now();
  if (!m.replies.reserve(m.userId, m.replyCap, at)) {
    const free = m.replies.nextFree(m.userId, at);
    return fail("send_limit", `this person's agents have reached customers ${m.replyCap} times from Desk in the last hour, the most this instance allows; nothing was sent`, {
      customer_sends_per_hour: m.replyCap,
      ...(free ? { next_free: new Date(free).toISOString() } : {}),
    });
  }
  try {
    const out = await go();
    if (!out.ok) m.replies.release(m.userId, at);
    return out;
  } catch (err) {
    if (err instanceof ZohoError && err.kind !== "unavailable") m.replies.release(m.userId, at);
    throw err;
  }
}

const shownText = (content: string, type: string | undefined) => (type === "html" ? htmlToText(content) : content);
const textParts = (content: string, type: string | undefined) => [
  { label: "Text", text: shownText(content, type) },
  ...(type === "html" ? [{ label: "Written as HTML", text: content }] : []),
];

const fileForm = (f: { bytes: Buffer; name: string }) => {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(f.bytes)]), f.name);
  return form;
};

/** Uploads each sent file to Desk, giving an id each for a comment, reply or draft. */
async function uploads(m: DeskCtx): Promise<string[]> {
  const ids: string[] = [];
  for (const f of m.sentFiles) {
    const r = await m.api.call({ method: "POST", path: "/uploads", form: fileForm(f) });
    const fid = str(r.id);
    if (!fid) throw new ZohoError("unavailable", "Desk didn't say where it kept a file", null);
    ids.push(fid);
  }
  return ids;
}

function tooBig(m: DeskCtx): Outcome | null {
  return m.sentFiles.some((f) => f.bytes.byteLength > MAX_FILE_BYTES) ? fail("too_large", "Desk takes files up to 20 MB each") : null;
}

const files = (m: DeskCtx) => m.sentFiles.map((f) => ({ slot: f.slot, name: f.name }));

// ── work ────────────────────────────────────────────────────────────────

async function create(m: DeskCtx, input: In<"create">): Promise<Outcome> {
  const r = await m.api.call({ method: "POST", path: GET_PATHS[input.kind], json: input.fields });
  return done({
    created: true,
    kind: input.kind,
    id: str(r.id),
    ...(input.kind === "tickets" ? { ticket_number: str(r.ticketNumber), note: "Desk runs the organisation's own rules on a new ticket (it may acknowledge it to the contact by email)." } : {}),
  });
}

async function update(m: DeskCtx, input: In<"update">): Promise<Outcome> {
  if (input.notify_contact !== undefined && input.kind !== "tickets") return fail("invalid_request", "notify_contact is for tickets");
  // A chat can be taken on or handed to a colleague; handing it to a bot would have the bot talk to the customer.
  if (input.kind === "chats" && Object.keys(input.fields).some((k) => k !== "agentId" && k !== "status")) {
    return fail("invalid_request", "a chat's update takes agentId and status only");
  }
  const path = `${(GET_PATHS as Record<string, string>)[input.kind]}/${input.id}`;
  const change = () => m.api.call({ method: "PATCH", path, json: input.fields, query: input.kind === "tickets" ? { disableClosureNotification: input.notify_contact !== true } : undefined });
  if (input.kind === "tickets" && input.notify_contact) {
    const refused = needs(m, "work_reply", "letting Desk email the contact about the closure");
    if (refused) return refused;
    const { ticket, recipients } = await ticketAudience(m, input.id);
    return reachOut(
      m,
      {
        what: "Desk's closure email",
        recipients,
        parts: [
          { label: "Ticket", text: ticketLabel(ticket, input.id) },
          { label: "What happens", text: "If this change closes the ticket, Desk sends the contact its closure email." },
          { label: "Changes", text: JSON.stringify(input.fields, null, 2) },
        ],
      },
      async () => {
        await change();
        return done({ updated: true, kind: input.kind, id: input.id, closure_email: "allowed" });
      },
    );
  }
  await change();
  return done({ updated: true, kind: input.kind, id: input.id });
}

const basePath = (kind: string) => (GET_PATHS as Record<string, string>)[kind];

async function comment(m: DeskCtx, input: In<"comment">): Promise<Outcome> {
  if (input.public && input.kind !== "tickets") return fail("invalid_request", "only ticket comments can be public");
  const big = tooBig(m);
  if (big) return big;
  const post = async () => {
    const attachmentIds = m.sentFiles.length > 0 ? await uploads(m) : [];
    const r = await m.api.call({
      method: "POST",
      path: `${basePath(input.kind)}/${input.id}/comments`,
      json: {
        content: input.content,
        contentType: input.content_type ?? "plainText",
        ...(input.kind === "tickets" ? { isPublic: input.public === true } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      },
    });
    return done({ added: true, comment: str(r.id), public: input.public === true });
  };
  if (!input.public) return post();
  const refused = needs(m, "work_reply", "a public comment");
  if (refused) return refused;
  const { ticket, recipients } = await ticketAudience(m, input.id);
  return reachOut(
    m,
    { what: "Public comment on a Desk ticket", recipients, parts: [{ label: "Ticket", text: ticketLabel(ticket, input.id) }, ...textParts(input.content, input.content_type)], files: files(m) },
    post,
  );
}

async function updateComment(m: DeskCtx, input: In<"update_comment">): Promise<Outcome> {
  const path = `${basePath(input.kind)}/${input.id}/comments/${input.comment}`;
  const patch = async () => {
    await m.api.call({ method: "PATCH", path, json: { content: input.content, contentType: input.content_type ?? "plainText" } });
    return done({ updated: true, comment: input.comment });
  };
  if (input.kind !== "tickets") return patch();
  const existing = await m.api.call({ method: "GET", path });
  if (existing.isPublic !== true) return patch();
  const refused = needs(m, "work_reply", "changing a public comment");
  if (refused) return refused;
  const { ticket, recipients } = await ticketAudience(m, input.id);
  return reachOut(
    m,
    { what: "Changed public comment on a Desk ticket", recipients, parts: [{ label: "Ticket", text: ticketLabel(ticket, input.id) }, ...textParts(input.content, input.content_type)] },
    patch,
  );
}

async function attach(m: DeskCtx, input: In<"attach">): Promise<Outcome> {
  if (input.public && input.kind !== "tickets") return fail("invalid_request", "only ticket attachments can be public");
  const big = tooBig(m);
  if (big) return big;
  const post = async () => {
    const ids: Array<string | null> = [];
    for (const f of m.sentFiles) {
      try {
        const r = await m.api.call({
          method: "POST",
          path: `${basePath(input.kind)}/${input.id}/attachments`,
          form: fileForm(f),
          query: input.kind === "tickets" ? { isPublic: input.public === true } : undefined,
        });
        ids.push(str(r.id));
      } catch (err) {
        if (ids.length === 0) throw err;
        // Some are attached already (and, if public, seen): say which, rather than fail the whole.
        return done({
          attached: true,
          partly: true,
          attachments: ids,
          not_attached: m.sentFiles.slice(ids.length).map((x) => x.name),
          ...(err instanceof ZohoError && err.detail ? { zoho_says: err.detail } : {}),
          public: input.public === true,
        });
      }
    }
    return done({ attached: true, attachments: ids, public: input.public === true });
  };
  if (!input.public) return post();
  const refused = needs(m, "work_reply", "a public attachment");
  if (refused) return refused;
  const { ticket, recipients } = await ticketAudience(m, input.id);
  return reachOut(m, { what: "Public attachment on a Desk ticket", recipients, parts: [{ label: "Ticket", text: ticketLabel(ticket, input.id) }], files: files(m) }, post);
}

async function tag(m: DeskCtx, input: In<"tag"> | In<"untag">): Promise<Outcome> {
  await m.api.call({ method: "POST", path: `/tickets/${input.ticket}/${input.action === "tag" ? "associateTag" : "dissociateTag"}`, json: { tags: input.tags } });
  return done({ [input.action === "tag" ? "tagged" : "untagged"]: true, ticket: input.ticket, tags: input.tags });
}

async function addTime(m: DeskCtx, input: In<"add_time">): Promise<Outcome> {
  const r = await m.api.call({ method: "POST", path: `${basePath(input.kind)}/${input.id}/timeEntry`, json: input.fields });
  return done({ added: true, entry: str(r.id) });
}

async function updateTime(m: DeskCtx, input: In<"update_time">): Promise<Outcome> {
  await m.api.call({ method: "PATCH", path: `${basePath(input.kind)}/${input.id}/timeEntry/${input.entry}`, json: input.fields });
  return done({ updated: true, entry: input.entry });
}

async function timer(m: DeskCtx, input: In<"timer">): Promise<Outcome> {
  const r = await m.api.call({ method: "POST", path: `${basePath(input.kind)}/${input.id}/timer`, query: { action: input.timer.toUpperCase() } });
  return done({ timer: input.timer, ...r });
}

async function resolution(m: DeskCtx, input: In<"resolution">): Promise<Outcome> {
  const patch = async () => {
    await m.api.call({ method: "PATCH", path: `/tickets/${input.ticket}/resolution`, json: { content: input.content, isNotifyContact: input.notify_contact === true } });
    return done({ updated: true, ticket: input.ticket, contact_notified: input.notify_contact === true });
  };
  if (!input.notify_contact) return patch();
  const refused = needs(m, "work_reply", "emailing the resolution to the contact");
  if (refused) return refused;
  const { ticket, recipients } = await ticketAudience(m, input.ticket);
  return reachOut(m, { what: "Desk's resolution email", recipients, parts: [{ label: "Ticket", text: ticketLabel(ticket, input.ticket) }, { label: "Resolution", text: input.content }] }, patch);
}

async function follow(m: DeskCtx, input: In<"follow"> | In<"unfollow">): Promise<Outcome> {
  const me = str((await m.api.call({ method: "GET", path: "/myinfo" })).id);
  if (!me) throw new ZohoError("unavailable", "Desk didn't say who this person is", null);
  await m.api.call({ method: "POST", path: `${basePath(input.kind)}/${input.id}/${input.action === "follow" ? "addFollowers" : "removeFollowers"}`, json: { followerIds: [me] } });
  return done({ [input.action === "follow" ? "following" : "unfollowed"]: true, kind: input.kind, id: input.id });
}

async function move(m: DeskCtx, input: In<"move">): Promise<Outcome> {
  await m.api.call({ method: "POST", path: `/tickets/${input.ticket}/move`, json: { departmentId: input.department } });
  return done({ moved: true, ticket: input.ticket, department: input.department });
}

async function requestApproval(m: DeskCtx, input: In<"request_approval">): Promise<Outcome> {
  const r = await m.api.call({
    method: "POST",
    path: `/tickets/${input.ticket}/approvals`,
    json: { approverIds: input.approvers, subject: input.subject, ...(input.description ? { description: input.description } : {}) },
  });
  return done({ requested: true, approval: str(r.id) });
}

async function answerApproval(m: DeskCtx, input: In<"answer_approval">): Promise<Outcome> {
  await m.api.call({ method: "PATCH", path: `/tickets/${input.ticket}/approvals/${input.approval}`, json: { status: input.answer } });
  return done({ answered: true, approval: input.approval, answer: input.answer });
}

/** Anything but an outright false (or nothing) counts as shown to the customer. */
const shown = (v: unknown) => v !== undefined && v !== null && v !== false && v !== "false";

/** A reply's addresses, one plain address each; null when any piece isn't one (so nothing slips past the card). */
function plainList(v: unknown): string[] | null {
  if (v === undefined || v === null || v === "") return [];
  if (typeof v !== "string") return null;
  const out: string[] = [];
  for (const piece of v.split(/[,;]/)) {
    if (!piece.trim()) continue;
    const a = plainAddress(piece.trim());
    if (!a) return null;
    out.push(a);
  }
  return out;
}

async function transition(m: DeskCtx, input: In<"transition">): Promise<Outcome> {
  const parts = { ...(input.parts ?? {}) } as Record<string, Json>;
  const reply = parts.REPLY;
  const notifies = parts.RESOLUTION ? shown(parts.RESOLUTION.toNotifyContactForResolution) : false;
  const commentPublic = parts.COMMENT ? shown(parts.COMMENT.isPublicComment) || shown(parts.COMMENT.isPublic) : false;
  const uploadsIn = parts.ATTACHMENT?.uploads;
  if (parts.ATTACHMENT && uploadsIn !== undefined && !Array.isArray(uploadsIn)) return fail("invalid_request", "ATTACHMENT.uploads is a list of {id, isPublic}");
  const publicFiles = list(uploadsIn).some((u) => shown(u.isPublic));
  // Said outright to Desk, so nothing rests on its defaults.
  if (parts.RESOLUTION) parts.RESOLUTION = { ...parts.RESOLUTION, toNotifyContactForResolution: notifies };
  if (parts.COMMENT) {
    const { isPublic: _ignored, ...rest } = parts.COMMENT;
    parts.COMMENT = { ...rest, isPublicComment: commentPublic };
  }
  if (parts.ATTACHMENT && Array.isArray(uploadsIn)) parts.ATTACHMENT = { ...parts.ATTACHMENT, uploads: list(uploadsIn).map((u) => ({ ...u, isPublic: shown(u.isPublic) })) };
  let to: string[] = [];
  let cc: string[] = [];
  let bcc: string[] = [];
  if (reply) {
    const lists = [plainList(reply.to), plainList(reply.cc), plainList(reply.bcc)];
    if (lists.some((x) => x === null)) return fail("invalid_request", "REPLY's to, cc and bcc must be plain email addresses separated by commas");
    [to, cc, bcc] = lists as string[][];
    if (str(reply.channel) === "FORUMS") return fail("not_allowed", "the community forum isn't offered");
    parts.REPLY = { ...reply, to: to.join(","), cc: cc.join(","), bcc: bcc.join(",") };
  }
  const perform = async () => {
    const r = await m.api.call({ method: "POST", path: `/tickets/${input.ticket}/transitions/${input.transition}/perform`, json: parts });
    return done({ performed: true, ticket: input.ticket, transition: input.transition, ...r });
  };
  if (!reply && !notifies && !publicFiles && !commentPublic) return perform();
  const refused = needs(m, "work_reply", "a step that replies to, notifies or shows something to the customer");
  if (refused) return refused;
  const { ticket, recipients: contact } = await ticketAudience(m, input.ticket);
  const isOutside = outsideOf(m);
  const replyTo = [
    ...to.map((a) => ({ kind: "To", address: a, outside: isOutside(a) })),
    ...cc.map((a) => ({ kind: "Cc", address: a, outside: isOutside(a) })),
    ...bcc.map((a) => ({ kind: "Bcc", address: a, outside: isOutside(a) })),
  ];
  // The contact sees the resolution, a public comment or public files, and gets a reply that names no one.
  const toContact = notifies || commentPublic || publicFiles || (reply !== undefined && to.length === 0);
  const fileIds = [...list(uploadsIn).map((u) => str(u.id)), ...(Array.isArray(reply?.uploads) ? (reply!.uploads as unknown[]).map(str) : [])].filter(Boolean);
  return reachOut(
    m,
    {
      what: "Desk process step",
      ...(reply && str(reply.fromEmailAddress) ? { from: str(reply.fromEmailAddress)! } : {}),
      recipients: [...replyTo, ...(toContact ? contact : [])],
      parts: [
        { label: "Ticket", text: ticketLabel(ticket, input.ticket) },
        { label: "Step", text: input.transition },
        ...(reply && str(reply.content) ? textParts(str(reply.content)!, reply.contentType === "html" ? "html" : undefined).map((p) => ({ ...p, label: `Reply ${p.label.toLowerCase()}` })) : []),
        ...(notifies && str(parts.RESOLUTION.content) ? [{ label: "Resolution emailed to the contact", text: str(parts.RESOLUTION.content)! }] : []),
        ...(commentPublic && str(parts.COMMENT.content) ? [{ label: "Public comment", text: str(parts.COMMENT.content)! }] : []),
        ...(fileIds.length > 0 ? [{ label: "Files already in Desk", text: fileIds.join(", ") }] : []),
      ],
    },
    perform,
  );
}

const joined = (a: string[] | undefined) => (a && a.length > 0 ? a.map((x) => plainAddress(x)!).join(",") : undefined);

/** The address the customer last wrote to on this ticket, else the department's usual reply address (when the level can read them). */
async function defaultFrom(m: DeskCtx, ticket: string, departmentId: string | null): Promise<string | null> {
  const r = await m.api.call({ method: "GET", path: `/tickets/${ticket}/threads`, query: { limit: 50 } });
  for (const t of list(r.data)) {
    if (t.direction !== "in" || t.channel !== "EMAIL") continue;
    const to = String(t.to ?? "")
      .split(",")
      .map((a) => plainAddress(a.trim()))
      .find((a): a is string => a !== null && !outsideOf(m)(a));
    if (to) return to;
  }
  if (departmentId && atLeast(m.level, "work_reply")) {
    const all = await replyAddresses(m, departmentId);
    return (all.find((a) => a.default) ?? all[0])?.address ?? null;
  }
  return null;
}

async function draftReply(m: DeskCtx, input: In<"draft_reply">): Promise<Outcome> {
  const big = tooBig(m);
  if (big) return big;
  const channel = input.channel ?? "EMAIL";
  if (channel === "FORUMS") return fail("not_allowed", "the community forum isn't offered");
  let from = input.from ? plainAddress(input.from) : null;
  if (!from && channel === "EMAIL") {
    const t = await m.api.call({ method: "GET", path: `/tickets/${input.ticket}` });
    from = await defaultFrom(m, input.ticket, str(t.departmentId));
    if (!from) return fail("invalid_request", "give from: one of the department's reply addresses (the address the customer wrote to is one)");
  }
  const attachmentIds = m.sentFiles.length > 0 ? await uploads(m) : [];
  const body = {
    channel,
    content: input.content,
    contentType: input.content_type ?? "plainText",
    ...(from ? { fromEmailAddress: from } : {}),
    ...(joined(input.to) ? { to: joined(input.to) } : {}),
    ...(joined(input.cc) ? { cc: joined(input.cc) } : {}),
    ...(joined(input.bcc) ? { bcc: joined(input.bcc) } : {}),
    ...(input.in_reply_to ? { inReplyToThreadId: input.in_reply_to } : {}),
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
  };
  const r = input.draft
    ? await m.api.call({ method: "PATCH", path: `/tickets/${input.ticket}/draftReply/${input.draft}`, json: body })
    : await m.api.call({ method: "POST", path: `/tickets/${input.ticket}/draftReply`, json: body });
  return done({ drafted: true, ticket: input.ticket, draft: str(r.id) ?? input.draft ?? null, note: "It waits in Desk unsent, for the person to send from Desk." });
}

async function link(m: DeskCtx, input: In<"link"> | In<"unlink">): Promise<Outcome> {
  const on = input.action === "link";
  if (input.kind === "contacts" && input.to === "accounts") {
    await m.api.call({
      method: "POST",
      path: `/contacts/${input.id}/${on ? "associateAccounts" : "dissociateAccounts"}`,
      // Linked, the contact isn't shown the account's tickets in the help centre unless the person changes that in Desk.
      json: on ? { data: input.ids.map((id) => ({ id, isAccountTicketsViewable: false })) } : { ids: input.ids },
    });
  } else if (input.kind === "accounts" && input.to === "products") {
    await m.api.call({ method: "POST", path: `/accounts/${input.id}/associateProducts`, json: { ids: input.ids, associate: on } });
  } else {
    return fail("invalid_request", "link a contact to accounts, or an account to products");
  }
  return done({ [on ? "linked" : "unlinked"]: true, kind: input.kind, id: input.id, to: input.to, ids: input.ids });
}

/** What each kind's delete calls its list of ids. */
const TRASH_KEYS: Record<string, string> = {
  tickets: "ticketIds",
  contacts: "contactIds",
  accounts: "accountIds",
  products: "productIds",
  tasks: "entityIds",
  calls: "entityIds",
  events: "entityIds",
  articles: "ids",
};

async function trash(m: DeskCtx, input: In<"delete">): Promise<Outcome> {
  await m.api.call({ method: "POST", path: `${basePath(input.kind)}/moveToTrash`, json: { [TRASH_KEYS[input.kind]]: [input.id] } });
  return done({ deleted: true, kind: input.kind, id: input.id, note: "It's in Desk's Recycle Bin (list recycle_bin); restore brings it back while Desk keeps it." });
}

async function restore(m: DeskCtx, input: In<"restore">): Promise<Outcome> {
  await m.api.call({ method: "POST", path: "/recycleBin/restore", json: { ids: [input.id], isChildNeedToBeRestored: true } });
  return done({ restored: true, id: input.id });
}

/** Who a published article reaches, from its permission. */
function readers(permission: string | null): OutsideSendRecipient {
  if (permission === "AGENTS") return { kind: "Readers", address: "The organisation's Desk agents only", outside: false };
  if (permission === "REGISTEREDUSERS") return { kind: "Readers", address: "Everyone signed in to the help centre", outside: true };
  return { kind: "Readers", address: "Everyone who visits the help centre", outside: true };
}

async function writeArticle(m: DeskCtx, input: In<"write_article">): Promise<Outcome> {
  if (Object.keys(input.fields).some((k) => k === "status")) return fail("invalid_request", "give the article's status as status, not inside fields");
  const existing = input.article ? await m.api.call({ method: "GET", path: `/articles/${input.article}` }) : null;
  const wasPublished = existing ? str(existing.status) === "Published" : false;
  const status = input.status ?? (existing ? undefined : "Draft");
  // Unpublishing takes it away from readers: inside Work. Publishing, or changing what readers see, isn't.
  const showsReaders = status === "Published" || (wasPublished && status !== "Unpublished");
  const write = async () => {
    const json = { ...input.fields, ...(status ? { status } : {}) };
    const r = input.article
      ? await m.api.call({ method: "PATCH", path: `/articles/${input.article}`, json })
      : await m.api.call({ method: "POST", path: "/articles", json });
    return done({ written: true, article: str(r.id) ?? input.article ?? null, status: str(r.status) ?? status ?? null });
  };
  if (!showsReaders) return write();
  const refused = needs(m, "work_reply", wasPublished ? "changing a published article" : "publishing an article");
  if (refused) return refused;
  const permission = str(input.fields.permission) ?? (existing ? str(existing.permission) : null);
  const title = str(input.fields.title) ?? (existing ? str(existing.title) : null);
  const answer = str(input.fields.answer);
  return reachOut(
    m,
    {
      what: wasPublished ? "Change to a published help centre article" : "Help centre article",
      recipients: [readers(permission)],
      parts: [
        ...(title ? [{ label: "Title", text: title }] : []),
        ...(answer ? [{ label: "Text", text: htmlToText(answer) }] : []),
        { label: "Changes", text: JSON.stringify(input.fields, null, 2) },
      ],
    },
    write,
  );
}

// ── work and reply ──────────────────────────────────────────────────────

async function reply(m: DeskCtx, input: In<"reply">): Promise<Outcome> {
  const big = tooBig(m);
  if (big) return big;
  const channel = input.channel ?? "EMAIL";
  if (channel === "FORUMS") return fail("not_allowed", "the community forum isn't offered");
  const { ticket, recipients: contact } = await ticketAudience(m, input.ticket);
  const isOutside = outsideOf(m);
  const email = channel === "EMAIL";
  let from: string | null = null;
  let recipients: OutsideSendRecipient[];
  if (email) {
    from = input.from ? plainAddress(input.from) : await defaultFrom(m, input.ticket, str(ticket.departmentId));
    if (!from) return fail("invalid_request", "give from: one of the department's reply addresses (see from_addresses)");
    const to = input.to?.map((a) => plainAddress(a)!) ?? contact.flatMap((c) => (plainAddress(c.address) ? [c.address] : []));
    if (to.length === 0) return fail("no_address", "the ticket's contact has no email address; give to");
    if (input.forward && !input.to) return fail("invalid_request", "a forward needs to");
    recipients = [
      ...to.map((a) => ({ kind: "To", address: a, outside: isOutside(a) })),
      ...(input.cc ?? []).map((a) => plainAddress(a)!).map((a) => ({ kind: "Cc", address: a, outside: isOutside(a) })),
      ...(input.bcc ?? []).map((a) => plainAddress(a)!).map((a) => ({ kind: "Bcc", address: a, outside: isOutside(a) })),
    ];
  } else {
    if (input.to || input.cc || input.bcc || input.forward || m.sentFiles.length > 0) {
      return fail("invalid_request", "to, cc, bcc, forward and files are for email replies");
    }
    recipients = [{ kind: channel, address: `The ticket's contact, on ${channel}`, outside: true }];
  }
  return reachOut(
    m,
    {
      what: input.forward ? "Forward from a Desk ticket" : "Reply on a Desk ticket",
      ...(from ? { from } : {}),
      recipients,
      parts: [
        { label: "Ticket", text: ticketLabel(ticket, input.ticket) },
        ...(input.in_reply_to ? [{ label: "In reply to", text: `thread ${input.in_reply_to}` }] : []),
        ...textParts(input.content, input.content_type),
        ...(input.status ? [{ label: "Ticket status after", text: input.status }] : []),
      ],
      files: files(m),
    },
    async () => {
      const attachmentIds = m.sentFiles.length > 0 ? await uploads(m) : [];
      const r = await m.api.call({
        method: "POST",
        path: `/tickets/${input.ticket}/sendReply`,
        json: {
          channel,
          content: input.content,
          ...(email
            ? {
                contentType: input.content_type ?? "plainText",
                fromEmailAddress: from,
                to: recipients
                  .filter((x) => x.kind === "To")
                  .map((x) => x.address)
                  .join(","),
                ...(joined(input.cc) ? { cc: joined(input.cc) } : {}),
                ...(joined(input.bcc) ? { bcc: joined(input.bcc) } : {}),
                ...(input.forward ? { isForward: true } : {}),
                ...(input.in_reply_to ? { inReplyToThreadId: input.in_reply_to } : {}),
                ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
              }
            : {}),
          ...(input.status ? { ticketStatus: input.status } : {}),
        },
      });
      return done({ sent: true, ticket: input.ticket, thread: str(r.id), status: str(r.status), ...(from ? { from } : {}) });
    },
  );
}

async function chatMessage(m: DeskCtx, input: In<"chat_message">): Promise<Outcome> {
  const s = await m.api.call({ method: "GET", path: `/im/sessions/${input.chat}` });
  const actor = (s.actor ?? {}) as Json;
  const addr = plainAddress(str(actor.email) ?? "");
  const who = str(actor.contactName) ?? str(actor.name) ?? str(actor.externalId);
  return reachOut(
    m,
    {
      what: "Desk chat message",
      // A chat visitor's address is whatever they typed in: always outside.
      recipients: [{ kind: "Chat", address: addr ?? (who ? `${who} (in a ${str(s.channel) ?? "chat"})` : "The person in this chat"), outside: true }],
      parts: [{ label: "Message", text: input.message }],
    },
    async () => {
      const r = await m.api.call({
        method: "POST",
        path: `/im/sessions/${input.chat}/messages`,
        json: { message: input.message, ...(input.reply_to ? { replyToMessageId: input.reply_to } : {}) },
      });
      return done({ sent: true, chat: input.chat, message: str(r.id) });
    },
  );
}
