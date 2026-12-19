/**
 * zoho-connect/connect.ts — what each action does in the person's Connect.
 *
 * - Reading never changes anything, in any network the person belongs to.
 * - Every change happens in the organisation's own network: named colleagues
 *   must be the organisation's own people, and a group with clients or
 *   guests in it is left alone. The network's feed, boards and town halls
 *   are the network's own, outsiders or not (agreed at the shape's close).
 * - Agents change only the person's own words: a post, comment, event or
 *   forum post someone else wrote is refused, admin or not. Tasks are shared
 *   work and are updated whoever made them.
 * - Nothing is deleted: Connect has no bin, so no action here removes a
 *   post, comment, task, board, group, manual, article, event or file, and
 *   no update is sent with Connect's remove-files or remove-invitees fields.
 * - Each post, comment and new item counts against the hourly cap;
 *   announcements, must-reads, read reminders and town halls against the
 *   daily one. Both are held before anything is sent.
 */

import { fail, type ServiceResult } from "../../engine/types.js";
import type { SendLog } from "../../zoho/send-log.js";
import { ZohoError, type ConnectApi, type Params } from "./connect-api.js";
import { actionLevel, type In, type ZohoConnectInput } from "./input.js";

/** Connect's own limit on a file in a post, comment or event. */
export const MAX_POST_FILE_BYTES = 10 * 1024 * 1024;
/** Connect's own limit on a file attached to a task. */
export const MAX_TASK_FILE_BYTES = 50 * 1024 * 1024;
/** The most this service downloads in one go. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
/** How long what's known about a person's networks and colleagues is kept. */
const KNOWN_FOR_MS = 10 * 60 * 1000;
/** A group's members are read this many pages deep before giving up. */
const GROUP_PAGES = 20;

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v.filter(isObj) as Json[]) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null);

export interface Network {
  id: string;
  name: string | null;
  url: string | null;
  /** The organisation's own network (its intranet), where agents may act. */
  own: boolean;
}

/** What's known about one person's Connect, kept a little while (Connect allows few of these calls a minute). */
export interface Known {
  at: number;
  networks?: Network[];
  me?: Map<string, string>;
  members?: Map<string, { corporate: Set<string>; outsiders: Set<string> }>;
  /** Each group's check, by network and group. */
  groups?: Map<string, Failure | null>;
}

export interface ConnectCtx {
  api: ConnectApi;
  userId: string;
  level: string;
  postCap: number;
  posts: SendLog;
  announceCap: number;
  announces: SendLog;
  known: Known;
  /** Files sent with the request, in the order given. */
  sentFiles: { bytes: Buffer; name: string }[];
  now: () => number;
  /** Adds an output file; returns its place in the answer's files. */
  addFile: (ext: string, bytes: Buffer) => number;
}

export type Outcome = { ok: true; result: unknown } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: unknown): Outcome => ({ ok: true, result });
type Failure = Extract<Outcome, { ok: false }>;
const isFailure = (x: unknown): x is Failure => isObj(x) && x.ok === false;
/** A refusal, as the failure it always is. */
const no = (...args: Parameters<typeof fail>) => fail(...args) as Failure;

// ── the person's networks, self and colleagues ──────────────────────────

async function networks(m: ConnectCtx): Promise<Network[]> {
  if (m.known.networks) return m.known.networks;
  let all: Json[] = [];
  try {
    const r = await m.api.call({ method: "GET", path: "/allScopes" });
    all = list(((r.allScopes ?? {}) as Json).scopes);
  } catch (err) {
    if (!(err instanceof ZohoError && err.code === "NO_NETWORKS_FOUND")) throw err;
  }
  // The organisation's own network is the person's default intranet: the one
  // Zoho flags as theirs and ties to an organisation. Partner and client
  // networks carry no organisation; another company's intranet isn't their
  // default. Without that flag nothing counts as their own.
  const intranet = all.find((s) => str(s.zoid) && s.isDefault === "true");
  m.known.networks = all.map((s) => ({ id: str(s.id) ?? "", name: str(s.name), url: str(s.url), own: s === intranet }));
  return m.known.networks;
}

/** The network to work in: the one named (it must be one of the person's), else the organisation's own. */
async function networkFor(m: ConnectCtx, named: string | undefined, toChange: boolean): Promise<string | Failure> {
  const all = await networks(m);
  const own = all.find((n) => n.own);
  if (!named) {
    if (own) return own.id;
    return no("no_network", "this person isn't in their organisation's own Connect network; agents can only read, and need a network named (see networks)");
  }
  const net = all.find((n) => n.id === named);
  if (!net) return no("not_found", "this person isn't in that network (see networks)");
  if (toChange && !net.own) {
    return no("outside", "that network isn't the organisation's own, so people from outside may be in it; agents only read there");
  }
  return net.id;
}

async function myId(m: ConnectCtx, net: string): Promise<string> {
  m.known.me ??= new Map();
  const had = m.known.me.get(net);
  if (had) return had;
  const r = await m.api.call({ method: "GET", path: "/myProfile", params: { scopeID: net } });
  const zuid = str(((r.userDetails ?? {}) as Json).zuid);
  if (!zuid) throw new ZohoError("unavailable", "Zoho didn't say who this person is", null);
  m.known.me.set(net, zuid);
  return zuid;
}

async function members(m: ConnectCtx, net: string) {
  m.known.members ??= new Map();
  const had = m.known.members.get(net);
  if (had) return had;
  const r = await m.api.call({ method: "GET", path: "/scopeMembers", params: { scopeID: net } });
  const s = (r.scopeMembers ?? {}) as Json;
  const corporate = new Set(
    list(s.usersData)
      .filter((u) => (str(u.type) ?? "C") === "C")
      .map((u) => str(u.id))
      .filter((x): x is string => !!x),
  );
  const outsiders = new Set(
    [...list(s.clientsData), ...list(s.externalClientsData), ...list(s.usersData).filter((u) => (str(u.type) ?? "C") !== "C")]
      .map((u) => str(u.id))
      .filter((x): x is string => !!x),
  );
  for (const k of ["clientIds", "externalClientIds"]) for (const x of Array.isArray(s[k]) ? (s[k] as unknown[]) : []) if (str(x)) outsiders.add(str(x)!);
  const known = { corporate, outsiders };
  m.known.members.set(net, known);
  return known;
}

/** Every named colleague must be one of the organisation's own people. */
async function onlyColleagues(m: ConnectCtx, net: string, ids: string[] | undefined): Promise<Failure | null> {
  if (!ids || ids.length === 0) return null;
  const { corporate } = await members(m, net);
  const others = ids.filter((x) => !corporate.has(x));
  return others.length > 0
    ? no("outside", "only the organisation's own people can be named here (not clients, guests or anyone outside); see people", { not_colleagues: others })
    : null;
}

/** A group is somewhere agents act only when no one from outside the organisation is in it. */
async function groupInside(m: ConnectCtx, net: string, group: string | undefined): Promise<Failure | null> {
  if (!group) return null;
  const { outsiders } = await members(m, net);
  if (outsiders.size === 0) return null; // the network has no one from outside at all
  m.known.groups ??= new Map();
  const key = `${net}:${group}`;
  if (m.known.groups.has(key)) return m.known.groups.get(key)!;
  const found = await groupCheck(m, net, group, outsiders);
  m.known.groups.set(key, found);
  return found;
}

async function groupCheck(m: ConnectCtx, net: string, group: string, outsiders: Set<string>): Promise<Failure | null> {
  for (let page = 0; page < GROUP_PAGES; page++) {
    const r = await m.api.call({ method: "GET", path: "/groupMembers", params: { scopeID: net, partitionId: group, pageIndex: page } });
    const users = list(r.usersDetails);
    if (users.some((u) => (str(u.type) ?? "C") !== "C" || outsiders.has(str(u.zuid) ?? str(u.id) ?? ""))) {
      return no("outside", "people from outside the organisation are in that group, so agents don't act there");
    }
    const count = Number(r.count);
    if (users.length === 0 || (Number.isFinite(count) && (page + 1) * users.length >= count)) return null;
  }
  return no("outside", "that group is too big to check for people from outside the organisation, so agents don't act there");
}

/** How many pages of the person's private posts are looked through for one. */
const PRIVATE_PAGES = 5;

async function postOf(m: ConnectCtx, net: string, post: string): Promise<Json> {
  try {
    const r = await m.api.call({ method: "GET", path: "/v1/singleStream", params: { scopeID: net, streamId: post, commentLimit: 1 } });
    const s = (r.stream ?? {}) as Json;
    if (str(s.id) || str(s.type)) return s;
  } catch (err) {
    if (!(err instanceof ZohoError && err.kind === "not_found")) throw err;
  }
  // A private post isn't shown singly; it's found among the person's private posts.
  let cursor: string | undefined;
  for (let page = 0; page < PRIVATE_PAGES; page++) {
    const r = await m.api.call({ method: "GET", path: "/privateStreams", params: { scopeID: net, streamLimit: 200, commentLimit: 1, modifiedTime: cursor } });
    const streams = list(r.streams ?? ((r.privateStreams ?? {}) as Json).streams);
    const found = streams.find((x) => str(x.id) === post);
    if (found) return found;
    const next = str(r.modifiedTime);
    if (streams.length === 0 || !next || next === cursor) break;
    cursor = next;
  }
  throw new ZohoError("not_found", "Connect has no such post", null);
}

/** Connect wraps most answers in one object named after the call (`{"addTask": {…}}`). */
const inner = (r: Json): Json => {
  const vals = Object.values(r);
  return vals.length === 1 && isObj(vals[0]) ? (vals[0] as Json) : r;
};

const authorOf = (item: Json) => str(((item.author ?? item.userDetails ?? {}) as Json).zuid);

/** Where a post is shown must also be inside (its group, if it's in one). */
async function placeInside(m: ConnectCtx, net: string, post: string): Promise<Failure | null> {
  const { outsiders } = await members(m, net);
  if (outsiders.size === 0) return null;
  const s = await postOf(m, net, post);
  const part = (s.partition ?? {}) as Json;
  // Groups are where outsiders are let in; boards, town halls and the feed
  // are the network's (outsiders there are accepted: see the shape's close-out).
  return str(part.id) && (str(part.type) ?? "GROUP").toUpperCase() === "GROUP" ? groupInside(m, net, str(part.id)!) : null;
}

const notOwn = (what: string) => no("not_own", `that ${what} was written by someone else; agents change only what this person wrote`);

// ── times, files, the caps ─────────────────────────────────────────────

const TIMED = ["at", "start", "due", "end", "from", "to"] as const;

/**
 * Connect reads a day and time as the clock in the person's Connect time
 * zone. A time given with its offset is turned into that clock, which needs
 * the zone named (Connect doesn't tell apps a person's zone).
 */
export function inConnectTime<T extends object>(input: T): T | Failure {
  const tz = (input as { time_zone?: string }).time_zone;
  const out = { ...input } as Record<string, unknown>;
  for (const k of TIMED) {
    const v = out[k];
    if (typeof v !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(v)) {
      if (typeof v === "string") out[k] = v.slice(0, 16);
      continue;
    }
    if (!tz) {
      return no("invalid_request", `${k} has an offset, so time_zone is needed too: the person's Connect time zone (or give the time as their clock reads, without an offset)`);
    }
    const instant = new Date(v);
    if (Number.isNaN(instant.getTime())) return no("invalid_request", `${k} isn't a real time`);
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(instant)
        .map((x) => [x.type, x.value]),
    );
    out[k] = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }
  return out as T;
}

/** A day or day-and-time split into Connect's separate fields: `prefix` + Year/Month/Date/Hour/Min (by `names`). */
function timeFields(at: string | undefined, names: [string, string, string, string?, string?]): Params {
  if (!at) return {};
  const [d, t] = at.split("T");
  const [y, mo, da] = d.split("-").map(Number);
  const out: Params = { [names[0]]: String(y), [names[1]]: String(mo), [names[2]]: String(da) };
  if (t && names[3] && names[4]) {
    const [h, mi] = t.split(":").map(Number);
    out[names[3]] = String(h);
    out[names[4]] = String(mi);
  }
  return out;
}
const SCHEDULE: [string, string, string, string, string] = ["createdYear", "createdMonth", "createdDate", "createdHour", "createdMin"];
const START: [string, string, string, string, string] = ["startYear", "startMonth", "startDate", "startHour", "startMin"];
const END: [string, string, string, string, string] = ["endYear", "endMonth", "endDate", "endHour", "endMin"];
const TASK_START: [string, string, string, string, string] = ["syear", "smonth", "sdate", "shour", "sminute"];
const TASK_DUE: [string, string, string, string, string] = ["eyear", "emonth", "edate", "ehour", "eminute"];

/** The sent files, kept by Connect for a post, comment or event; their ids. */
async function uploaded(m: ConnectCtx, net: string): Promise<string | Failure | undefined> {
  if (m.sentFiles.length === 0) return undefined;
  if (m.sentFiles.some((f) => f.bytes.byteLength > MAX_POST_FILE_BYTES)) return no("too_large", "Connect takes files up to 10 MB each on posts, comments and events");
  const r = await m.api.call({
    method: "POST",
    path: "/uploadFiles",
    params: { scopeID: net },
    files: m.sentFiles.map((f) => ({ field: "previewFile", bytes: f.bytes, name: f.name })),
  });
  // The lists come on the answer itself or inside its one wrapper.
  const body = (Array.isArray(r.uploadedFiles) ? r : (Object.values(r).find((v) => isObj(v) && Array.isArray(v.uploadedFiles)) ?? r)) as Json;
  // Each file is its id, or an object holding it.
  const ids = (Array.isArray(body.uploadedFiles) ? (body.uploadedFiles as unknown[]) : [])
    .map((f) => (isObj(f) ? (str(f.attachmentId) ?? str(f.fileId) ?? str(f.id)) : str(f)))
    .filter((x): x is string => !!x);
  if (ids.length !== m.sentFiles.length) {
    const why = list(body.notUploadedFiles)
      .map((f) => str(f.message) ?? str(((f.fileInfo ?? {}) as Json).message))
      .filter((x): x is string => !!x);
    throw new ZohoError("rejected", why.length > 0 ? `Connect didn't keep every file: ${why.join("; ").slice(0, 300)}` : "Connect didn't keep every file (it refuses programs and some kinds of file)", null);
  }
  return ids.join(",");
}

/** Does `work` under one of the person's caps, holding a place first and giving it back if Zoho clearly said no. */
async function underCap(m: ConnectCtx, which: "post" | "announce", work: () => Promise<Outcome>): Promise<Outcome> {
  const [log, cap] = which === "post" ? [m.posts, m.postCap] : [m.announces, m.announceCap];
  const at = m.now();
  if (!log.reserve(m.userId, cap, at)) {
    const free = log.nextFree(m.userId, at);
    return which === "post"
      ? no("post_limit", `agents have posted or made ${cap} things for this person in the last hour, the most this instance allows; nothing was sent`, {
          posts_per_hour: cap,
          ...(free ? { next_free: new Date(free).toISOString() } : {}),
        })
      : no("announce_limit", `agents have sent ${cap} announcements, must-reads, reminders or town halls for this person in the last day, the most this instance allows; nothing was sent`, {
          announcements_per_day: cap,
          ...(free ? { next_free: new Date(free).toISOString() } : {}),
        });
  }
  try {
    const out = await work();
    if (out.ok !== true) log.release(m.userId, at);
    return out;
  } catch (err) {
    // A clear refusal made nothing, so its place goes back; an unclear failure keeps it.
    if (err instanceof ZohoError && err.kind !== "unavailable") log.release(m.userId, at);
    throw err;
  }
}

/** A safe extension for an output file, from the name Zoho gives. */
function extOf(disposition: string | null): string {
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? "")?.[1] ?? "";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "bin";
}

const pageIndex = (page: number | undefined) => (page ? page - 1 : undefined);
const get = (m: ConnectCtx, path: string, params: Params) => m.api.call({ method: "GET", path, params });
const post = (m: ConnectCtx, path: string, params: Params) => m.api.call({ method: "POST", path, params });
/** A change to something that already exists: its ids go in the address, only its words in the form. */
const postWords = (m: ConnectCtx, path: string, params: Params, words: string[]) => m.api.call({ method: "POST", path, params, formOnly: words });

// ── actions ─────────────────────────────────────────────────────────────

export async function runAction(m: ConnectCtx, input: ZohoConnectInput): Promise<Outcome> {
  if (input.action === "networks") return done({ networks: await networks(m) });
  const toChange = actionLevel(input.action) !== "read";
  const net = await networkFor(m, input.network, toChange);
  if (isFailure(net)) return net;
  return (toChange ? change : read)(m, net, input);
}


const SEARCH_PATHS: Record<In<"search">["in"], string> = {
  posts: "/v1/searchStreams",
  forum_posts: "/searchBlogs",
  tasks: "/searchTasks",
  manuals: "/searchManuals",
  articles: "/searchArticles",
  town_halls: "/searchTownhalls",
  files: "/searchFiles",
};
const TOWN_HALL_PATHS = { live: "/liveTownhalls", upcoming: "/upcomingTownhalls", completed: "/completedTownhalls" } as const;

async function read(m: ConnectCtx, net: string, input: ZohoConnectInput): Promise<Outcome> {
  const s = { scopeID: net };
  switch (input.action) {
    case "me": {
      const r = await get(m, "/myProfile", s);
      const all = await networks(m);
      return done({
        profile: r.userDetails ?? null,
        level: m.level,
        networks: all,
        posts_per_hour: m.postCap,
        ...(m.level === "work_announce" ? { announcements_per_day: m.announceCap } : {}),
      });
    }
    case "people":
      return done(await get(m, "/intranetUsers", { ...s, searchTerm: input.search, startLmt: ((input.page ?? 1) - 1) * 50, endLmt: (input.page ?? 1) * 50 }));
    case "person":
      if (!input.person === !input.email) return no("invalid_request", "give a person (their id) or an email, one of them");
      return done(await get(m, "/v1/userProfile", { ...s, userId: input.person, emailId: input.email, version: "0" }));
    case "feed":
      return done(await get(m, "/v1/recentStreams", { ...s, streamLimit: 30, commentLimit: 3, streamType: input.type, sortingType: input.sort, modifiedTime: input.cursor }));
    case "group_posts":
      return done(await get(m, "/v2/partitionStreams", { ...s, partitionId: input.group, streamType: input.type, streamLimit: 30, commentLimit: 3, pageIndex: pageIndex(input.page), modifiedTime: input.cursor }));
    case "post":
      return done(await get(m, "/v1/singleStream", { ...s, streamId: input.post, commentLimit: 50 }));
    case "posts":
      return done(await get(m, "/streams", { ...s, streamIds: input.posts.join(","), commentLimit: 3 }));
    case "comments":
      return done(await get(m, "/allComments", { ...s, streamId: input.post, isThread: true }));
    case "comment":
      return done(await get(m, "/comment", { ...s, commentId: input.comment }));
    case "private_posts":
      return done(await get(m, "/privateStreams", { ...s, streamLimit: 30, commentLimit: 3, modifiedTime: input.cursor }));
    case "followed_posts":
      return done(await get(m, "/postsIFollow", { ...s, modifiedTime: input.cursor }));
    case "bookmarked_posts":
      return done(await get(m, "/v1/bookmarkedStreams", { ...s, streamLimit: 30, modifiedTime: input.cursor }));
    case "mentions":
      return done(await get(m, "/mentionedItems", { ...s, streamLimit: 30, startIndex: ((input.page ?? 1) - 1) * 30 }));
    case "must_reads":
      return done(await get(m, "/mustReadPosts", { ...s, modifiedTime: input.cursor }));
    case "scheduled_posts":
      return done(await get(m, "/scheduledPosts", { ...s, modifiedTime: input.cursor }));
    case "search":
      return done(
        await get(m, SEARCH_PATHS[input.in], { ...s, query: input.query, partitionId: input.group, boardId: input.board, sortBy: input.sort, pageIndex: pageIndex(input.page), limit: 30 }),
      );
    case "groups":
      return done(await get(m, input.all ? "/allGroups" : "/userGroups", s));
    case "group_members":
      return done(await get(m, "/groupMembers", { ...s, partitionId: input.group, pageIndex: pageIndex(input.page) }));
    case "boards":
      return done(input.shared ? await get(m, "/sharedBoards", { ...s, pageIndex: pageIndex(input.page) }) : await get(m, "/v1/myBoards", s));
    case "board":
      return done(await get(m, "/boardSections", { ...s, boardId: input.board }));
    case "board_tasks":
      return done(await get(m, "/sectionTasks", { ...s, boardId: input.board, sectionId: input.section, isArchived: input.archived, pageIndex: pageIndex(input.page) }));
    case "task":
      return done(await get(m, "/singleTaskStream", { ...s, streamId: input.post, commentLimit: 50 }));
    case "my_tasks":
      return done(await get(m, "/tasks", { ...s, query: input.query, pageIndex: pageIndex(input.page) }));
    case "all_tasks":
      return done(await get(m, "/allTasks", { ...s, query: input.query, pageIndex: pageIndex(input.page) }));
    case "checklist":
      return done(await get(m, "/checklistItems", { ...s, taskId: input.task, filterType: "ALL" }));
    case "time_sheet":
      return done(await get(m, "/taskTimeSheet", { ...s, taskId: input.task, userId: input.person }));
    case "events":
      return done(
        await get(m, "/upcomingEvents", {
          ...s,
          partitionId: input.group,
          startTime: input.from ? Date.parse(`${input.from}T00:00:00Z`) : undefined,
          endTime: input.to ? Date.parse(`${input.to}T23:59:59Z`) : undefined,
          pageIndex: pageIndex(input.page),
        }),
      );
    case "event":
      return done(await get(m, "/singleEventStream", { ...s, streamId: input.event, commentLimit: 50 }));
    case "forum_posts":
      return done(await get(m, "/recentBlogs", { ...s, categoryId: input.category, pageIndex: pageIndex(input.page) }));
    case "forum_post":
      return done(await get(m, "/singleBlog", { ...s, blogId: input.forum_post, version: 2 }));
    case "town_halls":
      return done(await get(m, TOWN_HALL_PATHS[input.when], { ...s, modifiedTime: input.cursor, limit: 50 }));
    case "town_hall":
      return done(await get(m, "/infoAboutTownhall", { ...s, partitionId: input.town_hall }));
    case "town_hall_posts":
      return done(await get(m, "/townhallStreams", { ...s, partitionId: input.town_hall, modifiedTime: input.cursor }));
    case "surveys":
      return done(await get(m, "/surveys", { ...s, partitionId: input.group, filter: input.status, pageIndex: pageIndex(input.page) }));
    case "manuals":
      return done(await get(m, input.mine ? "/myManuals" : "/allManuals", s));
    case "manual":
      return done(await get(m, "/manualArticles", { ...s, manualId: input.manual }));
    case "chapters":
      return done(await get(m, "/getChaptersFromManual", { ...s, manualId: input.manual }));
    case "article":
      return done(await get(m, "/articleContent", { ...s, articleId: input.article, manualId: input.manual }));
    case "my_articles":
      return done(await get(m, "/myArticles", s));
    case "tags":
      return done(await get(m, "/getAllAvailableTags", { ...s, searchByTagName: input.search, pageIndex: pageIndex(input.page) }));
    case "notifications":
      return done(await get(m, "/userNotifications", { ...s, modifiedTime: input.cursor }));
    case "notification_count":
      return done(await get(m, "/notificationCounts", s));
    case "download":
      return download(m, net, input);
    default:
      return no("invalid_request", "unknown action");
  }
}

/** A file from Connect: only ever from the person's own Connect host. */
async function download(m: ConnectCtx, net: string, input: In<"download">): Promise<Outcome> {
  if (!input.url === !input.file) return no("invalid_request", "give a file's url or its fileId, one of them");
  // A file by its id: through the download page Connect's own site uses.
  const address = input.url ?? `/connect/downloadFile.do?${new URLSearchParams({ fileId: input.file!, scopeID: net })}`;
  let where: URL;
  try {
    where = new URL(address, m.api.host);
  } catch {
    return no("invalid_request", "that isn't a file address from Connect");
  }
  if (where.origin !== new URL(m.api.host).origin || where.username || where.password) {
    return no("invalid_request", "only files on this person's own Connect can be downloaded");
  }
  // Only file addresses: never one of Connect's own actions, which would go
  // out with the person's access and skip every check here.
  if (!isFileAddress(where.pathname)) return no("invalid_request", "that isn't a file's address (use the downloadUrl or url Connect gave for the file)");
  const got = await m.api.bytes(`${where.pathname}${where.search}`, MAX_DOWNLOAD_BYTES);
  // Nothing at all isn't a file: Connect gave this app nothing for that address.
  if (got.bytes.byteLength === 0 && !got.disposition) {
    return no("not_found", "Connect sent nothing back for that file; it may not hand that file to apps (try the file's url from an answer, if there is one)", {
      zoho_type: got.type ?? null,
    });
  }
  return done({ file: m.addFile(extOf(got.disposition), got.bytes), size: got.bytes.byteLength });
}

/** Connect's file addresses: its file viewer and download pages, never anything under its action API. */
export function isFileAddress(pathname: string): boolean {
  let p: string;
  try {
    p = decodeURIComponent(pathname).toLowerCase();
  } catch {
    return false;
  }
  if (p.includes("..") || p.includes("//") || p.includes("\\")) return false;
  if (/^\/pulse\/api(\/|$)/.test(p) || /^\/(connect|community)\/api(\/|$)/.test(p)) return false;
  return /^\/(pulse|connect)\/(viewfile\.do|downloadfile\.do|download[a-z]*\.do|file\/download)/.test(p);
}

const STATUS = { open: 0, started: 1, in_progress: 2, for_review: 3 } as const;
const COMPLETED = 4;

async function change(m: ConnectCtx, net: string, given: ZohoConnectInput): Promise<Outcome> {
  const input = inConnectTime(given);
  if (isFailure(input)) return input;
  const s = { scopeID: net };
  const checks = async (...c: Array<Promise<Failure | null>>) => (await Promise.all(c)).find((x) => x !== null) ?? null;
  switch (input.action) {
    // ── posts and comments ──
    case "write_post": {
      const refused = await groupInside(m, net, input.group);
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await post(m, "/v2/addStream", {
            ...s,
            streamContent: input.content,
            streamTitle: input.title,
            ...(input.group ? { partitionID: input.group, partitionType: "GROUP" } : {}),
            ...(input.link ? { streamType: "LINK", linkURL: input.link } : {}),
            fileIds: files,
            version: 2,
            ...timeFields(input.at, SCHEDULE),
          }),
        );
      });
    }
    case "ask": {
      const refused = await groupInside(m, net, input.group);
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await post(m, "/addQuestion", {
            ...s,
            streamTitle: input.title,
            streamContent: input.content,
            ...(input.group ? { partitionID: input.group, partitionType: "GROUP" } : {}),
            fileIds: files,
            version: 2,
            ...timeFields(input.at, SCHEDULE),
          }),
        );
      });
    }
    case "private_post": {
      const refused = await onlyColleagues(m, net, input.people);
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await post(m, "/addPrivatePost", {
            ...s,
            streamContent: input.content,
            streamTitle: input.title,
            isPrivate: true,
            streamMembers: input.people.join(","),
            fileIds: files,
            version: 2,
            ...timeFields(input.at, SCHEDULE),
          }),
        );
      });
    }
    case "idea": {
      const refused = await groupInside(m, net, input.group);
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await post(m, "/addIdea", {
            ...s,
            streamTitle: input.title,
            streamContent: input.content,
            categoryIds: input.categories?.join(","),
            ...(input.group ? { partitionID: input.group, partitionType: "GROUP" } : {}),
            fileIds: files,
            version: 2,
          }),
        );
      });
    }
    case "edit_post": {
      const p = await postOf(m, net, input.post);
      if (authorOf(p) !== (await myId(m, net))) return notOwn("post");
      const path = { STATUS: "/updateStream", LINK: "/updateStream", QUESTION: "/updateQuestion", IDEA: "/updateIdea" }[str(p.type) ?? ""];
      if (!path) return no("not_allowed", "only conversations, questions and ideas are edited this way (events with update_event, forum posts with edit_forum_post)");
      return done(await postWords(m, path, { ...s, streamId: input.post, streamContent: input.content, streamTitle: input.title, version: 2 }, ["streamContent", "streamTitle"]));
    }
    case "write_comment": {
      const refused = await checks(placeInside(m, net, input.post), onlyColleagues(m, net, input.private_to));
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await postWords(m, "/v2/addComment", {
            ...s,
            streamId: input.post,
            commentContent: input.content,
            parentCommentId: input.reply_to,
            fileIds: files,
            version: 2,
            ...(input.private_to ? { isPrivate: true, commentMembers: input.private_to.join(",") } : {}),
          }, ["commentContent"]),
        );
      });
    }
    case "edit_comment": {
      const r = await get(m, "/comment", { ...s, commentId: input.comment });
      if (authorOf((r.comment ?? {}) as Json) !== (await myId(m, net))) return notOwn("comment");
      return done(await postWords(m, "/updateComment", { ...s, commentId: input.comment, commentContent: input.content, version: 2 }, ["commentContent"]));
    }
    case "like":
    case "unlike": {
      if (!input.post === !input.comment) return no("invalid_request", "give a post or a comment, one of them");
      const on = input.action === "like";
      return input.comment
        ? done(await post(m, on ? "/likeComment" : "/unlikeComment", { ...s, commentId: input.comment, streamId: input.post }))
        : done(await post(m, on ? "/likeStream" : "/unlikeStream", { ...s, streamId: input.post }));
    }
    case "follow":
      return done(await post(m, "/followStream", { ...s, streamId: input.post }));
    case "unfollow":
      return done(await post(m, "/unfollowStream", { ...s, streamId: input.post }));
    case "bookmark":
      return done(await post(m, "/bookmarkStream", { ...s, streamId: input.post }));
    case "unbookmark":
      return done(await post(m, "/unbookmarkStream", { ...s, streamId: input.post }));
    case "pin": {
      if (!input.post === !input.comment) return no("invalid_request", "give a post or a comment, one of them");
      const until = timeFields(input.until, ["expiryYear", "expiryMonth", "expiryDate"]);
      return input.comment
        ? done(await post(m, "/pinComment", { ...s, commentId: input.comment, ...until }))
        : done(await post(m, "/pinPost", { ...s, streamId: input.post, ...until }));
    }
    case "unpin": {
      if (!input.post === !input.comment) return no("invalid_request", "give a post or a comment, one of them");
      return input.comment
        ? done(await post(m, "/unPinComment", { ...s, commentId: input.comment }))
        : done(await post(m, "/unPinPost", { ...s, streamId: input.post }));
    }
    case "share": {
      const refused = await groupInside(m, net, input.group);
      if (refused) return refused;
      return underCap(m, "post", async () => done(await post(m, "/shareStream", { ...s, streamId: input.post, partitionId: input.group, content: input.content, version: 2 })));
    }

    // ── boards and tasks ──
    case "create_board": {
      const refused = await onlyColleagues(m, net, input.members);
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const r = await post(m, "/addBoard", { ...s, name: input.name, desc: input.description, memberIds: input.members?.join(",") });
        const board = ((inner(r).board ?? inner(r)) as Json);
        return done({ board: str(board.id), name: str(board.name), sections: list(board.sections).map((x) => ({ section: str(x.id), name: str(x.name) })), details: board });
      });
    }
    case "add_section":
      return underCap(m, "post", async () => {
        let position = input.position;
        if (position === undefined) {
          // At the end, after the board's sections.
          const b = await get(m, "/boardSections", { ...s, boardId: input.board });
          const board = (Object.values(b).find(isObj) ?? b) as Json;
          position = list(board.sections ?? b.sections).length;
        }
        const r = await post(m, "/addBoardSection", { ...s, boardId: input.board, name: input.name, position });
        const section = ((inner(r).section ?? inner(r)) as Json);
        return done({ section: str(section.id), name: str(section.name), position: section.position ?? position });
      });
    case "add_task": {
      const refused = await onlyColleagues(m, net, input.assignees);
      if (refused) return refused;
      if (m.sentFiles.some((f) => f.bytes.byteLength > MAX_TASK_FILE_BYTES)) return no("too_large", "Connect takes files up to 50 MB each on tasks");
      return underCap(m, "post", async () => {
        const made = await post(m, "/addTask", {
          ...s,
          boardId: input.board,
          sectionId: input.section,
          title: input.title,
          desc: input.description,
          userIds: input.assignees?.join(","),
          priority: input.priority,
          ...timeFields(input.start, TASK_START),
          ...timeFields(input.due, TASK_DUE),
        });
        // A task has two ids: its own (for changes) and its post's (for reading it, its comments and files).
        const stream = ((inner(made).stream ?? {}) as Json);
        const task = ((stream.task ?? {}) as Json);
        const made_ = { task: str(task.id), post: str(stream.id) ?? str(task.streamId), title: str(task.title), section: str(((task.section ?? {}) as Json).id) };
        if (m.sentFiles.length === 0) return done(made_);
        if (!made_.post) return done({ ...made_, files_attached: false, note: "the task was made, but Zoho didn't say its post; find it in board_tasks and use attach_to_task" });
        try {
          await attachToTask(m, net, made_.post);
        } catch (err) {
          // The task exists either way: say so, rather than fail and invite a second one.
          const why = err instanceof ZohoError ? { reason: err.kind, ...(err.detail ? { zoho_says: err.detail } : {}) } : { reason: "unavailable" };
          return done({ ...made_, files_attached: false, attach_failed: why, note: "the task was made, but its files weren't attached; try attach_to_task" });
        }
        return done({ ...made_, files_attached: true });
      });
    }
    case "update_task": {
      const given = (["title", "description", "start", "due", "priority", "status", "assign"] as const).filter((k) => input[k] !== undefined);
      if (given.length !== 1) return no("invalid_request", "change one thing per call: title, description, start, due, priority, status or assign");
      const refused = await onlyColleagues(m, net, input.assign);
      if (refused) return refused;
      return done(
        await post(m, "/updateTask", {
          ...s,
          taskId: input.task,
          title: input.title,
          desc: input.description,
          priority: input.priority,
          status: input.status ? STATUS[input.status] : undefined,
          assigneeId: input.assign?.join(","),
          ...timeFields(input.start, TASK_START),
          ...timeFields(input.due, TASK_DUE),
        }),
      );
    }
    case "complete_task":
      return done(await post(m, "/updateTask", { ...s, taskId: input.task, status: COMPLETED }));
    case "reopen_task":
      return done(await post(m, "/reopenTask", { ...s, taskId: input.task }));
    case "move_task":
      return input.board
        ? done(await post(m, "/moveTaskToBoard", { ...s, taskId: input.task, boardId: input.board, sectionId: input.section }))
        : done(await post(m, "/moveTask", { ...s, taskId: input.task, sectionId: input.section }));
    case "archive_task":
      return done(await post(m, "/archiveTask", { ...s, taskId: input.task }));
    case "add_checklist":
      return underCap(m, "post", async () =>
        done(await post(m, "/addSubTasks", { ...s, parentTaskId: input.task, tasks: JSON.stringify(input.items.map((title) => ({ title }))) })),
      );
    case "log_time": {
      if (input.to <= input.from) return no("invalid_request", "to must be after from");
      return underCap(m, "post", async () =>
        done(
          await post(m, "/addTimeLog", {
            ...s,
            taskId: input.task,
            ...timeFields(input.from, ["startYear", "startMonth", "startDate", "startHour", "startMin"]),
            ...timeFields(input.to, ["endYear", "endMonth", "endDate", "endHour", "endMin"]),
            billableType: input.billable === undefined ? undefined : input.billable ? "1" : "0",
          }),
        ),
      );
    }
    case "attach_to_task":
      if (m.sentFiles.some((f) => f.bytes.byteLength > MAX_TASK_FILE_BYTES)) return no("too_large", "Connect takes files up to 50 MB each on tasks");
      return underCap(m, "post", async () => done(await attachToTask(m, net, input.post)));
    case "follow_task":
      return done(await post(m, "/followTask", { ...s, taskId: input.task }));
    case "add_task_follower": {
      const refused = await onlyColleagues(m, net, [input.person]);
      if (refused) return refused;
      return done(await post(m, "/addTaskFollower", { ...s, taskId: input.task, memberId: input.person }));
    }

    // ── events and forums ──
    case "add_event": {
      const refused = await checks(groupInside(m, net, input.group), onlyColleagues(m, net, input.invite));
      if (refused) return refused;
      return underCap(m, "post", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await post(m, "/addEvent", {
            ...s,
            partitionId: input.group,
            title: input.title,
            desc: input.description,
            location: input.location,
            allDay: input.all_day,
            isRsvp: input.rsvp,
            invitedMembers: input.invite?.join(","),
            fileIds: files,
            ...timeFields(input.start, START),
            ...timeFields(input.end, END),
          }),
        );
      });
    }
    case "update_event": {
      const r = await get(m, "/singleEventStream", { ...s, streamId: input.event, commentLimit: 1 });
      if (authorOf((r.stream ?? {}) as Json) !== (await myId(m, net))) return notOwn("event");
      const refused = await onlyColleagues(m, net, input.invite);
      if (refused) return refused;
      return done(
        await post(m, "/updateEvent", {
          ...s,
          streamId: input.event,
          title: input.title,
          desc: input.description,
          location: input.location,
          allDay: input.all_day,
          isRsvp: input.rsvp,
          invitedMembers: input.invite?.join(","),
          ...timeFields(input.start, START),
          ...timeFields(input.end, END),
        }),
      );
    }
    case "write_forum_post":
      return underCap(m, "post", async () =>
        done(await post(m, "/addBlog", { ...s, title: input.title, content: input.content, categoryIDs: input.categories?.join(","), isPublished: input.publish ?? false })),
      );
    case "edit_forum_post": {
      if (input.title === undefined && input.content === undefined) return no("invalid_request", "give a title, content, or both");
      if ((await forumAuthor(m, net, input.forum_post)) !== (await myId(m, net))) return notOwn("forum post");
      return done(await post(m, "/updateBlog", { ...s, blogId: input.forum_post, title: input.title, content: input.content }));
    }
    case "publish_forum_post": {
      if ((await forumAuthor(m, net, input.forum_post)) !== (await myId(m, net))) return notOwn("forum post");
      return done(await post(m, "/publishBlog", { ...s, blogId: input.forum_post }));
    }

    // ── manuals ──
    case "create_manual":
      return underCap(m, "post", async () => done(await post(m, "/addPage", { ...s, name: input.name, desc: input.description })));
    case "publish_article":
      return done(await post(m, "/publishArticle", { ...s, articleId: input.article, isPublish: input.publish, publishContent: input.note }));
    case "tag_article":
      return done(await post(m, "/addArticleTag", { ...s, streamId: input.article, tagId: input.tag }));
    case "untag_article":
      return done(await post(m, "/removeArticleTag", { ...s, streamId: input.article, tagId: input.tag }));
    case "follow_manual":
      return done(await post(m, "/followManual", { ...s, manualId: input.manual }));
    case "unfollow_manual":
      return done(await post(m, "/unfollowManual", { ...s, manualId: input.manual }));
    case "follow_article":
      return done(await post(m, "/followArticle", { ...s, articleId: input.article }));
    case "unfollow_article":
      return done(await post(m, "/unfollowArticle", { ...s, articleId: input.article }));

    // ── groups ──
    case "create_group": {
      const refused = await onlyColleagues(m, net, input.members);
      if (refused) return refused;
      // Never a network-wide group, an organisation group or a Cliq channel alongside.
      return underCap(m, "post", async () =>
        done(await post(m, "/addGroup", { ...s, name: input.name, desc: input.description, isPrivate: input.private ?? false, userIds: input.members?.join(",") })),
      );
    }
    case "join_group":
      return done(await post(m, "/joinGroup", { ...s, partitionId: input.group }));
    case "leave_group":
      return done(await post(m, "/leaveGroup", { ...s, partitionId: input.group }));
    case "add_to_group": {
      const refused = await onlyColleagues(m, net, input.people);
      if (refused) return refused;
      // As members only: never as admins, never invited by address.
      return done(await post(m, "/addUsersToGroup", { ...s, partitionId: input.group, memberIds: input.people.join(",") }));
    }
    case "add_to_board": {
      const refused = await onlyColleagues(m, net, input.people);
      if (refused) return refused;
      return done(await post(m, "/addMembersToBoard", { ...s, boardId: input.board, memberIds: input.people.join(",") }));
    }

    // ── notifications ──
    case "mark_notification_read":
      return done(await post(m, "/markNotificationAsRead", { ...s, notificationId: input.notification }));
    case "mark_all_notifications_read":
      return done(await post(m, "/markAllNotificationsAsRead", s));

    // ── announcing ──
    case "announce": {
      const refused = await groupInside(m, net, input.group);
      if (refused) return refused;
      return underCap(m, "announce", async () => {
        const files = await uploaded(m, net);
        if (isFailure(files)) return files;
        return done(
          await post(m, "/addAnnouncement", {
            ...s,
            partitionID: input.group,
            partitionType: "GROUP",
            streamTitle: input.title,
            streamContent: input.content,
            isAnnouncement: true,
            disableComments: input.no_comments,
            fileIds: files,
            version: 2,
            ...timeFields(input.until, ["expiryYear", "expiryMonth", "expiryDate"]),
          }),
        );
      });
    }
    case "must_read": {
      const refused = await placeInside(m, net, input.post);
      if (refused) return refused;
      return underCap(m, "announce", async () =>
        done(await post(m, "/markAsMustRead", { ...s, streamId: input.post, buttonText: input.button, description: input.description, ...timeFields(input.due, ["dueYear", "dueMonth", "dueDate"]) })),
      );
    }
    case "remind_must_read": {
      const refused = await checks(placeInside(m, net, input.post), onlyColleagues(m, net, input.person ? [input.person] : undefined));
      if (refused) return refused;
      return underCap(m, "announce", async () => done(await post(m, "/remindMustReadUsers", { ...s, streamId: input.post, userId: input.person })));
    }
    case "create_town_hall": {
      if (input.end <= input.start) return no("invalid_request", "end must be after start");
      const refused = await checks(
        onlyColleagues(m, net, [...(input.invite ?? []), ...(input.panel ?? [])]),
        groupInside(m, net, input.group),
        ...(input.invite_groups ?? []).map((g) => groupInside(m, net, g)),
      );
      if (refused) return refused;
      // Never a public town hall, and never a broadcast or recording (video calls are the person's to start).
      return underCap(m, "announce", async () =>
        done(
          await post(m, "/createTownhall", {
            ...s,
            title: input.title,
            desc: input.description,
            invitedMembers: input.invite?.join(","),
            invitedGroups: input.invite_groups?.join(","),
            panelMembers: input.panel?.join(","),
            partitionId: input.group,
            anyoneCanAnswer: input.anyone_can_answer,
            ...timeFields(input.start, START),
            ...timeFields(input.end, END),
          }),
        ),
      );
    }
    default:
      return no("invalid_request", "unknown action");
  }
}

async function forumAuthor(m: ConnectCtx, net: string, blogId: string): Promise<string | null> {
  const r = await get(m, "/singleBlog", { scopeID: net, blogId, fetchComment: false });
  const blog = (r.singleBlog ?? {}) as Json;
  return authorOf(blog) ?? authorOf((blog.blog ?? {}) as Json);
}

async function attachToTask(m: ConnectCtx, net: string, task: string): Promise<Json> {
  if (m.sentFiles.length === 0) throw new ZohoError("rejected", "send the files with --file", null);
  return m.api.call({
    method: "POST",
    path: "/addTaskAttachment",
    params: { scopeID: net, streamId: task },
    files: m.sentFiles.map((f) => ({ field: "attachment", bytes: f.bytes, name: f.name })),
  });
}

/** Whether what's known about a person's Connect is still fresh enough to use. */
export const stillKnown = (k: Known | undefined, now: number): k is Known => !!k && now - k.at < KNOWN_FOR_MS;
