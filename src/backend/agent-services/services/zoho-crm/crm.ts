/**
 * zoho-crm/crm.ts — what each action does in the person's CRM.
 *
 * - Reading never changes anything.
 * - Every change names one record. Lead conversion is the one change that
 *   can't be undone; the skill tells agents to convert only when asked.
 * - Deleting only ever moves a record to CRM's recycle bin: a module whose
 *   deletes would skip the bin is refused before anything is sent. Notes and
 *   attachments are added and changed, never removed (they go to the bin and
 *   come back with their record).
 * - Email from a record: from one of the person's own CRM addresses (never
 *   the organisation's shared ones), under the hourly email cap, held before
 *   anything goes out.
 */

import { fail, type OutsideSendGate, type ServiceResult } from "../../engine/types.js";
import { domainOf, plainAddress } from "../../zoho/domains.js";
import { htmlToText } from "../zoho-mail/mail-text.js";
import type { SendLog } from "../../zoho/send-log.js";
import { firstItem, ZohoError, type CrmApi } from "./crm-api.js";
import type { In, ZohoCrmInput } from "./input.js";

/** CRM's own limit on one attachment or uploaded file. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The most this service downloads in one go. */
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
/** CRM's limit on one email's attachments together. */
const MAX_EMAIL_BYTES = 10 * 1024 * 1024;
const QUERY_PAGE = 200;

export interface CrmCtx {
  api: CrmApi;
  userId: string;
  level: string;
  requestCap: number;
  requestsUsed: () => number;
  emailCap: number;
  emails: SendLog;
  /** Files sent with the request, in the order given. */
  sentFiles: { bytes: Buffer; name: string; slot: string }[];
  /** The person's own domain and the ones an admin listed: inside the organisation. */
  insideDomains: readonly string[];
  /** Emails that reach outside the organisation (ServiceContext.outside). */
  outside?: OutsideSendGate;
  now: () => number;
  /** Adds an output file; returns its place in the answer's files. */
  addFile: (ext: string, bytes: Buffer) => number;
}

export type Outcome = { ok: true; result: unknown } | Extract<ServiceResult<never>, { ok: false }>;
const done = (result: unknown): Outcome => ({ ok: true, result });

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Json[]) : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const nameOf = (v: unknown): string | null => (v && typeof v === "object" ? str((v as Json).name) : null);

/** CRM's paging details, for the agent's next call. */
function paging(info: unknown) {
  const i = (info ?? {}) as Json;
  return {
    more: i.more_records === true,
    ...(str(i.next_page_token) ? { next_page_token: i.next_page_token } : {}),
    ...(typeof i.page === "number" ? { page: i.page } : {}),
  };
}

export async function runAction(m: CrmCtx, input: ZohoCrmInput): Promise<Outcome> {
  switch (input.action) {
    case "me":
      return me(m);
    case "modules":
      return modules(m);
    case "fields":
      return fields(m, input);
    case "related_lists":
      return relatedLists(m, input);
    case "users":
      return users(m, input);
    case "records":
      return records(m, input);
    case "record":
      return record(m, input);
    case "search":
      return search(m, input);
    case "query":
      return query(m, input);
    case "related":
      return related(m, input);
    case "notes":
      return notes(m, input);
    case "attachments":
      return attachments(m, input);
    case "download":
      return download(m, input);
    case "deleted":
      return deleted(m, input);
    case "create_record":
      return createRecord(m, input);
    case "update_record":
      return updateRecord(m, input);
    case "convert_lead":
      return convertLead(m, input);
    case "add_note":
      return addNote(m, input);
    case "update_note":
      return updateNote(m, input);
    case "add_attachment":
      return addAttachment(m, input);
    case "link":
      return link(m, input);
    case "unlink":
      return unlink(m, input);
    case "delete_record":
      return deleteRecord(m, input);
    case "restore":
      return restore(m, input);
    case "from_addresses":
      return fromAddresses(m);
    case "email_templates":
      return emailTemplates(m, input);
    case "send_email":
      return sendEmail(m, input);
  }
}

// ── read ────────────────────────────────────────────────────────────────

async function me(m: CrmCtx): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: "/users", query: { type: "CurrentUser" } });
  const u = list(r.users)[0] ?? {};
  return done({
    id: str(u.id),
    name: str(u.full_name),
    email: str(u.email),
    role: nameOf(u.role),
    profile: nameOf(u.profile),
    level: m.level,
    requests_per_day: m.requestCap,
    requests_left_today: Math.max(0, m.requestCap - m.requestsUsed()),
    ...(m.level === "work_email" ? { emails_per_hour: m.emailCap } : {}),
  });
}

async function moduleList(m: CrmCtx): Promise<Json[]> {
  const r = await m.api.call({ method: "GET", path: "/settings/modules" });
  return list(r.modules);
}

async function modules(m: CrmCtx): Promise<Outcome> {
  const all = await moduleList(m);
  return done({
    modules: all
      .filter((x) => x.api_supported === true)
      .map((x) => ({
        module: str(x.api_name),
        name: str(x.plural_label) ?? str(x.module_name),
        singular: str(x.singular_label),
        creatable: x.creatable === true,
        editable: x.editable === true,
        deletable: x.deletable === true,
        deletes_to_recycle_bin: x.recycle_bin_on_delete === true,
      })),
  });
}

async function fields(m: CrmCtx, input: In<"fields">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: "/settings/fields", query: { module: input.module } });
  return done({
    module: input.module,
    fields: list(r.fields).map((f) => {
      const lookup = (f.lookup ?? {}) as Json;
      const picks = list(f.pick_list_values)
        .map((p) => str(p.actual_value) ?? str(p.display_value))
        .filter(Boolean);
      return {
        field: str(f.api_name),
        label: str(f.field_label) ?? str(f.display_label),
        type: str(f.data_type),
        ...(f.system_mandatory === true ? { required: true } : {}),
        ...(f.read_only === true || f.field_read_only === true ? { read_only: true } : {}),
        ...(picks.length > 0 ? { choices: picks.slice(0, 100) } : {}),
        ...(lookup.module ? { lookup: str((lookup.module as Json).api_name) } : {}),
      };
    }),
  });
}

async function relatedLists(m: CrmCtx, input: In<"related_lists">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: "/settings/related_lists", query: { module: input.module } });
  return done({
    module: input.module,
    related_lists: list(r.related_lists).map((x) => ({
      related: str(x.api_name),
      name: str(x.display_label),
      module: str(((x.module ?? {}) as Json).api_name) ?? str(x.module),
    })),
  });
}

/** A search reads on through this many pages of 200 colleagues. */
const USER_SEARCH_PAGES = 10;

async function users(m: CrmCtx, input: In<"users">): Promise<Outcome> {
  const want = input.search?.toLowerCase();
  const found: Array<{ id: string | null; name: string | null; email: string | null; role: string | null }> = [];
  let page = input.page ?? 1;
  let last: unknown = null;
  for (let read = 0; ; read++) {
    const r = await m.api.call({ method: "GET", path: "/users", query: { type: "ActiveConfirmedUsers", per_page: 200, page } });
    last = r.info;
    const all = list(r.users).map((u) => ({ id: str(u.id), name: str(u.full_name), email: str(u.email), role: nameOf(u.role) }));
    found.push(...(want ? all.filter((u) => `${u.name ?? ""} ${u.email ?? ""}`.toLowerCase().includes(want)) : all));
    // Without a search, one page; a search reads on until it finds someone.
    if (!want || found.length > 0 || ((r.info ?? {}) as Json).more_records !== true || read + 1 >= USER_SEARCH_PAGES) break;
    page++;
  }
  return done({ users: found, ...paging(last), page });
}

/** The fields to list when the agent named none: the module's first 50. */
async function defaultFields(m: CrmCtx, module: string): Promise<string[]> {
  const r = await m.api.call({ method: "GET", path: "/settings/fields", query: { module } });
  return list(r.fields)
    .map((f) => str(f.api_name))
    .filter((f): f is string => f !== null)
    .slice(0, 50);
}

async function records(m: CrmCtx, input: In<"records">): Promise<Outcome> {
  const fieldNames = input.fields ?? (await defaultFields(m, input.module));
  const r = await m.api.call({
    method: "GET",
    path: `/${input.module}`,
    query: {
      fields: fieldNames.join(","),
      sort_by: input.sort_by,
      sort_order: input.sort_order,
      per_page: input.per_page ?? 200,
      ...(input.next_page_token ? { page_token: input.next_page_token } : { page: input.page }),
    },
  });
  return done({ module: input.module, records: list(r.data), ...paging(r.info) });
}

async function record(m: CrmCtx, input: In<"record">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: `/${input.module}/${input.id}` });
  const rec = list(r.data)[0];
  if (!rec) return fail("not_found", "CRM has no such record (check the module and id)");
  return done({ module: input.module, record: rec });
}

async function search(m: CrmCtx, input: In<"search">): Promise<Outcome> {
  const given = [input.criteria, input.word, input.email, input.phone].filter((x) => x !== undefined);
  if (given.length !== 1) return fail("invalid_request", "give exactly one of criteria, word, email or phone");
  const r = await m.api.call({
    method: "GET",
    path: `/${input.module}/search`,
    query: { criteria: input.criteria, word: input.word, email: input.email, phone: input.phone, per_page: input.per_page ?? 200, page: input.page },
  });
  return done({ module: input.module, records: list(r.data), ...paging(r.info) });
}

/** Strips quoted text, so words inside values don't count as COQL's own. */
const unquoted = (q: string) => q.replace(/'(?:[^'\\]|\\.)*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""');

async function query(m: CrmCtx, input: In<"query">): Promise<Outcome> {
  const q = input.query.trim().replace(/;\s*$/, "");
  const bare = unquoted(q);
  if (!/^select\s/i.test(bare)) return fail("invalid_request", "a query is one COQL select statement");
  if (bare.includes(";")) return fail("invalid_request", "one select statement at a time");
  if (/\blimit\b/i.test(bare) || /\boffset\b/i.test(bare)) {
    return fail("invalid_request", "leave LIMIT and OFFSET out: answers come 200 at a time, and page picks which 200");
  }
  const page = input.page ?? 1;
  const r = await m.api.call({ method: "POST", path: "/coql", json: { select_query: `${q} LIMIT ${(page - 1) * QUERY_PAGE}, ${QUERY_PAGE}` } });
  const info = (r.info ?? {}) as Json;
  return done({ records: list(r.data), page, more: info.more_records === true });
}

/** The module a related list holds, from the parent module's related lists. */
async function relatedModule(m: CrmCtx, module: string, related: string): Promise<string | null> {
  const r = await m.api.call({ method: "GET", path: "/settings/related_lists", query: { module } });
  const hit = list(r.related_lists).find((x) => str(x.api_name)?.toLowerCase() === related.toLowerCase());
  return hit ? (str(((hit.module ?? {}) as Json).api_name) ?? str(hit.module)) : null;
}

async function related(m: CrmCtx, input: In<"related">): Promise<Outcome> {
  let fieldNames = input.fields;
  if (!fieldNames) {
    const mod = await relatedModule(m, input.module, input.related);
    fieldNames = mod ? await defaultFields(m, mod) : ["id"];
    if (fieldNames.length === 0) fieldNames = ["id"];
  }
  const r = await m.api.call({
    method: "GET",
    path: `/${input.module}/${input.id}/${input.related}`,
    query: {
      fields: fieldNames.join(","),
      per_page: input.per_page ?? 200,
      ...(input.next_page_token ? { page_token: input.next_page_token } : { page: input.page }),
    },
  });
  return done({ module: input.module, id: input.id, related: input.related, records: list(r.data), ...paging(r.info) });
}

async function notes(m: CrmCtx, input: In<"notes">): Promise<Outcome> {
  const r = await m.api.call({
    method: "GET",
    path: `/${input.module}/${input.id}/Notes`,
    query: { fields: "Note_Title,Note_Content,Owner,Created_Time,Modified_Time", per_page: 200, page: input.page },
  });
  return done({
    notes: list(r.data).map((n) => ({
      note: str(n.id),
      title: str(n.Note_Title),
      content: str(n.Note_Content),
      owner: nameOf(n.Owner),
      created: str(n.Created_Time),
      modified: str(n.Modified_Time),
    })),
    ...paging(r.info),
  });
}

async function attachments(m: CrmCtx, input: In<"attachments">): Promise<Outcome> {
  const r = await m.api.call({
    method: "GET",
    path: `/${input.module}/${input.id}/Attachments`,
    query: { fields: "id,File_Name,Size,Created_Time,Owner,$link_url,$type", per_page: 200 },
  });
  return done({
    attachments: list(r.data).map((a) => ({
      attachment: str(a.id),
      name: str(a.File_Name),
      size: a.Size === undefined ? null : Number(a.Size),
      ...(str(a.$link_url) ? { link: a.$link_url } : {}),
      owner: nameOf(a.Owner),
      created: str(a.Created_Time),
    })),
    ...paging(r.info),
  });
}

/** A safe extension for an output file, from the name Zoho gives. */
function extOf(disposition: string | null): string {
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? "")?.[1] ?? "";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : "bin";
}

async function download(m: CrmCtx, input: In<"download">): Promise<Outcome> {
  const got = await m.api.bytes({ method: "GET", path: `/${input.module}/${input.id}/Attachments/${input.attachment}` }, MAX_DOWNLOAD_BYTES);
  const ext = extOf(got.disposition);
  return done({ file: m.addFile(ext, got.bytes), size: got.bytes.byteLength });
}

async function deleted(m: CrmCtx, input: In<"deleted">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: `/${input.module}/deleted`, query: { type: "recycle", per_page: 200, page: input.page } });
  return done({
    module: input.module,
    deleted: list(r.data).map((d) => ({
      id: str(d.id),
      name: str(d.display_name),
      deleted_by: nameOf(d.deleted_by),
      deleted: str(d.deleted_time),
    })),
    ...paging(r.info),
    note: "Records stay in CRM's recycle bin for 60 days; restore brings one back with its notes and attachments.",
  });
}

// ── work ────────────────────────────────────────────────────────────────

/** A changed or made record's id, from CRM's one-entry answer. */
const idOf = (item: Json) => str(((item.details ?? {}) as Json).id);

async function createRecord(m: CrmCtx, input: In<"create_record">): Promise<Outcome> {
  const r = await m.api.call({ method: "POST", path: `/${input.module}`, json: { data: [input.fields] } });
  return done({ created: true, module: input.module, id: idOf(firstItem(r)) });
}

async function updateRecord(m: CrmCtx, input: In<"update_record">): Promise<Outcome> {
  const r = await m.api.call({ method: "PUT", path: `/${input.module}/${input.id}`, json: { data: [input.fields] } });
  firstItem(r);
  return done({ updated: true, module: input.module, id: input.id });
}

async function convertLead(m: CrmCtx, input: In<"convert_lead">): Promise<Outcome> {
  const body: Json = {
    ...(input.overwrite !== undefined ? { overwrite: input.overwrite } : {}),
    ...(input.notify_lead_owner !== undefined ? { notify_lead_owner: input.notify_lead_owner } : {}),
    ...(input.notify_new_owner !== undefined ? { notify_new_entity_owner: input.notify_new_owner } : {}),
    ...(input.move_attachments_to ? { move_attachments_to: { api_name: input.move_attachments_to } } : {}),
    ...(input.account ? { Accounts: { id: input.account } } : {}),
    ...(input.contact ? { Contacts: { id: input.contact } } : {}),
    ...(input.owner ? { assign_to: { id: input.owner } } : {}),
    ...(input.deal ? { Deals: input.deal } : {}),
  };
  const r = await m.api.call({ method: "POST", path: `/Leads/${input.lead}/actions/convert`, json: { data: [body] } });
  const d = (firstItem(r).details ?? {}) as Json;
  const made = (k: string) => {
    const x = (d[k] ?? null) as Json | null;
    return x && str(x.id) ? { id: str(x.id), name: str(x.name) } : null;
  };
  return done({ converted: true, lead: input.lead, contact: made("Contacts"), account: made("Accounts"), deal: made("Deals") });
}

async function addNote(m: CrmCtx, input: In<"add_note">): Promise<Outcome> {
  const r = await m.api.call({
    method: "POST",
    path: `/${input.module}/${input.id}/Notes`,
    json: {
      data: [
        {
          Parent_Id: { module: { api_name: input.module }, id: input.id },
          ...(input.title ? { Note_Title: input.title } : {}),
          Note_Content: input.content,
        },
      ],
    },
  });
  return done({ added: true, note: idOf(firstItem(r)) });
}

async function updateNote(m: CrmCtx, input: In<"update_note">): Promise<Outcome> {
  if (input.title === undefined && input.content === undefined) return fail("invalid_request", "give a title, content, or both");
  const r = await m.api.call({
    method: "PUT",
    path: `/Notes/${input.note}`,
    json: { data: [{ ...(input.title !== undefined ? { Note_Title: input.title } : {}), ...(input.content !== undefined ? { Note_Content: input.content } : {}) }] },
  });
  firstItem(r);
  return done({ updated: true, note: input.note });
}

async function addAttachment(m: CrmCtx, input: In<"add_attachment">): Promise<Outcome> {
  const form = new FormData();
  if (input.link && m.sentFiles.length > 0) return fail("invalid_request", "attach a file or a link, not both");
  if (m.sentFiles.length > 1) return fail("invalid_request", "one file per attachment: send each with its own add_attachment");
  const sent = m.sentFiles[0];
  if (input.link) {
    form.set("attachmentUrl", input.link);
    if (input.title) form.set("title", input.title);
  } else if (sent) {
    if (sent.bytes.byteLength > MAX_FILE_BYTES) return fail("too_large", "CRM takes attachments up to 20 MB");
    form.set("file", new Blob([new Uint8Array(sent.bytes)]), sent.name);
  } else {
    return fail("invalid_request", "send a file with --file, or give a link");
  }
  const r = await m.api.call({ method: "POST", path: `/${input.module}/${input.id}/Attachments`, form });
  return done({ added: true, attachment: idOf(firstItem(r)) });
}

/** Notes and attachments aren't links: unlinking one would delete it. */
const notALink = (related: string) => /^(notes|attachments)$/i.test(related);

async function link(m: CrmCtx, input: In<"link">): Promise<Outcome> {
  if (notALink(input.related)) return fail("invalid_request", "notes and attachments aren't linked: use add_note or add_attachment");
  const r = await m.api.call({
    method: "PUT",
    path: `/${input.module}/${input.id}/${input.related}/${input.related_id}`,
    json: { data: [{ id: input.related_id, ...(input.fields ?? {}) }] },
  });
  firstItem(r);
  return done({ linked: true, module: input.module, id: input.id, related: input.related, related_id: input.related_id });
}

async function unlink(m: CrmCtx, input: In<"unlink">): Promise<Outcome> {
  if (notALink(input.related)) return fail("not_allowed", "notes and attachments can't be removed");
  const r = await m.api.call({ method: "DELETE", path: `/${input.module}/${input.id}/${input.related}/${input.related_id}` });
  firstItem(r);
  return done({ unlinked: true, module: input.module, id: input.id, related: input.related, related_id: input.related_id });
}

async function deleteRecord(m: CrmCtx, input: In<"delete_record">): Promise<Outcome> {
  // Only ever into the recycle bin: a module that deletes for good is left alone.
  const mod = (await moduleList(m)).find((x) => str(x.api_name)?.toLowerCase() === input.module.toLowerCase());
  if (!mod) return fail("not_found", "CRM has no such module (see modules)");
  if (mod.recycle_bin_on_delete !== true) {
    return fail("not_allowed", "deleting in this module would delete for good (it doesn't use CRM's recycle bin), so it isn't offered; change the record instead");
  }
  // Deleting an account takes its contacts and deals with it: one record at a time means one.
  if (input.module.toLowerCase() === "accounts") {
    for (const rel of ["Contacts", "Deals"]) {
      const has = await m.api.call({ method: "GET", path: `/Accounts/${input.id}/${rel}`, query: { fields: "id", per_page: 1 } });
      if (list(has.data).length > 0) {
        return fail("not_allowed", `this account still has ${rel.toLowerCase()}, and deleting it would delete them too; move or delete those one at a time first`);
      }
    }
  }
  const r = await m.api.call({ method: "DELETE", path: `/${input.module}/${input.id}` });
  firstItem(r);
  return done({ deleted: true, module: input.module, id: input.id, note: "It's in CRM's recycle bin for 60 days; restore brings it back." });
}

async function restore(m: CrmCtx, input: In<"restore">): Promise<Outcome> {
  const r = await m.api.call({ method: "POST", path: `/settings/recycle_bin/${input.id}/actions/restore` });
  const item = firstItem(r, "recycle_bin");
  // A big restore runs in the background: CRM says SCHEDULED.
  return item.code === "SCHEDULED" ? done({ restored: false, scheduled: true, id: input.id }) : done({ restored: true, id: input.id });
}

// ── work and email ──────────────────────────────────────────────────────

interface FromAddress {
  name: string | null;
  email: string;
  type: string | null;
}

/** The kinds of from-address that are the person's own: their CRM address and mailboxes they connected. */
const OWN_ADDRESS_TYPES = new Set(["primary", "imap"]);

/** The person's own addresses: never the organisation's shared ones (sales@ and the like), or any other kind. */
async function fromAddressList(m: CrmCtx): Promise<FromAddress[]> {
  const r = await m.api.call({ method: "GET", path: "/settings/emails/actions/from_addresses" });
  return list(r.from_addresses)
    .map((a) => ({ name: str(a.user_name), email: plainAddress(str(a.email) ?? "") ?? "", type: str(a.type) }))
    .filter((a) => a.email !== "" && OWN_ADDRESS_TYPES.has(a.type ?? ""));
}

async function fromAddresses(m: CrmCtx): Promise<Outcome> {
  return done({ from_addresses: await fromAddressList(m), emails_per_hour: m.emailCap });
}

async function emailTemplates(m: CrmCtx, input: In<"email_templates">): Promise<Outcome> {
  const r = await m.api.call({ method: "GET", path: "/settings/email_templates", query: { module: input.module } });
  return done({
    templates: list(r.email_templates).map((t) => ({
      template: str(t.id),
      name: str(t.name),
      subject: str(t.subject),
      module: str(((t.module ?? {}) as Json).api_name),
      folder: nameOf(t.folder),
    })),
    ...paging(r.info),
  });
}

/**
 * The template the agent picked, as the card shows it: its name, and its own
 * subject and text with the blanks as written (CRM fills them in when it sends).
 */
async function templateParts(m: CrmCtx, id: string, module: string, recordId: string): Promise<Array<{ label: string; text: string }>> {
  const r = await m.api.call({ method: "GET", path: `/settings/email_templates/${id}` });
  const t = list(r.email_templates)[0] ?? {};
  const content = str(t.content);
  const subject = str(t.subject);
  return [
    { label: "Template", text: `${str(t.name) ?? "(unnamed)"} (${id})` },
    ...(subject ? [{ label: "Template subject", text: subject }] : []),
    ...(content ? [{ label: "Template text", text: htmlToText(content) }] : []),
    ...(await blankValues(m, `${subject ?? ""}\n${content ?? ""}`, module, recordId)),
  ];
}

/**
 * The values the template's blanks take from the record, which the agent may
 * have written: shown, and part of what must still match at the press.
 * Blanks from elsewhere (the person, the organisation) are CRM's own.
 */
async function blankValues(m: CrmCtx, text: string, module: string, recordId: string): Promise<Array<{ label: string; text: string }>> {
  const refs = [...new Set([...text.matchAll(/\$\{!?([A-Za-z0-9_]+)\.([^}]+)\}/g)].map((x) => `${x[1]}.${x[2]}`))];
  if (refs.length === 0) return [];
  const rec = list((await m.api.call({ method: "GET", path: `/${module}/${recordId}` })).data)[0] ?? {};
  const lines = refs.map((ref) => {
    const [mod, field] = [ref.slice(0, ref.indexOf(".")), ref.slice(ref.indexOf(".") + 1)];
    if (mod.toLowerCase() !== module.toLowerCase()) return `${ref}: filled by CRM`;
    const key = [field, field.replace(/ /g, "_")].find((k) => k in rec);
    const v = key === undefined ? undefined : rec[key];
    const shown = v === undefined || v === null ? "(empty)" : typeof v === "object" ? (str((v as Json).name) ?? JSON.stringify(v)) : String(v);
    return `${field}: ${shown}`;
  });
  return [{ label: "Blanks filled from the record", text: lines.join("\n") }];
}

/** The record's own address: its Email field, else its secondary one. */
async function recordAddress(m: CrmCtx, module: string, id: string): Promise<string | null> {
  const r = await m.api.call({ method: "GET", path: `/${module}/${id}` });
  const rec = list(r.data)[0] ?? {};
  for (const k of ["Email", "Secondary_Email"]) {
    const a = plainAddress(str(rec[k]) ?? "");
    if (a) return a;
  }
  return null;
}

async function sendEmail(m: CrmCtx, input: In<"send_email">): Promise<Outcome> {
  if (!input.template && !(input.subject && input.content)) return fail("invalid_request", "give a template, or a subject and content");
  if (m.sentFiles.reduce((n, f) => n + f.bytes.byteLength, 0) > MAX_EMAIL_BYTES) return fail("too_large", "CRM sends up to 10 MB of attachments with one email");

  const froms = await fromAddressList(m);
  const from = input.from ? froms.find((a) => a.email === plainAddress(input.from!)) : (froms.find((a) => a.type === "primary") ?? froms[0]);
  if (!from) {
    return input.from
      ? fail("invalid_request", "that isn't one of this person's own CRM addresses (see from_addresses)")
      : fail("no_address", "this person has no from-address in CRM");
  }
  const to = input.to ? input.to.map((a) => plainAddress(a)!) : [await recordAddress(m, input.module, input.id)].filter((a): a is string => a !== null);
  if (to.length === 0) return fail("no_address", "the record has no email address; give one in to");

  // ── outside the organisation: the person approves it first, when the instance says so ──
  if (m.outside) {
    const isOutside = (a: string) => !m.insideDomains.includes(domainOf(a));
    const held = await m.outside.check({
      what: "CRM email",
      from: from.email,
      recipients: [
        ...to.map((a) => ({ kind: "To", address: a, outside: isOutside(a) })),
        ...(input.cc ?? []).map((a) => plainAddress(a)!).map((a) => ({ kind: "Cc", address: a, outside: isOutside(a) })),
      ],
      parts: [
        { label: "From the record", text: `${input.module} ${input.id}` },
        ...(input.template && (await m.outside.active()) ? await templateParts(m, input.template, input.module, input.id) : []),
        ...(input.subject ? [{ label: "Subject", text: input.subject }] : []),
        ...(input.content ? [{ label: "Text", text: input.format === "html" ? htmlToText(input.content) : input.content }] : []),
        ...(input.content && input.format === "html" ? [{ label: "Written as HTML", text: input.content }] : []),
      ],
      files: m.sentFiles.map((f) => ({ slot: f.slot, name: f.name })),
    });
    if (held) return held;
  }

  // ── the hourly cap, held before anything goes out ──
  const reservedAt = m.now();
  if (!m.emails.reserve(m.userId, m.emailCap, reservedAt)) {
    const free = m.emails.nextFree(m.userId, reservedAt);
    return fail("send_limit", `this person has sent ${m.emailCap} emails from CRM in the last hour, the most this instance allows; nothing was sent`, {
      emails_per_hour: m.emailCap,
      ...(free ? { next_free: new Date(free).toISOString() } : {}),
    });
  }
  let sent = false;
  try {
    const fileIds: string[] = [];
    if (m.sentFiles.length > 0) {
      // One upload for all of them: CRM keeps them and hands back an id each.
      const form = new FormData();
      for (const f of m.sentFiles) form.append("file", new Blob([new Uint8Array(f.bytes)]), f.name);
      const up = await m.api.call<{ data?: Json[] }>({ method: "POST", path: "/files", form });
      const items = list(up.data);
      for (let i = 0; i < m.sentFiles.length; i++) {
        const item = items[i];
        if (!item) throw new ZohoError("unavailable", "Zoho didn't say where it kept every file", null);
        const fid = idOf(firstItem({ data: [item] }));
        if (!fid) throw new ZohoError("unavailable", "Zoho didn't say where it kept every file", null);
        fileIds.push(fid);
      }
    }
    const mail: Json = {
      from: { user_name: from.name ?? from.email, email: from.email },
      to: to.map((email) => ({ email })),
      ...(input.cc?.length ? { cc: input.cc.map((a) => ({ email: plainAddress(a)! })) } : {}),
      org_email: false,
      ...(input.subject ? { subject: input.subject } : {}),
      ...(input.content ? { content: input.content, mail_format: input.format ?? "text" } : {}),
      ...(input.template ? { template: { id: input.template } } : {}),
      ...(fileIds.length > 0 ? { attachments: fileIds.map((fid) => ({ id: fid })) } : {}),
    };
    sent = true; // from here a failure may still have gone out
    const r = await m.api.call({ method: "POST", path: `/${input.module}/${input.id}/actions/send_mail`, json: { data: [mail] } });
    const item = firstItem(r);
    return done({ sent: true, from: from.email, to, message_id: str(((item.details ?? {}) as Json).message_id) });
  } catch (err) {
    // A clear refusal sent nothing, so its place goes back; an unclear failure keeps it.
    if (!sent || (err instanceof ZohoError && err.kind !== "unavailable")) m.emails.release(m.userId, reservedAt);
    throw err;
  }
}
