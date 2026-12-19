/**
 * zoho-calendar — agents work in the person's own Zoho Calendar, as far as the
 * level an admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read           look only: calendars, events, search, free/busy
 *   work_inside    + create, change and move events with people inside the
 *                    organisation; calendars and settings; delete events the
 *                    person organised, once an admin switches deleting on
 *   work_anywhere  + people outside the organisation
 *
 * Both work levels ask Zoho for the same permissions, so moving between them
 * needs no reconnect. Never offered: public calendars, deleting calendars,
 * emptying Trash, sharing calendars, admin powers.
 *
 * Agent side: bin/zoho-calendar and skill/SKILL.md in this folder.
 *
 * Calendars may hold PHI, so nothing from them (titles, descriptions,
 * attendees) reaches the log or usage records.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, } from "../../engine/types.js";
import { getPersonTimeZone } from "../../../utils/person-time-zone.js";
import { checkInsideDomains, insideDomains, parseDomains } from "../../zoho/domains.js";
import { readAction, workAction, MAX_FILE_BYTES, type CalCtx } from "./calendar.js";
import { actionLevel, LEVELS, zohoCalendarInput } from "./input.js";
import { CALENDAR_HOSTS, CalendarApi, ZohoError, type CalendarFetch } from "./calendar-api.js";

const READ_SCOPES = [
  "ZohoCalendar.calendar.READ",
  "ZohoCalendar.event.READ",
  "ZohoCalendar.freebusy.READ",
  "ZohoCalendar.search.READ",
  "ZohoCalendar.group.READ",
  "ZohoCalendar.settings.READ",
];
/**
 * Both work levels. Never: ZohoCalendar.calendar.DELETE, any .ALL of
 * Calendar's own. event.DELETE is asked for even while deleting is switched
 * off, so switching it on needs no reconnect. Zoho Meeting's permission only
 * comes whole; it's used only to add meeting links. calendar.UPDATE could
 * also make a calendar public: the service never sends that.
 */
const WORK_SCOPES = [
  ...READ_SCOPES,
  "ZohoCalendar.calendar.CREATE",
  "ZohoCalendar.calendar.UPDATE",
  "ZohoCalendar.event.CREATE",
  "ZohoCalendar.event.UPDATE",
  "ZohoCalendar.event.DELETE",
  "ZohoCalendar.settings.UPDATE",
  "ZohoMeeting.meeting.ALL",
];

export interface ZohoCalendarDeps {
  fetch: CalendarFetch;
  /** The person's time zone in Takoyaki. */
  personTimeZone(userId: string): Promise<string | null>;
}

export function createZohoCalendarService(
  deps: ZohoCalendarDeps = {
    fetch: (url, init) => fetch(url, init as RequestInit),
    personTimeZone: async (userId) => {
      const tz = await getPersonTimeZone(userId);
      return tz.status === "set" ? tz.timeZone : null;
    },
  },
) {
  return defineService({
    name: "zoho-calendar",
    title: "Zoho Calendar",
    description: "Agents work in the person's own Zoho Calendar, as far as their level allows. Calendars may hold PHI.",
    input: zohoCalendarInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description: "Look only: calendars, events, search, and colleagues' free/busy. Nothing changes. Calendars may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "work_inside",
          label: "Work inside",
          description:
            "Read, plus creating, changing and moving events with people inside the organisation, calendars and settings. Events with outsiders on them are left alone.",
          scopes: WORK_SCOPES,
        },
        {
          value: "work_anywhere",
          label: "Work anywhere",
          description: "Work inside, plus inviting people outside the organisation and changing events that have them.",
          scopes: WORK_SCOPES,
        },
      ],
    },
    attachments: { file: { extensions: ["*"], maxBytes: MAX_FILE_BYTES } },
    settings: {
      allow_delete: {
        label: "Deleting events",
        description:
          "Off until a live check shows Zoho keeps events deleted this way in its Trash. When on, agents can delete only events the person organised.",
        options: [
          { value: "off", label: "Off" },
          { value: "on", label: "On" },
        ],
        default: "off",
      },
      inside_domains: {
        label: "Also inside the organisation",
        description: "For people at Work inside: events may include people at their own domain and at these. Separate domains with commas.",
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
      const host = CALENDAR_HOSTS[account.region];
      if (!host) {
        ctx.log.warn("unknown region", { action: input.action });
        return fail("zoho_unavailable", "this account is in a Zoho region this service doesn't know");
      }
      let own: string | null = null;
      let zoneUnread = false;
      try {
        own = await deps.personTimeZone(ctx.user!.id);
      } catch {
        zoneUnread = true;
      }
      const sent = ctx.attachments.file;
      const m: CalCtx = {
        api: new CalendarApi(deps.fetch, host, account.accessToken),
        address: account.address,
        zone: own ?? "UTC",
        zoneNote: own
          ? null
          : zoneUnread
            ? "Their time zone couldn't be read just now, so times are in UTC."
            : "This person hasn't set a time zone yet, so times are in UTC. They can set one in Preferences → Account → Time zone.",
        insideDomains: insideDomains(account.address, parseDomains(ctx.settings.inside_domains ?? "")),
        anywhere: account.require("work_anywhere") === null,
        deleteOn: ctx.settings.allow_delete === "on",
        outside: ctx.outside,
        sentFile: sent ? { bytes: sent.bytes, name: "file" in input && input.file ? input.file.name : sent.filename } : null,
        now: () => ctx.now(),
      };
      try {
        const outcome =
          actionLevel(input.action) === "read"
            ? await readAction(m, input, account.level)
            : await workAction(m, input);
        ctx.log.info(outcome.ok ? "done" : "refused", {
          action: input.action,
          ...(outcome.ok === false ? { code: outcome.code } : {}),
          ms: ctx.now() - started,
        });
        return outcome.ok === true ? ok(outcome.result) : outcome;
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
      return fail("no_access", "this person can't do that in Zoho Calendar, or it isn't there (check the ids)", detail);
    case "not_found":
      return fail("not_found", "Zoho Calendar has no such calendar or event (check the ids)", detail);
    case "conflict":
      return fail("changed_meanwhile", "the event changed since it was read; read it again and redo the change", detail);
    case "rejected":
      return fail("zoho_rejected", "Zoho didn't accept the request", detail);
    case "rate_limited":
      return fail("rate_limited", "Zoho Calendar is limiting requests for this person; wait a few minutes and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoCalendarService();

export { LEVELS };
