/**
 * zoho-crm — agents work in the person's own Zoho CRM, as far as the level an
 * admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read        look only: records in every module the person can see, with
 *                 their notes, attachments and related records; search and
 *                 queries; modules, fields and the organisation's people
 *   work        + create and update records one at a time, notes,
 *                 attachments, links between records, converting a lead,
 *                 a record's owner, deleting into the recycle bin and
 *                 restoring from it
 *   work_email  + email from a record, from the person's own CRM address
 *                 (never the organisation's shared ones)
 *
 * Agents reach exactly what the person can reach in CRM: Zoho and the
 * organisation's CRM admin decide that. A connection never carries more than
 * the level needs, so changing someone's level means they reconnect once.
 * Never offered at any level: emptying the recycle bin, merging, mass
 * actions, bulk export, and changing how CRM is set up.
 *
 * Each person has a daily cap on CRM requests (the organisation's daily
 * allowance is shared by everything connected to it) and an hourly cap on
 * emails. Both are kept in memory.
 *
 * Agent side: bin/zoho-crm and skill/SKILL.md in this folder.
 *
 * Records may hold PHI, so nothing from them (names, contents, addresses)
 * reaches the log or usage records: the log gets the action, the outcome and
 * timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { DAY_MS, SendLog } from "../../zoho/send-log.js";
import { checkInsideDomains, insideDomains, parseDomains } from "../../zoho/domains.js";
import { runAction, MAX_FILE_BYTES, type CrmCtx } from "./crm.js";
import { actionLevel, LEVELS, zohoCrmInput } from "./input.js";
import { CRM_HOSTS, CrmApi, ZohoError, type CrmFetch } from "./crm-api.js";

/** Looking only. */
const READ_SCOPES = [
  "ZohoCRM.modules.READ",
  "ZohoCRM.modules.notes.READ",
  "ZohoCRM.modules.attachments.READ",
  "ZohoSearch.securesearch.READ",
  "ZohoCRM.coql.READ",
  "ZohoCRM.settings.modules.READ",
  "ZohoCRM.settings.fields.READ",
  "ZohoCRM.settings.related_lists.READ",
  "ZohoCRM.users.READ",
];
/**
 * Work. Never: ZohoCRM.modules.ALL, notes or attachments DELETE,
 * ZohoCRM.settings.recycle_bin.DELETE (emptying it), ZohoCRM.bulk.*,
 * ZohoCRM.mass_*, any settings change. modules.DELETE also allows deleting
 * many records in one go: this service only ever sends one.
 */
const WORK_SCOPES = [
  ...READ_SCOPES,
  "ZohoCRM.modules.CREATE",
  "ZohoCRM.modules.UPDATE",
  "ZohoCRM.modules.DELETE",
  "ZohoCRM.modules.notes.CREATE",
  "ZohoCRM.modules.notes.UPDATE",
  "ZohoCRM.modules.attachments.CREATE",
  "ZohoCRM.settings.recycle_bin.UPDATE",
];
/** Work, plus email from a record (with its template and attachment). */
const EMAIL_SCOPES = [
  ...WORK_SCOPES,
  "ZohoCRM.send_mail.all.CREATE",
  "ZohoCRM.templates.email.READ",
  "ZohoCRM.settings.emails.READ",
  "ZohoCRM.Files.CREATE",
];

export interface ZohoCrmDeps {
  fetch: CrmFetch;
}

export function createZohoCrmService(deps: ZohoCrmDeps = { fetch: (url, init) => fetch(url, init as RequestInit) }) {
  const requests = new SendLog(DAY_MS);
  const emails = new SendLog();

  return defineService({
    name: "zoho-crm",
    title: "Zoho CRM",
    description: "Agents work in the person's own Zoho CRM, reaching what the person can reach, as far as their level allows. Records may hold PHI.",
    input: zohoCrmInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description:
            "Look only: records in every module the person can see, with their notes, attachments and related records; search and queries. Nothing changes. Records may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "work",
          label: "Work",
          description:
            "Read, plus creating and updating records one at a time, notes, attachments, links between records, converting leads, a record's owner, and deleting into the recycle bin and restoring. Nothing is deleted for good and nothing is emailed.",
          scopes: WORK_SCOPES,
        },
        {
          value: "work_email",
          label: "Work and email",
          description: "Work, plus emailing from a record, from the person's own CRM address, usually to people outside the organisation.",
          scopes: EMAIL_SCOPES,
        },
      ],
    },
    attachments: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`file${i}`, { extensions: ["*"], maxBytes: MAX_FILE_BYTES }])),
    settings: {
      request_cap: {
        label: "CRM requests per person per day",
        description:
          "The organisation's daily CRM allowance is shared by everything connected to it. Agents stop for a person once they've made this many requests for them in a day.",
        options: [
          { value: "200", label: "200" },
          { value: "500", label: "500" },
          { value: "1000", label: "1,000" },
          { value: "2000", label: "2,000" },
        ],
        default: "500",
      },
      inside_domains: {
        label: "Also inside the organisation",
        description:
          "Emails from CRM to anyone else count as outside the organisation, and wait for the person's approval while the instance requires it. The person's own domain is always inside. Separate domains with commas.",
        options: [],
        text: { placeholder: "example.org, partner.com", check: checkInsideDomains },
      },
      email_cap: {
        label: "Emails per person per hour",
        description: "For people at Work and email: an agent can't send more than this from CRM for one person in an hour.",
        options: [
          { value: "5", label: "5" },
          { value: "20", label: "20" },
          { value: "50", label: "50" },
          { value: "100", label: "100" },
        ],
        default: "20",
      },
    },
    faultCodes: ["zoho_unavailable", "zoho_refused", "zoho_forbidden"],
    ttlMs: 9 * 60 * 1000,
    concurrency: 2,

    async handle(input, ctx) {
      const started = ctx.now();
      const account = ctx.account!;
      const refused = account.require(actionLevel(input.action));
      if (refused) return refused;
      const host = account.apiDomain ?? CRM_HOSTS[account.region];
      if (!host) {
        ctx.log.warn("unknown region", { action: input.action });
        return fail("zoho_unavailable", "this account is in a Zoho region this service doesn't know");
      }
      const userId = ctx.user!.id;
      const requestCap = Number(ctx.settings.request_cap) || 500;
      const files: ServiceOutputFile[] = [];
      const named = "files" in input && input.files ? input.files : [];
      const missing = named.filter((f) => !ctx.attachments[f.slot]);
      if (missing.length > 0) return fail("invalid_request", `no file came with ${missing.map((f) => f.name).join(", ")}; send each with --file`);
      const m: CrmCtx = {
        api: new CrmApi(deps.fetch, host, account.accessToken, () => requests.reserve(userId, requestCap, ctx.now())),
        userId,
        level: account.level,
        requestCap,
        requestsUsed: () => requests.used(userId, ctx.now()),
        emailCap: Number(ctx.settings.email_cap) || 20,
        emails,
        sentFiles: named.flatMap((f) => (ctx.attachments[f.slot] ? [{ bytes: ctx.attachments[f.slot].bytes, name: f.name, slot: f.slot }] : [])),
        insideDomains: insideDomains(account.address, parseDomains(ctx.settings.inside_domains ?? "")),
        outside: ctx.outside,
        now: () => ctx.now(),
        addFile: (ext, bytes) => files.push({ ext, bytes }) - 1,
      };
      try {
        const outcome = await runAction(m, input);
        ctx.log.info(outcome.ok ? "done" : "refused", {
          action: input.action,
          ...(outcome.ok === false ? { code: outcome.code } : {}),
          files: files.length,
          ms: ctx.now() - started,
        });
        return outcome.ok === true ? ok(outcome.result, files) : outcome;
      } catch (err) {
        return zohoFailure(err, input.action, ctx, account, started, () => requests.nextFree(userId, ctx.now()), requestCap);
      }
    },
  });
}

function zohoFailure(
  err: unknown,
  action: string,
  ctx: ServiceContext,
  account: ConnectedAccount,
  started: number,
  nextFree: () => number | null,
  requestCap: number,
) {
  const ms = ctx.now() - started;
  if (!(err instanceof ZohoError)) {
    ctx.log.warn("failed unexpectedly", { action, errName: err instanceof Error ? err.name : "unknown", ms });
    return fail("zoho_unavailable", "something went wrong talking to Zoho; try again");
  }
  ctx.log.info("zoho said no", { action, kind: err.kind, status: err.status, zohoCode: err.code, ms });
  const detail = err.detail ? { zoho_says: err.detail } : undefined;
  switch (err.kind) {
    case "daily_limit": {
      const free = nextFree();
      return fail("daily_limit", `agents have made ${requestCap} CRM requests for this person in the last day, the most this instance allows; stop until the next day`, {
        requests_per_day: requestCap,
        ...(free ? { next_free: new Date(free).toISOString() } : {}),
      });
    }
    case "refused":
      // The access was refused: drop it so the next request fetches a fresh
      // one (and finds out if the connection was cancelled).
      account.rejected();
      return fail("zoho_refused", "Zoho refused this person's access; try again shortly. If it keeps happening they may need to reconnect in Preferences → Services.", detail);
    case "forbidden":
      return fail("zoho_forbidden", "Zoho doesn't allow that for this account (its edition, its admin's settings, or a permission this connection doesn't carry)", detail);
    case "no_access":
      return fail("no_access", "this person can't do that in CRM (their role and profile decide), or the record is locked", detail);
    case "not_found":
      return fail("not_found", "CRM has no such module, record, list or attachment (check the names and ids)", detail);
    case "conflict":
      return fail("conflict", "CRM refused: the record changed meanwhile, already exists, or was already converted", detail);
    case "too_large":
      return fail("too_large", "that file is larger than CRM or this service takes", detail);
    case "rejected":
      return fail("zoho_rejected", "CRM didn't accept the request (see zoho_says; fields shows each field's API name and type)", detail);
    case "rate_limited":
      return fail("rate_limited", "CRM is limiting requests (too many at once, or the organisation's daily allowance is used up); wait a few minutes and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoCrmService();

export { LEVELS };
