/**
 * zoho-workdrive — agents work in the person's own Zoho WorkDrive, as far as
 * the level an admin set for them allows (connected accounts, ../../accounts/).
 *
 *   read   look only: find, search, read, download; nothing changes
 *   work   + upload, folders and documents, rename, move, copy, Trash and
 *            restore, versions, comments, labels, favourites, sharing inside
 *            the organisation, and team folders the person administers
 *
 * Agents reach exactly what the person can reach in WorkDrive: Zoho and the
 * organisation's WorkDrive admin decide that. A connection never carries more
 * than the level needs, so changing someone's level means they reconnect
 * once. Never offered at any level: deleting anything for good, and anything
 * reaching outside the organisation (links, public files, outside shares).
 *
 * Agent side: bin/zoho-workdrive and skill/SKILL.md in this folder.
 *
 * Files may hold PHI, so nothing from them (names, contents, who they're
 * shared with) reaches the log or usage records: the log gets the action,
 * the outcome and timings only.
 */

import { defineService, fail, ok, type ConnectedAccount, type ServiceContext, type ServiceOutputFile } from "../../engine/types.js";
import { getPersonTimeZone } from "../../../utils/person-time-zone.js";
import { checkInsideDomains, insideDomains, parseDomains } from "../../zoho/domains.js";
import { loadAccount, readAction, workAction, MAX_FILE_BYTES, type DriveAccount, type DriveCtx } from "./drive.js";
import { actionLevel, LEVELS, zohoWorkDriveInput } from "./input.js";
import { REGION_HOSTS, WorkDriveApi, ZohoError, type DriveFetch } from "./workdrive-api.js";

/** Reading, and exporting Sheet spreadsheets. */
const READ_SCOPES = [
  "WorkDrive.users.READ",
  "WorkDrive.team.READ",
  "WorkDrive.teamfolders.READ",
  "WorkDrive.teamfolders.admin.READ",
  "WorkDrive.files.READ",
  "ZohoFiles.files.READ",
  "ZohoSearch.securesearch.READ",
  "WorkDrive.comments.READ",
  "WorkDrive.labels.READ",
  "ZohoSheet.dataAPI.READ",
];
/**
 * Work. Never: WorkDrive.files.DELETE (emptying Trash, deleting versions),
 * WorkDrive.teamfolders.DELETE, WorkDrive.links.*, WorkDrive.Collection.*.
 * Zoho's WorkDrive.files.UPDATE also allows deleting for good, and
 * WorkDrive.files.sharing.CREATE making a file public: this service never
 * sends either request.
 */
const WORK_SCOPES = [
  ...READ_SCOPES,
  // Exporting Writer documents: Writer only offers its whole permission, so not at Read.
  "ZohoWriter.documentEditor.ALL",
  "WorkDrive.files.CREATE",
  "WorkDrive.files.UPDATE",
  // Looking a share up before changing it: only inside shares are changed.
  "WorkDrive.files.sharing.READ",
  "WorkDrive.files.sharing.CREATE",
  "WorkDrive.files.sharing.UPDATE",
  "WorkDrive.files.sharing.DELETE",
  "WorkDrive.comments.CREATE",
  "WorkDrive.comments.UPDATE",
  "WorkDrive.comments.DELETE",
  "WorkDrive.labels.CREATE",
  "WorkDrive.labels.UPDATE",
  "WorkDrive.labels.DELETE",
  "WorkDrive.teamfolders.CREATE",
  "WorkDrive.teamfolders.UPDATE",
  "WorkDrive.teamfolders.sharing.CREATE",
  "WorkDrive.teamfolders.sharing.UPDATE",
  "WorkDrive.teamfolders.sharing.DELETE",
];

export interface ZohoWorkDriveDeps {
  fetch: DriveFetch;
  /** The person's time zone in Takoyaki. */
  personTimeZone(userId: string): Promise<string | null>;
}

const ACCOUNT_TTL_MS = 5 * 60 * 1000;

export function createZohoWorkDriveService(
  deps: ZohoWorkDriveDeps = {
    fetch: (url, init) => fetch(url, init as RequestInit),
    personTimeZone: async (userId) => {
      const tz = await getPersonTimeZone(userId);
      return tz.status === "set" ? tz.timeZone : null;
    },
  },
) {
  const accounts = new Map<string, { at: number; token: string; acct: DriveAccount }>();

  async function driveAccount(api: WorkDriveApi, userId: string, account: ConnectedAccount, now: number): Promise<DriveAccount | null> {
    const hit = accounts.get(userId);
    if (hit && hit.token === account.accessToken && now - hit.at < ACCOUNT_TTL_MS) return hit.acct;
    const acct = await loadAccount(api);
    if (acct) accounts.set(userId, { at: now, token: account.accessToken, acct });
    return acct;
  }

  return defineService({
    name: "zoho-workdrive",
    title: "Zoho WorkDrive",
    description:
      "Agents work in the person's own Zoho WorkDrive, reaching what the person can reach, as far as their level allows. Files may hold PHI.",
    input: zohoWorkDriveInput,
    account: {
      provider: "zoho",
      levels: [
        {
          value: "read",
          label: "Read",
          description: "Look only: find, search, read and download what the person can reach. Nothing changes. Files may hold PHI.",
          scopes: READ_SCOPES,
        },
        {
          value: "work",
          label: "Work",
          description:
            "Read, plus the person's everyday WorkDrive work: upload, organise, Trash and restore, versions, comments, labels, sharing inside the organisation, and team folders they run. Nothing is deleted for good or shared outside.",
          scopes: WORK_SCOPES,
        },
      ],
    },
    attachments: { file: { extensions: ["*"], maxBytes: MAX_FILE_BYTES } },
    settings: {
      inside_domains: {
        label: "Also inside the organisation",
        description: "Agents may share only with people at the person's own domain and at these. Separate domains with commas.",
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
      const hosts = REGION_HOSTS[account.region];
      if (!hosts) {
        ctx.log.warn("unknown region", { action: input.action });
        return fail("zoho_unavailable", "this account is in a Zoho region this service doesn't know");
      }
      const api = new WorkDriveApi(deps.fetch, hosts, account.accessToken);
      const files: ServiceOutputFile[] = [];
      try {
        const acct = await driveAccount(api, ctx.user!.id, account, started);
        if (!acct) return fail("no_workdrive", "this person's Zoho account has no WorkDrive (or isn't in a WorkDrive team)");
        let own: string | null = null;
        let zoneUnread = false;
        try {
          own = await deps.personTimeZone(ctx.user!.id);
        } catch {
          zoneUnread = true;
        }
        const m: DriveCtx = {
          api,
          acct,
          zone: own ?? "UTC",
          zoneNote: own
            ? null
            : zoneUnread
              ? "Their time zone couldn't be read just now, so times are in UTC."
              : "This person hasn't set a time zone yet, so times are in UTC. They can set one in Preferences → Account → Time zone.",
          insideDomains: insideDomains(acct.address ?? account.address, parseDomains(ctx.settings.inside_domains ?? "")),
          sentFile: ctx.attachments.file ? { bytes: ctx.attachments.file.bytes } : null,
          now: () => ctx.now(),
          addFile: (ext, bytes) => files.push({ ext, bytes }) - 1,
        };
        const outcome =
          actionLevel(input.action) === "read"
            ? await readAction(m, input, account.level)
            : await workAction(m, input, input.action === "upload" ? input.file.name : null);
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
      // The access was refused: drop it so the next request fetches a fresh
      // one (and finds out if the connection was cancelled).
      account.rejected();
      return fail("zoho_refused", "Zoho refused this person's access; try again shortly. If it keeps happening they may need to reconnect in Preferences → Services.", detail);
    case "forbidden":
      return fail("zoho_forbidden", "Zoho doesn't allow that for this account (its plan, or its admin's policies)", detail);
    case "no_access":
      return fail("no_access", "this person can't reach that in WorkDrive, or it doesn't exist (check the id)", detail);
    case "not_found":
      return fail("not_found", "WorkDrive has no such file, folder, comment, share or label (check the id)", detail);
    case "conflict":
      return fail("zoho_rejected", "WorkDrive refused: something with that name is already there", detail);
    case "locked":
      return fail("locked", "that file is checked out or locked in WorkDrive", detail);
    case "too_large":
      return fail("too_large", "the most that can be moved is 250 MB", detail);
    case "storage_full":
      return fail("storage_full", "WorkDrive storage is full (the organisation's, or the person's own folders)", detail);
    case "rejected":
      return fail("zoho_rejected", "Zoho didn't accept the request", detail);
    case "rate_limited":
      return fail("rate_limited", "Zoho is limiting requests for this account; wait a minute and retry", detail);
    default:
      return fail("zoho_unavailable", "Zoho didn't answer properly; try again shortly", detail);
  }
}

export default createZohoWorkDriveService();

export { LEVELS };
