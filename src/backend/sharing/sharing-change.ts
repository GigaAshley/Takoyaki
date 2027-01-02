/**
 * sharing-change.ts — reading, planning and applying a change to who a thing
 * on a machine is shared with. The app's Shared with control (the /sharing
 * routes) and the agents' `share` request (share-service.ts) both go through
 * here, so the two can't work a change out differently.
 *
 * Everything is done as one person (`you`): a thing hidden from them answers
 * as not found, and anything a change reaches that they can't see is counted,
 * never named. The machine is reached through a host row, whose owner
 * (`userId`) need not be `you`.
 *
 * Who-can-see is organization, not security: machine access stays the only
 * boundary.
 */
import type { Client as SSHClientType } from "ssh2";
import { databaseLogger } from "../utils/logger.js";
import {
  APP_SLUG_RE,
  IDENTITY_KEY_RE,
  IDENTITY_SLUG_RE,
  PROJECT_SLUG_RE,
  listProjects,
} from "../claude-session/identity-artifact-reader.js";
import { machineLockKey, withScheduledAgentLock } from "../database/routes/scheduled-agents-write.js";
import { ROLE_NAME_PATTERN } from "../database/routes/identity-birth-orchestrator.js";
import { listMachinePeople } from "../distributor/machine-people.js";
import { personLabels } from "../utils/person-name.js";
import { getInstanceWide, syncedMachineForHostRow } from "../instance-wide/production.js";
import { getSubscriptionRegistry } from "../fleet-status/subscription-registry.js";
import { enrichForWire } from "../database/routes/project-list.js";
import {
  agentVisibleTo,
  ownList,
  planShareChange,
  projectVisibleTo,
  projectsHiding,
  rolesHiding,
  shownAudience,
  type ShareHostState,
  type ShareKind,
  type SharePlan,
  type ShareRef,
  type ShareWrite,
} from "./sharing-plan.js";
import { readShareHostState, writeShareList } from "./sharing-host.js";
import { HttpError, withHost } from "./host-conn.js";
import { resolveHostById } from "../ssh/host-resolver.js";

const KINDS: readonly ShareKind[] = ["agent", "role", "project", "app", "task"];

const SLUG_RES: Record<ShareKind, RegExp> = {
  agent: IDENTITY_KEY_RE,
  role: ROLE_NAME_PATTERN,
  project: PROJECT_SLUG_RE,
  app: APP_SLUG_RE,
  task: IDENTITY_SLUG_RE,
};

/**
 * One sharing write at a time per machine — keyed on the machine itself
 * (address, port, login), since everyone who added the same box has their
 * own host row for it.
 */
const writeLocks = new Map<string, Promise<unknown>>();
function withWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  writeLocks.set(key, tail);
  void tail.then(() => {
    if (writeLocks.get(key) === tail) writeLocks.delete(key);
  });
  return run;
}

async function machineKey(hostId: number, userId: string): Promise<string> {
  const host = await resolveHostById(hostId, userId);
  if (!host) throw new HttpError(404, "Host not found");
  return machineLockKey(host, hostId);
}

export interface Target {
  hostId: number;
  kind: ShareKind;
  slug: string;
}

export function parseHostId(raw: unknown): number | string {
  const hostId = typeof raw === "number" ? raw : /^\d+$/.test(String(raw ?? "")) ? Number(raw) : NaN;
  if (!Number.isInteger(hostId) || hostId <= 0) return "hostId must be a positive integer";
  return hostId;
}

/** The kind and name of the thing being shared, or why they can't be. */
export function parseThing(kindRaw: unknown, slugRaw: unknown): { kind: ShareKind; slug: string } | string {
  const kind = kindRaw as ShareKind;
  if (!KINDS.includes(kind)) return "kind must be agent, role, project, app or task";
  const slug = typeof slugRaw === "string" ? slugRaw : "";
  if (!SLUG_RES[kind].test(slug)) return "invalid slug";
  return { kind, slug };
}

export function parseTarget(src: Record<string, unknown>): Target | string {
  const hostId = parseHostId(src.hostId);
  if (typeof hostId === "string") return hostId;
  const thing = parseThing(src.kind, src.slug);
  if (typeof thing === "string") return thing;
  return { hostId, ...thing };
}

export interface Change {
  add: string[];
  remove: string[];
  shareRoles: boolean;
  shareRolesFor?: string[];
}

export function parseChange(body: Record<string, unknown>): Change | string {
  const names = (v: unknown, field: string): string[] | string => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return `${field} must be a list of usernames`;
    return v as string[];
  };
  const add = names(body.add, "add");
  const remove = names(body.remove, "remove");
  const fix = body.shareRolesFor === undefined ? undefined : names(body.shareRolesFor, "shareRolesFor");
  if (typeof add === "string") return add;
  if (typeof remove === "string") return remove;
  if (typeof fix === "string") return fix;
  return { add, remove, shareRoles: body.shareRoles === true, ...(fix ? { shareRolesFor: fix } : {}) };
}

/**
 * Shared roles kept in step in the home folder this host row reaches (other
 * accounts on the box hold only their own roles). When that list can't be
 * read, every role is treated as one (fails closed: nothing an admin keeps in
 * step gets written).
 */
async function instanceWideRoleNames(hostId: number, userId: string): Promise<Set<string> | "unknown"> {
  try {
    const engine = getInstanceWide();
    if (!engine) return new Set();
    const machine = await syncedMachineForHostRow(hostId, async () => {
      const row = await resolveHostById(hostId, userId);
      return row ? (row as { username?: unknown }).username : undefined;
    });
    return new Set(machine ? await engine.namesOn("role", machine.machineId) : []);
  } catch (err) {
    databaseLogger.warn("sharing: couldn't list roles kept on every machine — treating all roles as locked", {
      operation: "sharing_instance_wide_unknown",
      error: err instanceof Error ? err.message : String(err),
    });
    return "unknown";
  }
}

function visibleTo(state: ShareHostState, t: Target, person: string): boolean {
  const roles = new Map(state.roles.map((r) => [r.name, r]));
  if (t.kind === "agent") {
    const a = state.agents.find((x) => x.name === t.slug);
    return a !== undefined && agentVisibleTo(a, roles, person);
  }
  if (t.kind === "role") {
    const r = roles.get(t.slug);
    return r !== undefined && (r.users === null || r.users.includes(person));
  }
  if (t.kind === "app" || t.kind === "task") {
    const thing = t.kind === "app" ? state.apps.find((a) => a.name === t.slug) : state.tasks.find((x) => x.name === t.slug);
    return thing !== undefined && (thing.users === null || thing.users.includes(person));
  }
  return projectVisibleTo(state.projects, t.slug, person);
}

/** The control's payload for one thing, as `you` sees it. */
export function describe(state: ShareHostState, t: Target, you: string) {
  const roles = new Map(state.roles.map((r) => [r.name, r]));
  const users = ownList(state, t.kind, t.slug);
  const ticked = shownAudience(state, t.kind, t.slug);
  const former = ticked.filter((u) => !state.people.includes(u));
  const hiddenBy: Record<string, Array<{ kind: "role" | "project"; name: string; label: string; fixable: boolean }>> = {};
  for (const person of state.people) {
    if (t.kind === "agent" || t.kind === "task") {
      // A task's conversations take on its roles, so its roles hide them.
      const holder = t.kind === "agent" ? state.agents.find((a) => a.name === t.slug)! : state.tasks.find((x) => x.name === t.slug)!;
      const hiding = rolesHiding(holder, roles, person);
      if (hiding.length > 0) {
        hiddenBy[person] = hiding.map((r) => ({ kind: "role", name: r.name, label: r.label, fixable: !r.instanceWide }));
      }
    } else if (t.kind === "project") {
      const hiding = projectsHiding(state.projects, t.slug, person);
      if (hiding.length > 0) {
        hiddenBy[person] = hiding.map((p) => ({ kind: "project", name: p.slug, label: p.label, fixable: false }));
      }
    }
  }
  return {
    multiUser: true as const,
    you,
    people: state.people,
    /** Its own list; null = it has none. */
    users,
    /** Who shows ticked: its own list, or who can see it without one. */
    ticked,
    former,
    hiddenBy,
    instanceWide: t.kind === "role" ? roles.get(t.slug)?.instanceWide === true : false,
  };
}

export interface Loaded {
  state: ShareHostState;
  you: string;
  /** The roles kept on every machine couldn't be read, so every role was treated as one. */
  rolesUnknown: boolean;
}

/**
 * Everyone on the machine — no SSH; fewer than two means nothing to show —
 * and how to show them: username → name (with the username added when two
 * share a name). People without a name aren't in `names`; show the username.
 */
export async function peopleOn(hostId: number): Promise<{ people: string[]; names: Record<string, string> }> {
  const listed = (await listMachinePeople(hostId)) ?? [];
  return { people: listed.map((p) => p.username), names: personLabels(listed) };
}

/**
 * Read everything for `t`, as `you` sees it. `userId` owns the host row the
 * machine is reached through. Throws 404 when the thing isn't there or `you`
 * can't see it.
 */
export async function load(conn: SSHClientType | null, t: Target, userId: string, you: string, people: string[]): Promise<Loaded> {
  const iw = await instanceWideRoleNames(t.hostId, userId);
  if (iw === "unknown" && t.kind === "role") throw new HttpError(503, "Try again in a moment");
  const state = await readShareHostState(conn, people, iw === "unknown" ? "all" : iw, t);
  if (!visibleTo(state, t, you)) throw new HttpError(404, "Not found");
  return { state, you, rolesUnknown: iw === "unknown" };
}

/**
 * The plan for `change`. When the roles kept on every machine couldn't be
 * read, every role looked like one — so a plan that would leave agents hidden
 * behind a role is refused rather than blame an ordinary role for it.
 */
export function planFor(loaded: Loaded, t: Target, change: Change): SharePlan {
  const plan = planShareChange(loaded.state, t.kind, t.slug, change, change);
  if (loaded.rolesUnknown && plan.stillHidden.length > 0) throw new HttpError(503, "Try again in a moment");
  return plan;
}

/**
 * What the confirm needs — labels only, and only of things `you` can see:
 * anything inside a project (or holding a role) that is hidden from the
 * person making the change is counted, never named.
 */
export function planSummary(plan: SharePlan, state: ShareHostState, you: string) {
  const roles = new Map(state.roles.map((r) => [r.name, r]));
  const agents = new Map(state.agents.map((a) => [a.name, a]));
  const seesAgent = (r: ShareRef) => {
    const a = agents.get(r.name);
    return a !== undefined && agentVisibleTo(a, roles, you);
  };
  const seesRole = (r: ShareRef) => {
    const role = roles.get(r.name);
    return role !== undefined && (role.users === null || role.users.includes(you));
  };
  const seesProject = (r: ShareRef) => projectVisibleTo(state.projects, r.name, you);
  const split = (refs: ShareRef[], sees: (r: ShareRef) => boolean) => {
    const shown = refs.filter(sees);
    return { labels: shown.map((r) => r.label), hidden: refs.length - shown.length };
  };
  const sp = split(plan.alsoShared.projects, seesProject);
  const sa = split(plan.alsoShared.agents, seesAgent);
  const sr = split(plan.alsoShared.roles, seesRole);
  const up = split(plan.alsoUnshared.projects, seesProject);
  const ua = split(plan.alsoUnshared.agents, seesAgent);
  const gone = split(plan.disappearing, seesAgent);
  const kept = plan.keptShared.filter((k) => seesAgent(k.agent));
  // Seeing an agent means seeing every role it holds, so its roles can be named.
  const still = plan.stillHidden.filter((s) => seesAgent(s.agent));
  return {
    added: plan.added,
    removed: plan.removed,
    // A scheduled task is seen by its own list alone, so its roles may be hidden from `you`.
    rolesToShare: plan.rolesToShare.filter(seesRole),
    rolesToShareHidden: plan.rolesToShare.length - plan.rolesToShare.filter(seesRole).length,
    alsoShared: { projects: sp.labels, agents: sa.labels, roles: sr.labels, hidden: sp.hidden + sa.hidden + sr.hidden },
    alsoUnshared: { projects: up.labels, agents: ua.labels, hidden: up.hidden + ua.hidden },
    keptShared: kept.map((k) => ({ agent: k.agent.label, people: k.people })),
    keptHidden: plan.keptShared.length - kept.length,
    stillHidden: still.map((s) => ({ agent: s.agent.label, roles: s.roles.map((r) => r.label), people: s.people })),
    stillHiddenHidden: Object.fromEntries(
      plan.added.map((u) => [u, plan.stillHidden.filter((s) => s.people.includes(u) && !seesAgent(s.agent)).length]),
    ),
    disappearing: gone.labels,
    disappearingHidden: gone.hidden,
  };
}


/** `state` with `writes` applied — what everyone would see after the change. */
export function withWrites(state: ShareHostState, writes: readonly ShareWrite[]): ShareHostState {
  const lists = new Map(writes.map((w) => [`${w.kind}:${w.slug}`, w.users]));
  const pick = <T extends { users: string[] | null }>(kind: ShareKind, name: string, x: T): T => {
    const users = lists.get(`${kind}:${name}`);
    return users === undefined ? x : { ...x, users };
  };
  return {
    ...state,
    agents: state.agents.map((a) => pick("agent", a.name, a)),
    roles: state.roles.map((r) => pick("role", r.name, r)),
    projects: state.projects.map((p) => pick("project", p.slug, p)),
    apps: state.apps.map((a) => pick("app", a.name, a)),
    tasks: state.tasks.map((x) => pick("task", x.name, x)),
  };
}

/** Whether `person` can see `t` once `plan` is applied. */
export function visibleAfter(state: ShareHostState, plan: SharePlan, t: Target, person: string): boolean {
  return visibleTo(withWrites(state, plan.writes), t, person);
}

/** Who the change is done as, and the host row the machine is reached through. */
export interface Actor {
  /** Owner of the host row `t.hostId`. */
  userId: string;
  you: string;
}

/** What the change would reach, as `actor.you` sees it. Nothing is written. */
export async function previewShare(t: Target, change: Change, actor: Actor, people: string[]) {
  return withHost(t.hostId, actor.userId, async (conn) => {
    const loaded = await load(conn, t, actor.userId, actor.you, people);
    const plan = planFor(loaded, t, change);
    return { plan, loaded, summary: planSummary(plan, loaded.state, loaded.you) };
  });
}

/**
 * Apply the change: re-read the lists on disk, plan against them, write.
 * One sharing write at a time per machine. Answers the thing's control
 * payload afterwards, `gone` when `you` can no longer see it, and the plan
 * that was applied.
 */
export async function applyShare(t: Target, change: Change, actor: Actor, people: string[]) {
  const { userId, you } = actor;
  const key = await machineKey(t.hostId, userId);
  // A task's own edits serialize on it too, so a Save never lands between
  // this re-read and this write.
  const taskLock = <T,>(fn: () => Promise<T>): Promise<T> =>
    t.kind === "task" ? withScheduledAgentLock(key, t.slug, fn) : fn();
  return withWriteLock(key, () => taskLock(() =>
    withHost(t.hostId, userId, async (conn) => {
      const loaded = await load(conn, t, userId, you, people);
      const plan = planFor(loaded, t, change);
      const summary = planSummary(plan, loaded.state, loaded.you);
      const written: string[] = [];
      try {
        for (const w of plan.writes) {
          await writeShareList(conn, w);
          written.push(`${w.kind}:${w.slug}`);
        }
      } catch (err) {
        databaseLogger.error("sharing: write failed part-way", {
          operation: "sharing_write_partial",
          userId,
          you,
          ...t,
          written,
          planned: plan.writes.length,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      databaseLogger.info("sharing: list changed", {
        operation: "sharing_changed",
        userId,
        you,
        ...t,
        added: plan.added.length,
        removed: plan.removed.length,
        writes: written,
        shareRoles: change.shareRoles,
        fixRoles: change.shareRolesFor?.length ?? 0,
        ...(plan.stillHidden.length > 0
          ? { stillHidden: plan.stillHidden.map((s) => `${s.agent.name}:${s.roles.map((r) => r.name).join("+")}`) }
          : {}),
      });
      if (plan.writes.some((w) => w.kind === "project")) {
        try {
          const registry = getSubscriptionRegistry();
          if (registry) {
            const host = await resolveHostById(t.hostId, userId);
            registry.publishProjectListChanged(
              String(t.hostId),
              enrichForWire(await listProjects(conn), t.hostId, host?.name ?? String(t.hostId)),
            );
          }
        } catch (publishErr) {
          databaseLogger.warn("sharing: project-list publish failed", {
            operation: "sharing_project_publish_failed",
            ...t,
            error: publishErr instanceof Error ? publishErr.message : String(publishErr),
          });
        }
      }
      // The change has landed: if reading it back fails, answer from what
      // was written rather than report a failure.
      const after = await load(conn, t, userId, you, people).catch((err: unknown) => {
        if (err instanceof HttpError && err.status === 404) return "gone" as const;
        databaseLogger.warn("sharing: re-read after the change failed — answering from what was written", {
          operation: "sharing_reread_failed",
          ...t,
          error: err instanceof Error ? err.message : String(err),
        });
        const state = withWrites(loaded.state, plan.writes);
        return visibleTo(state, t, you) ? { state, you } : ("gone" as const);
      });
      const control = after === "gone" ? ({ gone: true } as const) : describe(after.state, t, after.you);
      return { control, plan, summary };
    })),
  );
}
