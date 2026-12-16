/**
 * zoho-cliq/cliq.ts — every action, against one person's Cliq.
 *
 * Never offered, at any level (Zoho's permissions would allow some of them):
 * deleting messages (the person's own included), deleting channels,
 * switching off chat history, admin-only powers, and anything reaching
 * outside the organisation (external channels, guests, partner spaces,
 * inviting outsiders).
 *
 * Inside the organisation: anything that puts words, files or reactions in
 * front of people, or brings someone in, is refused unless every member of
 * the chat (and of a thread's parent) has an address at one of the
 * organisation's domains. Checked fresh each time.
 */

import { fail, type ServiceResult } from "../../engine/types.js";
import { formatTime, parseTimeIn } from "../../zoho/times.js";
import { domainOf, plainAddress } from "../../zoho/domains.js";
import type { SendLog } from "../../zoho/send-log.js";
import type { In, ZohoCliqInput } from "./input.js";
import { ZohoError, type CliqApi } from "./cliq-api.js";

/** The most a file may be, either way. */
export const MAX_FILE_BYTES = 250 * 1024 * 1024;
/** Chats bigger than this can't be checked member by member (within Cliq's rate limits), so they're refused for posting. */
const MAX_CHECKED_MEMBERS = 500;

export interface CliqCtx {
  api: CliqApi;
  userId: string;
  /** The person's own address (their Zoho account). */
  address: string | null;
  zone: string;
  zoneNote: string | null;
  insideDomains: readonly string[];
  posts: SendLog;
  postCap: number;
  sentFile: { bytes: Buffer } | null;
  /** Chats already checked in this request, and the person's external channels. */
  checked: Map<string, Outcome | null>;
  /** The person's joined channels by chat, read once per request. */
  channelOf?: Map<string, { id: string | null; uniqueName: string | null; level: string | null }>;
  now(): number;
  addFile(ext: string, bytes: Buffer): number;
}

export type Outcome = { ok: true; result: Record<string, unknown> } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: Record<string, unknown>): Outcome => ({ ok: true, result });
type Raw = Record<string, unknown>;

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** Cliq's times: epoch ms (older API) or ISO text (newer). */
function when(v: unknown, zone: string): string | null {
  const ms = num(v) ?? (typeof v === "string" ? Date.parse(v) : NaN);
  return Number.isFinite(ms) && ms > 0 ? formatTime(ms, zone) : null;
}
const list = (body: Raw, ...keys: string[]): Raw[] => {
  for (const k of keys) if (Array.isArray(body[k])) return (body[k] as unknown[]).filter((x): x is Raw => !!x && typeof x === "object");
  return [];
};
const note = (m: CliqCtx) => (m.zoneNote ? { time_zone_note: m.zoneNote } : {});

function messageView(x: Raw, zone: string): Record<string, unknown> {
  const content = (x.content ?? {}) as Raw;
  const file = (content.file ?? null) as Raw | null;
  const sender = (x.sender ?? {}) as Raw;
  return {
    id: str(x.id) ?? str(x.message_id),
    from: str(sender.name) ?? str(x.sender),
    from_id: str(sender.id),
    at: when(x.time, zone),
    ...(num(x.time) !== null ? { at_ms: num(x.time) } : {}),
    type: str(x.type) ?? "text",
    text: str(content.text) ?? str(content.comment) ?? (typeof x.text === "string" ? x.text : null),
    ...(file ? { file: { id: str(file.id), name: str(file.name), size: num(file.size), type: str(file.type) } } : {}),
    ...(str(x.reply_to) ? { reply_to: str(x.reply_to) } : {}),
    ...(str(x.chat_id) ? { chat: str(x.chat_id), chat_title: str(x.chat_title) } : {}),
  };
}

function chatView(c: Raw, zone: string): Record<string, unknown> {
  return {
    chat: str(c.chat_id),
    name: str(c.name) ?? str(c.title),
    kind: str(c.chat_type),
    unread: num(c.unread_count) ?? num(c.unread_message_count) ?? 0,
    last_activity: when(c.last_modified_time, zone),
  };
}

// ── read ────────────────────────────────────────────────────────────────

export async function readAction(m: CliqCtx, input: ZohoCliqInput, level: string): Promise<Outcome> {
  switch (input.action) {
    case "me":
      return done({ address: m.address, level, posts_per_hour: m.postCap, inside_domains: [...m.insideDomains] });
    case "chats": {
      const types: Record<string, string> = { direct: "dm", group: "chat", channel: "channel", thread: "threads" };
      const body = await m.api.call({
        v: 3,
        method: "GET",
        path: "/chats",
        query: { limit: input.limit ?? 50, type: input.kind && input.kind !== "all" ? types[input.kind] : undefined },
      });
      return done({ chats: list(body, "chats", "data").map((c) => chatView(c, m.zone)), ...note(m) });
    }
    case "channels": {
      const body = await m.api.call({ v: 3, method: "GET", path: "/channels", query: { joined: true, limit: input.limit ?? 50, next_token: input.next } });
      return done({
        channels: list(body, "data", "channels").map((c) => ({
          channel: str(c.channel_id),
          chat: str(c.chat_id),
          name: str(c.display_name) ?? str(c.name),
          level: str(c.level),
          members: num(c.participant_count),
          ...(str(c.status) === "archived" ? { archived: true } : {}),
        })),
        ...(str(body.next_token) ? { next: str(body.next_token) } : {}),
      });
    }
    case "members": {
      const members = await chatMembers(m, input.chat);
      return done({ members: members.list.map((x) => ({ id: x.id, name: x.name, address: x.address })), ...(members.more ? { more: true } : {}) });
    }
    case "messages": {
      const query: Record<string, string | number | undefined> = { limit: input.limit ?? 50 };
      for (const [field, key] of [["since", "fromtime"], ["before", "totime"]] as const) {
        const v = input[field];
        if (v) {
          const t = parseTimeIn(v, input.time_zone, field);
          if (t.ok === false) return fail("bad_time", t.error);
          query[key] = t.ms;
        }
      }
      const body = await m.api.call({ v: 2, method: "GET", path: `/chats/${input.chat}/messages`, query });
      const msgs = list(body, "data", "messages").map((x) => messageView(x, m.zone));
      return done({ chat: input.chat, messages: msgs, ...note(m) });
    }
    case "message": {
      const body = await m.api.call({ v: 2, method: "GET", path: `/chats/${input.chat}/messages/${input.message}` });
      const x = ((body.data as Raw | undefined) ?? body) as Raw;
      return done({ message: messageView(x, m.zone), ...note(m) });
    }
    case "search": {
      const query: Record<string, string | number | undefined> = {
        query: input.query,
        chat_ids: input.chats?.join(","),
        limit: input.limit ?? 25,
        next_token: input.next,
      };
      for (const [field, key] of [["since", "from_time"], ["before", "to_time"]] as const) {
        const v = input[field];
        if (v) {
          const t = parseTimeIn(v, input.time_zone, field);
          if (t.ok === false) return fail("bad_time", t.error);
          query[key] = new Date(t.ms).toISOString();
        }
      }
      const body = await m.api.call({ v: 3, method: "GET", path: "/messages/search", query });
      return done({
        messages: list(body, "messages", "data").map((x) => messageView(x, m.zone)),
        ...(str(body.next_token) ? { next: str(body.next_token) } : {}),
        ...note(m),
      });
    }
    case "mentions": {
      const body = await m.api.call({ v: 3, method: "GET", path: "/mentions", query: { limit: input.limit ?? 50 } });
      return done({ mentions: list(body, "data", "mentions").map((x) => messageView(x, m.zone)), ...note(m) });
    }
    case "pinned": {
      const body = await m.api.call({ v: 3, method: "GET", path: `/chats/${input.chat}/pin-messages` });
      return done({ chat: input.chat, pinned: list(body, "data").map((x) => messageView(x, m.zone)), ...note(m) });
    }
    case "starred": {
      const body = await m.api.call({ v: 3, method: "GET", path: "/stars" });
      return done({
        starred: list(body, "data", "stars").map((x) => ({
          ...messageView(x, m.zone),
          star: str((x.star_information as Raw | undefined)?.star_type),
          chat: str((x.chat_information as Raw | undefined)?.chat_id),
        })),
        ...note(m),
      });
    }
    case "download": {
      const got = await m.api.bytes({ v: 2, method: "GET", path: `/files/${input.file}` }, MAX_FILE_BYTES);
      const name = fileName(got.disposition);
      const ext = name ? extOf(name) : extFromType(got.type);
      return done({ file: m.addFile(ext, got.bytes), name, size: got.bytes.byteLength });
    }
    case "people": {
      const body = await m.api.call({ v: 2, method: "GET", path: "/users", query: { search: input.search, limit: input.limit ?? 50, user_type: "org_user" } });
      return done({ people: list(body, "data", "users").map(personView) });
    }
    case "person": {
      const body = await m.api.call({ v: 2, method: "GET", path: `/users/${encodeURIComponent(input.user)}`, query: { fields: "all" } });
      const x = ((body.data as Raw | undefined) ?? body) as Raw;
      return done({ person: { ...personView(x), status: str(x.status) ?? str((x.status_info as Raw | undefined)?.message) } });
    }
    case "statuses": {
      const body = await m.api.call({ v: 2, method: "GET", path: "/statuses" });
      return done({ statuses: list(body, "data", "statuses").map((x) => ({ id: str(x.id), message: str(x.message) ?? str(x.name), code: str(x.code) })) });
    }
    case "reminders": {
      const body = await m.api.call({ v: 2, method: "GET", path: "/reminders" });
      return done({
        reminders: list(body, "list", "data", "reminders").map((x) => ({
          id: str(x.id),
          text: str(x.content),
          at: when(x.time, m.zone),
          done: x.completed === true,
        })),
        ...note(m),
      });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}

function personView(x: Raw): Record<string, unknown> {
  return { id: str(x.id) ?? str(x.zuid) ?? str(x.user_id), name: str(x.display_name) ?? str(x.name), address: str(x.email_id) };
}

function fileName(disposition: string | null): string | null {
  if (!disposition) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/.exec(disposition)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim());
    } catch {
      // fall through
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)?.[1]?.trim() ?? null;
}
const extOf = (name: string) => /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1].toLowerCase() ?? "bin";
const extFromType = (type: string | null) => {
  const t = (type ?? "").split(";")[0].trim();
  return ({ "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "application/pdf": "pdf", "text/plain": "txt" } as Record<string, string>)[t] ?? "bin";
};

// ── who's in a chat, and whether it's all inside ────────────────────────

interface Member {
  id: string | null;
  name: string | null;
  address: string | null;
}

async function chatMembers(m: CliqCtx, chat: string): Promise<{ list: Member[]; more: boolean }> {
  const out: Member[] = [];
  let next: string | undefined;
  for (let i = 0; i < 50; i++) {
    const body = await m.api.call({ v: 3, method: "GET", path: `/chats/${chat}/members`, query: { fields: "user_id,email_id,name", next_token: next } });
    for (const x of list(body, "members", "data")) {
      out.push({ id: str(x.user_id) ?? str(x.id), name: str(x.name), address: str(x.email_id) });
    }
    next = str(body.next_token) ?? str((body.meta as Raw | undefined)?.next_token) ?? undefined;
    if (!next || out.length > MAX_CHECKED_MEMBERS) return { list: out, more: !!next };
  }
  return { list: out, more: true };
}

const inside = (m: CliqCtx, address: string | null) => {
  const d = address ? domainOf(address) : "";
  return d !== "" && m.insideDomains.includes(d);
};

/** Chat kinds a post may go to; anything else (bots, other products, unknown) is refused. */
const POSTABLE = new Set(["direct_message", "group_chat", "channel", "thread"]);

/** Null when everyone in the chat (and a thread's parent) is inside; otherwise the refusal. Each chat is checked once per request. */
async function insideChat(m: CliqCtx, chat: string): Promise<Outcome | null> {
  const known = m.checked.get(chat);
  if (known !== undefined) return known;
  const out = await checkChat(m, chat);
  m.checked.set(chat, out);
  return out;
}

async function checkChat(m: CliqCtx, chat: string): Promise<Outcome | null> {
  const body = await m.api.call({ v: 3, method: "GET", path: `/chats/${chat}` });
  const info = ((body.data as Raw | undefined) ?? body) as Raw;
  const kind = str(info.chat_type);
  if (!kind || !POSTABLE.has(kind)) {
    return fail("outside_recipients", "agents can only post in direct chats, group chats, channels and threads inside the organisation; nothing was sent", { chat });
  }
  // Cliq marks chats that have guests in them.
  const guests = await m.api.call({ v: 3, method: "GET", path: "/chats", query: { chat_ids: chat, type: "guests" } });
  if (list(guests, "chats", "data").some((c) => str(c.chat_id) === chat)) {
    return fail("outside_recipients", "that chat has guests in it; nothing was sent", { chat });
  }
  // An external channel is outside even with only insiders in it now.
  if (kind === "channel" && (await joinedChannels(m)).get(chat)?.level === "external") {
    return fail("outside_recipients", "that's an external channel; agents stay inside the organisation", { chat });
  }
  const members = await chatMembers(m, chat);
  if (members.more) {
    return fail("outside_recipients", "that chat has too many members to check that all are inside the organisation; nothing was sent", { chat });
  }
  const outside = members.list.filter((x) => !inside(m, x.address)).map((x) => x.address ?? x.name ?? x.id ?? "someone");
  if (outside.length > 0) {
    return fail("outside_recipients", "that chat has people outside the organisation; nothing was sent", {
      chat,
      outside: outside.slice(0, 20),
      inside_domains: [...m.insideDomains],
    });
  }
  // A guest can have any address: everyone must be one of the organisation's own people.
  const people = await orgPeople(m, members.list.map((x) => x.id ?? ""));
  const strangers = members.list.filter((x) => !x.id || !people.has(x.id)).map((x) => x.address ?? x.name ?? x.id ?? "someone");
  if (strangers.length > 0) {
    return fail("outside_recipients", "that chat has guests or people from another organisation; nothing was sent", { chat, outside: strangers.slice(0, 20) });
  }
  const parent = str(info.parent_chat_id);
  return parent ? insideChat(m, parent) : null;
}

/** The chat ids of every external channel the person is in (fetched once per request). */
/**
 * The person's joined channels, by chat. Cliq answers a level filter on its
 * channel list with a "technical error", so the whole list is read once per
 * request and each channel's own level is looked at.
 */
async function joinedChannels(m: CliqCtx): Promise<Map<string, { id: string | null; uniqueName: string | null; level: string | null }>> {
  if (m.channelOf) return m.channelOf;
  const out = new Map<string, { id: string | null; uniqueName: string | null; level: string | null }>();
  let next: string | undefined;
  for (let i = 0; i < 20; i++) {
    const body = await m.api.call({ v: 3, method: "GET", path: "/channels", query: { joined: true, limit: 100, next_token: next } });
    for (const c of list(body, "data", "channels")) {
      const chat = str(c.chat_id);
      if (chat) out.set(chat, { id: str(c.channel_id), uniqueName: str(c.unique_name), level: str(c.level) });
    }
    next = str(body.next_token) ?? undefined;
    if (!next) break;
  }
  m.channelOf = out;
  return out;
}

/** The id Cliq gives a new message, wherever in its answer it puts it. */
function newMessageId(body: Raw): string | null {
  const data = (body.data ?? {}) as Raw;
  const raw = str(body.message_id) ?? str(body.id) ?? str(data.message_id) ?? str(data.id);
  if (!raw) return null;
  // Cliq hands it back address-encoded with a space ("1797…%2032161…"); the id is "1797…_32161…".
  let id = raw;
  try {
    id = decodeURIComponent(raw);
  } catch {
    // keep it as given
  }
  return id.trim().replace(/\s+/g, "_");
}

/** Where a post or file goes in Cliq for a checked chat or a person. */
async function postPath(m: CliqCtx, target: { chat: string | null; address: string | null }, what: "message" | "files"): Promise<string> {
  if (!target.chat) return `/buddies/${encodeURIComponent(target.address!)}/${what}`;
  const ch = (await joinedChannels(m)).get(target.chat);
  if (what === "message" && ch?.id) return `/channels/${ch.id}/message`;
  if (what === "files" && ch?.uniqueName) return `/channelsbyname/${encodeURIComponent(ch.uniqueName)}/files`;
  return `/chats/${target.chat}/${what}`;
}

/** The ids among these that are the organisation's own people (not guests or clients). */
async function orgPeople(m: CliqCtx, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const wanted = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < wanted.length; i += 100) {
    const batch = wanted.slice(i, i + 100);
    const body = await m.api.call({
      v: 2,
      method: "GET",
      path: "/users",
      query: { user_ids: batch.join(","), user_type: "org_user", ignore_guests: true, limit: 100 },
    });
    for (const x of list(body, "data", "users")) {
      for (const k of [str(x.id), str(x.zuid), str(x.user_id)]) if (k && batch.includes(k)) found.add(k);
    }
  }
  return found;
}

/** Null unless the channel is an external one. */
async function externalChannel(m: CliqCtx, channel: string): Promise<Outcome | null> {
  const ch = await m.api.call({ v: 3, method: "GET", path: `/channels/${channel}` });
  const c = ((ch.data as Raw | undefined) ?? ch) as Raw;
  return str(c.level) === "external" || channel.startsWith("E")
    ? fail("outside_recipients", "that's an external channel; agents stay inside the organisation", { channel })
    : null;
}

/** A colleague named by address or id: their id and address, if they're inside. */
async function insidePerson(m: CliqCtx, ref: string): Promise<{ ok: true; id: string | null; address: string } | { ok: false; out: Outcome }> {
  let address: string | null;
  let id: string | null = null;
  if (ref.includes("@")) {
    address = plainAddress(ref);
    if (!address) return { ok: false, out: fail("invalid_request", `"${ref}" must be one plain email address or a person's id`) };
  } else {
    const body = await m.api.call({ v: 2, method: "GET", path: `/users/${encodeURIComponent(ref)}` });
    const x = ((body.data as Raw | undefined) ?? body) as Raw;
    address = str(x.email_id) ? plainAddress(str(x.email_id)!) : null;
    id = str(x.id) ?? str(x.zuid) ?? ref;
  }
  if (!address || !inside(m, address)) {
    return {
      ok: false,
      out: fail("outside_recipients", "only people inside the organisation can be reached or added; nothing was changed", {
        outside: [address ?? ref],
        inside_domains: [...m.insideDomains],
      }),
    };
  }
  // One of the organisation's own people (a guest can have any address).
  const body = await m.api.call({ v: 2, method: "GET", path: "/users", query: { user_ids: id ?? address, user_type: "org_user", ignore_guests: true } });
  const hit = list(body, "data", "users").find(
    (x) => (id !== null && [str(x.id), str(x.zuid)].includes(id)) || plainAddress(str(x.email_id) ?? "") === address,
  );
  if (!hit) {
    return {
      ok: false,
      out: fail("outside_recipients", "that person isn't one of the organisation's own people in Cliq (a guest, or from elsewhere); nothing was changed", {
        outside: [address],
      }),
    };
  }
  return { ok: true, id: id ?? str(hit.id) ?? str(hit.zuid), address };
}

// ── mentions in text ────────────────────────────────────────────────────

/**
 * Mentions reach people beyond the chat: a channel mention ({#…}) notifies
 * that whole channel and posts there, a team mention notifies a team. Only
 * {@all}, {@available} and mentions of people already in the chat are let
 * through. Null when the text is fine.
 */
async function checkMentions(m: CliqCtx, text: string, chat: string | null, colleague: string | null): Promise<Outcome | null> {
  const tokens = [...text.matchAll(/\{([@#])([^{}\s]{1,200})\}/g)];
  if (tokens.length === 0) return null;
  let members: Member[] | null = null;
  for (const [, sigil, raw] of tokens) {
    const who = raw.replace(/^!/, "");
    if (sigil === "#") {
      return fail("outside_recipients", "a channel mention notifies everyone in that channel; mention people in this chat instead", { mention: `{#${raw}}` });
    }
    if (who === "all" || who === "available") continue;
    if (chat === null) {
      if (colleague !== null && (who.toLowerCase() === colleague)) continue;
      return fail("outside_recipients", "in a direct message, only the person you're writing to can be mentioned", { mention: `{@${raw}}` });
    }
    members ??= (await chatMembers(m, chat)).list;
    const hit = members.some((x) => x.id === who || (x.address !== null && x.address.toLowerCase() === who.toLowerCase()));
    if (!hit) {
      return fail("outside_recipients", "only people in this chat (or {@all} / {@available}) can be mentioned; a mention of anyone else or a team reaches beyond it", {
        mention: `{@${raw}}`,
      });
    }
  }
  return null;
}

// ── the hourly posting limit ────────────────────────────────────────────

/** Things that can't have happened when Zoho answered this way. */
const SURELY_NOT_SENT = new Set(["refused", "forbidden", "no_access", "not_found", "rejected", "rate_limited", "too_large"]);

async function posting(m: CliqCtx, count: number, send: () => Promise<Record<string, unknown>>): Promise<Outcome> {
  const at = m.now();
  const taken: number[] = [];
  for (let i = 0; i < count; i++) {
    if (!m.posts.reserve(m.userId, m.postCap, at + i)) {
      for (const t of taken) m.posts.release(m.userId, t);
      const free = m.posts.nextFree(m.userId, at);
      return fail("post_limit", `this person's agents have posted ${m.postCap} times in the last hour; wait, or ask the user`, {
        ...(free ? { next_free: formatTime(free, m.zone) } : {}),
      });
    }
    taken.push(at + i);
  }
  try {
    return done(await send());
  } catch (err) {
    if (err instanceof ZohoError && SURELY_NOT_SENT.has(err.kind)) {
      for (const t of taken) m.posts.release(m.userId, t);
      throw err;
    }
    // It may have gone out: the places stay taken, and the agent is told.
    return fail("post_outcome_unknown", "Zoho didn't answer clearly, so this may or may not have been posted; read the chat before trying again");
  }
}

// ── work ────────────────────────────────────────────────────────────────

export async function workAction(m: CliqCtx, input: ZohoCliqInput, sentName: string | null): Promise<Outcome> {
  switch (input.action) {
    case "post": {
      const target = await whereTo(m, input.chat, input.to);
      if (target.ok === false) return target.out;
      const mentions = await checkMentions(m, input.text, target.chat, target.address);
      if (mentions) return mentions;
      return posting(m, 1, async () => {
        const body = await m.api.call({
          v: 2,
          method: "POST",
          path: await postPath(m, target, "message"),
          // sync_message: Cliq answers with the new message's id.
          json: { text: input.text, sync_message: true, ...(input.reply_to ? { reply_to: input.reply_to } : {}) },
        });
        return { posted: true, message: newMessageId(body), ...(target.chat ? { chat: target.chat } : { to: target.address }) };
      });
    }
    case "forward": {
      for (const c of input.to_chats) {
        const out = await insideChat(m, c);
        if (out) return out;
      }
      return posting(m, input.to_chats.length * input.messages.length, async () => {
        const body = await m.api.call({
          v: 3,
          method: "POST",
          path: "/messages",
          json: { source: { chat_id: input.chat, message_ids: input.messages }, recipients: { chat_ids: input.to_chats.join(",") } },
        });
        const data = (body.data ?? {}) as Raw;
        return { forwarded: (data.forwarded as Raw | undefined)?.chat_ids ?? input.to_chats, failures: data.failures ?? [] };
      });
    }
    case "send_file": {
      if (!m.sentFile || !sentName) return fail("invalid_request", "attach the file to send");
      if (m.sentFile.bytes.byteLength > MAX_FILE_BYTES) return fail("too_large", "the most that can be sent is 250 MB");
      const target = await whereTo(m, input.chat, input.to);
      if (target.ok === false) return target.out;
      if (input.comment) {
        const mentions = await checkMentions(m, input.comment, target.chat, target.address);
        if (mentions) return mentions;
      }
      const form = new FormData();
      form.append("files", new Blob([m.sentFile.bytes as Uint8Array<ArrayBuffer>]), sentName);
      // Cliq takes the comments as a list, one per file.
      if (input.comment) form.append("comments", JSON.stringify([input.comment]));
      return posting(m, 1, async () => {
        const body = await m.api.call({
          v: 2,
          method: "POST",
          path: await postPath(m, target, "files"),
          form,
          transfer: true,
        });
        return { sent: true, name: sentName, message: newMessageId(body), ...(target.chat ? { chat: target.chat } : { to: target.address }) };
      });
    }
    case "edit": {
      const out = (await insideChat(m, input.chat)) ?? (await checkMentions(m, input.text, input.chat, null));
      if (out) return out;
      await m.api.call({ v: 2, method: "PUT", path: `/chats/${input.chat}/messages/${input.message}`, json: { text: input.text } });
      return done({ edited: true, chat: input.chat, message: input.message });
    }
    case "react": {
      const out = await insideChat(m, input.chat);
      if (out) return out;
      await m.api.call({ v: 2, method: "POST", path: `/chats/${input.chat}/messages/${input.message}/reactions`, json: { emoji_code: input.emoji } });
      return done({ reacted: input.emoji, chat: input.chat, message: input.message });
    }
    case "unreact":
      await m.api.call({ v: 2, method: "DELETE", path: `/chats/${input.chat}/messages/${input.message}/reactions`, json: { emoji_code: input.emoji } });
      return done({ removed_reaction: input.emoji, chat: input.chat, message: input.message });
    case "star":
      // Private to the person: no inside check.
      await m.api.call({ v: 3, method: "POST", path: "/stars", json: { chat_id: input.chat, message_id: input.message, star_type: input.as ?? "important" } });
      return done({ starred: input.message, as: input.as ?? "important" });
    case "pin": {
      const out = await insideChat(m, input.chat);
      if (out) return out;
      await m.api.call({ v: 3, method: "POST", path: `/chats/${input.chat}/pin-messages`, json: { message_id: input.message, expiry_time: -1, notify: false } });
      return done({ pinned: input.message, chat: input.chat });
    }
    case "mark_read":
      await m.api.call({ v: 3, method: "PUT", path: `/chats/${input.chat}`, json: { operation: "mark_as_read", last_message_id: input.up_to } });
      return done({ marked_read: input.chat, up_to: input.up_to });
    case "set_status":
      await m.api.call({ v: 2, method: "PUT", path: `/statuses/${input.status}/set` });
      return done({ status: input.status, set: true });
    case "remind": {
      const t = parseTimeIn(input.at, input.time_zone, "at");
      if (t.ok === false) return fail("bad_time", t.error);
      if (t.ms <= m.now()) return fail("bad_time", "at is already past");
      // Only the person's own reminders: about something, or about a message
      // (Cliq names the message by the time it was sent). Never one that
      // notifies a chat or other people.
      let json: Record<string, unknown>;
      if (input.message) {
        if (!input.chat) return fail("invalid_request", "a reminder about a message needs its chat too");
        const sentAt = /^(\d{13})/.exec(input.message)?.[1];
        if (!sentAt) return fail("invalid_request", "message must be a Cliq message id (it starts with the time it was sent)");
        json = { chat_id: input.chat, message_id: Number(sentAt), time: t.ms };
      } else {
        if (!input.text) return fail("invalid_request", "give text for the reminder (or a chat and message to be reminded about)");
        json = { content: input.text, time: t.ms };
      }
      const body = await m.api.call({ v: 2, method: "POST", path: "/reminders", json });
      return done({ reminder: str(body.id) ?? str((body.data as Raw | undefined)?.id), at: formatTime(t.ms, m.zone), ...note(m) });
    }
    case "update_reminder": {
      if (!input.text && !input.at) return fail("invalid_request", "give new text or a new time");
      let ms: number | undefined;
      if (input.at) {
        const t = parseTimeIn(input.at, input.time_zone, "at");
        if (t.ok === false) return fail("bad_time", t.error);
        ms = t.ms;
      }
      await m.api.call({ v: 2, method: "PUT", path: `/reminders/${input.reminder}`, json: { ...(input.text ? { content: input.text } : {}), ...(ms ? { time: ms } : {}) } });
      return done({ reminder: input.reminder, updated: true });
    }
    case "complete_reminder": {
      const doneNow = input.done ?? true;
      await m.api.call({ v: 2, method: "PUT", path: `/reminders/${input.reminder}/${doneNow ? "complete" : "incomplete"}` });
      return done({ reminder: input.reminder, done: doneNow });
    }
    case "create_channel": {
      if (input.level === "team" && !input.teams?.length) return fail("invalid_request", "a team channel needs teams (their ids)");
      const members = await insideMembers(m, input.members ?? []);
      if (members.ok === false) return members.out;
      const body = await m.api.call({
        v: 3,
        method: "POST",
        path: "/channels",
        json: {
          name: input.name,
          level: input.level,
          ...(input.description ? { description: input.description } : {}),
          ...(members.list.length ? { email_ids: members.list.map((x) => x.address) } : {}),
          ...(input.teams?.length ? { team_ids: input.teams.map(Number) } : {}),
          configurations: { allow_client_user: "disable" },
        },
      });
      const c = ((body.data as Raw | undefined) ?? body) as Raw;
      return done({ channel: str(c.channel_id), chat: str(c.chat_id), name: str(c.name) ?? input.name, level: input.level });
    }
    case "create_group_chat": {
      const members = await insideMembers(m, input.members);
      if (members.ok === false) return members.out;
      const ids = members.list.map((x) => x.id);
      if (ids.some((x) => !x)) return fail("invalid_request", "give members by their Cliq id (from people), so the group chat can be made");
      const body = await m.api.call({ v: 3, method: "POST", path: "/chats", json: { chat_type: "group_chat", title: input.title, user_ids: ids } });
      const c = ((body.data as Raw | undefined) ?? body) as Raw;
      return done({ chat: str(c.chat_id), title: str(c.name) ?? input.title });
    }
    case "join_channel": {
      const out = await externalChannel(m, input.channel);
      if (out) return out;
      await m.api.call({ v: 3, method: "PUT", path: `/channels/${input.channel}/members/me` });
      return done({ joined: input.channel });
    }
    case "leave_channel":
      await m.api.call({ v: 3, method: "POST", path: `/channels/${input.channel}/members/me` });
      return done({ left: input.channel });
    case "add_members":
    case "remove_members": {
      if ((input.channel === undefined) === (input.chat === undefined)) return fail("invalid_request", "give one of channel or chat");
      const adding = input.action === "add_members";
      const members = adding ? await insideMembers(m, input.members) : await namedMembers(m, input.members);
      if (members.ok === false) return members.out;
      if (input.channel) {
        if (adding) {
          // Bringing someone in shows them the channel: it must be all inside.
          const ch = await m.api.call({ v: 3, method: "GET", path: `/channels/${input.channel}` });
          const c = ((ch.data as Raw | undefined) ?? ch) as Raw;
          if (str(c.level) === "external" || input.channel.startsWith("E")) {
            return fail("outside_recipients", "that's an external channel; agents stay inside the organisation", { channel: input.channel });
          }
          const chat = str(c.chat_id);
          if (!chat) return fail("zoho_unavailable", "Zoho didn't say which chat this channel is, so its members couldn't be checked");
          const out = await insideChat(m, chat);
          if (out) return out;
        }
        const body = await m.api.call({
          v: 3,
          method: adding ? "POST" : "DELETE",
          path: `/channels/${input.channel}/members`,
          json: {
            members: members.list.map((x) => (x.address ? { email_id: x.address } : { user_id: x.id })),
            ...(adding ? { invite_other_org_user: false, send_invite_mail: false } : {}),
          },
        });
        return done({ channel: input.channel, [adding ? "added" : "removed"]: list(body, "data").map((x) => str(x.email_id) ?? str(x.user_id)), errors: body.errors ?? [] });
      }
      if (adding) {
        const out = await insideChat(m, input.chat!);
        if (out) return out;
      }
      const ids = members.list.map((x) => x.id);
      if (ids.some((x) => !x)) return fail("invalid_request", "give members by their Cliq id (from people or members)");
      await m.api.call(
        adding
          ? { v: 3, method: "POST", path: `/chats/${input.chat}/members`, json: { user_ids: ids } }
          : { v: 3, method: "DELETE", path: `/chats/${input.chat}/members`, query: { user_ids: ids.join(",") } },
      );
      return done({ chat: input.chat, [adding ? "added" : "removed"]: ids });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}

/** Where a post goes: a chat (checked inside) or one colleague (checked inside). */
async function whereTo(
  m: CliqCtx,
  chat: string | undefined,
  to: string | undefined,
): Promise<{ ok: true; chat: string | null; address: string | null } | { ok: false; out: Outcome }> {
  if ((chat === undefined) === (to === undefined)) return { ok: false, out: fail("invalid_request", "give one of chat or to") };
  if (chat) {
    const out = await insideChat(m, chat);
    return out ? { ok: false, out } : { ok: true, chat, address: null };
  }
  const p = await insidePerson(m, to!);
  return p.ok === true ? { ok: true, chat: null, address: p.address } : { ok: false, out: p.out };
}

async function insideMembers(m: CliqCtx, refs: string[]): Promise<{ ok: true; list: Array<{ id: string | null; address: string }> } | { ok: false; out: Outcome }> {
  const out: Array<{ id: string | null; address: string }> = [];
  for (const r of refs) {
    const p = await insidePerson(m, r);
    if (p.ok === false) return p;
    out.push({ id: p.id, address: p.address });
  }
  return { ok: true, list: out };
}

/** Members being removed: anyone may be taken out; ids or plain addresses only. */
async function namedMembers(m: CliqCtx, refs: string[]): Promise<{ ok: true; list: Array<{ id: string | null; address: string | null }> } | { ok: false; out: Outcome }> {
  const out: Array<{ id: string | null; address: string | null }> = [];
  for (const r of refs) {
    if (r.includes("@")) {
      const a = plainAddress(r);
      if (!a) return { ok: false, out: fail("invalid_request", `"${r}" must be one plain email address or a person's id`) };
      out.push({ id: null, address: a });
    } else {
      out.push({ id: r, address: null });
    }
  }
  return { ok: true, list: out };
}
