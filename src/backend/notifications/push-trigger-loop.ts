/**
 * Phase 128 Plan 06 Task 1 — push-trigger-loop.
 *
 * The per-user always-on live-event pump. This is the LOAD-BEARING trigger
 * for every notification — without this loop, nothing fires.
 *
 * ## Why a new loop (not "bolt onto observation-loop")
 *
 * Skynet's existing observation-loop polls at 10s cadence per user; that
 * cadence is fine for "reconcile joined_rooms into relay_room_sessions"
 * but WAY too slow for the "you just got pinged" push signal. This loop
 * polls at LIVE_EVENT_POLL_INTERVAL_MS = 2s per user, mirroring the
 * relay-room-stream-server's fetchLive cadence. Concerns are cleanly
 * separated: observation-loop reconciles DB, push-trigger-loop dispatches
 * events. Both share `classifyRoom` (D-02), user enumeration (users WHERE
 * mxid IS NOT NULL), and the observation-loop's proven scheduler shape
 * (backoff ladder + in-flight guard + thundering-herd jitter).
 *
 * ## Design invariants (D-01..D-05)
 *
 * - D-01 per-event shape check: every event flows through `classifyRoom`
 *   at the moment of firing — we do NOT rely on any cached "is this room
 *   a DM" bit on the room-session row.
 * - D-02 classifier reuse: `classifyRoom` is called for every event that
 *   passes the earlier filter steps. Room-shape logic is NEVER re-derived
 *   in this file — the classifier is the single source of truth.
 * - D-03 per-event, not per-pair: fresh classifier lookup every time.
 *   Robustness beats efficiency here — if an agent uses a second DM room
 *   by mistake, notifications still land.
 * - D-04 only new agent-originated messages: four-step filter pipeline
 *   rejects (a) non-m.room.message events, (b) self-sent, (c) edits
 *   (m.relates_to.rel_type === "m.replace"), (d) non-harness_dm rooms.
 * - Relay rooms (rooms the classifier materializes into the sidebar) take
 *   the same first three filters, then mark the room for the user: any post
 *   lights its unread dot, a person's (not an agent's) also its envelope and
 *   a notification. The user's own post marks the room seen.
 * - D-05 honored-by-absence: this loop does NOT check whether the app is
 *   currently displaying the target room. D-05 explicitly marks that as
 *   best-effort/soft-signal; no plan implements it in v1.
 *
 * ## Cold-start policy (T-128-29 mitigation)
 *
 * On the FIRST tick for a room (empty cursor), we issue a `dir:"b"`
 * fetch via `fetchInitialCursor` and seed our forward cursor with the
 * returned `start` token — the position of the head event in the
 * backward-fetch's chunk (the newest boundary). Second tick onward uses
 * fetchLive (dir=f) from that anchored cursor for normal filter+dispatch
 * flow.
 *
 * Cold-start dispatches ONLY the backward-fetched messages whose
 * `origin_server_ts` is at or after the user's `coldStartCutoffMs` (the
 * moment the loop started for that user). At boot every existing message
 * predates the cutoff, so nothing replays — the T-128-29 guarantee. A
 * room first observed AFTER boot (e.g. an agent opens a brand-new DM) has
 * its first message as the head at observation time; without the
 * cutoff check that message would sit behind the anchor and never push.
 *
 * Why `start` and NOT `end` (M-8 fix — was the deploy-notification-replay
 * bug): Matrix `/messages` returns pagination tokens whose meaning depends
 * on direction. For dir=b, `end` points PAST the returned chunk in the
 * backward direction (i.e., FURTHER INTO HISTORY, older than the head) —
 * it's the "continue paginating backward" token. Using it as the
 * forward-pagination anchor caused the next dir=f fetch to include the
 * head event again, dispatching every DM room's head event as a fresh
 * push on every server restart. `start` from the same dir=b response
 * points to the head event's position and is the correct forward anchor;
 * the docstring in matrix-message-fetch.ts:74-75 codifies this:
 * "beforeEventId - `end` for dir=b, `start` for dir=f".
 *
 * Why the extra hop at all: a `dir:"f"` fetch with no `from` cursor
 * starts from the room's HISTORICAL start, not the head. Without the
 * backward-anchor hop, subsequent forward polls would replay every
 * historical message in every DM room as fresh pushes — the boot-time
 * push storm T-128-29 documented.
 *
 * ## Scheduler shape
 *
 * Mirrors `createObservationLoop` from observation-loop.ts:590-784:
 *   - PerUserState { userMxid, nextRunAt, backoffIndex, inFlight,
 *     cursorByRoom } — same shape, ADD cursorByRoom for Matrix cursors.
 *   - start(users) seeds each user with a jittered initial delay in
 *     [0, PUSH_TRIGGER_INITIAL_JITTER_MS).
 *   - scanTick iterates users; if !inFlight AND nextRunAt <= now, mark
 *     inFlight and dispatch runPushTriggerTick.
 *   - scheduleNext(ok=true) resets backoff + applies ±20% jitter for the
 *     next tick's delay; ok=false advances the backoff ladder.
 *   - stop() clears the map and cancels the scan timer.
 *
 * ## Never-throw contract
 *
 * runPushTriggerTick MUST NOT throw to the scheduler. Every I/O primitive
 * that could fail is caught locally; sendPushToUser failures are absorbed
 * to .warn (dropping a push is preferable to re-firing on next tick from
 * the same cursor, which would spam pushes for the same event). The
 * scheduler has a defense-in-depth catch mirroring observation-loop.ts:
 * 714-724 for contract violations.
 *
 * ## Deps injection
 *
 * Every I/O primitive is a field on PushTriggerLoopDeps. The boot-time
 * starter (Task 2) wires the concrete implementations; tests inject
 * vi.fn() stubs directly.
 */

import { databaseLogger } from "../utils/logger.js";
import { assertNotOk } from "../matrix/matrix-admin-narrow.js";
import type { AgentLabel } from "./resolve-agent-label.js";
import type {
  ClassifyRoomInput,
  ClassifyResult,
} from "../relay-sessions/observation-loop-classifier.js";

// ---------------------------------------------------------------------------
// Cadence + jitter + backoff constants
//
// Constants are re-declared locally rather than imported from
// relay-room-stream-server.ts (LIVE_EVENT_POLL_INTERVAL_MS) or
// observation-loop.ts (INITIAL_TICK_JITTER_MS + BACKOFF_LADDER_MS) so this
// module can evolve its cadence policy independently. Comments name the
// source pattern.
// ---------------------------------------------------------------------------

/**
 * Per-user cadence for the live-event pump. Matches
 * `LIVE_EVENT_POLL_INTERVAL_MS` in relay-room-stream-server.ts:122 — 2s
 * gives responsive "just got pinged" feel without hammering Synapse
 * (fleet math: ~100 users × 1 poll/2s = 50 req/s admin API budget).
 */
export const PUSH_TRIGGER_POLL_INTERVAL_MS = 2_000;

/**
 * Batch size for fetchLive per room per tick. Matches
 * `LIVE_EVENT_POLL_BATCH_SIZE` in relay-room-stream-server.ts:130 — small
 * enough to keep per-tick payloads bounded even under burst, large enough
 * to catch a typical multi-message flurry without spilling across ticks.
 */
export const PUSH_TRIGGER_BATCH_SIZE = 20;

/**
 * Boot-time first-tick spread window. Mirrors
 * `INITIAL_TICK_JITTER_MS` in observation-loop.ts:85 — 500ms is under
 * human perceptibility threshold while breaking the N-user lock-step
 * boot pattern that would otherwise thunder N admin API calls at Synapse
 * on the same 2s beat.
 */
export const PUSH_TRIGGER_INITIAL_JITTER_MS = 500;

/**
 * Backoff ladder for consecutive per-user tick failures. Same shape as
 * `BACKOFF_LADDER_MS` in observation-loop.ts:93-95 but tightened for the
 * 2s cadence — first backoff = one cadence-multiple, growing to a 60s
 * cap. Success at any step resets backoffIndex to 0.
 */
export const PUSH_TRIGGER_BACKOFF_LADDER_MS: readonly number[] = [
  2_000,
  8_000,
  15_000,
  30_000,
  60_000,
];

/**
 * How often the scheduler's wake-timer fires. Mirrors
 * SCHEDULER_SCAN_INTERVAL_MS in observation-loop.ts:120 — scan cadence
 * must be finer than tick cadence so backoff transitions fire promptly.
 * 500ms scan is fine for 2s tick cadence.
 */
const SCHEDULER_SCAN_INTERVAL_MS = 500;

// ---------------------------------------------------------------------------
// Per-user state
// ---------------------------------------------------------------------------

/**
 * Per-user scheduling state tracked by the loop. Mirrors PerUserState in
 * observation-loop.ts:594-599, PLUS `cursorByRoom` — the Matrix dir=f
 * `end` token per joined room so successive polls only see NEW events.
 */
export interface PerUserState {
  userMxid: string;
  nextRunAt: number; // ms since epoch
  backoffIndex: number;
  inFlight: boolean;
  /** roomId → Matrix `end` token (sinceToken) from the last fetchLive call. */
  cursorByRoom: Map<string, string>;
  /**
   * ms since epoch — set when the loop starts for this user. On a room's
   * cold-start, messages with `origin_server_ts` before this are history
   * (suppressed per T-128-29); messages at or after it are new and dispatch.
   */
  coldStartCutoffMs: number;
}

// ---------------------------------------------------------------------------
// Dep-injection interface — every I/O primitive the tick uses
// ---------------------------------------------------------------------------

/**
 * Matrix live-event fetch primitive. Byte-mirror of the fetchLive closure
 * in relay-room-stream-server.ts:1142-1154. Returns { ok:true, events,
 * nextSinceToken } on success; failure passes through the underlying
 * fetchRoomHistory error shape.
 */
export type FetchLiveResult =
  | { ok: true; events: readonly MatrixMessageEvent[]; nextSinceToken: string | null }
  | { ok: false; status: number; error: string };

/**
 * Minimal Matrix message event shape the loop needs. Kept intentionally
 * narrow so tests can construct events without importing the full
 * matrix-admin-client MatrixEvent type. Mirrors the runtime shape returned
 * by fetchRoomHistory (which itself filters to `type === "m.room.message"`).
 */
export interface MatrixMessageEvent {
  type: string;
  sender: string;
  event_id?: string;
  content?: {
    msgtype?: string;
    body?: string;
    filename?: string;
    "m.relates_to"?: { rel_type?: string; event_id?: string };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * Every I/O primitive runPushTriggerTick + the scheduler consume. Boot-time
 * starter wires the concrete implementations; tests inject vi.fn() stubs.
 */
export interface PushTriggerLoopDeps {
  /**
   * Poll for NEW events in a room since `sinceToken`. Passes through to
   * fetchRoomHistory({dir:"f", beforeEventId:sinceToken, count}). Empty
   * sinceToken on first call means "from the room's current head".
   */
  fetchLive(
    roomId: string,
    sinceToken: string,
    count: number,
  ): Promise<FetchLiveResult>;
  /**
   * Cold-start anchor primitive. Returns the room's CURRENT head token
   * (Matrix `start` from a `dir:"b", limit:1` fetch — the position of the
   * head event in the backward-fetch's chunk). This is the ONLY way to
   * seed a forward-cursor at the actual tail: a `dir:"f"` fetch with no
   * `from` starts from the room's HISTORICAL start, not the head, and
   * using its returned `end` would leave the cursor deep in history —
   * causing subsequent forward polls to replay historical events as fresh
   * pushes.
   *
   * Uses `start` and NOT `end` (M-8 fix — was the deploy-notification-
   * replay bug): `end` from a dir=b response points PAST the returned
   * chunk in the backward direction (older than the head), so seeding the
   * forward cursor with `end` re-includes the head event on the next dir=f
   * fetch. See push-trigger-loop.ts module docblock § Cold-start policy
   * for the full rationale.
   *
   * Returns `{ ok:true, sinceToken, events }` where sinceToken may be null
   * if Matrix omits `start` (empty room) and `events` are the up-to-`count`
   * newest m.room.message events in dir=b order (newest first). The loop
   * dispatches the ones newer than `coldStartCutoffMs`.
   */
  fetchInitialCursor(
    roomId: string,
    count: number,
  ): Promise<
    | { ok: true; sinceToken: string | null; events: readonly MatrixMessageEvent[] }
    | { ok: false; status: number; error: string }
  >;
  /** Enumerate a user's joined rooms via the Matrix admin API. */
  getUserJoinedRooms(mxid: string): Promise<
    | { ok: true; roomIds: string[] }
    | { ok: false; status: number; error: string }
  >;
  /** List a room's joined members. Passed to classifyRoom for D-02 check. */
  getRoomJoinedMembers(roomId: string): Promise<
    | { ok: true; memberMxids: string[]; total: number }
    | { ok: false; status: number; error: string }
  >;
  /**
   * D-02 room-shape classifier. Loop MUST call this per-event (D-03) — no
   * re-derivation. Trigger fires only if
   * `decision === "exclude" && reason === "harness_dm"`.
   */
  classifyRoom(input: ClassifyRoomInput): ClassifyResult;
  /** admin_rooms ignore list — passed into classifyRoom (D-13). */
  listAdminRooms(): Promise<string[]>;
  /** Agents-registry room id or null (fresh install). */
  getAgentsRegistryRoomId(): Promise<string | null>;
  /**
   * Resolve the members of the agents-registry room as a Set<mxid>. Loop
   * caller is expected to memoize this per-tick if desired — we call it
   * once per tick and reuse the result across all rooms.
   */
  getRegistryMembers(agentsRegistryRoomId: string): Promise<Set<string>>;
  /** The mxids of this instance's people (its users) — never agents. */
  listHumanMxids(): Promise<Set<string>>;
  /**
   * Dispatch a push notification for a qualifying event. Never-throws by
   * contract (T-128-09) — see push-sender.ts. This dep's I/O and prune
   * discipline are owned entirely by push-sender.
   */
  sendPushToUser(
    userId: string,
    payload: {
      title: string;
      subtitle: string | null;
      body: string;
      agentMxid: string;
      agentHostId: number | null;
      /** Set for a post in a relay room: the notification opens the room. */
      relayRoomId?: string;
    },
  ): Promise<void>;
  /**
   * Record the DM for the sidebar's DM mark (attention/dm-recorder.ts).
   * Called for every event that passes the filters and resolves to a host,
   * whether or not the user has notifications set up. Synchronous; a throw
   * is caught at the call site and never blocks the push.
   */
  recordDm(userId: string, agentHostId: number, agentMxid: string, dmAt: number): void;
  /**
   * Tell the user's open tabs about the notification, with its words, so a
   * tab can show it as a browser notification (attention/dm-recorder.ts).
   * Synchronous; a throw is caught at the call site and never blocks the push.
   */
  publishToTabs(
    userId: string,
    n: { notificationId: string; agentMxid: string; hostId: number; title: string; body: string },
  ): void;
  /** Compute the lock-screen preview body (D-07). Pure function. */
  derivePreviewText(event: MatrixMessageEvent): string;
  /**
   * Relay rooms (rooms that show in the user's sidebar). Someone else posted:
   * the room's unread dot, plus its envelope when `fromPerson` (a person, not
   * an agent). Synchronous; a throw is caught at the call site.
   */
  recordRoomPost?(userId: string, roomId: string, at: number, fromPerson: boolean): void;
  /**
   * The user posted in a room (from any app): everything up to then is seen.
   * Called for every room; a room without marks is left alone. Synchronous.
   */
  recordOwnRoomPost?(userId: string, roomId: string, at: number): void;
  /** Tell the user's open tabs a person posted in a room (browser notification). */
  publishRoomToTabs?(
    userId: string,
    n: { notificationId: string; roomId: string; title: string; body: string },
  ): void;
  /**
   * The words for a room notification: the poster's name and the room's
   * name (null when it has none). Never-throws.
   */
  resolveRoomLabel?(
    roomId: string,
    senderMxid: string,
    userId: string,
  ): Promise<{ senderName: string; roomName: string | null }>;
  /**
   * When the user joined the room (server time), or null when unknown. Used
   * on a room's first read, whose history can reach back before the user
   * was in it.
   */
  getUserJoinedAt?(roomId: string, userMxid: string): Promise<number | null>;
  /** Preview body for a post in a room ("sent a picture", a file's name, the text). */
  deriveRoomPreviewText?(event: MatrixMessageEvent): string;
  /**
   * Resolve the agent's name + role names for the notification, from the
   * box it lives on. Never-throws — falls back to the mxid local-part.
   */
  resolveAgentLabel(mxid: string, userId: string, hostId: number): Promise<AgentLabel>;
  /**
   * Resolve a sender mxid to the fleet hostId whose identity folder holds
   * this identity — this box first, then the user's peer boxes (agents on
   * other boxes DM the user through the same homeserver). `userId` scopes
   * the peer-box lookup to hosts the user can access. Never-throws —
   * returns null on any failure; the dispatch site drops the push when
   * null (see the dispatch block below).
   */
  resolveAgentHostId(mxid: string, userId: string): Promise<number | null>;
  /**
   * Clock-source dep — accepts an injected fake in tests (deterministic
   * jitter + scheduling). Production wire passes `() => Date.now()`.
   */
  now(): number;
}

// ---------------------------------------------------------------------------
// runPushTriggerTick — one tick, one user
// ---------------------------------------------------------------------------

/**
 * Result of a single tick. `ok:true` when the tick completed (with or
 * without pushes fired); `ok:false` when a top-level primitive failed
 * (joined_rooms fetch, or an uncaught throw somewhere in the body).
 */
export type PushTriggerTickResult =
  | { ok: true; roomsScanned: number; eventsFired: number }
  | { ok: false; reason: string };

/**
 * Run one push-trigger tick for a single user. Never throws. All errors
 * are caught locally, logged at .warn, and result in either a skipped-room
 * or a `{ ok:false, reason }` return so the scheduler can advance the
 * backoff ladder appropriately.
 *
 * Filter pipeline (per event, in order):
 *   1. event.type === "m.room.message"                     (D-04)
 *   2. event.sender !== userMxid                           (D-04 no self-push)
 *   3. content["m.relates_to"]?.rel_type !== "m.replace"   (D-04 no edits)
 *   4. classifyRoom → "materialize" (a relay room): handleRoomPost;
 *      otherwise must be decision === "exclude"
 *      AND reason === "harness_dm"                          (D-02, D-01, D-03)
 *
 * Cold-start policy (M-1 review-fix): on the FIRST tick for a room (no
 * cursor entry), we issue a `dir:"b"` fetch via fetchInitialCursor to
 * anchor at the room's CURRENT head and seed state.cursorByRoom with the
 * returned `start` token. Only fetched messages at or after
 * state.coldStartCutoffMs are dispatched — prevents boot-time push storm
 * (T-128-29 mitigation) while still pushing the first message of a room
 * created after boot. Second tick onward uses fetchLive (dir=f) from the
 * anchored cursor. Do NOT call fetchLive on cold-start —
 * dir=f from an empty cursor starts from the room's HISTORICAL start,
 * not the head, and would replay history as fresh pushes on the second
 * tick.
 */
export async function runPushTriggerTick(
  userId: string,
  state: PerUserState,
  deps: PushTriggerLoopDeps,
): Promise<PushTriggerTickResult> {
  const userMxid = state.userMxid;

  try {
    // Step 1: fetch joined rooms for this user.
    const joinedResult = await deps.getUserJoinedRooms(userMxid);
    if (!joinedResult.ok) {
      assertNotOk(joinedResult);
      databaseLogger.debug(
        "[phase-128] push-trigger tick — joined_rooms fetch failed",
        {
          operation: "push_trigger_tick_joined_rooms_failed",
          userId,
          userMxid,
          status: joinedResult.status,
          error: joinedResult.error,
        },
      );
      return { ok: false, reason: "joined_rooms_fetch_failed" };
    }
    const joinedRoomIds = joinedResult.roomIds;

    // Step 2: load classification helpers ONCE per tick — the classifier
    // needs the admin-rooms ignore list + agents-registry members for
    // every room, and these lookups are shared across all rooms this
    // user has joined.
    const adminRoomIds = new Set<string>(await safeListAdminRooms(deps));
    const registryLookup = await safeGetAgentsRegistryRoomId(deps);
    const agentsRegistryRoomId = registryLookup.ok ? registryLookup.roomId : null;
    let agentsInRegistry: Set<string> = new Set();
    // Whether we know who the agents are. Without that, every agent would
    // look like a person in a relay room (and notify), so the tick stops
    // before touching any room and retries — nothing is skipped past.
    let agentsKnown = registryLookup.ok;
    if (agentsRegistryRoomId !== null) {
      try {
        agentsInRegistry = await deps.getRegistryMembers(agentsRegistryRoomId);
      } catch (err) {
        agentsKnown = false;
        databaseLogger.warn(
          "[phase-128] push-trigger tick — getRegistryMembers failed, classifier will see empty registry",
          {
            operation: "push_trigger_tick_registry_members_failed",
            userId,
            error: err instanceof Error ? err.message : "unknown",
          },
        );
        agentsInRegistry = new Set();
      }
    }
    let humans: Set<string> = new Set();
    try {
      humans = await deps.listHumanMxids();
    } catch {
      humans = new Set();
    }

    if (!agentsKnown) {
      databaseLogger.warn("push-trigger tick — agents unknown, tick deferred", {
        operation: "push_trigger_tick_agents_unknown",
        userId,
      });
      return { ok: false, reason: "agents_registry_unknown" };
    }

    // A room the user is no longer in forgets its cursor, so a rejoin starts
    // from the room's head instead of replaying what was posted meanwhile.
    const joinedSet = new Set(joinedRoomIds);
    for (const roomId of [...state.cursorByRoom.keys()]) {
      if (!joinedSet.has(roomId)) state.cursorByRoom.delete(roomId);
    }

    // Step 3: for each joined room, fetchLive from the cursor, filter, dispatch.
    let eventsFired = 0;
    for (const roomId of joinedRoomIds) {
      const isColdStart = !state.cursorByRoom.has(roomId);

      // Cold-start branch: anchor at the room's CURRENT head via a
      // backward-fetch, seeding the forward cursor with the response's
      // `start` token (position of the head event). Do NOT call fetchLive
      // here — dir=f with no `from` starts from the room's HISTORICAL
      // start, and the next dir=f poll would dispatch every subsequent
      // historical event as a fresh push.
      //
      // Do NOT use `end` from the backward-fetch either (M-8 fix — was
      // the deploy-notification-replay bug): `end` from dir=b points PAST
      // the returned chunk in the backward direction (older than the
      // head), so seeding the forward cursor with `end` re-includes the
      // head event on the next dir=f fetch. See module docblock
      // § Cold-start policy for the full rationale.
      let events: readonly MatrixMessageEvent[];
      let nextCursor: string | null;
      if (isColdStart) {
        const initialResult = await deps.fetchInitialCursor(
          roomId,
          PUSH_TRIGGER_BATCH_SIZE,
        );
        if (!initialResult.ok) {
          assertNotOk(initialResult);
          // Do NOT set a cursor — subsequent ticks retry the same
          // cold-start hop with a fresh call. Same discipline as
          // fetchLive-failure retry.
          databaseLogger.debug(
            "[phase-128] push-trigger tick — fetchInitialCursor failed, cold-start deferred",
            {
              operation: "push_trigger_tick_cold_start_fetch_failed",
              userId,
              roomId,
              status: initialResult.status,
              error: initialResult.error,
            },
          );
          continue;
        }
        // Empty room (Matrix omitted `start`) — mark seen-but-empty with
        // a "" sentinel so the next tick's has()-check treats this as
        // warm. Next tick's fetchLive with "" will fetch from the room's
        // historical start — but since the room is empty, there's
        // nothing to dispatch.
        nextCursor = initialResult.sinceToken ?? "";
        // Only messages sent since the loop started are new (T-128-29).
        // A missing timestamp is treated as history. Reverse the dir=b
        // chunk so dispatch runs oldest → newest like fetchLive.
        events = initialResult.events
          .filter(
            (e) =>
              typeof e.origin_server_ts === "number" &&
              e.origin_server_ts >= state.coldStartCutoffMs,
          )
          .reverse();
        databaseLogger.debug(
          "[phase-128] push-trigger tick — cold-start anchored at current head",
          {
            operation: "push_trigger_tick_cold_start_anchored",
            userId,
            roomId,
            hasSinceToken: initialResult.sinceToken !== null,
            eventsSinceCutoff: events.length,
          },
        );
      } else {
        const cursor = state.cursorByRoom.get(roomId) ?? "";
        const liveResult = await deps.fetchLive(
          roomId,
          cursor,
          PUSH_TRIGGER_BATCH_SIZE,
        );
        if (!liveResult.ok) {
          assertNotOk(liveResult);
          // Do NOT advance the cursor — subsequent ticks retry the same
          // range with the fresh cursor. T-128-32 mitigation.
          databaseLogger.debug(
            "[phase-128] push-trigger tick — fetchLive failed, skipping room, cursor NOT advanced",
            {
              operation: "push_trigger_tick_fetch_live_failed",
              userId,
              roomId,
              status: liveResult.status,
              error: liveResult.error,
            },
          );
          continue;
        }
        events = liveResult.events;
        nextCursor = liveResult.nextSinceToken;
      }

      // Fetch member list ONCE per room-per-tick, only when there ARE
      // events to process. Passed to classifyRoom for D-02.
      let membersResult: Awaited<
        ReturnType<typeof deps.getRoomJoinedMembers>
      > | null = null;
      if (events.length > 0) {
        membersResult = await deps.getRoomJoinedMembers(roomId);
      }

      // When the user joined this room — read once, only if a first read of
      // a relay room has posts to judge (see the room branch below).
      let joinedAt: number | null | undefined;

      for (const event of events) {
        // ─── Filter Step 1: type === "m.room.message" ─────────────────
        // Defense-in-depth: fetchRoomHistory already filters, but a
        // direct caller of runPushTriggerTick could bypass that layer.
        if (event.type !== "m.room.message") {
          continue;
        }
        // ─── Filter Step 2: sender !== userMxid ───────────────────────
        // D-04 no self-push: the user's own outbound (from any device)
        // never fires a push to their phone.
        if (event.sender === userMxid) {
          // ...but the user's own post in a room means they've seen it.
          if (deps.recordOwnRoomPost && typeof event.origin_server_ts === "number") {
            try {
              deps.recordOwnRoomPost(userId, roomId, event.origin_server_ts);
            } catch (err) {
              databaseLogger.warn("push-trigger tick — recordOwnRoomPost failed", {
                operation: "push_trigger_tick_record_own_room_post_failed",
                userId,
                roomId,
                eventId: event.event_id,
                error: err instanceof Error ? err.message : "unknown",
              });
            }
          }
          continue;
        }
        // ─── Filter Step 3: not an edit ───────────────────────────────
        // D-04: edits (m.replace relations) don't fire — the original
        // message already pushed; re-firing on edit is spam.
        const relatesTo = event.content?.["m.relates_to"];
        if (
          relatesTo !== undefined &&
          relatesTo !== null &&
          typeof relatesTo === "object" &&
          "rel_type" in relatesTo &&
          relatesTo.rel_type === "m.replace"
        ) {
          continue;
        }
        // ─── Filter Step 4: classifyRoom → harness_dm ─────────────────
        // D-02: room-shape decision delegated to the existing classifier.
        // We call this per-event (D-03) — never re-derive shape logic.
        if (membersResult === null || !membersResult.ok) {
          // Members fetch failed — cannot classify. Skip this event
          // (and every other event in this room's batch).
          databaseLogger.debug(
            "[phase-128] push-trigger tick — getRoomJoinedMembers failed, skipping events",
            {
              operation: "push_trigger_tick_members_failed",
              userId,
              roomId,
              status: membersResult?.ok === false ? membersResult.status : null,
              error: membersResult?.ok === false ? membersResult.error : null,
            },
          );
          break;
        }
        // Membership is read NOW, but the sender was a member when it
        // sent the event. An agent that DMs and then archives itself is
        // deactivated (which parts it from every room, the agents-registry
        // room included) before the folder move — often before this loop
        // observes the DM. Classifying against current membership would
        // then see a solo room and drop its final message. When the sender
        // has left and is a fleet agent identity (live or archived, on this
        // box or a peer — that is exactly what resolveAgentHostId probes),
        // classify against the
        // room as it was when the event was sent: current members plus the
        // sender, with the sender counted as a registry agent.
        let departedSenderHostId: number | null = null;
        if (!membersResult.memberMxids.includes(event.sender)) {
          try {
            departedSenderHostId = await deps.resolveAgentHostId(event.sender, userId);
          } catch {
            departedSenderHostId = null;
          }
        }
        const decision = deps.classifyRoom(
          departedSenderHostId === null
            ? {
                userMxid,
                roomId,
                memberMxids: membersResult.memberMxids,
                memberCount: membersResult.total,
                isRoomInAdminList: adminRoomIds.has(roomId),
                agentsInRegistry,
                humans,
              }
            : {
                userMxid,
                roomId,
                memberMxids: [...membersResult.memberMxids, event.sender],
                memberCount: membersResult.total + 1,
                isRoomInAdminList: adminRoomIds.has(roomId),
                agentsInRegistry: new Set([...agentsInRegistry, event.sender]),
                humans,
              },
        );
        // A room that shows in the user's sidebar: the dot for any post,
        // and a notification for a person's.
        if (decision.decision === "materialize") {
          // A room's first read can reach back before the user joined it
          // (e.g. they were just added): only posts since they joined count.
          if (isColdStart) {
            if (joinedAt === undefined) {
              try {
                joinedAt = deps.getUserJoinedAt ? await deps.getUserJoinedAt(roomId, userMxid) : null;
              } catch {
                joinedAt = null;
              }
            }
            const ts = event.origin_server_ts;
            if (joinedAt === null || typeof ts !== "number" || ts < joinedAt) {
              databaseLogger.debug("push-trigger tick — room post from before the user joined, skipped", {
                operation: "push_trigger_tick_room_post_before_join",
                userId,
                roomId,
                eventId: event.event_id,
                joinedAt,
              });
              continue;
            }
          }
          const fromPerson =
            departedSenderHostId === null && !agentsInRegistry.has(event.sender);
          if (await handleRoomPost(userId, roomId, event, fromPerson, deps)) eventsFired++;
          continue;
        }
        if (decision.decision !== "exclude" || decision.reason !== "harness_dm") {
          databaseLogger.debug(
            "[phase-128] push-trigger tick — event excluded by classifier",
            {
              operation: "push_trigger_tick_event_excluded",
              userId,
              roomId,
              decision: decision.decision,
              reason: decision.reason,
            },
          );
          continue;
        }

        // ─── Dispatch: all four filters passed ─────────────────────────
        // Compute title + body + agentHostId, dispatch through push-sender.
        // sendPushToUser is never-throws by contract (T-128-09), but wrap
        // in try/catch as defense-in-depth. Absorb failures — dropping a
        // push is preferable to re-firing on next tick (which would spam
        // the same event).
        //
        // agentHostId null → drop the push. The frontend tap needs a
        // valid hostId to route to the harness view deterministically
        // (shape-notifications-to-harness.md § Philosophy). The classifier
        // gate is registry membership, not host locality, so the resolver
        // covers peer boxes too; null means no accessible host holds the
        // identity folder. Log at .warn so ops sees the miss.
        try {
          const body = deps.derivePreviewText(event);
          const agentHostId =
            departedSenderHostId ?? (await deps.resolveAgentHostId(event.sender, userId));
          if (agentHostId === null) {
            databaseLogger.warn(
              "[phase-128] push-trigger tick — resolveAgentHostId returned null, push dropped",
              {
                operation: "push_trigger_tick_no_host_id",
                userId,
                roomId,
                eventId: event.event_id,
                agentMxid: event.sender,
              },
            );
            continue;
          }
          // Sidebar DM mark — independent of the push, so a mark is never
          // lost to a Telegram failure (or to the user not having Telegram).
          try {
            const dmAt =
              typeof event.origin_server_ts === "number" ? event.origin_server_ts : deps.now();
            deps.recordDm(userId, agentHostId, event.sender, dmAt);
          } catch (err) {
            databaseLogger.warn(
              "push-trigger tick — recordDm failed, sidebar DM mark not set",
              {
                operation: "push_trigger_tick_record_dm_failed",
                userId,
                roomId,
                eventId: event.event_id,
                error: err instanceof Error ? err.message : "unknown",
              },
            );
          }
          // The label is read from the box the agent lives on, so it
          // needs agentHostId first.
          const label = await deps.resolveAgentLabel(event.sender, userId, agentHostId);
          try {
            deps.publishToTabs(userId, {
              notificationId: event.event_id ?? `${roomId}:${String(event.origin_server_ts ?? deps.now())}`,
              agentMxid: event.sender,
              hostId: agentHostId,
              title: label.name,
              body,
            });
          } catch (err) {
            databaseLogger.warn(
              "push-trigger tick — publishToTabs failed, no browser notification",
              {
                operation: "push_trigger_tick_publish_tabs_failed",
                userId,
                roomId,
                eventId: event.event_id,
                error: err instanceof Error ? err.message : "unknown",
              },
            );
          }
          await deps.sendPushToUser(userId, {
            title: label.name,
            subtitle: null,
            body,
            agentMxid: event.sender,
            agentHostId,
          });
          eventsFired++;
        } catch (err) {
          databaseLogger.warn(
            "[phase-128] push-trigger tick — sendPushToUser dispatch failed, event dropped",
            {
              operation: "push_trigger_tick_dispatch_failed",
              userId,
              roomId,
              eventId: event.event_id,
              error: err instanceof Error ? err.message : "unknown",
            },
          );
        }
      }

      // Advance cursor AFTER processing the batch — only when fetch was ok.
      if (nextCursor !== null) {
        state.cursorByRoom.set(roomId, nextCursor);
      }
    }

    return { ok: true, roomsScanned: joinedRoomIds.length, eventsFired };
  } catch (err) {
    // Defense-in-depth catch — the body above should never throw, but a
    // dep injecting an unexpected primitive could. Log at .warn and let
    // the scheduler advance backoff.
    databaseLogger.warn(
      "[phase-128] push-trigger tick — unexpected throw (contract violation)",
      {
        operation: "push_trigger_tick_threw",
        userId,
        userMxid,
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    return { ok: false, reason: "tick_threw" };
  }
}

// ---------------------------------------------------------------------------
// Relay rooms — a post in a room that shows in the user's sidebar
// ---------------------------------------------------------------------------

/**
 * Mark the room for the user and, for a person's post, notify them (the
 * envelope, the browser notification and Telegram). Returns true iff a
 * notification went out. Never throws.
 */
async function handleRoomPost(
  userId: string,
  roomId: string,
  event: MatrixMessageEvent,
  fromPerson: boolean,
  deps: PushTriggerLoopDeps,
): Promise<boolean> {
  const at = typeof event.origin_server_ts === "number" ? event.origin_server_ts : deps.now();
  try {
    deps.recordRoomPost?.(userId, roomId, at, fromPerson);
  } catch (err) {
    databaseLogger.warn("push-trigger tick — recordRoomPost failed, room mark not set", {
      operation: "push_trigger_tick_record_room_post_failed",
      userId,
      roomId,
      eventId: event.event_id,
      error: err instanceof Error ? err.message : "unknown",
    });
  }
  if (!fromPerson) return false;
  try {
    const label = deps.resolveRoomLabel
      ? await deps.resolveRoomLabel(roomId, event.sender, userId)
      : { senderName: event.sender, roomName: null };
    const title = label.roomName ? `${label.senderName} · ${label.roomName}` : label.senderName;
    const body = (deps.deriveRoomPreviewText ?? deps.derivePreviewText)(event);
    const notificationId = event.event_id ?? `${roomId}:${String(at)}`;
    try {
      deps.publishRoomToTabs?.(userId, { notificationId, roomId, title, body });
    } catch (err) {
      databaseLogger.warn("push-trigger tick — publishRoomToTabs failed, no browser notification", {
        operation: "push_trigger_tick_publish_room_tabs_failed",
        userId,
        roomId,
        eventId: event.event_id,
        error: err instanceof Error ? err.message : "unknown",
      });
    }
    await deps.sendPushToUser(userId, {
      title,
      subtitle: null,
      body,
      agentMxid: event.sender,
      agentHostId: null,
      relayRoomId: roomId,
    });
    databaseLogger.info("push-trigger tick — room post notified", {
      operation: "push_trigger_tick_room_notified",
      userId,
      roomId,
      eventId: event.event_id,
      senderMxid: event.sender,
    });
    return true;
  } catch (err) {
    databaseLogger.warn("push-trigger tick — room notification failed, event dropped", {
      operation: "push_trigger_tick_room_notify_failed",
      userId,
      roomId,
      eventId: event.event_id,
      error: err instanceof Error ? err.message : "unknown",
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Helpers — best-effort classifier prerequisites
// ---------------------------------------------------------------------------

async function safeListAdminRooms(deps: PushTriggerLoopDeps): Promise<string[]> {
  try {
    return await deps.listAdminRooms();
  } catch (err) {
    databaseLogger.warn(
      "[phase-128] push-trigger tick — listAdminRooms failed, classifier will see empty admin-rooms list",
      {
        operation: "push_trigger_tick_list_admin_rooms_failed",
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    return [];
  }
}

async function safeGetAgentsRegistryRoomId(
  deps: PushTriggerLoopDeps,
): Promise<{ ok: true; roomId: string | null } | { ok: false }> {
  try {
    return { ok: true, roomId: await deps.getAgentsRegistryRoomId() };
  } catch (err) {
    databaseLogger.warn(
      "[phase-128] push-trigger tick — getAgentsRegistryRoomId failed",
      {
        operation: "push_trigger_tick_get_agents_registry_failed",
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// createPushTriggerLoop — per-user scheduler with backoff + in-flight guard
// ---------------------------------------------------------------------------

export interface PushTriggerLoopOptions {
  jitter?: boolean;
  rng?: () => number;
}

export interface PushTriggerLoopScheduler {
  start(users: Array<{ userId: string; userMxid: string }>): void;
  stop(): void;
  /**
   * Test-only escape hatch — returns the internal per-user state Map
   * (LIVE reference, not a copy) so scoped tests can assert on
   * scheduling shape (nextRunAt jitter distribution, backoffIndex).
   * Named with the double-underscore convention used by
   * observation-loop.ts's `__resetAgentsRegistryMembersCacheForTests`.
   */
  __getPerUserStateForTests(): Map<string, PerUserState>;
}

/**
 * Build a scheduler that runs runPushTriggerTick per-user on a ~2s cadence
 * with backoff ladder + per-user in-flight guard. Mirror of
 * createObservationLoop from observation-loop.ts:636-784.
 *
 * Per-user isolation (D-04 analog): each user has independent nextRunAt +
 * backoffIndex + inFlight + cursorByRoom; a failing tick for user A
 * cannot delay or block user B's tick.
 */
export function createPushTriggerLoop(
  deps: PushTriggerLoopDeps,
  options: PushTriggerLoopOptions = {},
): PushTriggerLoopScheduler {
  const perUserState = new Map<string, PerUserState>();
  let scanTimer: ReturnType<typeof setInterval> | null = null;
  const jitterEnabled = options.jitter !== false;
  const rng = options.rng ?? Math.random;

  function scheduleNext(userId: string, ok: boolean): void {
    const state = perUserState.get(userId);
    if (!state) return;
    if (ok) {
      if (state.backoffIndex !== 0) {
        databaseLogger.debug(
          "[phase-128] push-trigger — backoff reset on success",
          {
            operation: "push_trigger_backoff_reset",
            userId,
            previousBackoffIndex: state.backoffIndex,
          },
        );
      }
      state.backoffIndex = 0;
      // ±20% jitter on per-tick success — mirrors observation-loop.ts:
      // 661-668. Without this, N users lock-step-fire against Synapse
      // every 2s forever after boot.
      const jitterMultiplier = jitterEnabled ? 0.9 + rng() * 0.2 : 1.0;
      state.nextRunAt =
        deps.now() +
        Math.floor(PUSH_TRIGGER_POLL_INTERVAL_MS * jitterMultiplier);
    } else {
      const previousIndex = state.backoffIndex;
      state.backoffIndex = Math.min(
        state.backoffIndex + 1,
        PUSH_TRIGGER_BACKOFF_LADDER_MS.length - 1,
      );
      const delayMs = PUSH_TRIGGER_BACKOFF_LADDER_MS[state.backoffIndex];
      state.nextRunAt = deps.now() + delayMs;
      databaseLogger.debug(
        "[phase-128] push-trigger — backoff advanced on failure",
        {
          operation: "push_trigger_backoff_advance",
          userId,
          previousBackoffIndex: previousIndex,
          nextBackoffIndex: state.backoffIndex,
          delayMs,
        },
      );
    }
  }

  function scanTick(): void {
    const now = deps.now();
    for (const [userId, state] of perUserState.entries()) {
      if (state.nextRunAt > now) continue;
      if (state.inFlight) {
        databaseLogger.debug(
          "[phase-128] push-trigger — tick skipped, prior tick still in flight",
          {
            operation: "push_trigger_tick_skipped_inflight",
            userId,
          },
        );
        continue;
      }
      state.inFlight = true;
      runPushTriggerTick(userId, state, deps)
        .then((result) => {
          scheduleNext(userId, result.ok);
        })
        .catch((err) => {
          // Defense-in-depth — runPushTriggerTick's contract is no-throw.
          databaseLogger.error(
            "[phase-128] push-trigger — tick threw unexpectedly (contract violation)",
            err,
            {
              operation: "push_trigger_tick_threw_scheduler",
              userId,
            },
          );
          scheduleNext(userId, false);
        })
        .finally(() => {
          const finalState = perUserState.get(userId);
          if (finalState) {
            finalState.inFlight = false;
          }
        });
    }
  }

  function start(users: Array<{ userId: string; userMxid: string }>): void {
    if (scanTimer !== null) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    perUserState.clear();
    const now = deps.now();
    for (const { userId, userMxid } of users) {
      // Thundering-herd defense: spread each user's FIRST tick uniformly
      // across [now, now + PUSH_TRIGGER_INITIAL_JITTER_MS). Mirrors
      // observation-loop.ts:744-757.
      const initialDelayMs = jitterEnabled
        ? Math.floor(rng() * PUSH_TRIGGER_INITIAL_JITTER_MS)
        : 0;
      perUserState.set(userId, {
        userMxid,
        nextRunAt: now + initialDelayMs,
        backoffIndex: 0,
        inFlight: false,
        cursorByRoom: new Map(),
        coldStartCutoffMs: now,
      });
    }
    databaseLogger.info("[phase-128] push-trigger loop start", {
      operation: "push_trigger_loop_start",
      userCount: users.length,
    });
    scanTimer = setInterval(scanTick, SCHEDULER_SCAN_INTERVAL_MS);
  }

  function stop(): void {
    if (scanTimer !== null) {
      clearInterval(scanTimer);
      scanTimer = null;
    }
    perUserState.clear();
    databaseLogger.info("[phase-128] push-trigger loop stop", {
      operation: "push_trigger_loop_stop",
    });
  }

  function __getPerUserStateForTests(): Map<string, PerUserState> {
    return perUserState;
  }

  return { start, stop, __getPerUserStateForTests };
}
