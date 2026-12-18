/**
 * POST /conversation-search — Phase 122 Plan 122-02 Task 2.
 *
 * Content-search across the caller's SSH+autoTmux hosts. Each host keeps an
 * index of the words its conversations show — each live and archived
 * agent's own history file, the same file its conversation view shows
 * (search-index-host.ts, shape-search-index). Per host: bring the index up to
 * the moment, ask it for the query, re-check each match against the words the
 * bubble displays. One row per identity. Returns a mtime-sorted paginated
 * slice of results with per-hit windowed snippets.
 *
 * REQUEST BODY:
 *   { query: string, offset?: number, limit?: number }
 *
 * RESPONSE:
 *   { results: ConversationSearchResult[], hasMore: boolean }
 *
 * RESULT ROW (11 fields — locked by Phase 122 must_haves.truths):
 *   transcriptPath    — absolute path to the matched JSONL on the host
 *   transcriptMtime   — mtime in milliseconds since epoch
 *   identityKey       — the fleet identity name (from listIdentity*Keys)
 *   hostId            — hosts.id column
 *   hostName          — hosts.name (or hosts.ip fallback)
 *   aiTitle           — deferred (null until follow-up per plan Task 2
 *                       action item 7; frontend falls back to identityKey)
 *   snippet           — pre-windowed ±80-char text around the query match
 *   hitStart          — char offset of match inside snippet (or -1 on fallback)
 *   hitLength         — length of match (or 0 on fallback)
 *   isArchived        — true iff the agent is only in
 *                       ~/fleet/identities-archive/ (live wins)
 *   tmuxSessionName   — the tmux session name to attach to when opening this
 *                       conversation. By convention, fleet identity directory
 *                       names ARE the tmux session names (case-preserving),
 *                       and sessionMatchKey(name).toLowerCase() === identityKey.
 *                       For live identities the value equals identityKey; for
 *                       archived identities the tmux session may no longer
 *                       exist on the host, but the frontend needs the field
 *                       (for the "coming soon" alert path the value is unused;
 *                       for the live path it feeds openTab's
 *                       targetTmuxSession option). Added by Plan 122-03 Task 1
 *                       forward-patch so AppShell.tsx's onSearchResultOpenActive
 *                       can call openTab(host, "terminal", undefined,
 *                       { targetTmuxSession: result.tmuxSessionName, ... }).
 *
 * SECURITY DISPOSITIONS (Phase 122 plan threat register):
 *   T-122-01 (Tampering, shell-injection):
 *     The query travels inside a JSON request on the indexer's stdin; the
 *     command line is a fixed loader. The index takes it as a quoted phrase
 *     (or an escaped LIKE pattern under three characters), never as syntax.
 *
 *   T-122-02 (Information Disclosure, cross-tenant):
 *     Host projection scoped by `eq(hosts.userId, userId)` — user only
 *     sees results from their own hosts. No additional canAccessHost
 *     check needed since the userId filter is authoritative for host
 *     visibility (parallel to sessions.ts:298-302).
 *
 *   T-122-03/04 (DoS, slow host + pathological query):
 *     Per-host Promise.race([work, timeout(PER_HOST_TIMEOUT_MS)]) at
 *     25s; per-host try/catch → return [] so one host's failure yields
 *     an empty slice not global 500 (logged at warn). MAX_QUERY_LEN=500;
 *     the index returns at most HITS_PER_CONVERSATION matches per file.
 *
 *   T-122-06 (Client-side XSS via snippet):
 *     snippet field is plain text. Frontend (plan 03) MUST render via
 *     React text children + <span> split around hitStart/hitLength —
 *     NEVER dangerouslySetInnerHTML. Backend does not encode or escape.
 *
 * CROSS-HOST FAN-OUT PATTERN:
 *   Byte-for-byte mirror of sessions.ts:294-566 —
 *     Promise.all(candidates.map(async (h) => {
 *       resolveHostById → connectOneShot → try work / catch [] / finally end();
 *     }))
 *   plus per-host Promise.race timeout.
 */

import type { AuthenticatedRequest } from "../../../types/index.js";
import express from "express";
import type { Request, Response } from "express";
import { AuthManager } from "../../utils/auth-manager.js";
import { sshLogger, systemLogger } from "../../utils/logger.js";
import { resolveHostById } from "../../ssh/host-resolver.js";
import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { getHostSemaphore } from "../../ssh/host-semaphore-registry.js";
import { execCommand, execCommandWithStdin } from "../../ssh/tmux-helper.js";
import {
  cancelledFromPassOutput,
  composeCancelPassCommand,
} from "./conversation-search-cancels.js";
import { discoverIdentitySessionFile } from "../../claude-session/discover-identity-session-file.js";
import {
  extractCosmeticsFromFrontmatter,
  extractRoleFromMarkdown,
  extractRolesFromMarkdown,
} from "../../claude-session/identity-artifact-reader.js";
import {
  judgedMatches,
  passageForJudged,
  snippetForJudged,
  type SearchPassage,
} from "../../claude-session/session-search-snippet.js";
import type { JudgedLine } from "../../claude-session/search-line-judge.js";
import { searchableHostRows } from "../../search-index/search-index-timer.js";
import {
  catchUpHost,
  machineKeyFor,
  queryHost,
  type IndexExec,
  type IndexHit,
} from "../../search-index/search-index-host.js";
import {
  readIdentityFrontmattersBatch,
  readRoleFrontmattersBatch,
} from "../../claude-session/search-frontmatter-batch.js";
import {
  isIdentityVisibleToUser,
  resolveGateRoleSide,
} from "../../fleet-status/identity-visibility-gate.js";
import {
  resolveIdentityAppearance,
  type RawCosmetics,
} from "../../fleet-status/identity-appearance.js";
import { getUsernameForUserId } from "../../utils/host-user-counter.js";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** SSH connect timeout — matches sessions.ts:57 (5s covers healthy handshake). */
const CONNECT_TIMEOUT_MS = 5_000;

/**
 * Per-host budget (25s default). Overridable via
 * CONVERSATION_SEARCH_PER_HOST_TIMEOUT_MS env var for tests only. This
 * caps the entire runOneHost call (enumeration + discovery + grep) via
 * Promise.race — a stalled host contributes [] rather than blocking the
 * whole endpoint. 25s leaves ~5s headroom under Caddy's default 30s
 * proxy_read_timeout so the aggregated response can travel back to the
 * client before the edge times out.
 */
function getPerHostTimeoutMs(): number {
  const raw = process.env.CONVERSATION_SEARCH_PER_HOST_TIMEOUT_MS;
  if (typeof raw === "string" && raw.length > 0) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 25_000;
}

/** Query length cap per Security Domain V5. */
const MAX_QUERY_LEN = 500;

/**
 * Matching bubbles the index returns per conversation, in transcript order.
 * The row takes the first one the conversation still shows; the passages and
 * the "+N more" count come from the same set, so this doubles as the count's
 * ceiling.
 */
const HITS_PER_CONVERSATION = 30;

/** Passages shown per result row. */
const MAX_PASSAGES = 3;

/**
 * Ceiling on the per-host rows that get passages (and the cancelled-message
 * check over their extra matches). topN is offset+limit (client-controlled);
 * rows ranked past this keep the single snippet.
 */
const PASSAGE_MAX_ROWS_PER_HOST = 200;

/** Default pagination window. */
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// ---------------------------------------------------------------------------
// Types (also exported for the frontend plan 03 to import verbatim)
// ---------------------------------------------------------------------------

/**
 * Exported result-row type. Matches the frontend contract in RESEARCH.md
 * `## Code Examples` — plan 03's executor can import this via the compiled
 * .d.ts file rather than duplicating the shape.
 */
export interface ConversationSearchResult {
  transcriptPath: string;
  transcriptMtime: number;
  identityKey: string;
  hostId: number;
  hostName: string;
  aiTitle: string | null;
  snippet: string;
  hitStart: number;
  hitLength: number;
  isArchived: boolean;
  /**
   * Tmux session name to attach to when opening the conversation. By fleet
   * convention `identityKey` (the directory basename under
   * `~/fleet/identities/`) IS the tmux session name (case-preserving), so
   * this field carries the same string as `identityKey`. Retained as its
   * own field because the frontend's AppShell handler reads
   * `result.tmuxSessionName` to feed `openTab`'s `targetTmuxSession` option,
   * mirroring the shape of the sidebar's `onDetachedRowClick` at
   * AppShell.tsx:3068 which reads `row.targetTmuxSession`. Plan 122-03
   * Task 1 forward-patch.
   */
  tmuxSessionName: string | null;
  /**
   * Identity's resolved display name — `identity.displayName ??
   * role.displayName ?? null`. Piggybacks on the visibility gate's
   * frontmatter reads (see gateHostRows) — zero extra SSH cost. Null when
   * callerUsername is null (defensive orphaned-userId path) or when
   * frontmatter read failed. Frontend row uses `aiTitle ?? displayName ??
   * identityKey` for the row-head title.
   */
  displayName: string | null;
  /**
   * Identity's resolved color hue — `identity.colorHue ??
   * role.colorHue ?? null`. Same cascade + same read reuse as displayName.
   * Frontend row uses this to color the sender-dot for at-a-glance
   * identity recognition (modal-tasting.html § conversation search).
   */
  colorHue: number | null;
  /** Identity's `task:` line — the row title, same as the sidebar's. */
  task: string | null;
  /** Every listed role, with the role file's `displayName` when it has one. */
  roles: Array<{ slug: string; displayName: string | null }>;
  /** Avatar to paint. Live: the identity avatar route (falls back to the
   *  role's). Archived: the role's avatar route, or null (initial letter). */
  avatarUrl: string | null;
  /** Up to MAX_PASSAGES matching bubbles, in transcript order. Empty when
   *  the passage pass didn't run for this row (outside the host's top
   *  offset+limit). */
  passages: SearchPassage[];
  /** Text-matching lines seen in the passage pass (capped at
   *  PASSAGE_SCAN_LINES; `matchCountCapped` marks the cap). */
  matchCount: number;
  matchCountCapped: boolean;
}

/** The look fields gateHostRows attaches to every visible row. */
type SearchRowLook = Pick<
  ConversationSearchResult,
  "displayName" | "colorHue" | "task" | "roles" | "avatarUrl"
>;

// ---------------------------------------------------------------------------
// Router setup
// ---------------------------------------------------------------------------

const router = express.Router();
const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();

/**
 * Phase 129 Plan 129-04: gate a host's search hits by the D-2 intersection
 * visibility rule, and attach each visible row's look (name, hue, task,
 * roles, avatar) from the same frontmatter reads.
 *
 * Frontmatter is read in TWO batched execs per host (identities, then the
 * roles they name) via search-frontmatter-batch.ts — never one SSH channel
 * per key (that blew past sshd MaxSessions and silently dropped hits).
 * Archived keys read from `~/fleet/identities-archive/`.
 *
 * FAIL-CLOSED on frontmatter read error — Phase 129 exception documented
 * in PATTERNS.md § Shared Patterns "Read-path fail-open, write-path
 * fail-closed". Rationale: search returns hits DELIBERATELY targeted by a
 * query, so leaking a hit for a hidden identity is more visible than
 * dropping an inaccessible identity. A failed batch drops the host's hits;
 * only keys with a resolved look (lookByKey) are surfaced. See Test F in
 * conversation-search.test.ts for the regression lock.
 *
 * `callerUsername === null` disables the gate (D-8 fail-open on the
 * per-REQUEST side — a null caller is an infra bug, not a gate signal) but
 * rows still get their look attached.
 */
async function gateHostRows(
  conn: Parameters<typeof discoverIdentitySessionFile>[0],
  hostId: number,
  callerUsername: string | null,
  rows: ConversationSearchResult[],
): Promise<ConversationSearchResult[]> {
  if (rows.length === 0) return rows;

  const uniqueKeys = Array.from(new Set(rows.map((r) => r.identityKey)));
  const archivedKeys = new Set(
    rows.filter((r) => r.isArchived).map((r) => r.identityKey),
  );

  // Two execs per host (identities, then the roles they name) — NOT one
  // channel per key. See search-frontmatter-batch.ts for the MaxSessions
  // failure the per-key fan-out caused.
  let identityMd: Map<string, string>;
  let roleMd: Map<string, { markdown: string; archived: boolean }>;
  try {
    identityMd = await readIdentityFrontmattersBatch(
      conn as unknown as Parameters<typeof readIdentityFrontmattersBatch>[0],
      uniqueKeys,
      archivedKeys,
    );
    const roleNames = new Set<string>();
    for (const md of identityMd.values()) {
      for (const r of extractRolesFromMarkdown(md)) roleNames.add(r);
    }
    roleMd = await readRoleFrontmattersBatch(
      conn as unknown as Parameters<typeof readRoleFrontmattersBatch>[0],
      [...roleNames],
    );
  } catch (err) {
    // FAIL-CLOSED: could not verify visibility for this host's hits, so
    // none are surfaced (Phase 129 exception per PATTERNS.md).
    systemLogger.warn(
      "Phase 129: search gate frontmatter batch read error — host hits dropped (fail-closed)",
      {
        operation: "search_gate_read_error",
        hostId,
        keyCount: uniqueKeys.length,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return [];
  }

  const roleCos = new Map<string, RawCosmetics | null>();
  for (const [name, { markdown }] of roleMd) {
    roleCos.set(name, markdown ? extractCosmeticsFromFrontmatter(markdown) : null);
  }
  const readRoleCos = async (name: string): Promise<RawCosmetics | null> =>
    roleCos.get(name) ?? null;

  const lookByKey = new Map<string, SearchRowLook>();
  for (const key of uniqueKeys) {
    // A key the batch couldn't even attempt (failed its name gate) is
    // unverifiable → hidden, never treated as "no restriction".
    const markdown = identityMd.get(key);
    if (markdown === undefined) continue;
    const identityCos = extractCosmeticsFromFrontmatter(markdown);
    const roles = extractRolesFromMarkdown(markdown);
    const role = extractRoleFromMarkdown(markdown);
    // Multi-role: `role` is null (no inherited look); gate on every role.
    const gateRoleCos = await resolveGateRoleSide(roles, readRoleCos);
    const visible =
      callerUsername === null ||
      isIdentityVisibleToUser(identityCos, gateRoleCos, callerUsername);
    if (!visible) continue;

    const isArchived = archivedKeys.has(key);
    const appearance = resolveIdentityAppearance({
      identityKey: key,
      hostId,
      cosmetics: identityCos,
      roleCosmetics: role !== null ? (roleCos.get(role) ?? null) : null,
      role,
      roles,
      pinned: false,
    });
    // Archived identities: the identity avatar route only reads the live
    // folder, so point at the role's avatar instead (single live role with
    // an avatar), else no avatar → the row paints the initial letter.
    let avatarUrl: string | null = appearance.avatarUrl;
    if (isArchived) {
      const onlyRole = roles.length === 1 ? roles[0] : null;
      const r = onlyRole !== null ? roleMd.get(onlyRole) : undefined;
      avatarUrl =
        onlyRole !== null && r && !r.archived && roleCos.get(onlyRole)?.avatar
          ? `/roles/${onlyRole}/avatar?hostId=${hostId}`
          : null;
    }
    lookByKey.set(key, {
      displayName: appearance.displayName,
      colorHue: appearance.colorHue,
      task: appearance.task,
      roles: roles.map((slug) => ({
        slug,
        displayName: roleCos.get(slug)?.displayName ?? null,
      })),
      avatarUrl,
    });
  }

  const visibleRows: ConversationSearchResult[] = [];
  for (const row of rows) {
    const look = lookByKey.get(row.identityKey);
    if (look) {
      visibleRows.push({ ...row, ...look });
    } else {
      systemLogger.debug("Phase 129: search hit hidden by visibility gate", {
        operation: "search_gate_hidden",
        hostId,
        identityKey: row.identityKey,
        callerUsername,
      });
    }
  }
  return visibleRows;
}

/** Ceiling on one cancel pass; it normally takes well under a second. */
const CANCEL_PASS_MAX_MS = 8_000;
/** Budget kept back for the visibility gate and passage pass after it. */
const CANCEL_PASS_RESERVE_MS = 5_000;
/** Below this there's no point starting the pass. */
const CANCEL_PASS_MIN_MS = 500;

/**
 * Which matched user messages were cancelled — withdrawn with Stop before the
 * agent started on them, so the conversation hides them
 * (conversation-search-cancels.ts). One per host per request; asks the host
 * only about lines it hasn't settled yet — at most twice (row pass, then the
 * passage pass's extra lines). If the pass fails or runs out of time, the
 * messages count as not cancelled — they stay findable, as before.
 */
class CancelVerdicts {
  private readonly settled = new Map<string, boolean>();

  constructor(
    private readonly conn: Parameters<typeof discoverIdentitySessionFile>[0],
    private readonly hostId: number,
    /** When the host's search budget runs out (ms since epoch). The pass gets
     *  what's left minus a reserve for the steps after it, so a slow host
     *  loses the check, never its rows. */
    private readonly deadlineAt: number,
  ) {}

  /** Lines worth asking about: the user's own messages that carry an id. */
  static askable(hit: IndexHit): boolean {
    return hit.speaker === "user" && hit.hasUuid;
  }

  async settle(ask: Map<string, number[]>): Promise<void> {
    const pending = new Map<string, number[]>();
    for (const [path, lines] of ask) {
      const left = lines.filter((n) => !this.settled.has(`${path}\t${n}`));
      if (left.length > 0) pending.set(path, left);
    }
    if (pending.size === 0) return;
    let cancelled: Set<string>;
    try {
      const timeoutMs = Math.min(
        CANCEL_PASS_MAX_MS,
        this.deadlineAt - Date.now() - CANCEL_PASS_RESERVE_MS,
      );
      if (timeoutMs < CANCEL_PASS_MIN_MS) throw new Error("no time left in the host budget");
      const stdout = await execCommand(
        this.conn as Parameters<typeof execCommand>[0],
        composeCancelPassCommand(pending),
        { timeoutMs },
      );
      cancelled = cancelledFromPassOutput(stdout);
    } catch (err) {
      systemLogger.warn("conversation-search: cancel pass failed — matches stay findable", {
        operation: "search_cancel_pass_error",
        hostId: this.hostId,
        fileCount: pending.size,
        error: err instanceof Error ? err.message : String(err),
      });
      cancelled = new Set();
    }
    for (const [path, lines] of pending) {
      for (const n of lines) {
        const key = `${path}\t${n}`;
        this.settled.set(key, cancelled.has(key));
      }
    }
  }

  isCancelled(path: string, lineno: number): boolean {
    return this.settled.get(`${path}\t${lineno}`) === true;
  }
}

/**
 * An agent's conversation shows a relay message only when the agent sent it
 * to the viewer, so only those are findable. `to` is as the agent wrote it:
 * a full mxid, or a bare name matched against the viewer's localpart.
 * Received messages (older index rows still hold some) never are. The
 * conversation trusts the room's members over `to` when it can look them up;
 * search goes by `to` alone, so a send the agent addressed to the viewer but
 * posted into a group room is findable though not shown — rare, accepted.
 */
export function relayHitShown(
  hit: { relayFrom: string | null; relayTo: string | null },
  viewerMxid: string | null,
): boolean {
  if (hit.relayFrom !== null || !hit.relayTo || !viewerMxid) return false;
  const to = hit.relayTo.trim().toLowerCase();
  const viewer = viewerMxid.toLowerCase();
  return to.startsWith("@") ? to === viewer : to === viewer.slice(1).split(":")[0];
}

async function lookupViewerMxid(userId: string): Promise<string | null> {
  try {
    const rows = (await db
      .select({ mxid: users.mxid })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)) as Array<{ mxid: string | null }>;
    const mxid = rows[0]?.mxid;
    return typeof mxid === "string" && mxid.length > 0 ? mxid : null;
  } catch (err) {
    systemLogger.warn("conversation-search: viewer mxid lookup failed — relay messages unfindable", {
      operation: "search_viewer_mxid_error",
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** A stored bubble as the line judge described it, for the snippet helpers. */
function judgedOf(hit: IndexHit): JudgedLine {
  const judged: JudgedLine = { speaker: hit.speaker, text: hit.text };
  if (hit.speaker === "relay") {
    judged.relayFrom = hit.relayFrom;
    judged.relayTo = hit.relayTo;
    judged.relayRoom = hit.relayRoom;
  }
  return judged;
}

/**
 * Index hits → one row per conversation. The index matched the words loosely
 * (three-letter pieces, its own case folding); each hit is re-checked against
 * the words the bubble displays, exactly as before. A row comes from the
 * conversation's first match it still shows: the user's own messages ahead of
 * its first other match might have been cancelled, so those are settled first.
 */
async function rowsFromHits(
  hits: IndexHit[],
  hostId: number,
  hostName: string,
  query: string,
  cancels: CancelVerdicts,
  viewerMxid: string | null,
): Promise<{ rows: ConversationSearchResult[]; byPath: Map<string, IndexHit[]> }> {
  const byPath = new Map<string, IndexHit[]>();
  const capped = new Set<string>();
  const counts = new Map<string, number>();
  for (const hit of hits) {
    counts.set(hit.path, (counts.get(hit.path) ?? 0) + 1);
    if (hit.speaker === "relay" && !relayHitShown(hit, viewerMxid)) continue;
    if (!judgedMatches(judgedOf(hit), query)) continue;
    const list = byPath.get(hit.path) ?? [];
    list.push(hit);
    byPath.set(hit.path, list);
  }
  for (const [path, n] of counts) if (n >= HITS_PER_CONVERSATION) capped.add(path);

  const ask = new Map<string, number[]>();
  for (const [path, list] of byPath) {
    const lines: number[] = [];
    for (const hit of list) {
      if (!CancelVerdicts.askable(hit)) break;
      lines.push(hit.line);
    }
    if (lines.length > 0) ask.set(path, lines);
  }
  await cancels.settle(ask);

  const rows: ConversationSearchResult[] = [];
  for (const [path, list] of byPath) {
    const first = list.find((h) => !cancels.isCancelled(path, h.line));
    if (!first) continue;
    const { snippet, hitStart, hitLength } = snippetForJudged(judgedOf(first), query);
    rows.push({
      transcriptPath: path,
      transcriptMtime: Math.round(first.mtime * 1000), // host reports seconds; contract is ms
      identityKey: first.agent,
      hostId,
      hostName,
      aiTitle: null, // deferred per plan Task 2 action item 7 (Open Question 3)
      snippet,
      hitStart,
      hitLength,
      isArchived: first.archived,
      // Fleet convention: identity directory name IS the tmux session name.
      tmuxSessionName: first.agent,
      // Appearance fields — populated by gateHostRows.
      displayName: null,
      colorHue: null,
      task: null,
      roles: [],
      avatarUrl: null,
      passages: [],
      matchCount: 0,
      matchCountCapped: capped.has(path),
    });
  }
  return { rows, byPath };
}

/**
 * Multi-passage previews for this host's newest `topN` rows (a superset of
 * whatever lands on the requested page), from the matches the index already
 * returned: every bubble the conversation still shows, in transcript order.
 */
async function attachPassages(
  rows: ConversationSearchResult[],
  byPath: Map<string, IndexHit[]>,
  query: string,
  topN: number,
  cancels: CancelVerdicts,
): Promise<ConversationSearchResult[]> {
  const top = new Set(
    [...rows]
      .sort((a, b) => b.transcriptMtime - a.transcriptMtime)
      .slice(0, topN)
      .map((r) => r.transcriptPath),
  );
  const ask = new Map<string, number[]>();
  for (const path of top) {
    const lines = (byPath.get(path) ?? []).filter(CancelVerdicts.askable).map((h) => h.line);
    if (lines.length > 0) ask.set(path, lines);
  }
  await cancels.settle(ask);
  return rows.map((row) => {
    if (!top.has(row.transcriptPath)) return row;
    const passages = (byPath.get(row.transcriptPath) ?? [])
      .filter((h) => !cancels.isCancelled(h.path, h.line))
      .map((h) => passageForJudged(judgedOf(h), query))
      .filter((p): p is SearchPassage => p !== null);
    if (passages.length === 0) return row;
    return { ...row, passages: passages.slice(0, MAX_PASSAGES), matchCount: passages.length };
  });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

router.post(
  "/",
  express.json({ limit: "16kb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const userId = (req as AuthenticatedRequest).userId;

    // --- Body validation --------------------------------------------------
    const body = req.body as
      | { query?: unknown; offset?: unknown; limit?: unknown }
      | null;

    const rawQuery = body?.query;
    const query = typeof rawQuery === "string" ? rawQuery.trim() : "";

    const rawOffset = body?.offset;
    const offset =
      typeof rawOffset === "number" &&
      Number.isFinite(rawOffset) &&
      Number.isInteger(rawOffset) &&
      rawOffset >= 0
        ? rawOffset
        : 0;

    const rawLimit = body?.limit;
    const limit =
      typeof rawLimit === "number" &&
      Number.isFinite(rawLimit) &&
      Number.isInteger(rawLimit) &&
      rawLimit > 0 &&
      rawLimit <= MAX_LIMIT
        ? rawLimit
        : DEFAULT_LIMIT;

    // Empty-query short-circuit — NO SSH work, NO fan-out.
    if (query.length === 0) {
      return res.json({ results: [], hasMore: false });
    }

    // Query-length cap (T-122-04).
    if (query.length > MAX_QUERY_LEN) {
      return res.status(400).json({ error: "query_too_long" });
    }

    // Phase 129 Plan 129-04: per-request callerUsername lookup for the D-2
    // visibility gate applied per-host inside the fanout below. Fetched
    // EXACTLY ONCE per request (before the per-host fanout) — matches this
    // file's per-request-cost discipline.
    //
    // A null result (unknown / orphaned userId) is a shape-violation
    // defensive branch — we do NOT abort the request. Per D-8 fail-open
    // on the PER-REQUEST side: a null callerUsername is an infra bug, not
    // a gate signal; treating it as "hide everything" would empty search
    // results for every user on the affected code path. gateHostRows()
    // short-circuits on null (see its docblock). Distinct from the per-HIT
    // fail-closed behavior for individual frontmatter read errors.
    const callerUsername = await getUsernameForUserId(userId);
    const viewerMxid = await lookupViewerMxid(userId);
    if (callerUsername === null) {
      systemLogger.warn(
        "Phase 129: POST /conversation-search callerUsername lookup failed — gate disabled for this request",
        {
          operation: "search_gate_username_missing",
          userId,
        },
      );
    }

    // --- Host projection (T-122-02 scoped to caller) ----------------------
    let candidates: Array<Record<string, unknown>>;
    try {
      candidates = await searchableHostRows(userId);
    } catch (e) {
      sshLogger.debug("conversation-search: host projection failed", {
        operation: "conversation_search_host_projection_failed",
        userId,
        error: e instanceof Error ? e.message : "unknown",
      });
      return res.status(500).json({ error: "host_projection_failed" });
    }

    // --- Fan-out (mirror of sessions.ts:319-566) ---------------------------
    const perHostTimeoutMs = getPerHostTimeoutMs();

    const perHost = await Promise.all(
      candidates.map(async (h): Promise<ConversationSearchResult[]> => {
        const hostId = h.id as number;
        const hostName = ((h.name as string) || (h.ip as string) || "") as string;
        try {
          const resolved = await resolveHostById(hostId, userId);
          if (!resolved) return [];
          // The whole SSH motion (connect + index catch-up / query / gate batch /
          // cancel pass + conn.end) holds ONE per-host semaphore slot
          // (verify:ssh-cap). The per-host pipeline is serial, and nothing
          // below re-acquires this semaphore.
          return await getHostSemaphore(hostId).run(async () => {
            const conn = await connectOneShot(
              resolved as unknown as Parameters<typeof connectOneShot>[0],
              CONNECT_TIMEOUT_MS,
            );
            try {
              const c = conn as unknown as Parameters<
                typeof discoverIdentitySessionFile
              >[0];
              const exec: IndexExec = (command, stdin) =>
                execCommandWithStdin(
                  conn as Parameters<typeof execCommandWithStdin>[0],
                  command,
                  stdin,
                  { timeoutMs: perHostTimeoutMs },
                );
              // Every SSH exec for this host — index catch-up and query, gate
              // frontmatter batch, cancel pass — runs inside ONE per-host
              // timeout, so a host that stalls at any step costs its own rows,
              // never the whole request.
              return await Promise.race<ConversationSearchResult[]>([
                (async () => {
                  const cancels = new CancelVerdicts(c, hostId, Date.now() + perHostTimeoutMs);
                  // The index is brought up to the moment first, so a message
                  // said a moment ago is findable.
                  await catchUpHost(exec, machineKeyFor(resolved));
                  const hits = await queryHost(exec, query, HITS_PER_CONVERSATION);
                  const { rows, byPath } = await rowsFromHits(hits, hostId, hostName, query, cancels, viewerMxid);
                  // Phase 129 Plan 129-04: D-7 deep-gate seam #4 — batched
                  // frontmatter fetch, fail-CLOSED filter. Applied BEFORE
                  // flatten so hidden hits never enter the aggregated response.
                  // See gateHostRows docblock for the fail-closed rationale.
                  const gatedRows = await gateHostRows(c, hostId, callerUsername, rows);
                  return attachPassages(
                    gatedRows,
                    byPath,
                    query,
                    Math.min(offset + limit, PASSAGE_MAX_ROWS_PER_HOST),
                    cancels,
                  );
                })(),
                new Promise<ConversationSearchResult[]>((_, reject) =>
                  setTimeout(
                    () => reject(new Error("per_host_timeout")),
                    perHostTimeoutMs,
                  ),
                ),
              ]);
            } finally {
              try {
                (conn as { end?: () => void }).end?.();
              } catch {
                /* ignore */
              }
            }
          }, { acquireTimeoutMs: perHostTimeoutMs });
        } catch (e) {
          // warn, not debug: a skipped host looks exactly like "no matches"
          // to the user, so the reason has to be findable in the logs.
          sshLogger.warn("conversation-search: host skipped — its results are missing", {
            operation: "conversation_search_host_skip",
            hostId,
            hostName,
            error: e instanceof Error ? e.message : "unknown",
          });
          return [];
        }
      }),
    );

    // --- Aggregate → sort desc by mtime → slice offset/limit ---------------
    const flat = perHost.flat();
    flat.sort((a, b) => b.transcriptMtime - a.transcriptMtime);
    const page = flat.slice(offset, offset + limit);
    const hasMore = flat.length > offset + limit;

    return res.json({ results: page, hasMore });
  },
);

export default router;
