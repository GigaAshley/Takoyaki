/**
 * zoho-mail — agents work in the person's own Zoho mailbox, as far as the
 * level an admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read           look only; reading never changes anything
 *   organize       + tidy, drafts, signature, and out-of-office to senders
 *                  inside the organisation
 *   send_inside    + send, to addresses inside the organisation only
 *   send_anywhere  + send to any address, and out-of-office to anyone
 *
 * Each level asks Zoho for what its functions need; organize already needs
 * everything sending does, so moving someone between the top three never
 * needs a new approval. Zoho's permissions also cover things this service
 * never does at any level (permanent deletion, deleting or emptying folders,
 * forwarding all mail elsewhere, changing names or addresses): those simply
 * aren't offered.
 *
 * Agent side: bin/zoho-mail and skill/SKILL.md in this folder.
 *
 * Mail may hold PHI, so nothing from a message (subjects, addresses, text,
 * file names) reaches the log or usage records: the log gets the action,
 * the outcome and timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { getPersonTimeZone } from "../../../utils/person-time-zone.js";
import { compose, SendLog } from "./compose.js";
import { ACTION_LEVEL, LEVELS, zohoMailInput, type ZohoMailInput } from "./input.js";
import {
  accountAction,
  attachmentsAction,
  foldersAction,
  labelsAction,
  listAction,
  organizeAction,
  originalAction,
  pickAccount,
  readAction,
  searchAction,
  type MailAccount,
  type MailCtx,
  type Outcome,
} from "./mailbox.js";
import { MAIL_HOSTS, ZohoError, ZohoMailApi, type MailFetch } from "./zoho-api.js";

const READ_SCOPES = ["ZohoMail.messages.READ", "ZohoMail.folders.READ", "ZohoMail.tags.READ", "ZohoMail.accounts.READ"];
const ORGANIZE_SCOPES = [
  ...READ_SCOPES,
  "ZohoMail.messages.CREATE",
  "ZohoMail.messages.UPDATE",
  "ZohoMail.messages.DELETE",
  "ZohoMail.folders.CREATE",
  "ZohoMail.folders.UPDATE",
  "ZohoMail.tags.CREATE",
  "ZohoMail.tags.UPDATE",
  "ZohoMail.tags.DELETE",
  "ZohoMail.accounts.CREATE",
  "ZohoMail.accounts.UPDATE",
  "ZohoMail.accounts.DELETE",
];

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The admin's extra inside domains: tidied to "a.org, b.com". */
export function checkInsideDomains(value: string): { ok: true; value: string } | { ok: false; error: string } {
  const parts = value
    .split(/[\s,;]+/)
    .map((p) => p.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  const bad = parts.filter((p) => !DOMAIN_RE.test(p));
  if (bad.length > 0) return { ok: false, error: `not a mail domain: ${bad.join(", ")} (give domains like example.org)` };
  return { ok: true, value: [...new Set(parts)].join(", ") };
}

const parseDomains = (v: string) => (v ? v.split(/,\s*/).filter(Boolean) : []);

export interface ZohoMailDeps {
  fetch: MailFetch;
  /** The person's time zone in Takoyaki. */
  personTimeZone(userId: string): Promise<string | null>;
}

const ACCOUNT_TTL_MS = 5 * 60 * 1000;
/**
 * Actions that read the account's addresses or out-of-office state to act
 * on them: always asked of Zoho, never from the five-minute cache.
 */
const FRESH_ACCOUNT = new Set(["account", "out_of_office", "clear_out_of_office", "draft", "send"]);

export function createZohoMailService(
  deps: ZohoMailDeps = {
    fetch: (url, init) => fetch(url, init as RequestInit),
    personTimeZone: async (userId) => {
      const tz = await getPersonTimeZone(userId);
      return tz.status === "set" ? tz.timeZone : null;
    },
  },
) {
  const sends = new SendLog();
  const accounts = new Map<string, { at: number; token: string; acct: MailAccount }>();

  async function mailAccount(
    api: ZohoMailApi,
    userId: string,
    account: ConnectedAccount,
    now: number,
    fresh: boolean,
  ): Promise<MailAccount | null> {
    const hit = accounts.get(userId);
    if (!fresh && hit && hit.token === account.accessToken && now - hit.at < ACCOUNT_TTL_MS) return hit.acct;
    const acct = pickAccount(await api.call({ method: "GET", path: "/accounts" }), account.address);
    if (acct) accounts.set(userId, { at: now, token: account.accessToken, acct });
    return acct;
  }

  return defineService({
    name: "zoho-mail",
    title: "Zoho Mail",
    description:
      "Agents work in the person's own Zoho mailbox, as far as their level allows. Every level reaches their mail, which may hold PHI.",
    input: zohoMailInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description: "Look only: folders, lists, search, messages and attachments. Mail may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "organize",
          label: "Organize",
          description: "Read, plus tidy (mark, flag, move, label, archive, Trash), write drafts, set the signature, and set an out-of-office reply for senders inside the organisation.",
          scopes: ORGANIZE_SCOPES,
        },
        {
          value: "send_inside",
          label: "Send inside",
          description: "Organize, plus send, reply and forward to addresses inside the organisation.",
          scopes: ORGANIZE_SCOPES,
        },
        {
          value: "send_anywhere",
          label: "Send anywhere",
          description: "Organize, plus send, reply and forward to any address, and an out-of-office reply for any sender.",
          scopes: ORGANIZE_SCOPES,
        },
      ],
    },
    attachments: Object.fromEntries(
      [1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`file${i}`, { extensions: ["*"], maxBytes: 40 * 1024 * 1024 }]),
    ),
    settings: {
      send_cap: {
        label: "Sends per person per hour",
        description: "An agent can't send more than this for one person in an hour. Drafts don't count.",
        options: [
          { value: "5", label: "5" },
          { value: "20", label: "20" },
          { value: "50", label: "50" },
          { value: "100", label: "100" },
        ],
        default: "20",
      },
      inside_domains: {
        label: "Also inside the organisation",
        description:
          "For people at Send inside: mail may go to their own domain and to these. Separate domains with commas.",
        options: [],
        text: { placeholder: "example.org, partner.com", check: checkInsideDomains },
      },
    },
    faultCodes: ["zoho_unavailable", "zoho_refused", "zoho_forbidden"],
    ttlMs: 5 * 60 * 1000,
    concurrency: 4,

    async handle(input, ctx) {
      const started = ctx.now();
      const account = ctx.account!;
      const refused = account.require(ACTION_LEVEL[input.action]);
      if (refused) return refused;
      if (input.action === "out_of_office") {
        // An out-of-office reply sends agent-written text to whoever writes
        // in, so one that reaches outside senders needs Send anywhere. Below
        // that it goes to senders inside the organisation only.
        if (input.audience === undefined) input.audience = account.require("send_anywhere") === null ? "everyone" : "inside";
        if (input.audience !== "inside") {
          const outside = account.require("send_anywhere");
          if (outside) return outside.ok === false && outside.code === "not_allowed" ? fail("not_allowed", "an out-of-office reply to senders outside the organisation needs Send anywhere; at this level the audience can only be inside") : outside;
        }
      }
      const host = MAIL_HOSTS[account.region];
      if (!host) {
        ctx.log.warn("unknown region", { action: input.action });
        return fail("zoho_unavailable", "this account is in a Zoho region this service doesn't know");
      }
      const api = new ZohoMailApi(deps.fetch, host, account.accessToken);
      const files: ServiceOutputFile[] = [];
      try {
        const acct = await mailAccount(api, ctx.user!.id, account, started, FRESH_ACCOUNT.has(input.action));
        if (!acct) return fail("no_mailbox", "this person's Zoho account has no Zoho Mail mailbox");
        let own: string | null = null;
        let zoneUnread = false;
        try {
          own = await deps.personTimeZone(ctx.user!.id);
        } catch {
          zoneUnread = true;
        }
        const m: MailCtx = {
          api,
          acct,
          zone: own ?? "UTC",
          zoneNote: own
            ? null
            : zoneUnread
              ? "Their time zone couldn't be read just now, so times are in UTC."
              : "This person hasn't set a time zone yet, so times are in UTC. They can set one in Preferences → Account → Time zone.",
          now: () => ctx.now(),
          addFile: (ext, bytes) => files.push({ ext, bytes }) - 1,
        };
        const outcome = await run(m, input, ctx, account.level);
        ctx.log.info(outcome.ok ? "done" : "refused", {
          action: input.action,
          ...(outcome.ok === false ? { code: outcome.code } : {}),
          files: files.length,
          ms: ctx.now() - started,
        });
        return outcome.ok === true ? ok(outcome.result, files) : outcome;
      } catch (err) {
        return zohoFailure(err, input.action, ctx, account, started);
      }
    },
  });

  async function run(m: MailCtx, input: ZohoMailInput, ctx: ServiceContext, level: string): Promise<Outcome> {
    switch (input.action) {
      case "account":
        return accountAction(m, level);
      case "folders":
        return foldersAction(m);
      case "labels":
        return labelsAction(m);
      case "list":
        return listAction(m, input);
      case "search":
        return searchAction(m, input);
      case "read":
        return readAction(m, input);
      case "attachments":
        return attachmentsAction(m, input);
      case "original":
        return originalAction(m, input);
      case "draft":
      case "send":
        return compose(m, input, {
          level,
          insideDomains: parseDomains(ctx.settings.inside_domains ?? ""),
          sendCap: Number(ctx.settings.send_cap) || 20,
          sends,
          attachments: ctx.attachments,
        }, ctx.user!.id);
      default:
        return organizeAction(m, input);
    }
  }
}

function zohoFailure(err: unknown, action: string, ctx: ServiceContext, account: ConnectedAccount, started: number) {
  const ms = ctx.now() - started;
  if (!(err instanceof ZohoError)) {
    ctx.log.warn("failed unexpectedly", { action, errName: err instanceof Error ? err.name : "unknown", ms });
    return fail("zoho_unavailable", "something went wrong talking to Zoho; try again");
  }
  ctx.log.info("zoho said no", { action, kind: err.kind, status: err.status, ms });
  const detail = err.detail ? { zoho_says: err.detail } : undefined;
  switch (err.kind) {
    case "refused":
      // The access was refused: drop it so the next request fetches a fresh
      // one (and finds out if the connection was cancelled).
      account.rejected();
      return fail("zoho_refused", "Zoho refused this person's access; try again shortly. If it keeps happening they may need to reconnect in Preferences → Services.", detail);
    case "forbidden":
      return fail("zoho_forbidden", "Zoho doesn't allow that for this account (its plan, or its admin's policies)", detail);
    case "not_found":
      return fail("not_found", "Zoho has no such message, folder, label or attachment (check the ids; a message's folder may have changed)", detail);
    case "rejected":
      return fail("zoho_rejected", "Zoho didn't accept the request", detail);
    case "rate_limited":
      return fail("rate_limited", "Zoho is limiting requests for this account; wait a minute and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoMailService();

export { LEVELS };
