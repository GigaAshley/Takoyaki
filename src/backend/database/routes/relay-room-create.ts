/**
 * relay-room-create.ts — Phase 91 Plan 03.
 *
 * POST /relay-room/create — Express router module.
 * POST /relay-room/reach-check — the new-room picker's greying (relay isolation).
 *
 * Orchestrates the new-conversation modal's create flow:
 *   auth → validation → reach check → Matrix room creation with everyone
 *   invited → session materialization → response.
 *
 * ## STRIDE mitigations implemented here
 *
 * T-91-BE-01 (Spoofing): authenticateJWT middleware enforces JWT on every
 *   request. The same authManager.createAuthMiddleware() used by the sibling
 *   relay-room-participants.ts route.
 *
 * T-91-BE-02 (EoP): viewerMxid is derived server-side from userId (JWT) →
 *   users.mxid lookup. The request body never carries viewerMxid — a client
 *   cannot spoof identity. Refusing with 400 viewer_no_mxid when not found.
 *
 * T-91-BE-03 (DoS): MAX_PARTICIPANTS = 32 cap enforced BEFORE any Matrix
 *   call. Count is post-filter — a client submitting 100 invalid mxids only
 *   counts the valid fleet members.
 *
 * T-91-BE-04 (Tampering): Two-layer mxid defense:
 *   Layer 1 — MXID_RE grammar filter (drops malformed strings before DB).
 *   Layer 2 — fleet-registry filter (humans must be in users.mxid; agents
 *   accepted without DB gate since the identities table was dropped in Phase
 *   68 and agents live on-disk in relay.json; log every dropped mxid).
 *
 * T-91-BE-05 (Info Disclosure): response body is ONLY Skynet-owned
 *   identifiers { ok, roomId, sessionId, roomTitle }. Zero Matrix tokens.
 *
 * ## Room creation path (planner-locked)
 *
 * Uses createRoomAsUser(viewerMxid, ...) so the viewer is PL100 creator —
 * matches shape §Shape "A room is created on the relay via the user's own
 * relay identity". Alternate path (admin-owned createRoom) was rejected
 * because it attributes the room to @skynet-admin, which confuses per-user
 * notifications in Matrix clients.
 *
 * ## Invite policy (relay isolation)
 *
 * Everyone is invited in the create call itself, so a room is made with all
 * of them or not at all. Participants who can't reach each other are
 * refused with 409 { error: "unreachable", clashes } before anything is
 * made: by Takoyaki's own reach list, or by the relay when it disagrees
 * (clashes then empty).
 *
 * ## forceSave note (MUST NOT add here)
 *
 * materializeRelayRoomSession handles its own forceSave internally at
 * relay-room-sessions-store.ts:87. Do NOT add a redundant forceSave at this
 * route level — it would cause a double-flush with no benefit (the session
 * is already durable after materialize returns).
 *
 * ## Identities table (Phase 68 note)
 *
 * The identities table was dropped in Phase 68 per
 * shape-kill-identities-table.md. Agent mxids live on-disk in
 * ~/fleet/identities/<name>/relay.json. There is no database registry for
 * agents that this route can query. The fleet-registry helper therefore
 * only gates humanMxids against users.mxid; agentMxids pass registry
 * validation as long as they satisfy the MXID_RE grammar (Layer 1). Every
 * dropped human mxid is logged for triage.
 */

import type { AuthenticatedRequest } from "../../../types/index.js";
import express from "express";
import type { Request, Response } from "express";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { AuthManager } from "../../utils/auth-manager.js";
import { databaseLogger } from "../../utils/logger.js";
import { createRoomAsUser } from "../../matrix/matrix-admin-client.js";
import { assertNotOk } from "../../matrix/matrix-admin-narrow.js";
import { materializeRelayRoomSession } from "../../relay-sessions/relay-room-sessions-store.js";
import { frozenRooms } from "../../relay-isolation/index.js";
import { nameClashes } from "../../relay-isolation/frozen.js";
import { lookupHumansFromUsersTable } from "../../relay-room-stream/participants-classifier.js";

const router = express.Router();
const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();

/**
 * T-91-BE-03: Maximum participant count enforced BEFORE any Matrix call.
 * Post-filter count — only fleet-valid mxids count toward the cap.
 * Shape §What would make it wrong: "Two rapid clicks / spray".
 */
const MAX_PARTICIPANTS = 32;

/**
 * MXID grammar filter — T-91-BE-04 Layer 1.
 *
 * Matches Matrix client-server API §2.1.2 user-id format.
 * Inlined from matrix-admin-routes.ts L27 byte-for-byte (that constant is
 * not exported; inlining is option (b) from the plan — acceptable given the
 * export cascade would require touching matrix-admin-routes.ts, which is
 * outside this plan's file_modified list).
 */
const MXID_RE = /^@[a-z0-9._=/+-]{1,255}:[a-z0-9.-]{1,255}$/;

// ---------------------------------------------------------------------------
// lookupViewingUserMxid — M6: discriminated union return type.
//
// Distinguishes "user has no mxid" (viewer_no_mxid → 400) from
// "DB unavailable" (db_error → 500 service_unavailable). Previously both
// cases returned null and both mapped to 400 viewer_no_mxid, masking DB
// failures as user-configuration errors.
// ---------------------------------------------------------------------------

type ViewerMxidResult =
  | { ok: true; mxid: string }
  | { ok: false; reason: "no_mxid" | "db_error" };

async function lookupViewingUserMxid(userId: string): Promise<ViewerMxidResult> {
  try {
    const rows = (await db
      .select({ mxid: users.mxid })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)) as Array<{ mxid: string | null }>;
    const row = rows[0];
    if (row === undefined) return { ok: false, reason: "no_mxid" };
    if (typeof row.mxid === "string" && row.mxid.length > 0) {
      return { ok: true, mxid: row.mxid };
    }
    return { ok: false, reason: "no_mxid" };
  } catch (err) {
    databaseLogger.warn(
      "relay-room-create: lookupViewingUserMxid failed — DB unavailable",
      {
        operation: "relay_room_create_lookup_viewer_mxid_db_error",
        userId,
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    return { ok: false, reason: "db_error" };
  }
}

// ---------------------------------------------------------------------------
// loadFleetMxidRegistry — T-91-BE-04 Layer 2.
//
// Reads users.mxid (WHERE mxid IS NOT NULL) into the humans Set.
// Agents are NOT in a database table (Phase 68 dropped identities; agents
// live on-disk in relay.json). The agents key is therefore not used for
// filtering — only humanMxids are gated against the humans Set.
//
// Fail-closed: on DB error returns { humans: new Set() } which causes ALL
// humanMxids to be filtered out — better than "allow all" which would open
// the relay to arbitrary human mxid injection.
// ---------------------------------------------------------------------------

async function loadFleetMxidRegistry(): Promise<{ humans: Set<string> }> {
  try {
    const rows = db.$client
      .prepare(`SELECT mxid FROM users WHERE mxid IS NOT NULL AND mxid != ''`)
      .all() as Array<{ mxid: string }>;
    const humans = new Set(rows.map((r) => r.mxid));
    return { humans };
  } catch (err) {
    databaseLogger.warn(
      "relay-room-create: loadFleetMxidRegistry failed",
      {
        operation: "relay_room_create_registry_load_failed",
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    // Fail-closed: empty set causes all humanMxids to be rejected.
    return { humans: new Set() };
  }
}

// ---------------------------------------------------------------------------
// POST /create
// ---------------------------------------------------------------------------

/**
 * @openapi
 * /relay-room/create:
 *   post:
 *     summary: Create a new relay room, invite participants, and materialize the session row
 *     tags:
 *       - RelayRoom
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [roomName, humanMxids, agentMxids]
 *             properties:
 *               roomName:
 *                 type: string
 *                 description: Human-readable name (non-empty after trim)
 *               humanMxids:
 *                 type: array
 *                 items: { type: string }
 *               agentMxids:
 *                 type: array
 *                 items: { type: string }
 *     responses:
 *       201:
 *         description: Room created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 ok: { type: boolean, enum: [true] }
 *                 roomId: { type: string }
 *                 sessionId: { type: string }
 *                 roomTitle: { type: string }
 *       400:
 *         description: Validation error (see error field)
 *       401:
 *         description: Unauthenticated
 *       502:
 *         description: Downstream Matrix proxy failure
 */
/**
 * POST /relay-room/reach-check {picked, candidates} → {blockedBy}
 *
 * For the new-room picker: each candidate that can't reach the viewer or
 * someone already picked, with whom. Only accounts the viewer can reach
 * are answered (what the picker offers), so it can't be used to probe
 * who has access to which machine beyond that.
 */
router.post("/reach-check", authenticateJWT, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const body = (req.body ?? {}) as { picked?: unknown; candidates?: unknown };
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && MXID_RE.test(x)).slice(0, 500) : [];
  const viewer = await lookupViewingUserMxid(userId);
  if (!viewer.ok) return res.status(400).json({ ok: false, error: "viewer_no_mxid" });
  const reachable = (m: string) => frozenRooms.canReach(viewer.mxid, m) === true;
  const picked = [viewer.mxid, ...strings(body.picked).filter(reachable).slice(0, MAX_PARTICIPANTS)];
  const blockedBy: Record<string, string[]> = {};
  for (const c of strings(body.candidates)) {
    if (!reachable(c)) continue;
    const blockers = picked.filter((p) => p !== c && frozenRooms.canReach(c, p) === false);
    if (blockers.length > 0) blockedBy[c] = blockers;
  }
  return res.json({ ok: true, blockedBy });
});

router.post("/create", authenticateJWT, async (req: Request, res: Response) => {
  // M5: top-level try/catch so any unhandled synchronous throw (e.g. the direct
  // db.$client.prepare().get() at Step 12) returns a structured 500 rather than
  // leaving the request hanging. Error string is NOT leaked to the client.
  try {
    const userId = (req as AuthenticatedRequest).userId;

    // ─── Step 1: Validate body shape ─────────────────────────────────────
    const body = req.body as {
      roomName?: unknown;
      humanMxids?: unknown;
      agentMxids?: unknown;
    };

    if (
      typeof body.roomName !== "string" ||
      !Array.isArray(body.humanMxids) ||
      !Array.isArray(body.agentMxids)
    ) {
      return res.status(400).json({ ok: false, error: "invalid_body" });
    }

    // ─── Step 2: Trim + blank-name check ─────────────────────────────────
    const trimmed = body.roomName.trim();
    if (trimmed === "") {
      return res.status(400).json({ ok: false, error: "room_name_required" });
    }
    // L2: max-length guard — prevents 1MB room names landing in structured logs.
    if (trimmed.length > 256) {
      return res.status(400).json({ ok: false, error: "room_name_too_long" });
    }

    // ─── Step 3: MXID grammar filter — T-91-BE-04 Layer 1 ───────────────
    // H2: log every drop so operators can triage malformed client submissions.
    // Distinct op codes from the Layer-2 registry drops for easier log triage.
    const rawHumanMxids = (body.humanMxids as unknown[]).filter(
      (s): s is string => typeof s === "string",
    );
    const rawAgentMxids = (body.agentMxids as unknown[]).filter(
      (s): s is string => typeof s === "string",
    );

    let humanMxids = rawHumanMxids.filter((s) => MXID_RE.test(s));
    let agentMxids = rawAgentMxids.filter((s) => MXID_RE.test(s));

    for (const droppedMxid of rawHumanMxids.filter((s) => !MXID_RE.test(s))) {
      databaseLogger.warn(
        "relay-room-create: dropped invalid-grammar human mxid (Layer 1)",
        {
          operation: "relay_room_create_dropped_invalid_grammar_human_mxid",
          userId,
          droppedMxid,
          droppedCount: 1,
        },
      );
    }
    for (const droppedMxid of rawAgentMxids.filter((s) => !MXID_RE.test(s))) {
      databaseLogger.warn(
        "relay-room-create: dropped invalid-grammar agent mxid (Layer 1)",
        {
          operation: "relay_room_create_dropped_invalid_grammar_agent_mxid",
          userId,
          droppedMxid,
          droppedCount: 1,
        },
      );
    }

    // ─── Step 4: Fleet-registry filter — T-91-BE-04 Layer 2 ─────────────
    // Only human mxids are gated against users.mxid. Agent mxids pass
    // (identities table dropped Phase 68 — no DB registry for agents).
    const registry = await loadFleetMxidRegistry();

    const droppedHumans = humanMxids.filter((m) => !registry.humans.has(m));
    humanMxids = humanMxids.filter((m) => registry.humans.has(m));

    for (const droppedMxid of droppedHumans) {
      databaseLogger.warn(
        "relay-room-create: dropped non-fleet human mxid",
        {
          operation: "relay_room_create_dropped_non_fleet_mxid",
          userId,
          droppedMxid,
          reason: "not_in_fleet",
        },
      );
    }

    // ─── Step 5: Participant count cap — T-91-BE-03 ───────────────────────
    if (humanMxids.length + agentMxids.length > MAX_PARTICIPANTS) {
      return res
        .status(400)
        .json({ ok: false, error: "too_many_participants" });
    }

    // ─── Step 6: Zero-participant check ──────────────────────────────────
    if (humanMxids.length === 0 && agentMxids.length === 0) {
      return res.status(400).json({ ok: false, error: "no_participants" });
    }

    // ─── Step 7: Single-agent-only check (UX coherence — shape §Philosophy)
    if (humanMxids.length === 0 && agentMxids.length === 1) {
      return res
        .status(400)
        .json({ ok: false, error: "single_agent_disallowed" });
    }

    // ─── Step 8: Viewer mxid lookup — T-91-BE-02 ─────────────────────────
    // Derived server-side from JWT userId → users.mxid. Request body never
    // carries viewerMxid — impossible to spoof the room creator identity.
    // M6: discriminated union distinguishes DB error (500) from missing mxid (400).
    const viewerMxidResult = await lookupViewingUserMxid(userId);
    if (!viewerMxidResult.ok) {
      assertNotOk(viewerMxidResult);
      if (viewerMxidResult.reason === "db_error") {
        return res.status(500).json({ ok: false, error: "service_unavailable" });
      }
      return res.status(400).json({ ok: false, error: "viewer_no_mxid" });
    }
    const viewerMxid = viewerMxidResult.mxid;

    // M4: Remove viewerMxid from humanMxids server-side.
    // Matrix rejects the viewer's self-invite gracefully, but removing it here
    // avoids the unnecessary invite call and log line. The viewer is already
    // PL100 room creator via createRoomAsUser — no invite needed.
    humanMxids = humanMxids.filter((m) => m !== viewerMxid);

    // ─── Step 8b: Relay isolation — never create a room frozen from birth.
    // The picker greys out anyone who can't reach someone already picked;
    // this is the backstop.
    // Anyone the viewer can't reach is refused on that alone, and pairs are
    // only worked out among accounts the viewer can reach, so the answer never
    // says how accounts out of the viewer's reach relate to each other.
    const requested = [...humanMxids, ...agentMxids];
    const outOfReach = requested.filter((m) => frozenRooms.canReach(viewerMxid, m) === false);
    const clashes =
      outOfReach.length > 0
        ? outOfReach.map((m) => ({ a: viewerMxid, b: m }))
        : frozenRooms.clashesAmong([viewerMxid, ...requested]);
    if (clashes !== null && clashes.length > 0) {
      databaseLogger.info("relay-room-create: refused, participants can't reach each other", {
        operation: "relay_room_create_unreachable",
        userId,
        clashes: clashes.length,
      });
      const humans = await lookupHumansFromUsersTable();
      return res.status(409).json({
        ok: false,
        error: "unreachable",
        clashes: nameClashes(clashes, viewerMxid, humans),
      });
    }

    // ─── Step 9: Create room as the viewer, everyone invited at creation.
    // createRoomAsUser mints a per-user token via loginAsUser(viewerMxid) so
    // the viewer is PL100 creator — matches shape §Shape "via the user's own
    // relay identity". See file docblock for path-choice rationale.
    // Relay isolation: inviting at creation lets the relay refuse the whole
    // room, making nothing, when someone picked can't reach the others (it
    // may not have the latest reach list yet) — never a room with invites
    // quietly missing.
    const allInvitees = [...humanMxids, ...agentMxids];
    const roomResult = await createRoomAsUser(viewerMxid, {
      name: trimmed,
      preset: "private_chat",
      visibility: "private",
      invite: allInvitees,
    });

    if (!roomResult.ok) {
      assertNotOk(roomResult);
      if (roomResult.error === "unreachable") {
        databaseLogger.info("relay-room-create: refused by the relay, participants can't reach each other", {
          operation: "relay_room_create_unreachable_relay",
          userId,
        });
        return res.status(409).json({ ok: false, error: "unreachable", clashes: [] });
      }
      databaseLogger.warn(
        "relay-room-create: createRoomAsUser failed",
        {
          operation: "relay_room_create_room_failed",
          userId,
          downstreamStatus: roomResult.status,
          downstreamError: roomResult.error,
        },
      );
      return res.status(502).json({ ok: false, error: "proxy" });
    }

    const roomId = roomResult.roomId;

    // ─── Step 11: Materialize session row — D-14 schema-as-coordinator ───
    // Fast-path: inserts the relay_room_sessions row NOW so the sidebar entry
    // appears immediately without waiting for the observation loop's ~10s tick.
    // INSERT ... ON CONFLICT(user_id, room_id) DO NOTHING — idempotent with
    // the observation loop. forceSave is handled internally by
    // materializeRelayRoomSession at relay-room-sessions-store.ts:87.
    // Do NOT add a redundant forceSave here (see file docblock).
    try {
      await materializeRelayRoomSession(userId, roomId, trimmed);
    } catch (err) {
      databaseLogger.warn(
        "relay-room-create: materialize failed (observation-loop safety net will catch up)",
        {
          operation: "relay_room_create_materialize_failed",
          userId,
          roomId,
          error: err instanceof Error ? err.message : "unknown",
        },
      );
      // Swallow — observation-loop safety net (Phase 89-03) will materialize
      // on its next tick. A 500 here would discard the created room from the
      // user's perspective even though Matrix creation + invites succeeded.
    }

    // ─── Step 12: Look up sessionId for the response ──────────────────────
    // If materialize failed AND the observation loop hasn't caught up yet,
    // the row may be absent — sessionId is null in that case (L4 fix: null
    // is the canonical "absent" value; was "" which didn't communicate partial
    // state). Client can poll or rely on the sidebar refresh from /sessions/list.
    const sessionRow = db.$client
      .prepare(
        `SELECT id FROM relay_room_sessions WHERE user_id = ? AND room_id = ?`,
      )
      .get(userId, roomId) as { id?: string } | undefined;
    const sessionId: string | null = sessionRow?.id ?? null;

    // ─── Step 13: Structured success log — T-91-BE-06 audit trail ────────
    databaseLogger.info(
      "relay_room_create ok",
      {
        operation: "relay_room_create_ok",
        userId,
        roomId,
        // Counts exclude the room creator (viewer); creator is joined separately post-create.
        humansExclViewer: humanMxids.length,
        agentsExclViewer: agentMxids.length,
      },
    );

    // ─── Step 14: Response — T-91-BE-05 info-disclosure mitigation ───────
    // ONLY Skynet-owned identifiers. No Matrix response bodies, no tokens,
    // no admin creds. Shape §Shape "Response fields: ok, roomId, sessionId,
    // roomTitle".
    return res.status(201).json({
      ok: true,
      roomId,
      sessionId,
      roomTitle: trimmed,
    });
  } catch (err) {
    databaseLogger.warn(
      "relay-room-create: unhandled error in handler",
      {
        operation: "relay_room_create_unhandled_error",
        error: err instanceof Error ? err.message : "unknown",
      },
    );
    // Never leak error detail to client (T-91-BE-05 info-disclosure mitigation).
    if (!res.headersSent) {
      return res.status(500).json({ ok: false, error: "internal_error" });
    }
    return res;
  }
  },
);

export default router;
