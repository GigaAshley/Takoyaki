/**
 * gmail — agents work in the person's own Gmail (a personal account or a
 * Google Workspace one), as far as the level an admin set for them allows
 * (connected accounts, ../../accounts/, with Google as the provider).
 *
 *   read           look only; reading never marks anything read
 *   organize       + tidy, labels, rules that never forward, drafts, the
 *                  signature, and an out-of-office reply for senders inside
 *                  the organisation (Workspace accounts only)
 *   send_inside    + send, reply and forward, and send drafts, to addresses
 *                  inside the organisation only
 *   send_anywhere  + send to any address, and out-of-office to anyone
 *
 * Google's permission that allows drafts also allows sending, so the top
 * three levels ask for the same permissions and each action checks the
 * level itself; moving someone between them never needs a reconnect.
 * Never offered at any level: deleting mail for good (Trash only, which
 * Gmail empties itself after 30 days), forwarding all mail elsewhere,
 * forwarding rules, and delegating the mailbox. Gmail offers apps no
 * scheduled send or snooze.
 *
 * Agent side: bin/gmail and skill/SKILL.md in this folder.
 *
 * Mail may hold PHI, so nothing from a message (subjects, addresses, text,
 * file names) reaches the log or usage records: the log gets the action,
 * the outcome and timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { getPersonTimeZone } from "../../../utils/person-time-zone.js";
import { checkInsideDomains, insideDomains, parseDomains } from "../../zoho/domains.js";
import { SendLog } from "../../zoho/send-log.js";
import { compose, MAX_ATTACHMENT_BYTES, sendDraft } from "./compose.js";
import { ACTION_LEVEL, LEVELS, gmailInput, type GmailInput } from "./input.js";
import {
  accountAction,
  attachmentsAction,
  draftsAction,
  filtersAction,
  labelBook,
  labelsAction,
  listAction,
  loadAccount,
  organizeAction,
  originalAction,
  readAction,
  threadAction,
  type MailAccount,
  type MailCtx,
  type Outcome,
} from "./mailbox.js";
import { GmailApi, GmailError, type GmailFetch } from "./gmail-api.js";

const G = "https://www.googleapis.com/auth/";
/** Looking only. */
const READ_SCOPES = [`${G}gmail.readonly`];
/**
 * Everything above Read: reading and changing mail, drafts and sending
 * (modify), and the signature, out-of-office and rules (settings.basic).
 * Never the full-mailbox permission (it alone allows deleting for good),
 * nor settings.sharing (forwarding and delegation).
 */
const ORGANIZE_SCOPES = [...READ_SCOPES, `${G}gmail.modify`, `${G}gmail.settings.basic`];

export interface GmailDeps {
  fetch: GmailFetch;
  /** The person's time zone in Takoyaki. */
  personTimeZone(userId: string): Promise<string | null>;
}

const ACCOUNT_TTL_MS = 5 * 60 * 1000;
/** Actions that act on the person's addresses: always asked of Gmail, never from the five-minute cache. */
const FRESH_ACCOUNT = new Set(["account", "draft", "send", "send_draft", "set_signature"]);

export function createGmailService(
  deps: GmailDeps = {
    fetch: (url, init) => fetch(url, init as RequestInit),
    personTimeZone: async (userId) => {
      const tz = await getPersonTimeZone(userId);
      return tz.status === "set" ? tz.timeZone : null;
    },
  },
) {
  const sends = new SendLog();
  const accounts = new Map<string, { at: number; token: string; acct: MailAccount }>();

  async function mailAccount(api: GmailApi, userId: string, account: ConnectedAccount, now: number, fresh: boolean): Promise<MailAccount> {
    const hit = accounts.get(userId);
    if (!fresh && hit && hit.token === account.accessToken && now - hit.at < ACCOUNT_TTL_MS) return hit.acct;
    const acct = await loadAccount(api, account.address);
    accounts.set(userId, { at: now, token: account.accessToken, acct });
    return acct;
  }

  return defineService({
    name: "gmail",
    title: "Gmail",
    description: "Agents work in the person's own Gmail, as far as their level allows. Every level reaches their mail, which may hold PHI.",
    input: gmailInput,
    account: {
      provider: "google",
      levels: [
        {
          value: "read",
          label: "Read",
          description: "Look only: lists, search, messages, conversations, attachments, labels, rules and settings. Reading never marks anything read. Mail may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "organize",
          label: "Organize",
          description:
            "Read, plus tidy (mark, star, label, archive, spam, Trash and back), labels, rules that never forward, drafts, the signature, and an out-of-office reply for senders inside the organisation (Google Workspace accounts only).",
          scopes: ORGANIZE_SCOPES,
        },
        {
          value: "send_inside",
          label: "Send inside",
          description: "Organize, plus send, reply and forward (and send drafts) to addresses inside the organisation.",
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
    attachments: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`file${i}`, { extensions: ["*"], maxBytes: MAX_ATTACHMENT_BYTES }])),
    settings: {
      send_cap: {
        label: "Sends per person per hour",
        description: "An agent can't send more than this for one person in an hour. Drafts don't count. Gmail's own daily limits apply as well.",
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
          "For people at Send inside: mail may go to their own domain and to these. A domain anyone can sign up at (like gmail.com) never counts as inside unless listed here. Separate domains with commas.",
        options: [],
        text: { placeholder: "example.org, partner.com", check: checkInsideDomains },
      },
    },
    faultCodes: ["gmail_unavailable", "gmail_refused", "gmail_forbidden"],
    ttlMs: 9 * 60 * 1000,
    concurrency: 4,

    async handle(input, ctx) {
      const started = ctx.now();
      const account = ctx.account!;
      const refused = account.require(ACTION_LEVEL[input.action]);
      if (refused) return refused;
      const api = new GmailApi(deps.fetch, account.accessToken);
      const files: ServiceOutputFile[] = [];
      try {
        const acct = await mailAccount(api, ctx.user!.id, account, started, FRESH_ACCOUNT.has(input.action));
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
          level: account.level,
          inside: new Set(insideDomains(acct.main, parseDomains(ctx.settings.inside_domains ?? ""))),
          zone: own ?? "UTC",
          zoneNote: own
            ? null
            : zoneUnread
              ? "Their time zone couldn't be read just now, so times are in UTC."
              : "This person hasn't set a time zone yet, so times are in UTC. They can set one in Preferences → Account → Time zone.",
          now: () => ctx.now(),
          addFile: (ext, bytes) => files.push({ ext, bytes }) - 1,
          outside: ctx.outside,
        };
        const outcome = await run(m, input, ctx);
        ctx.log.info(outcome.ok ? "done" : "refused", {
          action: input.action,
          ...(outcome.ok === false ? { code: outcome.code } : {}),
          files: files.length,
          ms: ctx.now() - started,
        });
        return outcome.ok === true ? ok(outcome.result, files) : outcome;
      } catch (err) {
        return gmailFailure(err, input.action, ctx, account, started);
      }
    },
  });

  async function run(m: MailCtx, input: GmailInput, ctx: ServiceContext): Promise<Outcome> {
    const book = labelBook(m);
    const env = { sendCap: Number(ctx.settings.send_cap) || 20, sends, attachments: ctx.attachments, log: ctx.log };
    if (input.action !== "draft" && input.action !== "send" && input.action !== "send_draft" && Object.keys(ctx.attachments).length > 0) {
      return fail("invalid_request", `${input.action} takes no files`);
    }
    switch (input.action) {
      case "account":
        return accountAction(m);
      case "labels":
        return labelsAction(m);
      case "list":
        return listAction(m, book, input);
      case "thread":
        return threadAction(m, book, input);
      case "read":
        return readAction(m, book, input);
      case "attachments":
        return attachmentsAction(m, input);
      case "original":
        return originalAction(m, input);
      case "drafts":
        return draftsAction(m, book, input);
      case "filters":
        return filtersAction(m, book);
      case "draft":
      case "send":
        return compose(m, input, env, ctx.user!.id);
      case "send_draft":
        return sendDraft(m, input, env, ctx.user!.id);
      default:
        return organizeAction(m, book, input);
    }
  }
}

function gmailFailure(err: unknown, action: string, ctx: ServiceContext, account: ConnectedAccount, started: number) {
  const ms = ctx.now() - started;
  if (!(err instanceof GmailError)) {
    ctx.log.warn("failed unexpectedly", { action, errName: err instanceof Error ? err.name : "unknown", ms });
    return fail("gmail_unavailable", "something went wrong talking to Gmail; try again");
  }
  ctx.log.info("gmail said no", { action, kind: err.kind, status: err.status, reason: err.reason, ms });
  const detail = err.detail ? { gmail_says: err.detail } : undefined;
  switch (err.kind) {
    case "refused":
      // The access was refused: drop it so the next request fetches a fresh
      // one (and finds out if the connection was cancelled).
      account.rejected();
      return fail("gmail_refused", "Google refused this person's access; try again shortly. If it keeps happening they may need to reconnect in Preferences → Services.", detail);
    case "forbidden":
      return fail("gmail_forbidden", "Gmail doesn't allow that for this account (a permission the person didn't grant, or their Google Workspace admin's policies)", detail);
    case "not_found":
      return fail("not_found", "Gmail has no such message, conversation, draft, label or rule (check the ids)", detail);
    case "rejected":
      return fail("gmail_rejected", "Gmail didn't accept the request", detail);
    case "rate_limited":
      return fail("rate_limited", "Gmail is limiting requests for this account; wait a minute and retry", detail);
    case "sending_limit":
      return fail("sending_limit_reached", "Gmail's own daily sending limit for this account is reached; it lifts on its own within a day", detail);
    default:
      return fail("gmail_unavailable", "Gmail didn't answer properly; try again shortly", detail);
  }
}

export default createGmailService();

export { LEVELS, checkInsideDomains };
