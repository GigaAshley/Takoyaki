/**
 * zoho-desk — agents work in the person's own Zoho Desk, as far as the level
 * an admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read        look only: tickets with their emails, comments, attachments,
 *                 history, time and approvals; contacts, accounts, products,
 *                 tasks, calls and events; knowledge base articles; chats;
 *                 departments, agents and teams; searches
 *   work        + changes that stay inside Desk: creating and updating
 *                 records one at a time, private comments, attachments,
 *                 tags, time entries and timers, resolution notes,
 *                 following, moving and approving, the organisation's
 *                 process steps, reply drafts, article drafts, deleting into
 *                 the Recycle Bin and restoring from it
 *   work_reply  + anything a customer sees: email replies, public comments
 *                 and attachments, chat messages, Desk's closure and
 *                 resolution emails, published articles
 *
 * Agents reach exactly what the person can reach in Desk: Desk and the
 * organisation's Desk admin decide that. A connection never carries more than
 * the level needs, so changing someone's level means they reconnect once.
 * Desk's ticket-change permission covers private notes and customer replies
 * alike, so the levels are kept apart here, action by action. Never offered at
 * any level: emptying the Recycle Bin or deleting for good, merging, marking
 * spam, splitting, bulk changes, the community forum, and changing how Desk
 * is set up.
 *
 * The organisation's own Desk rules still run on what agents do, as on what
 * the person does by hand (a new ticket may be acknowledged to its contact).
 *
 * Each person has a daily cap on Desk requests (the organisation's daily
 * credits are shared by everything connected to it) and an hourly cap on
 * what reaches customers. Both are kept in memory.
 *
 * Agent side: bin/zoho-desk and skill/SKILL.md in this folder.
 *
 * Tickets may hold PHI, so nothing from them (names, contents, addresses)
 * reaches the log or usage records: the log gets the action, the outcome and
 * timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { DAY_MS, SendLog } from "../../zoho/send-log.js";
import { checkInsideDomains, insideDomains, parseDomains } from "../../zoho/domains.js";
import { runAction, MAX_FILE_BYTES, type DeskCtx } from "./desk.js";
import { actionLevel, LEVELS, zohoDeskInput } from "./input.js";
import { DESK_HOSTS, DeskApi, ZohoError, type DeskFetch } from "./desk-api.js";

/** Looking only. */
const READ_SCOPES = [
  "Desk.basic.READ",
  "Desk.tickets.READ",
  "Desk.contacts.READ",
  "Desk.accounts.READ",
  "Desk.products.READ",
  "Desk.contracts.READ",
  "Desk.activities.READ",
  "Desk.articles.READ",
  "Desk.search.READ",
  "Desk.agents.READ",
  "Desk.departments.READ",
  "Desk.teams.READ",
  "Desk.InstantMessages.READ",
  "Desk.fields.READ",
  "Desk.templates.READ",
  "Desk.recyclebin.READ",
];
/**
 * Work. Never: any .ALL or .WRITE, Desk.recyclebin.DELETE (emptying it), any
 * settings, layouts, automations, channels or community scope. The DELETE
 * scopes here also allow emptying spam, and recyclebin.UPDATE also allows
 * deleting one item for good: this service never sends either, only moving
 * one record to the Recycle Bin and restoring it.
 * Desk.tickets.UPDATE also allows replies; replies are refused below
 * Work and reply action by action.
 */
const WORK_SCOPES = [
  ...READ_SCOPES,
  "Desk.basic.CREATE",
  "Desk.tickets.CREATE",
  "Desk.tickets.UPDATE",
  "Desk.tickets.DELETE",
  "Desk.contacts.CREATE",
  "Desk.contacts.UPDATE",
  "Desk.contacts.DELETE",
  "Desk.accounts.CREATE",
  "Desk.accounts.UPDATE",
  "Desk.accounts.DELETE",
  "Desk.products.CREATE",
  "Desk.products.UPDATE",
  "Desk.products.DELETE",
  "Desk.activities.CREATE",
  "Desk.activities.UPDATE",
  "Desk.activities.DELETE",
  "Desk.articles.CREATE",
  "Desk.articles.UPDATE",
  "Desk.articles.DELETE",
  "Desk.InstantMessages.UPDATE",
  "Desk.recyclebin.UPDATE",
];
/** Work, plus chat messages and the departments' reply addresses. */
const REPLY_SCOPES = [...WORK_SCOPES, "Desk.InstantMessages.CREATE", "Desk.channels.email.READ"];

export interface ZohoDeskDeps {
  fetch: DeskFetch;
}

export function createZohoDeskService(deps: ZohoDeskDeps = { fetch: (url, init) => fetch(url, init as RequestInit) }) {
  const requests = new SendLog(DAY_MS);
  const replies = new SendLog();

  return defineService({
    name: "zoho-desk",
    title: "Zoho Desk",
    description: "Agents work in the person's own Zoho Desk, reaching what the person can reach, as far as their level allows. Tickets may hold PHI.",
    input: zohoDeskInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description:
            "Look only: tickets with their emails, comments and attachments, contacts, accounts, products, activities, articles and chats, in every department the person can see. Nothing changes. Tickets may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "work",
          label: "Work",
          description:
            "Read, plus changes that stay inside Desk: creating and updating tickets and other records one at a time, private comments, attachments, tags, time, resolution notes, process steps, approvals, reply drafts, article drafts, and deleting into the Recycle Bin and restoring. Nothing an agent sends reaches customers, but the organisation's own Desk rules may still email them by themselves (for example acknowledging a new ticket), as when the person acts by hand.",
          scopes: WORK_SCOPES,
        },
        {
          value: "work_reply",
          label: "Work and reply",
          description:
            "Work, plus everything customers see: email replies, public comments and attachments, chat messages, Desk's closure and resolution emails, and publishing help centre articles.",
          scopes: REPLY_SCOPES,
        },
      ],
    },
    attachments: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`file${i}`, { extensions: ["*"], maxBytes: MAX_FILE_BYTES }])),
    settings: {
      request_cap: {
        label: "Desk requests per person per day",
        description:
          "The organisation's daily Desk credits are shared by everything connected to it. Agents stop for a person once they've made this many requests for them in a day.",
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
          "Replies, public comments and chat messages to anyone else count as outside the organisation, and wait for the person's approval while the instance requires it. The person's own domain is always inside. Separate domains with commas.",
        options: [],
        text: { placeholder: "example.org, partner.com", check: checkInsideDomains },
      },
      reply_cap: {
        label: "Customer sends per person per hour",
        description:
          "For people at Work and reply: agents can't reach customers (replies, public comments and attachments, chat messages, Desk's own emails they allow, published articles) more than this many times for one person in an hour.",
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
      const host = DESK_HOSTS[account.region];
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
      const m: DeskCtx = {
        api: new DeskApi(deps.fetch, host, account.accessToken, () => requests.reserve(userId, requestCap, ctx.now())),
        userId,
        level: account.level,
        requestCap,
        requestsUsed: () => requests.used(userId, ctx.now()),
        replyCap: Number(ctx.settings.reply_cap) || 20,
        replies,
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
          ...("kind" in input ? { kind: input.kind } : {}),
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
      return fail("daily_limit", `agents have made ${requestCap} Desk requests for this person in the last day, the most this instance allows; stop until the next day`, {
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
      return fail("zoho_forbidden", "Desk doesn't allow that for this account (its edition, its admin's settings, the organisation it was connected to, or a permission this connection doesn't carry)", detail);
    case "no_access":
      return fail("no_access", "this person can't do that in Desk (their profile, role and departments decide)", detail);
    case "not_found":
      return fail("not_found", "Desk has no such record, list or file (check the kind and ids)", detail);
    case "conflict":
      return fail("conflict", "Desk refused: it already exists, or changed meanwhile", detail);
    case "too_large":
      return fail("too_large", "that is larger than Desk or this service takes", detail);
    case "rejected":
      return fail("zoho_rejected", "Desk didn't accept the request (see zoho_says, which names the fields; list fields gives each field's API name)", detail);
    case "rate_limited":
      return fail("rate_limited", "Desk is limiting requests (too many at once, or the organisation's daily credits are used up); wait a few minutes and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoDeskService();

export { LEVELS };
