/**
 * zoho-cliq — agents take part in the person's own Zoho Cliq, as far as the
 * level an admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read   look only: chats, channels, history, search, files; reading
 *            never marks anything read
 *   work   + post, reply, forward, send files, edit the person's own
 *            messages, react, star, pin, mark read, status, reminders,
 *            channels and group chats and their members
 *
 * Everything stays inside the organisation (cliq.ts checks every chat's
 * members before anything is put in front of them), nothing is deleted for
 * good, and each person has an hourly posting limit. A connection never
 * carries more than the level needs, so changing someone's level means they
 * reconnect once.
 *
 * Agent side: bin/zoho-cliq and skill/SKILL.md in this folder.
 *
 * Chats may hold PHI, so nothing from them (words, names, who's in them)
 * reaches the log or usage records: the log gets the action, the outcome and
 * timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { getPersonTimeZone } from "../../../utils/person-time-zone.js";
import { checkInsideDomains, insideDomains, parseDomains } from "../../zoho/domains.js";
import { SendLog } from "../../zoho/send-log.js";
import { readAction, workAction, MAX_FILE_BYTES, type CliqCtx } from "./cliq.js";
import { actionLevel, LEVELS, zohoCliqInput } from "./input.js";
import { CLIQ_HOSTS, CliqApi, ZohoError, type CliqFetch } from "./cliq-api.js";

const READ_SCOPES = [
  "ZohoCliq.Chats.READ",
  "ZohoCliq.Messages.READ",
  "ZohoCliq.Channels.READ",
  "ZohoCliq.Attachments.READ",
  "ZohoCliq.Users.READ",
  "ZohoCliq.Profile.READ",
  "ZohoCliq.Reminders.READ",
];
/**
 * Work. Never: Messages.DELETE (deleting messages), Channels.DELETE,
 * Attachments.UPDATE, Reminders.DELETE, Teams.*, Organisation.*, the
 * organisation-wide export permissions. Zoho's permissions are coarse
 * (Channels.UPDATE also archives and removes; Chats.UPDATE also switches
 * history off): the service never sends those requests.
 */
const WORK_SCOPES = [
  ...READ_SCOPES,
  "ZohoCliq.Webhooks.CREATE",
  "ZohoCliq.Messages.CREATE",
  "ZohoCliq.Messages.UPDATE",
  "ZohoCliq.messageactions.CREATE",
  "ZohoCliq.messageactions.DELETE",
  "ZohoCliq.Chats.CREATE",
  "ZohoCliq.Chats.UPDATE",
  "ZohoCliq.Chats.DELETE",
  "ZohoCliq.Channels.CREATE",
  "ZohoCliq.Channels.UPDATE",
  "ZohoCliq.Profile.UPDATE",
  "ZohoCliq.Reminders.CREATE",
  "ZohoCliq.Reminders.UPDATE",
];

export interface ZohoCliqDeps {
  fetch: CliqFetch;
  /** The person's time zone in Takoyaki. */
  personTimeZone(userId: string): Promise<string | null>;
}

export function createZohoCliqService(
  deps: ZohoCliqDeps = {
    fetch: (url, init) => fetch(url, init as RequestInit),
    personTimeZone: async (userId) => {
      const tz = await getPersonTimeZone(userId);
      return tz.status === "set" ? tz.timeZone : null;
    },
  },
) {
  const posts = new SendLog();

  return defineService({
    name: "zoho-cliq",
    title: "Zoho Cliq",
    description: "Agents take part in the person's own Zoho Cliq, inside the organisation, as far as their level allows. Chats may hold PHI.",
    input: zohoCliqInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description: "Look only: chats, channels, history, search and files. Nothing changes, not even read marks. Chats may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "work",
          label: "Work",
          description:
            "Read, plus taking part as the person inside the organisation: post, reply, send files, edit their own messages, react, star, pin, mark read, status, reminders, channels and group chats. Nothing is deleted or reaches outside.",
          scopes: WORK_SCOPES,
        },
      ],
    },
    attachments: { file: { extensions: ["*"], maxBytes: MAX_FILE_BYTES } },
    settings: {
      post_cap: {
        label: "Posts per person per hour",
        description: "An agent can't post more than this for one person in an hour.",
        options: [
          { value: "20", label: "20" },
          { value: "50", label: "50" },
          { value: "100", label: "100" },
          { value: "200", label: "200" },
        ],
        default: "50",
      },
      inside_domains: {
        label: "Also inside the organisation",
        description: "Agents may post only where everyone is at the person's own domain or one of these. Separate domains with commas.",
        options: [],
        text: { placeholder: "example.org, partner.com", check: checkInsideDomains },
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
      const host = CLIQ_HOSTS[account.region];
      if (!host) {
        ctx.log.warn("unknown region", { action: input.action });
        return fail("zoho_unavailable", "this account is in a Zoho region this service doesn't know");
      }
      const files: ServiceOutputFile[] = [];
      let own: string | null = null;
      let zoneUnread = false;
      try {
        own = await deps.personTimeZone(ctx.user!.id);
      } catch {
        zoneUnread = true;
      }
      const m: CliqCtx = {
        api: new CliqApi(deps.fetch, host, account.accessToken),
        userId: ctx.user!.id,
        address: account.address,
        zone: own ?? "UTC",
        zoneNote: own
          ? null
          : zoneUnread
            ? "Their time zone couldn't be read just now, so times are in UTC."
            : "This person hasn't set a time zone yet, so times are in UTC. They can set one in Preferences → Account → Time zone.",
        insideDomains: insideDomains(account.address, parseDomains(ctx.settings.inside_domains ?? "")),
        posts,
        postCap: Number(ctx.settings.post_cap) || 50,
        sentFile: ctx.attachments.file ? { bytes: ctx.attachments.file.bytes } : null,
        checked: new Map(),
        now: () => ctx.now(),
        addFile: (ext, bytes) => files.push({ ext, bytes }) - 1,
      };
      try {
        const outcome =
          actionLevel(input.action) === "read"
            ? await readAction(m, input, account.level)
            : await workAction(m, input, input.action === "send_file" ? input.file.name : null);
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
      account.rejected();
      return fail("zoho_refused", "Zoho refused this person's access; try again shortly. If it keeps happening they may need to reconnect in Preferences → Services.", detail);
    case "forbidden":
      return fail("zoho_forbidden", "Zoho doesn't allow that for this account (its plan, or its admin's policies)", detail);
    case "no_access":
      return fail("no_access", "this person can't do that in Cliq, or it isn't there (check the ids)", detail);
    case "not_found":
      return fail("not_found", "Cliq has no such chat, channel, message, file, person or reminder (check the ids)", detail);
    case "too_large":
      return fail("too_large", "the most that can be moved is 250 MB", detail);
    case "rejected":
      return fail("zoho_rejected", "Zoho didn't accept the request", detail);
    case "rate_limited":
      return fail("rate_limited", "Cliq is limiting requests for this person; wait a few minutes and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoCliqService();

export { LEVELS };
