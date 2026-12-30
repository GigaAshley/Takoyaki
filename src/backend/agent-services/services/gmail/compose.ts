/**
 * gmail/compose.ts — drafts and sending: new messages, replies, reply-alls,
 * forwards, and sending a saved draft.
 *
 * - Mail goes only from the person's own send-as addresses. A reply goes
 *   from the one address of theirs the message was sent to; when that isn't
 *   clear the agent must say which.
 * - At "send inside", every recipient must be inside the organisation (the
 *   person's own domain plus the admin's list); otherwise the send is
 *   refused whole, never trimmed. A saved draft is checked the same way,
 *   and exactly the version checked is what goes out.
 * - Each person has an hourly cap on sends. Drafts don't count.
 * - The message is built here in full (Gmail sends what it's given), so
 *   replies and forwards carry the earlier message themselves.
 */

import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { fail, type ServiceAttachment, type ServiceLogger } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { ComposeInput, GmailInput } from "./input.js";
import { escapeHtml, formatMailbox, htmlToText, isAddress, lower, parseAddressList, prefixSubject, quoteHtml, quoteText, textToHtml, unreadableAddresses, type Mailbox } from "../zoho-mail/mail-text.js";
import { formatTime, humanTime } from "../../zoho/times.js";
import { domainOf } from "../../zoho/domains.js";
import { SendLog } from "../../zoho/send-log.js";
import { addressesOf, attachmentBytes, done, extOf, fetchMessage, messageFacts, unreadableOf, type MailCtx, type MessageFacts, type Outcome } from "./mailbox.js";
import { fromB64url, GmailError } from "./gmail-api.js";

/** Gmail's answers that mean the message surely wasn't sent. */
const SURELY_NOT_SENT = new Set(["refused", "forbidden", "not_found", "rejected", "rate_limited", "sending_limit"]);

/** Gmail's limit for a message's attachments together. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Gmail's limit for a whole message as sent up (files grow by a third when encoded). */
export const MAX_MESSAGE_BYTES = 35 * 1024 * 1024;

export interface ComposeEnv {
  sendCap: number;
  sends: SendLog;
  attachments: Record<string, ServiceAttachment>;
  log?: ServiceLogger;
}

const WHAT: Record<ComposeInput["kind"], string> = { new: "Email", reply: "Reply", reply_all: "Reply to all", forward: "Forward" };

const uniqByAddress = (list: Mailbox[]) => {
  const seen = new Set<string>();
  return list.filter((x) => (seen.has(lower(x.address)) ? false : (seen.add(lower(x.address)), true)));
};

/** Recipients the agent gave: bare addresses only. */
function given(list: string[] | undefined, field: string): Mailbox[] | string {
  const out: Mailbox[] = [];
  for (const a of list ?? []) {
    const t = a.trim();
    if (!isAddress(t)) return `${field}: "${a}" isn't an email address (give bare addresses, like jane@example.com)`;
    out.push({ name: null, address: t });
  }
  return out;
}

interface OutFile {
  name: string;
  size: number;
  bytes: () => Promise<Buffer>;
  /** From an earlier message (a forward's, a draft's), not sent with the request. */
  carried?: boolean;
  /** A request slot, for the card. */
  slot?: string;
}

/** Recipients outside the organisation, for the inside check. */
const outsideOf = (m: MailCtx, list: Mailbox[]) => uniqByAddress(list).filter((r) => !m.inside.has(domainOf(r.address)));

function outsideRefusal(m: MailCtx, outside: Mailbox[], draftHint: boolean) {
  return fail(
    "outside_recipients",
    `this person may send only inside the organisation, and these addresses are outside it. Nothing was sent. ${draftHint ? "Leave them off, or save it as a draft (action draft) for the person to send themselves." : "The person can send this draft themselves in Gmail."}`,
    { outside: outside.map((r) => r.address), inside_domains: [...m.inside] },
  );
}

/** Hold it for the person when it reaches outside, and the instance says so. */
async function gate(m: MailCtx, send: OutsideSend, files: OutFile[]) {
  if (!m.outside) return null;
  if (await m.outside.active()) {
    const carried = files.filter((f) => f.carried);
    if (carried.length) send.carriedFiles = await Promise.all(carried.map(async (f) => ({ name: f.name, ext: extOf(f.name), bytes: await f.bytes() })));
  }
  return m.outside.check(send);
}

const recipientsOf = (m: MailCtx, to: Mailbox[], cc: Mailbox[], bcc: Mailbox[]) => [
  ...to.map((r) => ({ kind: "To", address: r.address, outside: !m.inside.has(domainOf(r.address)) })),
  ...cc.map((r) => ({ kind: "Cc", address: r.address, outside: !m.inside.has(domainOf(r.address)) })),
  ...bcc.map((r) => ({ kind: "Bcc", address: r.address, outside: !m.inside.has(domainOf(r.address)) })),
];

/** Take a place under the hourly cap, or the refusal. */
function reserve(m: MailCtx, env: ComposeEnv, userId: string): { at: number } | Outcome {
  const at = m.now();
  if (env.sends.reserve(userId, env.sendCap, at)) return { at };
  const free = env.sends.nextFree(userId, at);
  return fail("send_limit", `this person has sent ${env.sendCap} messages in the last hour, the most this instance allows; nothing was sent`, {
    ...(free ? { next_free: formatTime(free, m.zone) } : {}),
    send_limit_per_hour: env.sendCap,
  });
}

/** After a send that threw: give the cap place back only when surely nothing went out. */
function afterFailedSend(err: unknown, env: ComposeEnv, userId: string, at: number): Outcome {
  if (err instanceof GmailError && err.kind === "sending_limit") {
    env.sends.release(userId, at);
    return fail(
      "sending_limit_reached",
      "Gmail's own daily sending limit for this account is reached, so nothing was sent. It lifts on its own within a day; save it as a draft meanwhile.",
      { gmail_says: err.detail },
    );
  }
  if (err instanceof GmailError && SURELY_NOT_SENT.has(err.kind)) {
    env.sends.release(userId, at);
    throw err;
  }
  // Gmail's status and reason only: never the message.
  env.log?.warn("send outcome unknown", {
    status: err instanceof GmailError ? err.status : null,
    kind: err instanceof GmailError ? err.kind : err instanceof Error ? err.name : "unknown",
    reason: err instanceof GmailError ? err.reason : null,
  });
  return fail("send_outcome_unknown", "Gmail didn't answer clearly, so this may or may not have been sent. Don't send it again: list Sent (labels [\"SENT\"]) first.");
}

export async function compose(m: MailCtx, input: ComposeInput, env: ComposeEnv, userId: string): Promise<Outcome> {
  const sending = input.action === "send";
  const isMine = (a: string) => m.acct.addresses.includes(lower(a));

  // ── what the agent gave ──
  if ((input.text === undefined) === (input.html === undefined)) return fail("invalid_request", "give the message as text or html (one of them)");
  const to = given(input.to, "to");
  const cc = given(input.cc, "cc");
  const bcc = given(input.bcc, "bcc");
  for (const r of [to, cc, bcc]) if (typeof r === "string") return fail("invalid_request", r);
  let toList = to as Mailbox[];
  let ccList = cc as Mailbox[];
  const bccList = bcc as Mailbox[];
  if (input.from !== undefined && !isMine(input.from)) {
    return fail("from_not_theirs", `"${input.from}" isn't one of this person's send-as addresses`, { your_addresses: m.acct.addresses });
  }
  if (input.kind !== "new" && !input.message) return fail("invalid_request", `${input.kind} needs message (the message being answered or forwarded)`);
  if (input.kind === "new" && input.message) return fail("invalid_request", "a new message doesn't take message; use kind reply, reply_all or forward");

  // ── the earlier message, for replies and forwards ──
  const orig: MessageFacts | null = input.kind !== "new" ? await fetchMessage(m, input.message!) : null;
  const replying = orig !== null && (input.kind === "reply" || input.kind === "reply_all");

  // ── which address it goes from ──
  let from: string;
  if (input.from) from = lower(input.from);
  else if (replying) {
    const origFrom = addressesOf(orig!, "from");
    const reached = [...addressesOf(orig!, "to"), ...addressesOf(orig!, "cc")];
    const sentByThem = origFrom.length > 0 && isMine(origFrom[0].address);
    const theirs = sentByThem ? [lower(origFrom[0].address)] : [...new Set(reached.filter((r) => isMine(r.address)).map((r) => lower(r.address)))];
    if (theirs.length !== 1) {
      return fail(
        "choose_from_address",
        theirs.length === 0
          ? "this message didn't come to any of this person's own addresses (it came through a group or list, or they were blind-copied); say which of their addresses to reply from with from"
          : "this message came to more than one of this person's addresses; say which to reply from with from",
        { reached_via: reached.map((r) => r.address), your_addresses: m.acct.addresses },
      );
    }
    from = theirs[0];
  } else from = (m.acct.sendAs.find((s) => s.isDefault) ?? m.acct.sendAs[0])?.address ?? m.acct.main;
  const fromName = m.acct.sendAs.find((s) => s.address === from)?.name ?? null;

  // ── recipients for replies ──
  if (replying) {
    const o = orig!;
    const origFrom = addressesOf(o, "from");
    const replyTo = addressesOf(o, "reply-to");
    const sentByThem = origFrom.length > 0 && isMine(origFrom[0].address);
    let auto: Mailbox[];
    let autoCc: Mailbox[] = [];
    if (sentByThem) {
      auto = addressesOf(o, "to");
      if (input.kind === "reply_all") autoCc = addressesOf(o, "cc");
    } else {
      auto = replyTo.length > 0 ? replyTo : origFrom;
      if (input.kind === "reply_all") {
        auto = [...auto, ...addressesOf(o, "to")];
        autoCc = addressesOf(o, "cc");
      }
    }
    // Recipients that couldn't be read are never quietly left off.
    const sources: Array<"from" | "to" | "cc" | "reply-to"> = sentByThem
      ? ["to", ...(input.kind === "reply_all" ? (["cc"] as const) : [])]
      : [replyTo.length > 0 ? "reply-to" : "from", ...(input.kind === "reply_all" ? (["to", "cc"] as const) : [])];
    const unreadable = sources.flatMap((f) => unreadableOf(o, f));
    if (unreadable.length > 0) {
      return fail("unreadable_recipients", "some of the earlier message's recipients couldn't be read, so this reply can't include them; write a new message to the addresses you want instead", {
        unreadable: [...new Set(unreadable)],
      });
    }
    // The person's own addresses come off what the reply adds by itself
    // (unless that leaves nobody: a note to self); ones the agent gave stay.
    const autoTo = uniqByAddress(auto).map((r) => ({ name: null, address: r.address }));
    const autoOthers = autoTo.filter((r) => !isMine(r.address));
    toList = uniqByAddress([...(autoOthers.length > 0 || toList.length > 0 ? autoOthers : autoTo), ...toList]);
    ccList = uniqByAddress([...autoCc.filter((r) => !isMine(r.address)).map((r) => ({ name: null, address: r.address })), ...ccList]).filter(
      (r) => !toList.some((t) => lower(t.address) === lower(r.address)),
    );
  }
  if (toList.length === 0) {
    return fail("invalid_request", input.kind === "new" || input.kind === "forward" ? "give at least one address in to" : "this message has nobody to reply to; give to");
  }

  // ── inside the organisation ──
  if (sending && m.level === "send_inside") {
    const outside = outsideOf(m, [...toList, ...ccList, ...bccList]);
    if (outside.length > 0) return outsideRefusal(m, outside, true);
  }

  // ── the text: Gmail sends what it's given, so the earlier message goes in here ──
  const asHtml = input.html !== undefined;
  let content = input.html ?? input.text ?? "";
  let subject = input.subject;
  let earlierShown = "";
  if (orig) {
    const whenText = orig.internalDate !== null ? humanTime(orig.internalDate, m.zone) : "an earlier date";
    const sender = addressesOf(orig, "from")[0];
    const who = sender ? formatMailbox(sender) : "someone";
    const origSubject = orig.headers.subject ?? "";
    const earlierHtml = orig.html ?? textToHtml(orig.text ?? "");
    const earlierText = orig.text ?? (orig.html !== null ? htmlToText(orig.html) : "");
    // The card shows the earlier message as it goes out: its HTML when this is HTML, else its text.
    earlierShown = asHtml ? htmlToText(earlierHtml) : earlierText;
    if (input.kind === "forward") {
      const lines = [
        "---------- Forwarded message ----------",
        `From: ${who}`,
        `Date: ${whenText}`,
        `Subject: ${origSubject}`,
        `To: ${addressesOf(orig, "to").map(formatMailbox).join(", ")}`,
        ...(orig.headers.cc ? [`Cc: ${addressesOf(orig, "cc").map(formatMailbox).join(", ")}`] : []),
      ];
      content = asHtml
        ? `${content}<br><br>${lines.map((l) => `<div>${escapeHtml(l)}</div>`).join("")}<br>${earlierHtml}`
        : `${content}\n\n${lines.join("\n")}\n\n${earlierText}`;
      subject = subject ?? prefixSubject("Fwd:", origSubject);
    } else {
      const intro = `On ${whenText}, ${who} wrote:`;
      content = asHtml ? `${content}<br><br>${quoteHtml(intro, earlierHtml)}` : `${content}\n\n${quoteText(intro, earlierText)}`;
      subject = subject ?? prefixSubject("Re:", origSubject);
    }
  }

  // ── attachments: the agent's, and a forward's originals ──
  const files: OutFile[] = [];
  for (const a of input.attachments ?? []) {
    const sent = env.attachments[a.slot];
    if (!sent) return fail("invalid_request", `attachment ${a.slot} wasn't sent with the request`);
    files.push({ name: a.name, size: sent.bytes.length, bytes: async () => sent.bytes, slot: a.slot });
  }
  const unnamed = Object.keys(env.attachments).filter((s) => !(input.attachments ?? []).some((a) => a.slot === s));
  if (unnamed.length > 0) return fail("invalid_request", `attachments sent but not named: ${unnamed.join(", ")}`);
  if (orig && input.kind === "forward" && input.include_attachments !== false) {
    for (const a of orig.attachments) {
      // Fetched once: the approval card shows the same bytes that go out.
      let got: Promise<Buffer> | null = null;
      files.push({ name: a.name, size: a.size, bytes: () => (got ??= attachmentBytes(m, orig.id, a)), carried: true });
    }
  }
  if (files.reduce((n, f) => n + f.size, 0) > MAX_ATTACHMENT_BYTES) return fail("too_large", "attachments together are over Gmail's 25 MB limit for one message");

  // ── outside the organisation: the person approves it first, when the instance says so ──
  if (sending) {
    const held = await gate(
      m,
      {
        what: WHAT[input.kind],
        from,
        recipients: recipientsOf(m, toList, ccList, bccList),
        parts: [
          { label: "Subject", text: subject ?? "" },
          ...(orig ? [{ label: input.kind === "forward" ? "Forwarding" : "Replying to", text: earlierLine(orig, m.zone) }] : []),
          // What the agent wrote; the earlier message follows in full.
          { label: "Text", text: input.html !== undefined ? htmlToText(input.html) : (input.text ?? "") },
          ...(input.html !== undefined ? [{ label: "Written as HTML", text: input.html }] : []),
          ...(orig ? [{ label: input.kind === "forward" ? "Forwarded message" : "Quoted message", text: earlierShown }] : []),
        ],
        files: (input.attachments ?? []).map((a) => ({ slot: a.slot, name: a.name })),
      },
      files,
    );
    if (held) return held;
  }

  // ── the hourly cap (sends only), held before anything goes out ──
  let reservedAt = 0;
  if (sending) {
    const r = reserve(m, env, userId);
    if (!("at" in r)) return r;
    reservedAt = r.at;
  }

  let raw: Buffer;
  try {
    const attachments = [];
    let total = 0;
    for (const f of files) {
      const bytes = await f.bytes();
      total += bytes.length;
      if (total > MAX_ATTACHMENT_BYTES) {
        if (sending) env.sends.release(userId, reservedAt);
        return fail("too_large", "attachments together are over Gmail's 25 MB limit for one message");
      }
      attachments.push({ filename: safeName(f.name), content: bytes });
    }
    raw = await build({
      from: fromName ? { name: fromName, address: from } : from,
      // Bare addresses only: a display name could carry more addresses past the inside check.
      to: toList.map((r) => r.address),
      cc: ccList.map((r) => r.address),
      bcc: bccList.map((r) => r.address),
      subject: subject ?? "",
      ...(asHtml ? { html: content, text: htmlToText(content) } : { text: content }),
      attachments,
      ...(replying && orig!.headers["message-id"]
        ? { inReplyTo: orig!.headers["message-id"], references: [orig!.headers.references, orig!.headers["message-id"]].filter(Boolean).join(" ") }
        : {}),
    });
  } catch (err) {
    if (sending) env.sends.release(userId, reservedAt);
    throw err;
  }
  if (raw.length > MAX_MESSAGE_BYTES) {
    if (sending) env.sends.release(userId, reservedAt);
    return fail("too_large", "the whole message, with its files and text, is over Gmail's 35 MB limit; send fewer or smaller files");
  }

  // A reply stays in its conversation.
  const threadId = replying ? orig!.threadId : undefined;
  const answer = {
    kind: input.kind,
    from,
    to: toList.map((r) => r.address),
    ...(ccList.length ? { cc: ccList.map((r) => r.address) } : {}),
    ...(bccList.length ? { bcc: bccList.map((r) => r.address) } : {}),
    subject: subject ?? "",
    attachments: files.map((f) => f.name),
  };
  if (!sending) {
    // Always a new draft: replacing one would overwrite what was there for good.
    const d = await m.api.upload<{ id?: unknown; message?: { id?: unknown; threadId?: unknown } }>({
      method: "POST",
      path: "/drafts",
      meta: { message: { ...(threadId ? { threadId } : {}) } },
      message: raw,
    });
    return done({ drafted: true, draft: d.id ?? null, ...answer, thread: d.message?.threadId ?? threadId ?? null });
  }
  try {
    const d = await m.api.upload<{ id?: unknown; threadId?: unknown }>({ method: "POST", path: "/messages/send", meta: threadId ? { threadId } : {}, message: raw });
    return done({ sent: true, ...answer, id: d.id ?? null, thread: d.threadId ?? null });
  } catch (err) {
    return afterFailedSend(err, env, userId, reservedAt);
  }
}

/** Send a saved draft: checked as any send, and exactly the version checked goes out. */
export async function sendDraft(m: MailCtx, input: Extract<GmailInput, { action: "send_draft" }>, env: ComposeEnv, userId: string): Promise<Outcome> {
  if (Object.keys(env.attachments).length > 0) return fail("invalid_request", "send_draft sends the draft as saved; it takes no files");
  const d = await m.api.call<{ id?: unknown; message?: { id?: unknown } }>({ method: "GET", path: `/drafts/${input.draft}`, query: { format: "minimal" } });
  const messageId = typeof d.message?.id === "string" ? d.message.id : null;
  if (!messageId) return fail("not_found", "Gmail has no such draft");
  // A draft's message never changes (editing it makes a new one), so these two agree.
  const [full, rawAnswer] = await Promise.all([
    fetchMessage(m, messageId),
    m.api.call<{ raw?: unknown; threadId?: unknown }>({ method: "GET", path: `/messages/${messageId}`, query: { format: "raw" } }),
  ]);
  if (typeof rawAnswer.raw !== "string") return fail("not_found", "Gmail has no such draft");
  const raw = fromB64url(rawAnswer.raw);
  const headers = rawHeaders(raw);
  const fromList = parseAddressList(headers.from);
  const from = fromList[0]?.address ? lower(fromList[0].address) : m.acct.main;
  if (fromList.length > 1 || (fromList.length === 1 && !m.acct.addresses.includes(from))) {
    return fail("from_not_theirs", "this draft is from an address that isn't one of this person's send-as addresses", { your_addresses: m.acct.addresses });
  }
  const unreadable = ["to", "cc", "bcc"].flatMap((h) => unreadableAddresses(headers[h]));
  if (unreadable.length > 0) {
    return fail("unreadable_recipients", "some of this draft's recipients couldn't be read, so it isn't sent from here; the person can send it in Gmail", { unreadable });
  }
  const toList = parseAddressList(headers.to);
  const ccList = parseAddressList(headers.cc);
  const bccList = parseAddressList(headers.bcc);
  if (toList.length + ccList.length + bccList.length === 0) return fail("invalid_request", "this draft has nobody to send to");
  if (m.level === "send_inside") {
    const outside = outsideOf(m, [...toList, ...ccList, ...bccList]);
    if (outside.length > 0) return outsideRefusal(m, outside, false);
  }
  const files: OutFile[] = full.attachments.map((a) => {
    let got: Promise<Buffer> | null = null;
    return { name: a.name, size: a.size, bytes: () => (got ??= attachmentBytes(m, messageId, a)), carried: true };
  });
  const held = await gate(
    m,
    {
      what: "Draft",
      from,
      recipients: recipientsOf(m, toList, ccList, bccList),
      parts: [
        { label: "Subject", text: full.headers.subject ?? "" },
        { label: "Text", text: full.text ?? (full.html !== null ? htmlToText(full.html) : "") },
        ...(full.html !== null ? [{ label: "Written as HTML", text: full.html }] : []),
      ],
    },
    files,
  );
  if (held) return held;
  const r = reserve(m, env, userId);
  if (!("at" in r)) return r;
  // Sent as an ordinary message, with its recipient and sender lines written
  // out as exactly the addresses checked: Gmail can deliver to nobody else.
  const fromName = m.acct.sendAs.find((s) => s.address === from)?.name ?? null;
  const out = withAddressLines(raw, {
    from: fromName ? `${encodeName(fromName)} <${from}>` : from,
    to: toList.map((x) => x.address),
    cc: ccList.map((x) => x.address),
    bcc: bccList.map((x) => x.address),
  });
  let sent: { id?: unknown; threadId?: unknown };
  try {
    sent = await m.api.upload<{ id?: unknown; threadId?: unknown }>({
      method: "POST",
      path: "/messages/send",
      meta: typeof rawAnswer.threadId === "string" ? { threadId: rawAnswer.threadId } : {},
      message: out,
    });
  } catch (err) {
    return afterFailedSend(err, env, userId, r.at);
  }
  // Gmail takes a sent draft out of Drafts; so does this, unless the person
  // changed it meanwhile (then it stays, and they're told).
  let draftKept = false;
  try {
    const now = await m.api.call<{ message?: { id?: unknown } }>({ method: "GET", path: `/drafts/${input.draft}`, query: { format: "minimal" } });
    if (now.message?.id === messageId) await m.api.call({ method: "DELETE", path: `/drafts/${input.draft}` });
    else draftKept = true;
  } catch {
    draftKept = true;
  }
  return done({
    sent: true,
    draft: input.draft,
    ...(draftKept ? { draft_kept: "the draft changed while it was being sent, or couldn't be checked, so the changed version is still in Drafts" } : {}),
    from,
    to: toList.map((x) => x.address),
    ...(ccList.length ? { cc: ccList.map((x) => x.address) } : {}),
    ...(bccList.length ? { bcc: bccList.map((x) => x.address) } : {}),
    subject: full.headers.subject ?? "",
    attachments: files.map((f) => f.name),
    id: sent.id ?? null,
    thread: sent.threadId ?? null,
  });
}

/** A display name as a header word: plain when it's plain, else encoded. */
function encodeName(name: string): string {
  return /^[A-Za-z0-9 .'-]+$/.test(name) ? `"${name}"` : `=?UTF-8?B?${Buffer.from(name, "utf8").toString("base64")}?=`;
}

/** The message with its From, To, Cc and Bcc lines replaced by these. */
export function withAddressLines(raw: Buffer, a: { from: string; to: string[]; cc: string[]; bcc: string[] }): Buffer {
  const text = raw.toString("latin1");
  const m = /\r?\n\r?\n/.exec(text);
  const headEnd = m ? m.index : text.length;
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.slice(0, headEnd).split(/\r?\n/);
  const kept: string[] = [];
  let dropping = false;
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      if (!dropping) kept.push(line);
      continue;
    }
    dropping = /^(from|to|cc|bcc)\s*:/i.test(line);
    if (!dropping) kept.push(line);
  }
  const fresh = [`From: ${a.from}`, ...(a.to.length ? [`To: ${a.to.join(", ")}`] : []), ...(a.cc.length ? [`Cc: ${a.cc.join(", ")}`] : []), ...(a.bcc.length ? [`Bcc: ${a.bcc.join(", ")}`] : [])];
  return Buffer.from([...fresh, ...kept].join(nl) + text.slice(headEnd), "latin1");
}

/** A raw message's headers (every To, Cc and Bcc joined), by lower-case name. */
export function rawHeaders(raw: Buffer): Record<string, string> {
  const text = raw.toString("latin1");
  const end = text.search(/\r?\n\r?\n/);
  const head = (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  const out: Record<string, string> = {};
  for (const line of head.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    out[k] = out[k] !== undefined && ["to", "cc", "bcc"].includes(k) ? `${out[k]}, ${v}` : (out[k] ?? v);
  }
  return out;
}

async function build(opts: ConstructorParameters<typeof MailComposer>[0]): Promise<Buffer> {
  const node = new MailComposer(opts).compile();
  // Gmail delivers to Bcc from the header and takes it off before sending.
  (node as unknown as { keepBcc: boolean }).keepBcc = true;
  return node.build();
}

/** The earlier message, as the card names it: who sent it, its subject, when. */
function earlierLine(orig: MessageFacts, zone: string): string {
  const sender = addressesOf(orig, "from")[0];
  return [sender ? formatMailbox(sender) : "someone", orig.headers.subject || "(no subject)", orig.internalDate !== null ? humanTime(orig.internalDate, zone) : null]
    .filter(Boolean)
    .join(" · ");
}

/** A file name to send under: no path, no control characters. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return clean || `attachment.${extOf(name)}`;
}

export { messageFacts };
