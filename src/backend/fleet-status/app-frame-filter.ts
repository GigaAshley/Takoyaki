/**
 * app-frame-filter.ts
 *
 * Phase 118 Plan 118-05 (D-15, D-16): per-user host-visibility filter for the
 * three source-C app frame kinds (`app-snapshot`, `app-update`, `app-gone`).
 * FIRST fleet-status caller of checkHostAccess in the codebase (RESEARCH § Q4
 * grep-verified — the export site is the only pre-118-05 hit). Designed as an
 * adoptable pattern: future identity-frame filtering (D-15's "or will be"
 * language) can wrap identity frames through the same shape.
 *
 * Contract:
 *   - `app-update` / `app-gone` / `gone` / `update`  →
 *     one checkHostAccess call per frame; return the frame or null.
 *   - `app-snapshot` / `snapshot` / `project-list-changed`  → checkHostAccess
 *     per unique hostId in the frame (Promise.all); return a projected COPY
 *     of the frame with only visible entries (empty result is still a valid
 *     frame — the emit happened).
 *   - `pong` and any future frame types  → verbatim pass-through (defense in
 *     depth).
 *
 * Backward-compat guard: `ctx.userId === undefined` → pass every frame
 * through unchanged. Matches the existing bare `subscribe(sendFrame)` shape
 * used by the pre-Phase-39 tests (subscription-registry.test.ts) and any
 * future harness that skips auth.
 *
 * Fail-closed on unknown hosts (resolveHostOwnerById → null) and on
 * checkHostAccess errors — matches the intrinsic `catch { return false }`
 * shape of checkHostAccess itself (host-resolver.ts L515-517).
 *
 * TTL cache (default 30s, RESEARCH § A3) bounds PermissionManager hits — a
 * subscriber with N hosts and a 2s sweep cadence sees N cache-miss checks in
 * the first tick, then cache hits until TTL expiry. Permission-change
 * propagation latency ≤ TTL (the user grants access rarely; 30s staleness is
 * acceptable per D-15 threat register T-118-05-CE).
 */
import { checkHostAccess as defaultCheckHostAccess } from "../ssh/host-resolver.js";
import { systemLogger } from "../utils/logger.js";
import type {
  AppState,
  FrontendOutboundFrameType,
  GatedMachineChange,
  MachineChange,
} from "./wire-protocol.js";
import {
  makeAppSnapshotFrame,
  makeAppUpdateFrame,
  makeMachineChangesFrame,
  makeProjectListChangedFrame,
  makeSnapshotFrame,
  makeUpdateFrame,
} from "./wire-protocol.js";
import { projectPinForViewer } from "./pin-projection.js";
// Phase 130: per-project user gate. Pure function; no DB / SSH imports.
import {
  filterVisibleProjectTree,
  redactHiddenParents,
} from "./project-visibility-gate.js";
// Phase 130: per-app user gate. Same shape as project gate; separate module
// so a grep for `isAppVisibleToUser(` audits every app emit site.
import { isAppVisibleToUser } from "./app-visibility-gate.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Injectable checkHostAccess signature. Defaults to the imported real one at
 * factory-construction time; tests may pass a mock to `filterAppFrame` or
 * `createAppFrameFilter` for hermetic behavior without vi.mock.
 */
export type CheckHostAccessFn = (
  hostId: number,
  userId: string,
  hostUserId: string,
  requiredPermission: "read" | "execute",
) => Promise<boolean>;

/**
 * Filter context passed per-call to filterAppFrame. `userId` is optional
 * (bare subscribers skip filtering per the backward-compat guard);
 * `resolveHostOwnerById` maps the wire-shaped hostId string used inside
 * fleet-status frames to the (numeric hostId, hostUserId) pair
 * checkHostAccess requires. The resolver is INJECTED — this file owns no
 * DB access.
 *
 * Phase 129 Plan 129-05 (D-2, D-7): the identity-name visibility gate is
 * INJECTED via `resolveIdentityGate`. A closure supplied by the production
 * wiring site (starter.ts / fleet-status-server.ts) reads identity + role
 * frontmatter over SSH, applies `isIdentityVisibleToUser`, and returns a
 * boolean. Keeping this file free of artifact-reader / DB / SSH imports
 * preserves the L66-68 discipline that pre-Phase-129 already documented.
 * Every frame branch that carries an identity name (`update`, `snapshot`,
 * `gone`, `session-project-changed`) MUST invoke this gate AFTER the host
 * gate. (`identity-archived` retired in the Phase 122 shape follow-up.)
 */
export interface AppFrameFilterCtx {
  userId?: string;
  resolveHostOwnerById: (
    hostIdStr: string,
  ) => Promise<{ hostIdNum: number; hostUserId: string } | null>;
  /**
   * Phase 129 Plan 129-05: per-frame identity-name visibility gate.
   * Called AFTER `canUserSee(hostIdStr)` passes; MUST NOT be invoked when
   * the host gate has already closed (defense-in-depth + efficiency —
   * Test J lock). Fail-CLOSED on throw (deny frame; WS frames are less
   * recoverable than REST lists because a leaked frame updates a live
   * sidebar in real time) — mirrors the `canUserSee` catch-and-return-
   * false shape at L185-198. Injected as a closure so this file owns no
   * DB / SSH / artifact-reader imports.
   */
  resolveIdentityGate: (
    identityName: string,
    hostIdStr: string,
    userId: string,
  ) => Promise<boolean>;
  /**
   * Phase 130: userId → Skynet username resolver for the project gate.
   * Consulted ONCE per filter call (per subscriber per frame) inside the
   * project-list-changed branch. Injected as a closure so this file owns no
   * DB imports (same discipline as `resolveIdentityGate` above). Returns
   * `null` when the userId doesn't map to a users row (deleted / renamed
   * user, or a bare-subscriber code path that shouldn't reach this ctx);
   * a null username DISABLES the project gate for that frame (fail-open —
   * matches the wave-2 identity-gate discipline at starter.ts L685-697).
   *
   * Optional so pre-Phase-130 tests that construct ctx without this field
   * degrade gracefully — an absent resolver skips the project user gate
   * (host-access gate still applies).
   */
  resolveCallerUsername?: (userId: string) => Promise<string | null>;
  /**
   * machine-changes: has this person already had this notice (told directly when their
   * device got the outcome, dismissed, or a pop-up claimed)? Key: request id, or
   * `<id>:stuck`. Absent = never.
   */
  noticeSeen?: (userId: string, hostIdStr: string, key: string) => boolean;
  /** machine-changes: is the server waiting on this request for someone right now? */
  beingAsked?: (hostIdStr: string, requestId: string) => boolean;
}

/**
 * Small per-(userId, hostIdStr) TTL cache. Default TTL = 30s. Cache is per
 * server-instance and dies with the process (no persistence — same D-10
 * discipline the apps map itself uses). Backing store is a Map<string, {
 * value: boolean; expiresAt: number }> keyed on `${userId}:${hostIdStr}`.
 * `get` returns undefined on miss OR stale (also deletes stale entries on
 * read); `set` writes with `expiresAt = Date.now() + ttlMs`.
 */
export interface AccessCache {
  get(userId: string, hostIdStr: string): boolean | undefined;
  set(userId: string, hostIdStr: string, value: boolean): void;
}

/**
 * Async filter shape produced by `createAppFrameFilter` and consumed by the
 * subscription-registry's `deps.appFrameFilter`. Takes the frame + the
 * subscribing user's userId (optional — bare subscribers pass through) and
 * returns the projected frame or null (drop).
 */
export type AppFrameFilter = (
  frame: FrontendOutboundFrameType,
  userId?: string,
) => Promise<FrontendOutboundFrameType | null>;

// ---------------------------------------------------------------------------
// Cache implementation
// ---------------------------------------------------------------------------

const DEFAULT_TTL_MS = 30_000;

export function createAccessCache(ttlMs: number = DEFAULT_TTL_MS): AccessCache {
  const store = new Map<string, { value: boolean; expiresAt: number }>();

  function key(userId: string, hostIdStr: string): string {
    return `${userId}:${hostIdStr}`;
  }

  return {
    get(userId, hostIdStr) {
      const k = key(userId, hostIdStr);
      const entry = store.get(k);
      if (entry === undefined) return undefined;
      if (entry.expiresAt <= Date.now()) {
        // Stale — evict on read.
        store.delete(k);
        return undefined;
      }
      return entry.value;
    },
    set(userId, hostIdStr, value) {
      store.set(key(userId, hostIdStr), {
        value,
        expiresAt: Date.now() + ttlMs,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Core filter
// ---------------------------------------------------------------------------

/**
 * Filter one outbound frame against a subscriber's userId. See file header
 * for contract details. The optional `cache` and `_checkHostAccess`
 * parameters exist for two reasons:
 *   1. Tests can pass a mock checkHostAccess without vi.mock.
 *   2. The production path (via createAppFrameFilter) closes over a shared
 *      AccessCache so TTL hits persist across fan-outs.
 */
export async function filterAppFrame(
  frame: FrontendOutboundFrameType,
  ctx: AppFrameFilterCtx,
  cache?: AccessCache,
  _checkHostAccess: CheckHostAccessFn = defaultCheckHostAccess,
): Promise<FrontendOutboundFrameType | null> {
  // Backward-compat: bare subscribers (no userId) pass through unchanged.
  // Matches the existing subscribe(sendFrame) shape used by pre-Phase-39
  // tests and any test harness that skips auth.
  if (ctx.userId === undefined) {
    return frame;
  }
  const userId = ctx.userId;

  // Internal per-hostId visibility check. Cache-first; on miss, resolve the
  // host record, call checkHostAccess("read"), and cache the boolean.
  async function canUserSee(hostIdStr: string): Promise<boolean> {
    const cached = cache?.get(userId, hostIdStr);
    if (cached !== undefined) {
      return cached;
    }

    let allowed: boolean;
    try {
      const owner = await ctx.resolveHostOwnerById(hostIdStr);
      if (owner === null) {
        // Deny-by-default on unknown host (Test 9) — safer than allow.
        // A stale-host frame slipping through the filter would leak
        // metadata about a host the user can't map (the identifier
        // itself is the leak).
        allowed = false;
      } else {
        allowed = await _checkHostAccess(
          owner.hostIdNum,
          userId,
          owner.hostUserId,
          "read",
        );
      }
    } catch (err) {
      // Deny-by-default on error (Test 10) — matches checkHostAccess's own
      // catch-and-return-false shape (host-resolver.ts L515-517).
      systemLogger.warn(
        "Fleet-status app-frame filter — checkHostAccess/resolver threw; denying",
        {
          operation: "app_frame_filter_error",
          userId,
          hostIdStr,
          error: err instanceof Error ? err.message : "unknown",
        },
      );
      allowed = false;
    }

    cache?.set(userId, hostIdStr, allowed);
    return allowed;
  }

  /**
   * Phase 129 Plan 129-05 (D-2, D-7): per-identity visibility check.
   * Delegates to the injected `ctx.resolveIdentityGate` closure — this
   * file owns no artifact-reader / SSH / DB imports (L66-68 discipline).
   *
   * Fail-CLOSED on resolver throw (deny frame). WS frames are less
   * recoverable than REST lists because a leaked frame updates a live
   * sidebar in real time; mirrors the `canUserSee` catch-and-return-
   * false shape at L185-198. NO cache in v1 (Assumption A3 lock) —
   * per-request fresh reads preserve the "picked up on next read"
   * shape-file promise; add a 2-5s TTL cache in a follow-up phase if
   * SSH profiling shows the per-call cost is prohibitive.
   */
  async function canUserSeeIdentity(
    identityName: string,
    hostIdStr: string,
  ): Promise<boolean> {
    try {
      return await ctx.resolveIdentityGate(identityName, hostIdStr, userId);
    } catch (err) {
      systemLogger.warn(
        "Fleet-status app-frame filter — identity gate resolver threw; denying",
        {
          operation: "app_frame_filter_identity_gate_error",
          userId,
          hostIdStr,
          identityName,
          error: err instanceof Error ? err.message : "unknown",
        },
      );
      return false;
    }
  }

  /**
   * Phase 130: lazy per-filter-call callerUsername resolver. Wrapped in a
   * memoized promise so branches that need it (project-list-changed,
   * app-update, app-snapshot) share ONE DB round-trip; branches that don't
   * (session update/snapshot/gone) never touch it.
   *
   * Absent resolver (pre-130 tests) OR null username (deleted / renamed
   * user, bare-subscriber path) OR resolver throw → returns null,
   * DISABLING every user gate for this frame. Host + identity gates still
   * apply. Fail-OPEN mirrors the wave-2 identity-gate discipline at
   * starter.ts L685-697: a null caller is an infra bug, not a gate signal;
   * treating it as "hide everything" would empty every user's sidebar on
   * the affected code path.
   */
  let callerUsernamePromise: Promise<string | null> | null = null;
  function getCallerUsername(): Promise<string | null> {
    if (callerUsernamePromise === null) {
      const resolver = ctx.resolveCallerUsername;
      if (resolver === undefined) {
        callerUsernamePromise = Promise.resolve(null);
      } else {
        callerUsernamePromise = resolver(userId).catch((err: unknown) => {
          systemLogger.warn(
            "Fleet-status app-frame filter — caller username lookup threw; user gate disabled for this frame",
            {
              operation: "app_frame_filter_username_error",
              userId,
              error: err instanceof Error ? err.message : "unknown",
            },
          );
          return null;
        });
      }
    }
    return callerUsernamePromise;
  }

  /**
   * Phase 130: strip the `users` gate list from an AppState before it
   * reaches the wire. Mirrors the identity discipline (Phase 129 HIGH-1):
   * `users` is a gate-only field; it MUST NOT appear on any subscriber-
   * facing emit. Returns a shallow copy with `users` omitted. Called by
   * app-update and app-snapshot branches AFTER the gate decision.
   */
  function stripAppUsers(app: AppState): AppState {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { users: _users, ...rest } = app;
    // The cast is safe: AppState with users omitted is still assignable to
    // AppState at the schema level (users is nullable, and the wire client
    // strips unknown/missing keys via Zod on parse).
    return rest as AppState;
  }

  /**
   * convo-scoped apps: a conversation app (owner set) is visible to exactly
   * the users who can see its owning identity — the same identity gate the
   * conversation itself goes through. Sidebar apps (owner null) skip this.
   */
  async function canUserSeeOwner(app: AppState): Promise<boolean> {
    if (!app.owner) return true;
    return canUserSeeIdentity(app.owner, app.hostId);
  }

  if (frame.type === "app-update") {
    // Phase 130 (D-7 short-circuit): host gate first, then per-app user gate.
    // Strip the `users` field before emit — Phase 129 HIGH-1 mirror; users
    // is a gate-only field, MUST NOT leak to the wire.
    if (!(await canUserSee(frame.app.hostId))) return null;
    const callerUsername = await getCallerUsername();
    if (!isAppVisibleToUser(frame.app.users ?? null, callerUsername)) {
      systemLogger.debug("Phase 130: app-update hidden by user gate", {
        operation: "app_frame_filter_app_update_user_hidden",
        userId,
        hostId: Number(frame.app.hostId),
        slug: frame.app.slug,
      });
      return null;
    }
    if (!(await canUserSeeOwner(frame.app))) {
      systemLogger.debug("convo-apps: app-update hidden by owner identity gate", {
        operation: "app_frame_filter_app_update_owner_hidden",
        userId,
        hostId: Number(frame.app.hostId),
        slug: frame.app.slug,
        owner: frame.app.owner,
      });
      return null;
    }
    return makeAppUpdateFrame(stripAppUsers(frame.app));
  }

  if (frame.type === "app-gone") {
    // Phase 130 note: app-gone is host-gated only. The frame carries no
    // users list (only hostId + slug), and looking up the app's users from
    // the registry cache would require plumbing a registry ref into this
    // pure function. Over-share is minor: a subscriber who never saw the
    // app gets a gone frame for a slug they don't have — the frontend
    // silently ignores it. Symmetric with identity-gone's D-7 discipline
    // when tmuxSession is null (gate skips defensively). Revisit if
    // profiling shows the noise is user-visible.
    return (await canUserSee(frame.hostId)) ? frame : null;
  }

  if (frame.type === "gone") {
    // Phase 129 Plan 129-05 (D-7): host gate short-circuits identity gate
    // (Test J lock — canUserSeeIdentity MUST NOT run if the host gate
    // already closed). Then identity gate iff the frame carries an
    // identity name (tmuxSession nullable per Phase 52 dormant rows).
    if (!(await canUserSee(frame.hostId))) return null;
    if (
      frame.tmuxSession &&
      !(await canUserSeeIdentity(frame.tmuxSession, frame.hostId))
    ) {
      systemLogger.debug(
        "Phase 129: gone frame hidden by identity gate",
        {
          operation: "app_frame_filter_gone_hidden",
          userId,
          hostId: Number(frame.hostId),
          tmuxSession: frame.tmuxSession,
        },
      );
      return null;
    }
    return frame;
  }

  if (frame.type === "update") {
    // Phase 129 Plan 129-05 (D-7): host gate short-circuits identity gate
    // (Test J lock — canUserSeeIdentity MUST NOT run when the host gate
    // already closed). Then identity gate iff the state carries an
    // identity name (tmuxSession nullable for source-B dormant rows).
    if (!(await canUserSee(frame.state.hostId))) return null;
    if (
      frame.state.tmuxSession &&
      !(await canUserSeeIdentity(
        frame.state.tmuxSession,
        frame.state.hostId,
      ))
    ) {
      systemLogger.debug(
        "Phase 129: update frame hidden by identity gate",
        {
          operation: "app_frame_filter_update_hidden",
          userId,
          hostId: Number(frame.state.hostId),
          tmuxSession: frame.state.tmuxSession,
        },
      );
      return null;
    }
    // Their own pin only (pin-projection.ts).
    if (frame.state.identityAppearance?.pinnedBy === undefined) return frame;
    return makeUpdateFrame(projectPinForViewer(frame.state, await getCallerUsername()));
  }

  if (frame.type === "snapshot") {
    // Same projection shape as app-snapshot below. Empty states array short-
    // circuits (no filter calls needed — an empty snapshot proves the emit
    // happened and the frontend renders empty state gracefully).
    const states = frame.states;
    if (states.length === 0) {
      return frame;
    }

    // Phase 129 Plan 129-05 (D-7): per-state gate. Host gate first
    // (Test J lock — identity gate not consulted if host gate closed);
    // identity gate iff tmuxSession is non-null (defensive skip for
    // dormant-only rows). Empty projection is a valid emit (mirrors
    // L228-232 pre-129 empty-snapshot discipline — Test E lock).
    const projectedStates = await Promise.all(
      states.map(async (s) => {
        if (!(await canUserSee(s.hostId))) return null;
        if (
          s.tmuxSession &&
          !(await canUserSeeIdentity(s.tmuxSession, s.hostId))
        ) {
          systemLogger.debug(
            "Phase 129: snapshot state hidden by identity gate",
            {
              operation: "app_frame_filter_snapshot_hidden",
              userId,
              hostId: Number(s.hostId),
              tmuxSession: s.tmuxSession,
            },
          );
          return null;
        }
        // Their own pin only (pin-projection.ts).
        return s.identityAppearance?.pinnedBy === undefined
          ? s
          : projectPinForViewer(s, await getCallerUsername());
      }),
    );

    return makeSnapshotFrame(
      projectedStates.filter((s): s is typeof states[number] => s !== null),
    );
  }

  if (frame.type === "project-list-changed") {
    // Scoped-hostId gate FIRST. The frame's top-level hostId (added in
    // the per-host-scope fix) names the ONE host this frame's delta
    // applies to. If the user cannot see that host, drop the whole
    // frame — otherwise even an empty projects[] leaks the hostId's
    // existence to an unauthorized subscriber, and a non-empty list
    // (all same hostId) would be entirely filtered out anyway.
    if (!(await canUserSee(frame.hostId))) return null;

    // Phase 130: cast the frame's projects entries to include the optional
    // `users` gate list. `makeProjectListChangedFrame` accepts users on the
    // input type (wire-protocol.ts) but the Zod wire schema deliberately has
    // no users field — the field is gate-only. The cast is safe because the
    // producer (publishProjectListChanged callers) pass entries carrying
    // users; the filter reads them for gating, then STRIPS them below.
    type GateEntry = (typeof frame.projects)[number] & {
      users?: string[] | null;
    };
    const projects = frame.projects as GateEntry[];
    if (projects.length === 0) {
      return frame;
    }

    // Phase 130: per-project user gate. Reuse the shared getCallerUsername
    // memo so a filter call that touches multiple gated branches only
    // resolves the DB round-trip once (project + app). Fail-OPEN on null
    // resolver or null username — see getCallerUsername JSDoc.
    const callerUsername = await getCallerUsername();

    // Per-project user gate, inherited down the parent tree: a project
    // shows only if it and every ancestor pass. The frame carries this
    // host's full list, so the ancestor walk has complete information.
    // The scoped-hostId visibility check above already covers the host
    // gate — every entry in this frame carries the same hostId as the
    // scope, which is already known visible.
    // Strip `users` from every survivor before emit — Phase 129 HIGH-1
    // mirror. The field is gate-only.
    // A visible project never names a hidden one on the wire
    // (redactHiddenParents — the loop edge case).
    const projectedProjects = redactHiddenParents(
      projects,
      filterVisibleProjectTree(projects, callerUsername),
    )
      .map((p) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { users: _users, ...rest } = p;
        return rest;
      });
    return makeProjectListChangedFrame(frame.hostId, projectedProjects);
  }

  if (frame.type === "session-project-changed") {
    // Phase 129 Plan 129-05 (D-7): host gate + identity gate on
    // session-project-changed. Pre-129 this frame passed through
    // unfiltered (fell to the L287 verbatim pass-through) — that's an
    // orthogonal host-visibility gap for a WS frame that carries a
    // hostId + identityKey. Fix it here as a Rule-2 correctness addition
    // alongside the identity-gate primary task.
    //
    // Wire-shape note: frame.hostId is a NUMBER on this frame (see
    // FrontendSessionProjectChangedFrameSchema — hostId: z.number()),
    // NOT a string like every other frame kind. String-coerce for the
    // host + identity gate lookups (both keyed on string hostIds).
    const hostIdStr = String(frame.hostId);
    if (!(await canUserSee(hostIdStr))) return null;
    if (!(await canUserSeeIdentity(frame.identityKey, hostIdStr))) {
      systemLogger.debug(
        "Phase 129: session-project-changed frame hidden by identity gate",
        {
          operation: "app_frame_filter_session_project_changed_hidden",
          userId,
          hostId: Number(hostIdStr),
          identityKey: frame.identityKey,
        },
      );
      return null;
    }
    return frame;
  }

  if (frame.type === "machine-changes") {
    // Host gate, then per entry: only things this person can see (the target's audience),
    // and notices only for the person they're for, once (see change-notices.ts):
    //   - refused / failed / unfiled: the person who asked, unless they've had it or the
    //     server is waiting on it for them right now (their answer is on its way);
    //   - stuck: whoever archived it — or, for an archive no person asked for, everyone
    //     who can see it — until one of their devices has claimed it;
    //   - taken (their agent archived with a project by someone else): the people it was
    //     theirs, once;
    //   - waiting / running / returning: everyone who can see it.
    // A move's destination hidden from them is named as hidden. Gate fields are stripped.
    if (!(await canUserSee(frame.hostId))) return null;
    const callerUsername = await getCallerUsername();
    const seen = (key: string) => {
      try {
        return ctx.noticeSeen?.(userId, frame.hostId, key) ?? false;
      } catch {
        return false;
      }
    };
    const canSee = (audience: string[] | null | undefined) =>
      audience === null || audience === undefined || callerUsername === null || audience.includes(callerUsername);
    const out: MachineChange[] = [];
    for (const raw of frame.changes as GatedMachineChange[]) {
      if (!canSee(raw.audience)) continue;
      const mine = raw.byUser !== undefined && raw.byUser === userId;
      // A person's pin is theirs alone: nobody else hears about it.
      if (raw.kind === "agent-pin" && raw.byUser !== undefined && !mine) continue;
      if (raw.state === "refused" || raw.state === "failed" || raw.state === "unfiled") {
        if (!mine || ctx.beingAsked?.(frame.hostId, raw.id) || seen(raw.id)) continue;
      } else if (raw.state === "stuck") {
        if (!(mine || raw.byUser === undefined) || seen(`${raw.id}:stuck`)) continue;
      } else if (raw.state === "taken") {
        // Their agent archived with a project by someone else: its people (the audience,
        // checked above), each once.
        if (mine || callerUsername === null || seen(raw.id)) continue;
      }
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { audience: _a, toAudience, cardAudience, byUser: _u, byAgent: _g, ...rest } = raw;
      const entry: MachineChange = { ...rest, mine };
      if (entry.to && !canSee(toAudience)) {
        entry.to = { ...(entry.to.pinned !== undefined ? { pinned: entry.to.pinned } : {}), hidden: true };
      }
      if (entry.card?.project && !canSee(cardAudience)) {
        // It lands in a project hidden from them: for them it's Conversations.
        entry.card = { ...entry.card, project: null };
      }
      out.push(entry);
    }
    return makeMachineChangesFrame(frame.hostId, out);
  }

  if (frame.type === "app-snapshot") {
    // Collect unique hostIds, check in parallel, filter the apps array.
    // Return a NEW frame (do not mutate the input). Empty result is still a
    // valid app-snapshot with apps: [] — proves the emit happened; frontend
    // renders empty state gracefully.
    const apps = frame.apps;
    const reported = frame.reportedHostIds;
    if (apps.length === 0 && (reported === undefined || reported.length === 0)) {
      return frame;
    }

    const uniqueHostIds = Array.from(
      new Set([...apps.map((a) => a.hostId), ...(reported ?? [])]),
    );
    const visibility = await Promise.all(
      uniqueHostIds.map(async (hid) => [hid, await canUserSee(hid)] as const),
    );
    const visible = new Set(
      visibility.filter(([, ok]) => ok).map(([hid]) => hid),
    );

    // Phase 130: per-app user gate on every survivor of the host filter.
    // Strip `users` from every app before emit (Phase 129 HIGH-1 mirror).
    const callerUsername = await getCallerUsername();
    const userVisible = apps.filter((a) => {
      if (!visible.has(a.hostId)) return false;
      if (!isAppVisibleToUser(a.users ?? null, callerUsername)) {
        systemLogger.debug("Phase 130: app-snapshot entry hidden by user gate", {
          operation: "app_frame_filter_app_snapshot_user_hidden",
          userId,
          hostId: Number(a.hostId),
          slug: a.slug,
        });
        return false;
      }
      return true;
    });
    // convo-scoped apps: owner identity gate, one resolve per unique
    // (host, owner) pair in the frame.
    const ownerKeys = Array.from(
      new Set(userVisible.filter((a) => a.owner).map((a) => `${a.hostId}\u0000${a.owner}`)),
    );
    const ownerOk = new Map(
      await Promise.all(
        ownerKeys.map(async (k) => {
          const [hid, owner] = k.split("\u0000");
          return [k, await canUserSeeIdentity(owner, hid)] as const;
        }),
      ),
    );
    const projectedApps: AppState[] = userVisible
      .filter((a) => !a.owner || ownerOk.get(`${a.hostId}\u0000${a.owner}`) === true)
      .map(stripAppUsers);
    // Only name hosts this user can see.
    return makeAppSnapshotFrame(
      projectedApps,
      reported === undefined ? undefined : reported.filter((hid) => visible.has(hid)),
    );
  }

  // Unmigrated frame types pass through verbatim (defense in depth). See file
  // header Contract.
  return frame;
}

// ---------------------------------------------------------------------------
// Production factory
// ---------------------------------------------------------------------------

export interface CreateAppFrameFilterDeps {
  resolveHostOwnerById: AppFrameFilterCtx["resolveHostOwnerById"];
  /**
   * Phase 129 Plan 129-05 (D-2, D-7): identity-name gate resolver injected
   * from starter.ts / fleet-status-server.ts. See `AppFrameFilterCtx`
   * JSDoc above for contract (fail-closed on throw; no cache in v1).
   */
  resolveIdentityGate: AppFrameFilterCtx["resolveIdentityGate"];
  /**
   * Phase 130: userId → Skynet username resolver for the project gate.
   * Injected from starter.ts / fleet-status-server.ts. See
   * `AppFrameFilterCtx.resolveCallerUsername` JSDoc for contract (fail-open
   * on null username or throw; no cache in v1 — DB round-trip only).
   * Optional so existing tests without the wiring degrade gracefully.
   */
  resolveCallerUsername?: AppFrameFilterCtx["resolveCallerUsername"];
  noticeSeen?: AppFrameFilterCtx["noticeSeen"];
  beingAsked?: AppFrameFilterCtx["beingAsked"];
  ttlMs?: number;
  /**
   * Test seam — inject a mock checkHostAccess without vi.mock. Production
   * callers (starter.ts / fleet-status-server.ts) omit this and get the
   * real host-resolver.checkHostAccess.
   */
  _checkHostAccess?: CheckHostAccessFn;
}

/**
 * Build a production-ready AppFrameFilter with an internal 30s TTL cache
 * scoped to the returned closure. Wire this into
 * `createSubscriptionRegistry({ appFrameFilter })` — the registry's async
 * fanOutApp path calls it per subscriber per app frame.
 */
export function createAppFrameFilter(
  deps: CreateAppFrameFilterDeps,
): AppFrameFilter {
  const cache = createAccessCache(deps.ttlMs ?? DEFAULT_TTL_MS);
  const check = deps._checkHostAccess ?? defaultCheckHostAccess;
  const resolveHostOwnerById = deps.resolveHostOwnerById;
  const resolveIdentityGate = deps.resolveIdentityGate;
  const resolveCallerUsername = deps.resolveCallerUsername;

  return async (frame, userId) => {
    return filterAppFrame(
      frame,
      {
        userId,
        resolveHostOwnerById,
        resolveIdentityGate,
        resolveCallerUsername,
        noticeSeen: deps.noticeSeen,
        beingAsked: deps.beingAsked,
      },
      cache,
      check,
    );
  };
}
