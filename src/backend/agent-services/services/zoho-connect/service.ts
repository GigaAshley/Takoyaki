/**
 * zoho-connect — agents take part in the person's own Zoho Connect, as far as
 * the level an admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read           look only: the feed, posts and comments, groups, boards
 *                    and tasks, events, forums, ideas, town halls, surveys,
 *                    Manuals and their articles, people, notifications;
 *                    search and downloads. Nothing changes, not even read
 *                    marks (opening a post or article may count as a view)
 *   work           + taking part in the organisation's own network: posts,
 *                    questions, ideas, comments, boards and tasks, events,
 *                    forum posts, Manuals (a new manual; publishing, tagging
 *                    and following articles), groups, notifications read
 *   work_announce  + announcements, must-reads, read reminders, town halls
 *
 * Nothing is deleted (Connect has no bin), agents change only the person's
 * own words (tasks excepted), every network but the organisation's own is
 * read-only, and outsiders are never named and their groups left alone
 * (connect.ts). Zoho's article editor has no API: agents can't write an
 * article's text. Never offered at any level: network and user
 * administration, audiences, moderation, locking or moving posts, group and
 * network settings, removing people or changing their roles, the person's
 * profile, video calls.
 *
 * Zoho's Connect permissions are coarse (the one that lets agents write in
 * Manuals also lets them delete articles), so the never list is held here:
 * no action sends a deletion. A connection never carries more than the level
 * needs, so changing someone's level means they reconnect once.
 *
 * Each person has an hourly cap on posts and new items and a daily cap on
 * announcements. Both are kept in memory.
 *
 * Agent side: bin/zoho-connect and skill/SKILL.md in this folder.
 *
 * Posts may hold PHI, so nothing from them (words, names, files) reaches the
 * log or usage records: the log gets the action, the outcome and timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { DAY_MS, SendLog } from "../../zoho/send-log.js";
import { runAction, stillKnown, MAX_TASK_FILE_BYTES, type ConnectCtx, type Known } from "./connect.js";
import { actionLevel, LEVELS, zohoConnectInput } from "./input.js";
import { CONNECT_HOSTS, ConnectApi, ZohoError, type ConnectFetch } from "./connect-api.js";

/** Looking only. */
const READ_SCOPES = [
  "ZohoPulse.networklist.READ",
  "ZohoPulse.userDetail.READ",
  "ZohoPulse.feedList.READ",
  "ZohoPulse.tasks.READ",
  "ZohoPulse.events.READ",
  "ZohoPulse.blogs.READ",
  "ZohoPulse.grouplist.READ",
  "ZohoPulse.pagelist.READ",
  "ZohoPulse.survey.READ",
  "ZohoPulse.connectNotifications.READ",
  "ZohoPulse.attachments.READ",
];
/**
 * Taking part. The DELETE ones are only for taking back the person's own
 * marks (a like, a follow, a bookmark, a pin, a tag) and leaving a group;
 * Zoho lets them delete too, which no action here ever sends. Never:
 * networkAdmin, audience, chatrooms, userDetail changes (the profile),
 * survey changes, attachments.DELETE, tasks.DELETE, events.DELETE.
 */
const WORK_SCOPES = [
  ...READ_SCOPES,
  "ZohoPulse.feedList.CREATE",
  "ZohoPulse.feedList.UPDATE",
  "ZohoPulse.feedList.DELETE",
  "ZohoPulse.attachments.CREATE",
  "ZohoPulse.tasks.CREATE",
  "ZohoPulse.tasks.UPDATE",
  "ZohoPulse.events.CREATE",
  "ZohoPulse.events.UPDATE",
  "ZohoPulse.blogs.CREATE",
  "ZohoPulse.blogs.UPDATE",
  "ZohoPulse.pagelist.CREATE",
  "ZohoPulse.pagelist.DELETE",
  "ZohoPulse.grouplist.CREATE",
  "ZohoPulse.grouplist.DELETE",
  "ZohoPulse.connectNotifications.UPDATE",
];
/** Announcing needs no permission Work lacks (Zoho files it under posting): the level is held here. */
const ANNOUNCE_SCOPES = WORK_SCOPES;

export interface ZohoConnectDeps {
  fetch: ConnectFetch;
}

export function createZohoConnectService(deps: ZohoConnectDeps = { fetch: (url, init) => fetch(url, init as RequestInit) }) {
  const posts = new SendLog();
  const announces = new SendLog(DAY_MS);
  const known = new Map<string, Known>();

  return defineService({
    name: "zoho-connect",
    title: "Zoho Connect",
    description: "Agents take part in the person's own Zoho Connect, seeing what the person can see, as far as their level allows. Posts may hold PHI.",
    input: zohoConnectInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description:
            "Look only: the feed, posts and comments, groups, boards and tasks, events, forums, ideas, town halls, surveys, Manuals and their articles, people and notifications; search and downloads. Nothing changes, though opening a post or article may count as a view in Zoho. Posts may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "work",
          label: "Work",
          description:
            "Read, plus taking part in the organisation's own network: posts, questions, ideas and comments, boards and tasks, events, forum posts, Manuals (new manuals; publishing, tagging and following articles) and groups. Agents edit only what the person wrote (tasks excepted) and delete nothing. Partner and client networks stay read-only, and agents never name outsiders or act in groups that have outsiders in them.",
          scopes: WORK_SCOPES,
        },
        {
          value: "work_announce",
          label: "Work and announce",
          description: "Work, plus things that reach everyone at once: announcements, must-read posts and reminders to read them, and town halls.",
          scopes: ANNOUNCE_SCOPES,
        },
      ],
    },
    attachments: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`file${i}`, { extensions: ["*"], maxBytes: MAX_TASK_FILE_BYTES }])),
    settings: {
      post_cap: {
        label: "Posts per person per hour",
        description: "Each post, comment and new item (a task, an event, a board, a group…) counts. An agent can't make more than this for one person in an hour.",
        options: [
          { value: "20", label: "20" },
          { value: "50", label: "50" },
          { value: "100", label: "100" },
          { value: "200", label: "200" },
        ],
        default: "50",
      },
      announce_cap: {
        label: "Announcements per person per day",
        description: "For people at Work and announce: announcements, must-read marks, read reminders and new town halls each count. An agent can't send more than this for one person in a day.",
        options: [
          { value: "1", label: "1" },
          { value: "3", label: "3" },
          { value: "5", label: "5" },
          { value: "10", label: "10" },
        ],
        default: "3",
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
      const host = CONNECT_HOSTS[account.region];
      if (!host) {
        ctx.log.warn("unknown region", { action: input.action });
        return fail("zoho_unavailable", "this account is in a Zoho region this service doesn't know");
      }
      const userId = ctx.user!.id;
      const named = "files" in input && input.files ? input.files : [];
      const missing = named.filter((f) => !ctx.attachments[f.slot]);
      if (missing.length > 0) return fail("invalid_request", `no file came with ${missing.map((f) => f.name).join(", ")}; send each with --file`);
      // Kept per Zoho account, not just per person: reconnecting as someone else starts afresh.
      const whose = `${userId}|${account.region}|${account.address ?? ""}`;
      let mine = known.get(whose);
      if (!stillKnown(mine, ctx.now())) {
        mine = { at: ctx.now() };
        known.set(whose, mine);
      }
      const files: ServiceOutputFile[] = [];
      const m: ConnectCtx = {
        api: new ConnectApi(deps.fetch, host, account.accessToken),
        userId,
        level: account.level,
        postCap: Number(ctx.settings.post_cap) || 50,
        posts,
        announceCap: Number(ctx.settings.announce_cap) || 3,
        announces,
        known: mine,
        sentFiles: named.flatMap((f) => (ctx.attachments[f.slot] ? [{ bytes: ctx.attachments[f.slot].bytes, name: f.name }] : [])),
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
  ctx.log.info("zoho said no", { action, kind: err.kind, status: err.status, zohoCode: err.code, ms });
  const detail = err.detail ? { zoho_says: err.detail } : undefined;
  switch (err.kind) {
    case "refused":
      // The access was refused: drop it so the next request fetches a fresh
      // one (and finds out if the connection was cancelled).
      account.rejected();
      return fail("zoho_refused", "Zoho refused this person's access; try again shortly. If it keeps happening they may need to reconnect in Preferences → Services.", detail);
    case "forbidden":
      return fail("zoho_forbidden", "Zoho doesn't allow that for this account (its plan, its admin's settings, or a permission this connection doesn't carry)", detail);
    case "no_access":
      return fail("no_access", "this person can't do that in Connect (their role in the network, group or board decides)", detail);
    case "not_found":
      return fail("not_found", "Connect has no such post, comment, group, board, task, manual, article or person (check the ids and the network)", detail);
    case "too_large":
      return fail("too_large", "that file is larger than Connect or this service takes", detail);
    case "rejected":
      return fail("zoho_rejected", "Connect didn't accept the request (see zoho_says)", detail);
    case "rate_limited":
      return fail("rate_limited", "Connect is limiting requests (it allows only so many of each kind a minute); wait a minute and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoConnectService();

export { LEVELS };
