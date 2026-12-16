/**
 * zoho-workdrive/drive.ts — every action, against one person's WorkDrive.
 *
 * Never offered, at any level (Zoho's permissions would allow some of them):
 * deleting anything for good (files, versions, a Trash, team folders), and
 * anything reaching outside the organisation (links, public files, embed
 * codes, upload links, sharing to an outside address).
 */

import { fail, type ServiceResult } from "../../engine/types.js";
import { formatTime, parseTimeIn } from "../../zoho/times.js";
import { domainOf, plainAddress } from "../../zoho/domains.js";
import { PLACES, type In, type ZohoWorkDriveInput } from "./input.js";
import { ZohoError, type Resource, type WorkDriveApi } from "./workdrive-api.js";

/** The most a file may be, either way: what Zoho takes in one upload. */
export const MAX_FILE_BYTES = 250 * 1024 * 1024;

/** Who the person is in WorkDrive. */
export interface DriveAccount {
  zuid: string;
  address: string | null;
  name: string | null;
  teamId: string;
  teamMemberId: string;
  myFoldersId: string;
}

export interface DriveCtx {
  api: WorkDriveApi;
  acct: DriveAccount;
  /** The person's zone (UTC when they have none). */
  zone: string;
  zoneNote: string | null;
  /** Inside the organisation: the person's own domain plus the admin's list. */
  insideDomains: readonly string[];
  /** The file the agent sent (upload). */
  sentFile: { bytes: Buffer } | null;
  now(): number;
  addFile(ext: string, bytes: Buffer): number;
}

export type Outcome = { ok: true; result: Record<string, unknown> } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: Record<string, unknown>): Outcome => ({ ok: true, result });

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

// ── who the person is ───────────────────────────────────────────────────

/** The person's WorkDrive: their team, their place in it, their own folders. */
export async function loadAccount(api: WorkDriveApi): Promise<DriveAccount | null> {
  const me = await api.one({ method: "GET", path: "/users/me" });
  if (!me) return null;
  const zuid = str(me.attributes.zuid) ?? me.id;
  const teamId = str(me.attributes.preferred_team_id) ?? (await firstTeam(api, zuid));
  if (!teamId) return null;
  const member = await api.one({ method: "GET", path: `/teams/${teamId}/currentuser` });
  if (!member) return null;
  const spaces = await api.list({ method: "GET", path: `/users/${member.id}/privatespace` });
  const myFolders = spaces.items[0]?.id ?? null;
  if (!myFolders) return null;
  return {
    zuid,
    address: str(me.attributes.email_id),
    name: str(me.attributes.display_name),
    teamId,
    teamMemberId: member.id,
    myFoldersId: myFolders,
  };
}

async function firstTeam(api: WorkDriveApi, zuid: string): Promise<string | null> {
  const teams = await api.list({ method: "GET", path: `/users/${zuid}/teams` });
  return teams.items[0]?.id ?? null;
}

// ── how things are shown ────────────────────────────────────────────────

const SERVICE_KIND: Record<string, string> = { zw: "writer", zohosheet: "sheet", zohoshow: "show" };

/** A file or folder, as agents see it. */
export function summarize(r: Resource, zone: string): Record<string, unknown> {
  const a = r.attributes;
  const isFolder = a.is_folder === true || a.type === "folder";
  const service = str(a.service_type);
  const size = num((a.storage_info as Record<string, unknown> | undefined)?.size_in_bytes) ?? num(a.size_in_bytes) ?? num(a.file_size);
  const modified = num(a.modified_time_in_millisecond);
  const created = num(a.created_time_in_millisecond);
  const labels = Array.isArray(a.labels) ? a.labels.map((l) => (typeof l === "string" ? l : str((l as { id?: unknown })?.id))).filter(Boolean) : [];
  return {
    id: r.id,
    name: str(a.name) ?? "",
    kind: isFolder ? "folder" : service && SERVICE_KIND[service] ? SERVICE_KIND[service] : "file",
    ...(isFolder ? {} : { extension: str(a.extn) }),
    ...(size !== null && !isFolder ? { size } : {}),
    parent: str(a.parent_id),
    modified: modified !== null ? formatTime(modified, zone) : null,
    modified_by: str(a.modified_by),
    created: created !== null ? formatTime(created, zone) : null,
    created_by: str(a.created_by),
    ...(a.favorite === true ? { favorite: true } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(a.status === 51 || a.status === "51" ? { in_trash: true } : {}),
  };
}

function timesNote(m: DriveCtx): Record<string, unknown> {
  return m.zoneNote ? { time_zone_note: m.zoneNote } : {};
}

const KIND_FILTER: Record<string, string> = {
  all: "all",
  files: "allfiles",
  folders: "folder",
  documents: "documents",
  spreadsheets: "spreadsheets",
  presentations: "presentations",
  pdf: "pdf",
  images: "image",
  audio: "audio",
  video: "video",
};

function pageOf(input: { limit?: number; offset?: number }) {
  const limit = input.limit ?? 50;
  const offset = input.offset ?? 0;
  return { limit, offset, query: { "page[limit]": limit, "page[offset]": offset } };
}

function paged(items: Resource[], limit: number, offset: number, zone: string): Record<string, unknown> {
  return { items: items.map((r) => summarize(r, zone)), ...(items.length >= limit ? { next_offset: offset + items.length } : {}) };
}

const folderOf = (m: DriveCtx, ref: string) => (ref === "my_folders" ? m.acct.myFoldersId : ref);

// ── read ────────────────────────────────────────────────────────────────

export async function readAction(m: DriveCtx, input: ZohoWorkDriveInput, level: string): Promise<Outcome> {
  switch (input.action) {
    case "me": {
      const tf = await m.api.list({
        method: "GET",
        path: `/teams/${m.acct.teamId}/teamfolders`,
        query: { "filter[type]": "userjoinedws", "page[limit]": 50, "page[offset]": 0 },
      });
      return done({
        address: m.acct.address,
        name: m.acct.name,
        level,
        my_folders: m.acct.myFoldersId,
        team_folders: tf.items.map(teamFolderView),
        ...(tf.items.length >= 50 ? { more_team_folders: true } : {}),
        ...timesNote(m),
      });
    }
    case "team_folders": {
      const p = pageOf(input);
      const tf = await m.api.list({
        method: "GET",
        path: `/teams/${m.acct.teamId}/teamfolders`,
        query: { "filter[type]": "userjoinedws", ...p.query },
      });
      return done({ team_folders: tf.items.map(teamFolderView), ...(tf.items.length >= p.limit ? { next_offset: p.offset + tf.items.length } : {}) });
    }
    case "list":
      return listAction(m, input);
    case "search":
      return searchAction(m, input);
    case "info": {
      const r = await m.api.one({ method: "GET", path: `/files/${input.item}` });
      if (!r) return fail("not_found", "WorkDrive has no such file or folder");
      const crumbs = await m.api.list({ method: "GET", path: `/files/${input.item}/breadcrumbs` }).catch(() => null);
      const path = crumbs?.items.map((c) => str(c.attributes.name) ?? "").filter(Boolean) ?? null;
      const shared = Array.isArray(r.attributes.share_data) ? r.attributes.share_data.length : null;
      return done({
        item: { ...summarize(r, m.zone), ...(path ? { path: [...path, str(r.attributes.name) ?? ""].join(" / ") } : {}) },
        ...(shared !== null ? { shared_with_count: shared } : {}),
        ...timesNote(m),
      });
    }
    case "versions": {
      const v = await m.api.list({ method: "GET", path: `/files/${input.file}/versions` });
      return done({
        versions: v.items.map((x) => {
          const at = num(x.attributes.created_time_in_milliseconds);
          return {
            version: str(x.attributes.version_number),
            size: num(x.attributes.file_size),
            created: at !== null ? formatTime(at, m.zone) : null,
            created_by: str(x.attributes.created_by),
            notes: str(x.attributes.notes),
          };
        }),
        ...timesNote(m),
      });
    }
    case "shares": {
      const it = await m.api.one({ method: "GET", path: `/files/${input.item}` });
      const folder = it ? summarize(it, m.zone).kind === "folder" : false;
      const s = await m.api.list({ method: "GET", path: `/files/${input.item}/permissions` });
      return done({ shares: s.items.map((x) => shareView(x, m.zone, folder)), ...timesNote(m) });
    }
    case "comments": {
      const c = await m.api.list({ method: "GET", path: `/files/${input.file}/comments` });
      return done({
        comments: c.items.map((x) => {
          const at = num(x.attributes.created_time_in_millis ?? x.attributes.created_time_in_millisecond ?? x.attributes.created_time_in_milliseconds);
          return {
            id: x.id,
            text: str(x.attributes.comment_text) ?? str(x.attributes.comment_html),
            by: str(x.attributes.created_by) ?? str(x.attributes.commented_by),
            at: at !== null ? formatTime(at, m.zone) : null,
            reply_to: str(x.attributes.parent_comment_id),
            ...(x.attributes.resolved === true ? { resolved: true } : {}),
          };
        }),
        ...timesNote(m),
      });
    }
    case "labels": {
      const l = await m.api.list({ method: "GET", path: `/users/${m.acct.teamMemberId}/labels` });
      return done({ labels: l.items.map((x) => ({ id: x.id, name: str(x.attributes.name), color: str(x.attributes.color) })) });
    }
    case "members": {
      const mm = await m.api.list({ method: "GET", path: `/teamfolders/${input.team_folder}/members` });
      return done({
        members: mm.items.map((x) => ({
          id: x.id,
          name: str(x.attributes.display_name) ?? str(x.attributes.shared_to_entity),
          address: str(x.attributes.email_id),
          role: MEMBER_ROLE_NAME[num(x.attributes.role_id) ?? -1] ?? null,
        })),
      });
    }
    case "trash": {
      const p = pageOf(input);
      const path = input.team_folder ? `/teamfolders/${input.team_folder}/trashedfiles` : `/privatespace/${m.acct.myFoldersId}/trashedfiles`;
      const t = await m.api.list({ method: "GET", path, query: p.query });
      return done({ ...paged(t.items, p.limit, p.offset, m.zone), ...timesNote(m) });
    }
    case "download":
      return downloadAction(m, input, level);
    case "changes":
      return changesAction(m, input);
    case "stats": {
      const body = await m.api.call<{ data?: { attributes?: Record<string, unknown> } }>({ method: "GET", path: `/files/${input.item}/statistics` });
      const a = body.data?.attributes ?? {};
      return done({ views: num(a.viewCount ?? a.view_count ?? a.preview_count), downloads: num(a.downloadCount ?? a.download_count) });
    }
    default:
      return fail("invalid_request", "unknown action");
  }
}

function teamFolderView(r: Resource): Record<string, unknown> {
  return {
    id: r.id,
    name: str(r.attributes.name),
    role: MEMBER_ROLE_NAME[num(r.attributes.role_id) ?? -1] ?? null,
    ...(r.attributes.status === 43 || r.attributes.status === "43" ? { archived: true } : {}),
  };
}

/** Zoho's share roles differ for files and folders. */
const FILE_ROLE_ID: Record<string, number> = { viewer: 34, commenter: 6, editor: 5 };
const FOLDER_ROLE_ID: Record<string, number> = { viewer: 6, editor: 5, organizer: 3, uploader: 7 };
const FILE_ROLE_NAME: Record<number, string> = { 34: "viewer", 6: "commenter", 5: "editor", 4: "co-owner", 33: "viewer_and_fill" };
const FOLDER_ROLE_NAME: Record<number, string> = { 6: "viewer", 5: "editor", 3: "organizer", 7: "uploader" };
const MEMBER_ROLE_NAME: Record<number, string> = { 1: "admin", 2: "organizer", 5: "editor", 6: "commenter", 34: "viewer" };
const MEMBER_ROLE_ID: Record<string, number> = { admin: 1, organizer: 2, editor: 5, commenter: 6, viewer: 34 };

function shareView(x: Resource, zone: string, folder: boolean): Record<string, unknown> {
  const until = num(x.attributes.expiry_in_millis);
  return {
    id: x.id,
    with: str(x.attributes.email_id) ?? str(x.attributes.shared_to_entity) ?? str(x.attributes.display_name),
    type: str(x.attributes.shared_type),
    role: (folder ? FOLDER_ROLE_NAME : FILE_ROLE_NAME)[num(x.attributes.role_id) ?? -1] ?? null,
    ...(until ? { until: formatTime(until, zone) } : {}),
  };
}

async function listAction(m: DriveCtx, input: In<"list">): Promise<Outcome> {
  const p = pageOf(input);
  const ref = input.folder ?? "my_folders";
  const query: Record<string, string | number | undefined> = {
    ...p.query,
    "filter[type]": input.kind ? KIND_FILTER[input.kind] : undefined,
  };
  let path: string;
  switch (ref) {
    case "my_folders":
      path = `/privatespace/${m.acct.myFoldersId}/files`;
      break;
    case "shared_with_me":
      path = `/users/${m.acct.teamMemberId}/incomingfiles`;
      break;
    case "recent":
      path = `/users/${m.acct.teamMemberId}/recentfiles`;
      break;
    case "favorites":
      path = `/users/${m.acct.teamMemberId}/favoritedfiles`;
      break;
    default:
      path = `/files/${ref}/files`;
  }
  // Only folders sort; the person's other places come in WorkDrive's own order.
  const sorts = ref === "my_folders" || !(PLACES as readonly string[]).includes(ref);
  if (input.sort && sorts) query.sort = `${input.descending ? "-" : ""}${input.sort}`;
  const r = await m.api.list({ method: "GET", path, query });
  return done({ ...paged(r.items, p.limit, p.offset, m.zone), ...timesNote(m) });
}

async function searchAction(m: DriveCtx, input: In<"search">): Promise<Outcome> {
  const p = pageOf(input);
  const match = input.match ?? "all";
  const query: Record<string, string | number | undefined> = {
    [`search[${match}]`]: input.query,
    "filter[type]": input.kind ? KIND_FILTER[input.kind] : undefined,
    "filter[parentId]": input.folder,
    "filter[teamFolder]": input.team_folder,
    "filter[sharedResources]": input.shared_with_me ? "true" : undefined,
    ...p.query,
  };
  const r = await m.api.list({ method: "GET", path: `/teams/${m.acct.teamId}/records`, query });
  return done({ ...paged(r.items, p.limit, p.offset, m.zone), ...timesNote(m) });
}

// ── download ────────────────────────────────────────────────────────────

const WRITER_FORMATS = new Set(["docx", "pdf", "txt", "html", "odt", "rtf"]);
const SHEET_FORMATS = new Set(["xlsx", "csv", "pdf", "ods", "tsv"]);

export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(name);
  return m ? m[1].toLowerCase() : "bin";
}

async function downloadAction(m: DriveCtx, input: In<"download">, level: string): Promise<Outcome> {
  const r = await m.api.one({ method: "GET", path: `/files/${input.item}` });
  if (!r) return fail("not_found", "WorkDrive has no such file or folder");
  const item = summarize(r, m.zone);
  const size = typeof item.size === "number" ? item.size : null;
  if (size !== null && size > MAX_FILE_BYTES) return fail("too_large", `this file is ${size} bytes; the most that can be moved is 250 MB`);

  if (item.kind === "folder") {
    if (input.as || input.version) return fail("invalid_request", "a folder downloads as a zip; as and version are for files");
    return zipFolder(m, input.item, String(item.name));
  }
  if (input.as && item.kind !== "writer" && item.kind !== "sheet") {
    return fail("invalid_request", "as is for Zoho's own Writer and Sheet documents; other files download as they are");
  }
  // Writer's export needs Writer's whole permission, which only Work asks for:
  // at Read a Writer document downloads as WorkDrive gives it.
  if (item.kind === "writer" && level !== "work" && input.as) {
    return fail("not_allowed", "exporting a Writer document to a chosen format needs the Work level; leave out as to download it as WorkDrive gives it");
  }
  if (item.kind === "writer" && level === "work" && !input.version) {
    const format = input.as ?? "docx";
    if (!WRITER_FORMATS.has(format)) return fail("invalid_request", `a Writer document exports as ${[...WRITER_FORMATS].join(", ")}`);
    const got = await m.api.bytes({ method: "GET", path: `${m.api.hosts.api}/writer/api/v1/download/${input.item}`, query: { format } }, MAX_FILE_BYTES);
    if (/json/i.test(got.type ?? "")) return fail("zoho_rejected", "Writer didn't export the document", { zoho_says: got.bytes.toString("utf8").slice(0, 300) });
    return saved(m, item, got.bytes, format, { exported_as: format });
  }
  if (item.kind === "sheet" && !input.version) {
    const format = input.as ?? "xlsx";
    if (!SHEET_FORMATS.has(format)) return fail("invalid_request", `a Sheet spreadsheet exports as ${[...SHEET_FORMATS].join(", ")}`);
    let why: string | null = null;
    try {
      const got = await m.api.bytes(
        { method: "POST", path: `${m.api.hosts.sheet}/api/v2/download/${input.item}`, fields: { method: "workbook.download", format } },
        MAX_FILE_BYTES,
      );
      // Sheet answers a failed export with a JSON error and a 200.
      if (!/json/i.test(got.type ?? "")) return saved(m, item, got.bytes, format, { exported_as: format });
      let said: { error_code?: unknown; error_message?: unknown } = {};
      try {
        said = JSON.parse(got.bytes.toString("utf8"));
      } catch {
        // not JSON
      }
      why = typeof said.error_message === "string" ? `${said.error_code ?? ""}: ${said.error_message}`.slice(0, 300) : got.bytes.toString("utf8").slice(0, 300);
    } catch (err) {
      if (!(err instanceof ZohoError) || err.kind === "refused" || err.kind === "rate_limited") throw err;
      why = err.detail ?? `${err.kind}${err.status ? ` (HTTP ${err.status})` : ""}`;
    }
    // WorkDrive's own download gives the spreadsheet as it is (xlsx): only
    // a fallback when that's what was asked for.
    if (format !== "xlsx") return fail("zoho_rejected", `Sheet didn't export the spreadsheet as ${format}`, { zoho_says: why });
  }
  const got = await m.api.bytes(
    { method: "GET", path: `${m.api.hosts.download}/v1/workdrive/download/${input.item}`, query: { version: input.version } },
    MAX_FILE_BYTES,
  );
  const ext = extOf(headerName(got.disposition) ?? String(item.name));
  return saved(m, item, got.bytes, ext, input.version ? { version: input.version } : {});
}

/** The file name in a Content-Disposition header, or null. */
function headerName(disposition: string | null): string | null {
  if (!disposition) return null;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/.exec(disposition)?.[1];
  if (star) {
    try {
      return decodeURIComponent(star.trim());
    } catch {
      // fall through to the plain name
    }
  }
  return /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)?.[1]?.trim() ?? null;
}

function saved(m: DriveCtx, item: Record<string, unknown>, bytes: Buffer, ext: string, extra: Record<string, unknown>): Outcome {
  const file = m.addFile(ext, bytes);
  return done({ file, name: item.name, kind: item.kind, size: bytes.byteLength, ...extra });
}

/** How far into one Trash restore looks for the items (newest first). */
const RESTORE_SCAN_MAX = 2000;

/** Leaves room to fetch the zip before the agent's command gives up (9 minutes). */
const ZIP_WAIT_MS = 3 * 60_000;

async function zipFolder(m: DriveCtx, folder: string, name: string): Promise<Outcome> {
  const body = await m.api.call<Record<string, unknown>>({
    method: "POST",
    path: "/multizip",
    json: { data: { type: "files", attributes: { resource_id: folder } } },
  });
  const flat = { ...(body.data as { attributes?: Record<string, unknown> } | undefined)?.attributes, ...body };
  const total = num(flat.totalSize);
  if (total !== null && total > MAX_FILE_BYTES) return fail("too_large", `this folder holds ${total} bytes; the most that can be moved is 250 MB`);
  const wms = str(flat.wmsKey) ?? str(flat.wms_key);
  if (!wms) return fail("zoho_unavailable", "Zoho didn't start the zip");
  const started = m.now();
  let link: string | null = null;
  for (let i = 0; !link; i++) {
    const p = await m.api.call<Record<string, unknown>>({
      method: "GET",
      path: `${m.api.hosts.api}/workdrive/downloadprogress`,
      query: { progressid: `${m.acct.zuid}_${wms}` },
    });
    link = str(p.download_link);
    if (link) break;
    if (m.now() - started > ZIP_WAIT_MS) return fail("zoho_unavailable", "Zoho took too long to make the zip; try again later");
    await new Promise((res) => setTimeout(res, Math.min(5000, 500 * 2 ** i)));
  }
  if (!m.api.ownUrl(link)) {
    let host = "an unreadable address";
    try {
      host = new URL(link).hostname;
    } catch {
      // keep the placeholder
    }
    return fail("zoho_unavailable", `Zoho pointed the zip at ${host}, which isn't one of this account's region's hosts`, { host });
  }
  const got = await m.api.bytes({ method: "GET", path: link }, MAX_FILE_BYTES);
  return saved(m, { name: `${name}.zip`, kind: "zip" }, got.bytes, "zip", { folder });
}

// ── what changed ────────────────────────────────────────────────────────

async function changesAction(m: DriveCtx, input: In<"changes">): Promise<Outcome> {
  let next = input.next;
  if (!next) {
    let token: string | number = "latest";
    if (input.since) {
      const t = parseTimeIn(input.since, input.time_zone, "since");
      if (t.ok === false) return fail("bad_time", t.error);
      if (t.ms > m.now()) return fail("bad_time", "since is in the future");
      if (m.now() - t.ms > 31 * 864e5) return fail("bad_time", "since can be at most a month back (31 days)");
      token = t.ms;
    }
    const start = await m.api.call<{ data?: { attributes?: { token?: unknown } } }>({
      method: "GET",
      path: `/changes/${folderOf(m, input.folder)}`,
      query: { "page[token]": token },
    });
    next = tokenOf(str(start.data?.attributes?.token));
    if (!next) return fail("zoho_unavailable", "Zoho didn't give a starting point for changes");
    if (!input.since) return done({ changes: [], next, note: "Nothing yet: ask again later with next to see what changed since now." });
  }
  const r = await m.api.list({ method: "GET", path: "/changes", query: { "page[next]": next } });
  const links = (r.body.links as { cursor?: { next?: unknown; has_next?: unknown } } | undefined)?.cursor;
  const after = tokenOf(str(links?.next)) ?? next;
  return done({
    changes: r.items.map((x) => ({ ...summarize(x, m.zone), change: str(x.attributes.change_type) ?? str(x.attributes.action) })),
    next: after,
    ...(links?.has_next === true ? { more: true } : {}),
    ...timesNote(m),
  });
}

/** The page[next] value from a URL Zoho gave, or the value itself. */
function tokenOf(v: string | null): string | null {
  if (!v) return null;
  if (!/^https?:/.test(v)) return /^[A-Za-z0-9._~-]{1,1000}$/.test(v) ? v : null;
  try {
    const t = new URL(v).searchParams.get("page[next]");
    return t && /^[A-Za-z0-9._~-]{1,1000}$/.test(t) ? t : null;
  } catch {
    return null;
  }
}

// ── work ────────────────────────────────────────────────────────────────

const files = (items: string[], attributes: Record<string, unknown>) => ({
  data: items.map((id) => ({ type: "files", id, attributes })),
});

export async function workAction(m: DriveCtx, input: ZohoWorkDriveInput, sentName: string | null): Promise<Outcome> {
  switch (input.action) {
    case "upload":
      return upload(m, input, sentName);
    case "create_folder": {
      const r = await m.api.one({
        method: "POST",
        path: "/files",
        json: { data: { type: "files", attributes: { name: input.name, parent_id: folderOf(m, input.parent) } } },
      });
      return done({ created: r ? summarize(r, m.zone) : null });
    }
    case "create_document": {
      const service = { writer: "zw", sheet: "zohosheet", show: "zohoshow" }[input.kind];
      const r = await m.api.one({
        method: "POST",
        path: "/files",
        json: { data: { type: "files", attributes: { name: input.name, service_type: service, parent_id: folderOf(m, input.parent) } } },
      });
      return done({ created: r ? summarize(r, m.zone) : null });
    }
    case "rename": {
      const r = await m.api.one({ method: "PATCH", path: `/files/${input.item}`, json: { data: { type: "files", attributes: { name: input.name } } } });
      return done({ renamed: r ? summarize(r, m.zone) : { id: input.item, name: input.name } });
    }
    case "move": {
      const exposed = await sharedOutside(m, [folderOf(m, input.to_folder)]);
      if (exposed) return exposed;
      await m.api.call({ method: "PATCH", path: "/files", json: files(input.items, { parent_id: folderOf(m, input.to_folder) }) });
      return done({ moved: input.items, to_folder: folderOf(m, input.to_folder) });
    }
    case "copy": {
      const exposed = await sharedOutside(m, [folderOf(m, input.to_folder)]);
      if (exposed) return exposed;
      const r = await m.api.list({
        method: "POST",
        path: `/files/${folderOf(m, input.to_folder)}/copy`,
        json: { data: input.items.map((id) => ({ type: "files", attributes: { resource_id: id } })) },
      });
      return done({ copies: r.items.map((x) => summarize(x, m.zone)), to_folder: folderOf(m, input.to_folder) });
    }
    case "trash_items":
      // 51 is Trash. 61 (deleting for good) is never sent.
      await m.api.call({ method: "PATCH", path: "/files", json: files(input.items, { status: "51" }) });
      return done({ in_trash: input.items, note: "In Trash: restore brings them back." });
    case "restore": {
      // Restoring puts each item back in its old folder: that folder mustn't
      // reach outside. Zoho refuses every lookup of a trashed item, so the
      // old folders come from the Trash listing it sits in.
      const path = input.team_folder ? `/teamfolders/${input.team_folder}/trashedfiles` : `/privatespace/${m.acct.myFoldersId}/trashedfiles`;
      const wanted = new Set(input.items);
      const parentOf = new Map<string, string | null>();
      for (let offset = 0; offset < RESTORE_SCAN_MAX && parentOf.size < wanted.size; offset += 50) {
        const t = await m.api.list({ method: "GET", path, query: { "page[limit]": 50, "page[offset]": offset } });
        for (const r of t.items) if (wanted.has(r.id)) parentOf.set(r.id, str(r.attributes.parent_id));
        if (t.items.length < 50) break;
      }
      const missing = input.items.filter((id) => !parentOf.has(id));
      if (missing.length > 0) {
        return fail(
          "not_found",
          `not in ${input.team_folder ? "that team folder's" : "My Folders'"} Trash: ${missing.join(", ")}; for items trashed in a team folder, give its team_folder`,
        );
      }
      const parents = [...parentOf.values()];
      if (parents.some((p) => p === null)) return fail("zoho_unavailable", "Zoho didn't say where these go back to, so they weren't restored");
      const exposed = await sharedOutside(m, parents as string[]);
      if (exposed) return exposed;
      await m.api.call({ method: "PATCH", path: "/files", json: files(input.items, { status: "1" }) });
      return done({ restored: input.items });
    }
    case "restore_version": {
      const v = input.version.includes(".") ? input.version : `${input.version}.0`;
      await m.api.call({ method: "POST", path: "/versions", json: { data: { type: "versions", attributes: { resource_id: input.file, revert_to: v } } } });
      return done({ file: input.file, restored_version: v, note: "That version is now the top one; the others are kept." });
    }
    case "favorite":
      await m.api.call({ method: "PATCH", path: "/files", json: files(input.items, { favorite: input.on }) });
      return done({ items: input.items, favorite: input.on });
    case "label": {
      if (!input.add?.length && !input.remove?.length) return fail("invalid_request", "give labels to add or remove");
      const steps = ((input.add?.length ?? 0) + (input.remove?.length ?? 0)) * input.items.length;
      if (steps > 100) return fail("invalid_request", "at most 100 label changes per request (items × labels); split it up");
      for (const label of input.add ?? []) {
        for (const id of input.items) {
          await m.api.call({ method: "POST", path: `/labels/${label}/relationships/files`, json: { data: { type: "files", id, attributes: { resource_id: id } } } });
        }
      }
      for (const label of input.remove ?? []) {
        for (const id of input.items) {
          await m.api.call({ method: "DELETE", path: `/labels/${label}/relationships/files`, json: { data: { type: "files", id, attributes: { resource_id: id } } } });
        }
      }
      return done({ items: input.items, added: input.add ?? [], removed: input.remove ?? [] });
    }
    case "create_label": {
      const r = await m.api.one({
        method: "POST",
        path: "/labels",
        json: { data: { type: "labels", attributes: { name: input.name, color: (input.color ?? "#FBE983").replace("#", ""), user_id: m.acct.teamMemberId } } },
      });
      return done({ label: r ? { id: r.id, name: str(r.attributes.name) ?? input.name } : null });
    }
    case "update_label": {
      if (!input.name && !input.color) return fail("invalid_request", "give a new name or color");
      await m.api.call({
        method: "PATCH",
        path: `/labels/${input.label}`,
        json: { data: { type: "labels", attributes: { ...(input.name ? { name: input.name } : {}), ...(input.color ? { color: input.color.replace("#", "") } : {}) } } },
      });
      return done({ label: input.label, updated: true });
    }
    case "delete_label":
      // Removes the label itself; the files it was on are untouched.
      await m.api.call({ method: "DELETE", path: `/labels/${input.label}` });
      return done({ label: input.label, deleted: true });
    case "comment": {
      const r = await m.api.one({
        method: "POST",
        path: "/comments",
        json: {
          data: {
            type: "comments",
            attributes: { resource_id: input.file, comment_html: escapeHtml(input.text), ...(input.reply_to ? { parent_comment_id: input.reply_to } : {}) },
          },
        },
      });
      return done({ comment: r ? { id: r.id } : null });
    }
    case "edit_comment": {
      if (input.text === undefined && input.resolved === undefined) return fail("invalid_request", "give new text, or resolved");
      if (input.text !== undefined) {
        await m.api.call({ method: "PATCH", path: `/comments/${input.comment}`, json: { data: { type: "comments", attributes: { comment_html: escapeHtml(input.text) } } } });
      }
      if (input.resolved !== undefined) {
        await m.api.call({ method: "PATCH", path: `/comments/${input.comment}`, json: { data: { type: "comments", attributes: { resolved: input.resolved } } } });
      }
      return done({ comment: input.comment, updated: true });
    }
    case "delete_comment":
      await m.api.call({ method: "DELETE", path: `/comments/${input.comment}` });
      return done({ comment: input.comment, deleted: true });
    case "share":
      return share(m, input);
    case "update_share": {
      if (!input.role && !input.until) return fail("invalid_request", "give a new role or until");
      if (input.until && pastDay(m, input.until)) return fail("bad_time", "until is already past");
      // Only shares inside the organisation are changed: never widen or lengthen one that reaches outside.
      const current = await m.api.one({ method: "GET", path: `/permissions/${input.share}` });
      if (!current) return fail("not_found", "WorkDrive has no such share");
      if (!shareInside(m, current)) {
        return fail("outside_share", "that share reaches outside the organisation; agents can end it (unshare) but not change it");
      }
      let roleId: number | undefined;
      if (input.role) {
        const item = str(current.attributes.resource_id);
        const r = item ? await m.api.one({ method: "GET", path: `/files/${item}` }) : null;
        const folder = r ? summarize(r, m.zone).kind === "folder" : false;
        roleId = (folder ? FOLDER_ROLE_ID : FILE_ROLE_ID)[input.role];
        if (roleId === undefined) return fail("invalid_request", roleError(folder));
      }
      if (roleId !== undefined) {
        await m.api.call({ method: "PATCH", path: `/permissions/${input.share}`, json: { data: { type: "permissions", attributes: { role_id: roleId } } } });
      }
      if (input.until) {
        await m.api.call({ method: "PATCH", path: `/permissions/${input.share}`, json: { data: { type: "permissions", attributes: { expiration_date: untilOf(input.until) } } } });
      }
      return done({ share: input.share, updated: true });
    }
    case "unshare":
      await m.api.call({ method: "DELETE", path: `/permissions/${input.share}` });
      return done({ share: input.share, ended: true });
    case "create_team_folder": {
      const r = await m.api.one({
        method: "POST",
        path: "/teamfolders",
        json: {
          data: {
            type: "teamfolders",
            attributes: { name: input.name, parent_id: m.acct.teamId, is_public_within_team: input.open_to_team ?? false, description: input.description ?? "" },
          },
        },
      });
      return done({ team_folder: r ? teamFolderView(r) : null });
    }
    case "update_team_folder": {
      const attributes: Record<string, unknown> = {};
      if (input.name !== undefined) attributes.name = input.name;
      if (input.description !== undefined) attributes.description = input.description;
      if (input.archived !== undefined) attributes.status = input.archived ? "43" : "1";
      if (Object.keys(attributes).length === 0) return fail("invalid_request", "give a new name, description or archived");
      await m.api.call({ method: "PATCH", path: `/teamfolders/${input.team_folder}`, json: { data: { type: "teamfolders", id: input.team_folder, attributes } } });
      return done({ team_folder: input.team_folder, updated: Object.keys(input).filter((k) => k !== "action" && k !== "team_folder") });
    }
    case "add_member": {
      if ((input.address === undefined) === (input.group === undefined)) return fail("invalid_request", "give one of address or group");
      const address = input.address !== undefined ? plainAddress(input.address) : null;
      if (input.address !== undefined && !address) return fail("invalid_request", "address must be one plain email address");
      if (address && !inside(m, address)) return outside(m, [address]);
      const attributes = address
        ? { resource_id: input.team_folder, shared_type: "workspace", email_id: address, role_id: MEMBER_ROLE_ID[input.role] }
        : { resource_id: input.team_folder, shared_type: "groupmembers", share_to: input.group, role_id: MEMBER_ROLE_ID[input.role] };
      const r = await m.api.one({ method: "POST", path: "/members", json: { data: { type: "members", attributes } } });
      return done({ member: r ? { id: r.id, role: input.role } : null, team_folder: input.team_folder });
    }
    case "update_member":
      await m.api.call({ method: "PATCH", path: `/members/${input.member}`, json: { data: { type: "members", attributes: { role_id: MEMBER_ROLE_ID[input.role] } } } });
      return done({ member: input.member, role: input.role });
    case "remove_member":
      await m.api.call({ method: "DELETE", path: `/members/${input.member}` });
      return done({ member: input.member, removed: true });
    default:
      return fail("invalid_request", "unknown action");
  }
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br>");

/** Zoho takes a share's end as a day and time on its own clock: the end of that day. */
const untilOf = (day: string) => `${Number(day.slice(0, 4))}-${Number(day.slice(5, 7))}-${Number(day.slice(8, 10))} 23:59:59`;

function inside(m: DriveCtx, address: string): boolean {
  const d = domainOf(address);
  return d !== "" && m.insideDomains.includes(d);
}

function outside(m: DriveCtx, addresses: string[]): Outcome {
  return fail(
    "outside_recipients",
    "only people inside the organisation can be given access; nothing was shared",
    { outside: addresses, inside_domains: [...m.insideDomains] },
  );
}

/** A day that has ended everywhere on Earth. */
const pastDay = (m: DriveCtx, day: string) => Date.parse(`${day}T23:59:59-12:00`) < m.now();

const roleError = (folder: boolean) =>
  folder ? "a folder can be shared as viewer, editor, organizer or uploader" : "a file can be shared as viewer, commenter or editor";

/** Share types that stay inside the organisation (a personal share only to an inside address). */
const INSIDE_TYPES = new Set(["groupmembers", "teammembers", "workspace", "group", "team"]);

function shareInside(m: DriveCtx, p: Resource): boolean {
  // The person's own entry ("<folder>-<their user id>", e.g. on their My
  // Folders top): it reaches no one else.
  if (m.acct.zuid && p.id.endsWith(`-${m.acct.zuid}`)) return true;
  const type = str(p.attributes.shared_type);
  if (type === "personal") {
    const a = str(p.attributes.email_id);
    return a !== null && inside(m, a);
  }
  return type !== null && INSIDE_TYPES.has(type);
}

/**
 * Whether any of these folders, or a folder above them, reaches outside the
 * organisation (an external link, a public or embedded share, or a share
 * with an outside address): anything put there would reach outside too.
 * Returns the refusal, or null when they're all inside.
 */
async function sharedOutside(m: DriveCtx, folders: string[]): Promise<Outcome | null> {
  const seen = new Set<string>();
  for (const folder of folders) {
    const crumbs = await quiet(m.api.list({ method: "GET", path: `/files/${folder}/breadcrumbs` }));
    for (const id of [...(crumbs?.items.map((c) => c.id) ?? []), folder]) {
      if (seen.has(id)) continue;
      seen.add(id);
      const links = await quiet(m.api.list({ method: "GET", path: `/files/${id}/links` }));
      const perms = await quiet(m.api.list({ method: "GET", path: `/files/${id}/permissions` }));
      if ((links?.items.length ?? 0) > 0 || perms?.items.some((p) => !shareInside(m, p))) {
        return fail("destination_shared_outside", "that folder (or one above it) is shared outside the organisation, so anything put there would be too; nothing was changed", {
          folder: id,
        });
      }
    }
  }
  return null;
}

/** A lookup that doesn't apply to this kind of folder (e.g. a team folder's own top) counts as nothing there. */
async function quiet<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof ZohoError && (err.kind === "not_found" || err.kind === "rejected")) return null;
    throw err;
  }
}

async function share(m: DriveCtx, input: In<"share">): Promise<Outcome> {
  const targets = [input.with_address, input.with_group, input.with_team].filter((v) => v !== undefined);
  if (targets.length !== 1) return fail("invalid_request", "give exactly one of with_address, with_group or with_team");
  if (input.until && pastDay(m, input.until)) return fail("bad_time", "until is already past");
  const item = await m.api.one({ method: "GET", path: `/files/${input.item}` });
  if (!item) return fail("not_found", "WorkDrive has no such file or folder");
  const folder = summarize(item, m.zone).kind === "folder";
  const role = (folder ? FOLDER_ROLE_ID : FILE_ROLE_ID)[input.role];
  if (role === undefined) return fail("invalid_request", roleError(folder));
  let attributes: Record<string, unknown>;
  if (input.with_address !== undefined) {
    const address = plainAddress(input.with_address);
    if (!address) return fail("invalid_request", "with_address must be one plain email address");
    if (!inside(m, address)) return outside(m, [address]);
    attributes = { shared_type: "personal", email_id: address, send_notification_mail: input.notify ?? true };
  } else if (input.with_group !== undefined) {
    attributes = { shared_type: "groupmembers", share_to: input.with_group };
  } else {
    // The whole team: everyone in the organisation, never "everyone" (the internet).
    attributes = { shared_type: "teammembers" };
  }
  const r = await m.api.one({
    method: "POST",
    path: "/permissions",
    json: {
      data: {
        type: "permissions",
        attributes: { resource_id: input.item, role_id: role, ...attributes, ...(input.until ? { expiration_date: untilOf(input.until) } : {}) },
      },
    },
  });
  return done({ share: r ? shareView(r, m.zone, folder) : null, item: input.item, ...timesNote(m) });
}

// ── upload ──────────────────────────────────────────────────────────────

async function upload(m: DriveCtx, input: In<"upload">, sentName: string | null): Promise<Outcome> {
  if (!m.sentFile || !sentName) return fail("invalid_request", "attach the file to upload");
  if (m.sentFile.bytes.byteLength > MAX_FILE_BYTES) return fail("too_large", "the most that can be uploaded is 250 MB");
  const folder = folderOf(m, input.folder);
  const exposed = await sharedOutside(m, [folder]);
  if (exposed) return exposed;
  // Never pick silently when the name is taken: find out first.
  const existing = await findByName(m, folder, sentName);
  if (existing && !input.if_exists) {
    return fail("name_taken", `this folder already has "${sentName}"; say if_exists: "new_version" (replace what people see, keeping the old as a version) or "copy" (a second file, its name dated)`, {
      existing: summarize(existing, m.zone),
    });
  }
  const form = new FormData();
  form.append("filename", encodeURIComponent(sentName));
  form.append("parent_id", folder);
  if (existing) form.append("override-name-exist", input.if_exists === "new_version" ? "true" : "false");
  form.append("content", new Blob([m.sentFile.bytes as Uint8Array<ArrayBuffer>]), sentName);
  let body: Record<string, unknown>;
  try {
    body = await m.api.call({ method: "POST", path: "/upload", form, transfer: true });
  } catch (err) {
    if (err instanceof ZohoError && err.kind === "conflict") {
      const now = await findByName(m, folder, sentName);
      return fail("name_taken", `this folder already has "${sentName}"; say if_exists: "new_version" or "copy"`, {
        ...(now ? { existing: summarize(now, m.zone) } : {}),
      });
    }
    throw err;
  }
  const data = (body as { data?: unknown }).data;
  const first = (Array.isArray(data) ? data[0] : data) as { attributes?: Record<string, unknown> } | undefined;
  const id = str(first?.attributes?.resource_id) ?? str((first as { id?: unknown } | undefined)?.id);
  return done({
    uploaded: { id, name: str(first?.attributes?.FileName) ?? sentName, folder, size: m.sentFile.bytes.byteLength },
    ...(existing ? { as: input.if_exists } : {}),
  });
}

const FIND_PAGES = 40;

async function findByName(m: DriveCtx, folder: string, name: string): Promise<Resource | null> {
  const want = name.toLowerCase();
  for (let i = 0; i < FIND_PAGES; i++) {
    const path = folder === m.acct.myFoldersId ? `/privatespace/${folder}/files` : `/files/${folder}/files`;
    const r = await m.api.list({ method: "GET", path, query: { "page[limit]": 50, "page[offset]": i * 50 } });
    const hit = r.items.find((x) => x.attributes.is_folder !== true && (str(x.attributes.name) ?? "").toLowerCase() === want);
    if (hit) return hit;
    if (r.items.length < 50) return null;
  }
  return null;
}
