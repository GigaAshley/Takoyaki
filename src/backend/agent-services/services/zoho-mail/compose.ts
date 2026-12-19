/**
 * zoho-mail/compose.ts — drafts and sending: new messages, replies,
 * reply-alls and forwards.
 *
 * - Mail goes only from the person's own addresses. A reply goes from the
 *   one address of theirs the message was sent to; when that isn't clear
 *   (none of theirs on it, or several) the agent must say which.
 * - At "send inside", every recipient must be inside the organisation (the
 *   person's own domain plus the admin's list); otherwise the send is
 *   refused whole, never trimmed.
 * - Each person has an hourly cap on sends. Drafts don't count.
 */

import { fail, type OutsideSendGate, type ServiceAttachment, type ServiceLogger } from "../../engine/types.js";
import type { OutsideSend } from "../../outside-sends/describe.js";
import type { ComposeInput } from "./input.js";
import {
  domainOf,
  formatMailbox,
  htmlToText,
  isAddress,
  looksLikeHtml,
  lower,
  parseAddressList,
  prefixSubject,
  quoteHtml,
  quoteText,
  textToHtml,
  unreadableAddresses,
  type Mailbox,
} from "./mail-text.js";
import { addressesOf, done, extOf, fetchMessage, rawAddresses, type MailCtx, type MessageFacts, type Outcome } from "./mailbox.js";
import { formatTime, humanTime, parseTimeIn, zohoClock, zohoTime } from "../../zoho/times.js";
import { insideDomains } from "../../zoho/domains.js";
import { SendLog } from "../../zoho/send-log.js";
import { zid, ZohoError } from "./zoho-api.js";

/** Zoho's answers that mean the message surely wasn't sent. */
const SURELY_NOT_SENT = new Set(["refused", "forbidden", "not_found", "rejected", "rate_limited"]);

/** Zoho's limit for all of a message's attachments together. */
export const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024;
export const HOUR_MS = 60 * 60 * 1000;

export interface ComposeEnv {
  /** "organize", "send_inside" or "send_anywhere": what the person may do now. */
  level: string;
  insideDomains: string[];
  sendCap: number;
  /** The person's send log, kept per person across requests. */
  sends: SendLog;
  attachments: Record<string, ServiceAttachment>;
  log?: ServiceLogger;
  /** Sends that may reach outside the organisation (ServiceContext.outside); absent in some tests. */
  outside?: OutsideSendGate;
}

const WHAT: Record<ComposeInput["kind"], string> = { new: "Email", reply: "Reply", reply_all: "Reply to all", forward: "Forward" };

/** Zoho's answer when it has stopped the account sending ("550 5.4.6 Unusual sending activity detected"). */
const SENDING_BLOCKED = /5\.4\.6|unusual sending activity|sending (has been |is )?(blocked|restricted|suspended)/i;


const uniqByAddress = (list: Mailbox[]) => {
  const seen = new Set<string>();
  return list.filter((m) => (seen.has(lower(m.address)) ? false : (seen.add(lower(m.address)), true)));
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

export async function compose(m: MailCtx, input: ComposeInput, env: ComposeEnv, userId: string): Promise<Outcome> {
  const sending = input.action === "send";
  const mine = new Set(m.acct.addresses);
  const isMine = (a: string) => mine.has(lower(a));

  // ── what the agent gave ──
  if ((input.text === undefined) === (input.html === undefined)) {
    return fail("invalid_request", "give the message as text or html (one of them)");
  }
  const to = given(input.to, "to");
  const cc = given(input.cc, "cc");
  const bcc = given(input.bcc, "bcc");
  for (const r of [to, cc, bcc]) if (typeof r === "string") return fail("invalid_request", r);
  let toList = to as Mailbox[];
  let ccList = cc as Mailbox[];
  const bccList = bcc as Mailbox[];
  if (input.from !== undefined && !isMine(input.from)) {
    return fail("from_not_theirs", `"${input.from}" isn't one of this person's addresses`, { your_addresses: m.acct.addresses });
  }
  if (input.kind !== "new" && (!input.message || !input.folder)) {
    return fail("invalid_request", `${input.kind} needs message and folder (the message being answered or forwarded)`);
  }
  if (input.kind === "new" && (input.message || input.folder)) {
    return fail("invalid_request", "a new message doesn't take message or folder; use kind reply, reply_all or forward");
  }
  if (!sending && "send_at" in input && input.send_at) return fail("invalid_request", "drafts aren't scheduled");

  // ── the earlier message, for replies and forwards ──
  let orig: MessageFacts | null = null;
  if (input.kind !== "new") orig = await fetchMessage(m, input.folder!, input.message!);

  // ── which address it goes from ──
  let from: string;
  if (input.from) from = m.acct.addresses.find((a) => a === lower(input.from!)) ?? lower(input.from);
  else if (input.kind === "reply" || input.kind === "reply_all") {
    const h = orig!.headers;
    const origFrom = addressesOf(orig!, "from");
    const reached = [...addressesOf(orig!, "to"), ...addressesOf(orig!, "cc")];
    const sentByThem = origFrom.length > 0 && isMine(origFrom[0].address);
    const theirs = sentByThem
      ? [lower(origFrom[0].address)]
      : [...new Set(reached.filter((r) => isMine(r.address)).map((r) => lower(r.address)))];
    if (theirs.length !== 1) {
      return fail(
        "choose_from_address",
        theirs.length === 0
          ? "this message didn't come to any of this person's own addresses (it came through a group or list, or they were blind-copied); say which of their addresses to reply from with from"
          : "this message came to more than one of this person's addresses; say which to reply from with from",
        {
          reached_via: reached.map((r) => r.address),
          your_addresses: m.acct.addresses,
        },
      );
    }
    from = theirs[0];
  } else from = lower(m.acct.main);

  // ── recipients for replies ──
  if (orig && (input.kind === "reply" || input.kind === "reply_all")) {
    const h = orig.headers;
    const origFrom = addressesOf(orig, "from");
    const replyTo = parseAddressList(h["reply-to"]);
    const origTo = addressesOf(orig, "to");
    const origCc = addressesOf(orig, "cc");
    const sentByThem = origFrom.length > 0 && isMine(origFrom[0].address);
    let auto: Mailbox[];
    let autoCc: Mailbox[] = [];
    if (sentByThem) {
      auto = origTo;
      if (input.kind === "reply_all") autoCc = origCc;
    } else {
      auto = replyTo.length > 0 ? replyTo : origFrom;
      if (input.kind === "reply_all") {
        auto = [...auto, ...origTo];
        autoCc = origCc;
      }
    }
    // Recipients that couldn't be read are never quietly left off.
    const sources: Array<"from" | "to" | "cc" | "reply-to"> = sentByThem
      ? ["to", ...(input.kind === "reply_all" ? (["cc"] as const) : [])]
      : [replyTo.length > 0 ? "reply-to" : "from", ...(input.kind === "reply_all" ? (["to", "cc"] as const) : [])];
    const unreadable = sources.flatMap((f) => unreadableAddresses(rawAddresses(orig!, f)));
    if (unreadable.length > 0) {
      return fail(
        "unreadable_recipients",
        "some of the earlier message's recipients couldn't be read, so this reply can't include them; write a new message to the addresses you want instead",
        { unreadable: [...new Set(unreadable)] },
      );
    }
    // The person's own addresses come off what the reply adds by itself
    // (unless that leaves nobody: a note to self); ones the agent gave stay.
    const autoTo = uniqByAddress(auto);
    const autoOthers = autoTo.filter((r) => !isMine(r.address));
    toList = uniqByAddress([...(autoOthers.length > 0 || toList.length > 0 ? autoOthers : autoTo), ...toList]);
    ccList = uniqByAddress([...autoCc.filter((r) => !isMine(r.address)), ...ccList]).filter(
      (r) => !toList.some((t) => lower(t.address) === lower(r.address)),
    );
  }
  if (toList.length === 0) {
    return fail("invalid_request", input.kind === "new" || input.kind === "forward" ? "give at least one address in to" : "this message has nobody to reply to; give to");
  }

  // ── inside the organisation ──
  if (sending && env.level === "send_inside") {
    const inside = new Set(insideDomains(m.acct.main, env.insideDomains));
    const outside = uniqByAddress([...toList, ...ccList, ...bccList]).filter((r) => !inside.has(domainOf(r.address)));
    if (outside.length > 0) {
      return fail(
        "outside_recipients",
        "this person may send only inside the organisation, and these addresses are outside it. Nothing was sent. Leave them off, or save it as a draft (action draft) for the person to send themselves.",
        { outside: outside.map((r) => r.address), inside_domains: [...inside] },
      );
    }
  }

  // ── when (sending only) ──
  let sendAt: number | null = null;
  if (input.action === "send" && input.send_at) {
    const t = parseTimeIn(input.send_at, input.time_zone, "send_at");
    if (t.ok === false) return fail("bad_time", t.error);
    if (t.ms < m.now() + 60_000) return fail("bad_time", "send_at must be at least a minute from now; to send now, leave it out");
    if (t.ms > m.now() + 366 * 24 * HOUR_MS) return fail("bad_time", "send_at must be within a year");
    sendAt = t.ms;
  }

  // ── the text ──
  const asHtml = input.html !== undefined;
  let content = input.html ?? input.text ?? "";
  let subject = input.subject;
  if (orig) {
    const when = zohoTime(orig.details.receivedTime ?? orig.details.sentDateInGMT);
    const whenText = when ? humanTime(when, m.zone) : "an earlier date";
    const sender = addressesOf(orig, "from")[0];
    const who = sender ? formatMailbox(sender) : "someone";
    const origSubject = typeof orig.details.subject === "string" ? htmlToText(orig.details.subject) : "";
    const earlierHtml = looksLikeHtml(orig.html) ? orig.html : textToHtml(orig.html);
    const earlierText = looksLikeHtml(orig.html) ? htmlToText(orig.html) : orig.html;
    if (input.kind === "forward") {
      const lines = [
        "---------- Forwarded message ----------",
        `From: ${who}`,
        `Date: ${whenText}`,
        `Subject: ${origSubject}`,
        `To: ${addressesOf(orig, "to").map(formatMailbox).join(", ")}`,
      ];
      content = asHtml
        ? `${content}<br><br>${lines.map((l) => `<div>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>`).join("")}<br>${earlierHtml}`
        : `${content}\n\n${lines.join("\n")}\n\n${earlierText}`;
      subject = subject ?? prefixSubject("Fwd:", origSubject);
    } else {
      // A sent reply goes through Zoho's reply, which quotes the original
      // itself; only a draft needs the quote added here.
      if (!sending) {
        const intro = `On ${whenText}, ${who} wrote:`;
        content = asHtml ? `${content}<br><br>${quoteHtml(intro, earlierHtml)}` : `${content}\n\n${quoteText(intro, earlierText)}`;
      }
      subject = subject ?? prefixSubject("Re:", origSubject);
    }
  }

  // ── attachments: the agent's, and a forward's originals ──
  const files: Array<{ name: string; bytes: () => Promise<Buffer>; size: number; carried?: boolean }> = [];
  for (const a of input.attachments ?? []) {
    const sent = env.attachments[a.slot];
    if (!sent) return fail("invalid_request", `attachment ${a.slot} wasn't sent with the request`);
    files.push({ name: a.name, bytes: async () => sent.bytes, size: sent.bytes.length });
  }
  const unnamed = Object.keys(env.attachments).filter((s) => !(input.attachments ?? []).some((a) => a.slot === s));
  if (unnamed.length > 0) return fail("invalid_request", `attachments sent but not named: ${unnamed.join(", ")}`);
  if (orig && input.kind === "forward" && input.include_attachments !== false) {
    const base = `/accounts/${m.acct.accountId}/folders/${input.folder}/messages/${input.message}`;
    // Inline pictures go along as attachments: their places in the quoted
    // text don't survive the trip.
    for (const a of orig.attachments) {
      const fetchIt =
        a.inline && a.cid
          ? () => m.api.bytes({ method: "GET", path: `${base}/inline`, query: { contentId: a.cid, fileName: a.name } })
          : () => m.api.bytes({ method: "GET", path: `${base}/attachments/${a.id}` });
      // Fetched once: the approval card shows the same bytes that go out.
      let got: Promise<Buffer> | null = null;
      const get = () => (got ??= fetchIt());
      files.push({ name: a.name, size: a.size, bytes: get, carried: true });
    }
  }
  if (files.reduce((n, f) => n + f.size, 0) > MAX_ATTACHMENT_BYTES) {
    return fail("too_large", "attachments together are over Zoho's 40 MB limit for one message");
  }

  // ── outside the organisation: the person approves it first, when the instance says so ──
  if (sending && env.outside) {
    const inside = new Set(insideDomains(m.acct.main, env.insideDomains));
    const send: OutsideSend = {
      what: WHAT[input.kind],
      from,
      recipients: [
        ...toList.map((r) => ({ kind: "To", address: r.address, outside: !inside.has(domainOf(r.address)) })),
        ...ccList.map((r) => ({ kind: "Cc", address: r.address, outside: !inside.has(domainOf(r.address)) })),
        ...bccList.map((r) => ({ kind: "Bcc", address: r.address, outside: !inside.has(domainOf(r.address)) })),
      ],
      parts: [
        { label: "Subject", text: subject ?? "" },
        ...(orig ? [{ label: input.kind === "forward" ? "Forwarding" : "Replying to", text: earlierMessageLine(orig, m.zone) }] : []),
        ...(sendAt !== null ? [{ label: "Goes out at", text: formatTime(sendAt, m.zone) }] : []),
        // What the agent wrote; a reply's quote and a forward's original are the provider's.
        { label: "Text", text: input.html !== undefined ? htmlToText(input.html) : (input.text ?? "") },
        ...(input.html !== undefined ? [{ label: "Written as HTML", text: input.html }] : []),
        // The earlier message goes along in full (forwarded, or quoted under a
        // reply), and its writer may be the agent itself: shown whole.
        ...(orig ? [{ label: input.kind === "forward" ? "Forwarded message" : "Quoted message", text: looksLikeHtml(orig.html) ? htmlToText(orig.html) : orig.html }] : []),
      ],
      files: (input.attachments ?? []).map((a) => ({ slot: a.slot, name: a.name })),
    };
    if (await env.outside.active()) {
      const carried = files.filter((f) => f.carried);
      if (carried.length) send.carriedFiles = await Promise.all(carried.map(async (f) => ({ name: f.name, ext: extOf(f.name), bytes: await f.bytes() })));
    }
    const held = await env.outside.check(send);
    if (held) return held;
  }

  // ── the hourly cap (sends only), held before anything goes out ──
  const reservedAt = m.now();
  if (sending && !env.sends.reserve(userId, env.sendCap, reservedAt)) {
    const free = env.sends.nextFree(userId, reservedAt);
    return fail("send_limit", `this person has sent ${env.sendCap} messages in the last hour, the most this instance allows; nothing was sent`, {
      ...(free ? { next_free: formatTime(free, m.zone) } : {}),
      send_limit_per_hour: env.sendCap,
    });
  }

  let finalPost = false;
  try {
    const uploaded: Array<Record<string, unknown>> = [];
    let total = 0;
    for (const f of files) {
      const bytes = await f.bytes();
      total += bytes.length;
      if (total > MAX_ATTACHMENT_BYTES) {
        if (sending) env.sends.release(userId, reservedAt);
        return fail("too_large", "attachments together are over Zoho's 40 MB limit for one message");
      }
      const d = await m.api.call<Record<string, unknown>>({
        method: "POST",
        path: `/accounts/${m.acct.accountId}/messages/attachments`,
        query: { fileName: safeName(f.name) },
        bytes,
      });
      const one = Array.isArray(d) ? d[0] : d;
      uploaded.push({ storeName: one?.storeName, attachmentPath: one?.attachmentPath, attachmentName: one?.attachmentName ?? safeName(f.name) });
    }

    const body: Record<string, unknown> = {
      fromAddress: from,
      // Bare addresses only: a display name could carry more addresses past
      // the inside check once Zoho splits the list.
      toAddress: toList.map((r) => r.address).join(","),
      ...(ccList.length ? { ccAddress: ccList.map((r) => r.address).join(",") } : {}),
      ...(bccList.length ? { bccAddress: bccList.map((b) => b.address).join(",") } : {}),
      subject: subject ?? "",
      content,
      mailFormat: asHtml ? "html" : "plaintext",
      ...(uploaded.length ? { attachments: uploaded } : {}),
    };
    if (sendAt !== null) {
      Object.assign(body, { isSchedule: true, scheduleType: 6, timeZone: m.zone, scheduleTime: zohoClock(sendAt, m.zone) });
    }

    let data: Record<string, unknown> | undefined;
    finalPost = true;
    const replying = orig && (input.kind === "reply" || input.kind === "reply_all");
    if (!sending) {
      if (replying && orig!.headers["message-id"]) {
        body.inReplyTo = orig!.headers["message-id"];
        body.refHeader = [orig!.headers["references"], orig!.headers["message-id"]].filter(Boolean).join(" ");
      }
      data = await m.api.call({ method: "POST", path: `/accounts/${m.acct.accountId}/messages`, json: { ...body, mode: "draft" } });
    } else if (replying) {
      data = await m.api.call({
        method: "POST",
        path: `/accounts/${m.acct.accountId}/messages/${input.message}`,
        json: { ...body, action: "reply" },
      });
    } else {
      data = await m.api.call({ method: "POST", path: `/accounts/${m.acct.accountId}/messages`, json: body });
    }

    return done({
      [sending ? (sendAt !== null ? "scheduled" : "sent") : "drafted"]: true,
      kind: input.kind,
      from,
      to: toList.map((r) => r.address),
      ...(ccList.length ? { cc: ccList.map((r) => r.address) } : {}),
      ...(bccList.length ? { bcc: bccList.map((r) => r.address) } : {}),
      subject: subject ?? "",
      attachments: files.map((f) => f.name),
      ...(sendAt !== null ? { send_at: formatTime(sendAt, m.zone) } : {}),
      ...(data && typeof data === "object" && "messageId" in data ? { id: String(data.messageId) } : {}),
      time_zone: m.zone,
      ...(m.zoneNote ? { time_zone_note: m.zoneNote } : {}),
    });
  } catch (err) {
    // Zoho stopped the account sending: surely nothing went out, and resending won't help.
    if (sending && err instanceof ZohoError && SENDING_BLOCKED.test(err.detail ?? "")) {
      env.sends.release(userId, reservedAt);
      env.log?.warn("zoho blocked the account's sending", { status: err.status, kind: err.kind });
      return fail(
        "sending_blocked",
        "Zoho has stopped this account sending mail (it saw unusual sending activity), so nothing was sent. The person, or their Zoho admin, unblocks it in Zoho Mail; until then, save it as a draft.",
        { zoho_says: err.detail },
      );
    }
    // A send that may have gone out keeps its place under the cap, and the
    // agent is told not to resend; anything that surely sent nothing gives it back.
    const maybeSent = sending && finalPost && !(err instanceof ZohoError && SURELY_NOT_SENT.has(err.kind));
    if (maybeSent) {
      // Zoho's status and error code only: never the message.
      env.log?.warn("send outcome unknown", {
        status: err instanceof ZohoError ? err.status : null,
        kind: err instanceof ZohoError ? err.kind : err instanceof Error ? err.name : "unknown",
        zohoCode: err instanceof ZohoError ? (err.detail?.match(/\b[A-Z][A-Z0-9_]{3,}\b/)?.[0] ?? null) : null,
      });
      return fail(
        "send_outcome_unknown",
        "Zoho didn't answer clearly, so this may or may not have been sent. Don't send it again: look in the Sent folder (list with folder Sent) first.",
      );
    }
    if (sending) env.sends.release(userId, reservedAt);
    throw err;
  }
}

/** The earlier message, as the card names it: who sent it, its subject, when. */
function earlierMessageLine(orig: MessageFacts, zone: string): string {
  const sender = addressesOf(orig, "from")[0];
  const subject = typeof orig.details.subject === "string" ? htmlToText(orig.details.subject) : "";
  const when = zohoTime(orig.details.receivedTime ?? orig.details.sentDateInGMT);
  return [sender ? formatMailbox(sender) : "someone", subject || "(no subject)", when ? humanTime(when, zone) : null].filter(Boolean).join(" · ");
}

/** A name Zoho takes for an upload: no path, no control characters. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return clean || `attachment.${extOf(name)}`;
}
