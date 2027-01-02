/**
 * machine-people.ts — the people file written to every managed host.
 *
 * Each sweep's bootstrap writes ~/fleet/host/people.md: everyone with access
 * to the machine, with their relay ID. The machine-people SessionStart hook
 * (substrate/scripts/machine-people.sh) hands it to every Claude session on
 * the host, so agents know the relay IDs of the people they work for on any
 * instance without anything hand-written.
 *
 * "Access" is the same rule host-user-counter.ts uses to decide a machine is
 * shared — the owner of every host row that reaches the same home (same
 * ip/port/SSH user; machineId is NOT used, since it groups different logins
 * whose homes, and so files, differ), so every such row's sweep writes the
 * same bytes. Host sharing (host_access) is switched off and grants nothing.
 *
 * Each person's line also carries their time zone (utils/person-time-zone.ts),
 * so a zone change reaches their machines with the next people-list refresh.
 * A person with a name (utils/person-name.ts) is listed as
 * `<name> (login <username>)`; without one, as their username alone. A name
 * is written without `(login` or `·`, so the first ` (login ` on a line is
 * always the marker: scripts reading the list (person-files.py,
 * fleet-activity) take the username from there, and a name can't pass for
 * someone else's username. A username that itself holds the marker is always
 * written in the marked form, so it can't be read as a different username.
 *
 * The file states facts only: no instructions, and no product name. Every
 * field is reduced to one plain line before it's written — usernames are
 * user-chosen, and this file is read into every session on the machine.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../database/db/index.js";
import { hosts, users } from "../database/db/schema.js";
import { systemLogger } from "../utils/logger.js";
import { plainField } from "./person-file-name.js";
export { plainField };
export { MACHINE_PEOPLE_REL_PATH } from "./run-bootstrap.js";

export const MACHINE_PEOPLE_HEADING =
  "People on this machine — this list of everyone with access to this machine is updated automatically.";

export type MachinePerson = {
  username: string;
  mxid: string | null;
  timeZone: string | null;
  displayName?: string | null;
  isAdmin?: boolean;
};

const LOGIN_MARK = " (login ";

/** A name as it can appear on the list: no marker, no field separator. */
function safeName(name: string): string {
  return plainField(name).replace(/\(login\b/gi, "(").replace(/·/g, "-").trim();
}

/** How a person leads their line: `<name> (login <username>)`, or the username. */
function personHead(p: MachinePerson): string {
  const username = plainField(p.username);
  const name = p.displayName ? safeName(p.displayName) : "";
  if (name) return `${name}${LOGIN_MARK}${username})`;
  if (username.includes(LOGIN_MARK)) return `${safeName(username)}${LOGIN_MARK}${username})`;
  return username;
}

export function renderMachinePeopleFile(people: readonly MachinePerson[]): string {
  const lines = [...people]
    .sort((a, b) => a.username.localeCompare(b.username))
    .map((p) => {
      const mxid = p.mxid ? plainField(p.mxid) : "";
      const zone = p.timeZone ? plainField(p.timeZone) : "";
      return (
        `- ${personHead(p)} · ${mxid ? `relay ID ${mxid}` : "no relay ID"}` +
        ` · ${zone ? `time zone ${zone}` : "time zone not set"}`
      );
    });
  return [MACHINE_PEOPLE_HEADING, "", ...lines].join("\n") + "\n";
}

/** Everyone with access to the box the given host row belongs to. */
export async function listMachinePeople(
  hostId: number,
  database: Pick<typeof db, "select"> = db,
): Promise<MachinePerson[] | null> {
  const seed = await database
    .select({
      ip: hosts.ip,
      port: hosts.port,
      username: hosts.username,
    })
    .from(hosts)
    .where(eq(hosts.id, hostId))
    .limit(1);
  if (seed.length === 0) return null;
  const { ip, port, username } = seed[0];

  // IP compared the way machine-id-migration.ts does (LOWER(TRIM(ip))).
  const rows = await database
    .select({ userId: hosts.userId })
    .from(hosts)
    .where(
      and(
        sql`LOWER(TRIM(${hosts.ip})) = ${ip.trim().toLowerCase()}`,
        eq(hosts.port, port),
        eq(hosts.username, username),
      ),
    );
  const userIds = new Set<string>(rows.map((r) => r.userId));

  if (userIds.size === 0) return [];
  const people = await database
    .select({
      username: users.username,
      mxid: users.mxid,
      timeZone: users.timeZone,
      displayName: users.displayName,
      isAdmin: users.isAdmin,
    })
    .from(users)
    .where(inArray(users.id, [...userIds]));
  return people.map((p) => ({
    username: p.username,
    mxid: p.mxid ?? null,
    timeZone: p.timeZone ?? null,
    displayName: p.displayName ?? null,
    isAdmin: p.isAdmin === true,
  }));
}

/**
 * The people file's bytes for a host, or null when it can't be worked out
 * (unknown host, DB error) — null means "leave the file as it is", so a
 * transient failure never blanks the list. Never throws.
 */
export async function machinePeopleFileFor(hostId: string): Promise<string | null> {
  const id = parseInt(hostId, 10);
  if (!Number.isFinite(id)) return null;
  try {
    const people = await listMachinePeople(id);
    if (people === null) return null;
    return renderMachinePeopleFile(people);
  } catch (err) {
    systemLogger.warn("machine-people: couldn't list the people on a host", {
      operation: "machine_people_list_failed",
      fleetHostId: hostId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return null;
  }
}

/**
 * Whether an admin is among the people with access to a host — the admin
 * marker (run-bootstrap.ts MACHINE_ADMIN_ACCESS_REL_PATH) is written beside
 * the people file when true and removed when false. It gates the
 * cross-machine sharing guide, so agents on an instance where no admin has
 * the machine never see it. Null when it can't be worked out (unknown host,
 * DB error): leave the marker as it is. Never throws.
 */
export async function machineAdminAccessFor(hostId: string): Promise<boolean | null> {
  const id = parseInt(hostId, 10);
  if (!Number.isFinite(id)) return null;
  try {
    const people = await listMachinePeople(id);
    if (people === null) return null;
    return people.some((p) => p.isAdmin === true);
  } catch (err) {
    systemLogger.warn("machine-people: couldn't tell whether an admin has access to a host", {
      operation: "machine_admin_access_failed",
      fleetHostId: hostId,
      error: err instanceof Error ? err.message : "unknown",
    });
    return null;
  }
}
