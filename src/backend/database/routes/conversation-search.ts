/**
 * POST /conversation-search — Phase 122 Plan 122-02 Task 2.
 *
 * Content-search across the caller's SSH+autoTmux hosts. Reads BOTH
 * `~/fleet/identities/` and `~/fleet/identities-archive/` on each host,
 * finds each identity's history file from its own history folder (newest
 * file whose first user turn is `/id <identity>` — the same file its
 * conversation view shows; agent-history-file.ts), then runs a
 * shell-injection-safe fixed-string grep across those files. One row per
 * identity. Returns a mtime-sorted paginated slice of results with per-hit
 * windowed snippets.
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
 *   isArchived        — true iff identityKey came from
 *                       listArchivedIdentityKeysOnHost, false otherwise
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
 *     Query is passed to the remote shell as a positional argument via
 *     `sh -c '<script>' -- "$QUERY"`. The script body reads it as "$1";
 *     the query bytes never enter the shell parser. Grep uses `-F`
 *     (fixed-string) to disable regex evaluation. Defense-in-depth:
 *     query is additionally single-quote-wrapped at the JS-composed
 *     command string boundary using the same `shellSingleQuote` idiom
 *     as `discover-identity-session-file.ts:247`.
 *
 *   T-122-02 (Information Disclosure, cross-tenant):
 *     Host projection scoped by `eq(hosts.userId, userId)` — user only
 *     sees results from their own hosts. No additional canAccessHost
 *     check needed since the userId filter is authoritative for host
 *     visibility (parallel to sessions.ts:298-302).
 *
 *   T-122-03/04 (DoS, slow host + pathological query):
 *     Per-host Promise.race([work, timeout(PER_HOST_TIMEOUT_MS)]) at
 *     30s; per-host try/catch → return [] so one host's failure yields
 *     an empty slice not global 500. MAX_QUERY_LEN=500 caps argv size;
 *     grep `--max-count=3` caps hits per file.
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
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { hosts } from "../db/schema.js";
import { AuthManager } from "../../utils/auth-manager.js";
import { SimpleDBOps } from "../../utils/simple-db-ops.js";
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
import { findAgentHistoryFiles } from "../../claude-session/agent-history-file.js";
import {
  extractCosmeticsFromFrontmatter,
  extractRoleFromMarkdown,
  extractRolesFromMarkdown,
  listIdentityKeysOnHost,
} from "../../claude-session/identity-artifact-reader.js";
import { listArchivedIdentityKeysOnHost } from "../../claude-session/list-archived-identity-keys.js";
import {
  judgedMatches,
  passageForJudged,
  snippetForJudged,
  type SearchPassage,
} from "../../claude-session/session-search-snippet.js";
import {
  createSearchLineJudge,
  type JudgedLine,
} from "../../claude-session/search-line-judge.js";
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

/**
 * Max concurrent identity-discovery calls per host. OpenSSH's default
 * `MaxSessions` is 10; going above that queues (or in worst case rejects)
 * excess channels on the shared `ssh2.Client` for the host. Six leaves
 * safe headroom under the default while still parallelizing enough to
 * clear ~150 identities in a few seconds. Applied to both the live and
 * archived identity-key discovery Promise.all loops in resolveIdentityPaths.
 */
const DISCOVERY_CONCURRENCY = 6;

/**
 * Bounded-concurrency parallel map. Preserves input order. No dep on
 * p-limit; keeps the endpoint zero-new-dep.
 */
async function concurrentMap<T, U>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<U>,
): Promise<U[]> {
  const results: U[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx]);
    }
  }
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    worker,
  );
  await Promise.all(workers);
  return results;
}

/** Bound argv size. Query length cap per Security Domain V5. */
const MAX_QUERY_LEN = 500;

/**
 * Candidate lines kept per file in the row pass. The scan drops lines that can
 * never be a bubble before counting (see buildGrepScript), so what's left is
 * mostly real conversation; the headroom covers the rest (harness notices,
 * hidden user-shaped lines) that only the line judge can rule out. Dedup by
 * transcriptPath keeps one row per conversation regardless of this cap.
 */
const MAX_HITS_PER_FILE = 10;

/** Passages shown per result row. */
const MAX_PASSAGES = 3;

/**
 * Lines scanned per transcript in the passage pass. The pass only runs on
 * each host's top offset+limit rows (never every matching transcript), so
 * the higher cap stays bounded. Doubles as the "+N more" count ceiling.
 */
const PASSAGE_SCAN_LINES = 30;

/**
 * Ceiling on the passage pass's per-host row count. topN is offset+limit
 * (client-controlled); without a cap a deep offset would re-grep every
 * matching transcript. Rows ranked past this fall back to the snippet.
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

// ---------------------------------------------------------------------------
// Shell script + escaping helpers
// ---------------------------------------------------------------------------

/**
 * Single-quote wrap for use as a shell literal. Mirror of the export at
 * discover-identity-session-file.ts:247. Duplicated here rather than
 * imported to avoid cross-module coupling: this route module's use is
 * defense-in-depth on top of the positional-argument passing below.
 */
function shellSingleQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/**
 * The scan's structural filter, run on every line grep matched and before the
 * per-file cap counts it. Drops lines that can never become a conversation
 * bubble, so hidden text can't use up the cap ahead of a real match further
 * down the file:
 *   - skill bodies and other machinery turns (isMeta),
 *   - tool output (no line of real transcripts mixes it with message text),
 *   - thinking and tool calls with no text block beside them — except tool
 *     calls that are relay sends,
 *   - attachments other than queued commands, queue records other than
 *     enqueues, and every other record type (system, bookkeeping, hooks).
 * Markers are the transcript's own compact JSON keys: quotes inside message
 * text are stored escaped, so `"type":"tool_result"` only ever matches
 * structure. A coarse cut only — the line judge decides what is a match, and
 * the parity test checks every shown line shape survives this filter.
 */
export const SCAN_FILTER_AWK =
  'index($0, "\\"isMeta\\":true") || index($0, "\\"type\\":\\"tool_result\\"") { next } ' +
  '(index($0, "\\"type\\":\\"thinking\\"") || index($0, "\\"type\\":\\"tool_use\\"")) && ' +
  '!index($0, "\\"type\\":\\"text\\"") && !index($0, "mcp__relay__send") && !index($0, "m.room.message") { next } ' +
  'index($0, "\\"type\\":\\"attachment\\"") && !index($0, "\\"type\\":\\"queued_command\\"") { next } ' +
  'index($0, "\\"type\\":\\"queue-operation\\"") && !index($0, "\\"operation\\":\\"enqueue\\"") { next } ' +
  '!(index($0, "\\"type\\":\\"user\\"") || index($0, "\\"type\\":\\"assistant\\"") || ' +
  'index($0, "\\"type\\":\\"queue-operation\\"") || index($0, "\\"type\\":\\"queued_command\\"")) { next } ' +
  "{ print; if (++n >= max) exit }";

/**
 * Build the per-host grep shell script.
 *
 * The script reads QUERY from $1 and the transcript paths from stdin, one
 * per line. Paths go on stdin, not argv: a single remote command is one
 * argument to the login shell, capped at 128 KB (MAX_ARG_STRLEN), and a host
 * with ~900 agents already passes that — the shell then refuses the whole
 * scan. Neither the query nor the paths enter the shell parser as syntax, so
 * shell metacharacters in either are inert.
 *
 * Emits: `<mtime>\t<path>\t<lineno>\t<raw-line>\n` per kept line.
 *
 *   grep -F -i -n  fixed-string, case-insensitive (D-02), with line numbers
 *   awk            SCAN_FILTER_AWK, then stop after `maxCount` kept lines
 *
 * Wrapped so that a missing file (`stat` fail) or empty grep result never
 * causes non-zero exit to propagate; internal 2>/dev/null suppresses
 * per-file "no such file" chatter.
 */
function buildGrepScript(maxCount: number = MAX_HITS_PER_FILE): string {
  return (
    'QUERY="$1"; ' +
    'while IFS= read -r path; do ' +
    '  [ -n "$path" ] || continue; ' +
    '  mtime=$(stat -c "%Y" "$path" 2>/dev/null || echo 0); ' +
    '  [ "$mtime" = "0" ] && continue; ' +
    '  grep -F -i -n -- "$QUERY" "$path" 2>/dev/null | ' +
    `  awk -v max=${maxCount} '${SCAN_FILTER_AWK}' | ` +
    '  while IFS=: read -r lineno content; do ' +
    '    printf "%s\\t%s\\t%s\\t%s\\n" "$mtime" "$path" "$lineno" "$content"; ' +
    '  done; ' +
    "done"
  );
}

/**
 * The query as it appears inside the transcript's JSON strings. Transcripts
 * store quote marks, backslashes and control characters escaped, so the raw
 * scan looks for the escaped form; the line judge then matches the plain
 * query against the words each bubble displays.
 */
export function queryAsStoredInTranscript(query: string): string {
  return JSON.stringify(query).slice(1, -1);
}

/**
 * Compose the remote scan: the command, and the path list for its stdin.
 *
 * The command is:
 *   sh -c '<script>' -- '<query>'
 *
 * Everything past `sh -c '<script>' --` is a positional argument (the
 * shell parser inside `sh -c` sees only the script). The query is ALSO
 * single-quote-wrapped as defense-in-depth against a hypothetical
 * `execCommand` implementation change. Paths travel on stdin, one per line
 * (see buildGrepScript for why).
 */
function composeGrepCommand(
  query: string,
  paths: string[],
  maxCount: number = MAX_HITS_PER_FILE,
): { command: string; stdin: string } {
  const script = buildGrepScript(maxCount);
  const command = [
    "sh",
    "-c",
    shellSingleQuote(script),
    "--",
    shellSingleQuote(queryAsStoredInTranscript(query)),
  ].join(" ");
  return { command, stdin: paths.map((p) => `${p}\n`).join("") };
}

/** Run a composed scan on the host, the path list on stdin. */
function runGrep(
  conn: Parameters<typeof discoverIdentitySessionFile>[0],
  scan: { command: string; stdin: string },
): Promise<string> {
  return execCommandWithStdin(
    conn as Parameters<typeof execCommandWithStdin>[0],
    scan.command,
    Buffer.from(scan.stdin, "utf-8"),
  );
}

export const __composeGrepCommandForTests = composeGrepCommand;

// ---------------------------------------------------------------------------
// Grep-output parser
// ---------------------------------------------------------------------------

interface RawHit {
  mtime: number;
  path: string;
  lineno: number;
  rawLine: string;
}

function parseGrepOutput(stdout: string): RawHit[] {
  if (!stdout || stdout.length === 0) return [];
  const hits: RawHit[] = [];
  const lines = stdout.split("\n");
  for (const line of lines) {
    if (line.length === 0) continue;
    // Format: <mtime>\t<path>\t<lineno>\t<raw-line>
    // Only split on FIRST 3 tabs — the raw JSONL line may contain tabs.
    const t1 = line.indexOf("\t");
    if (t1 === -1) continue;
    const t2 = line.indexOf("\t", t1 + 1);
    if (t2 === -1) continue;
    const t3 = line.indexOf("\t", t2 + 1);
    if (t3 === -1) continue;
    const mtimeStr = line.slice(0, t1);
    const path = line.slice(t1 + 1, t2);
    const linenoStr = line.slice(t2 + 1, t3);
    const rawLine = line.slice(t3 + 1);
    const mtime = Number(mtimeStr);
    const lineno = Number(linenoStr);
    if (!Number.isFinite(mtime) || !Number.isFinite(lineno) || path.length === 0) continue;
    hits.push({ mtime, path, lineno, rawLine });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Per-host worker
// ---------------------------------------------------------------------------

interface ResolvedIdentity {
  key: string;
  path: string;
  isArchived: boolean;
}

async function resolveIdentityPaths(
  conn: Parameters<typeof discoverIdentitySessionFile>[0],
): Promise<ResolvedIdentity[]> {
  const [liveKeys, archivedKeys] = await Promise.all([
    listIdentityKeysOnHost(conn).catch(() => [] as string[]),
    listArchivedIdentityKeysOnHost(conn).catch(() => [] as string[]),
  ]);

  // One SSH exec per host: each agent's history is the newest `/id <name>`
  // file in its OWN history folder (agent-history-file.ts) — the same file
  // its conversation view shows. Archived agents keep their folder (archiving
  // moves the identity, not the transcripts). No machine-wide scan.
  const allKeys = Array.from(new Set([...liveKeys, ...archivedKeys]));
  if (allKeys.length === 0) return [];
  const liveKeySet = new Set<string>(liveKeys);

  let byKey: Map<string, string | null>;
  try {
    byKey = await findAgentHistoryFiles(
      conn as Parameters<typeof findAgentHistoryFiles>[0],
      allKeys,
    );
  } catch {
    return [];
  }

  const resolved: ResolvedIdentity[] = [];
  for (const key of allKeys) {
    const path = byKey.get(key);
    if (!path) continue;
    // Live wins: a key with BOTH folders (stale/partial archive) is a live
    // identity — matches runOneHost's pathIndex rule.
    resolved.push({ key, path, isArchived: !liveKeySet.has(key) });
  }
  return resolved;
}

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
  static askable(judged: JudgedLine, rawLine: string): boolean {
    return judged.speaker === "user" && rawLine.includes('"uuid":"');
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
 * Passage pass: for this host's newest `topN` rows (a superset of whatever
 * lands on the requested page), re-grep just those transcripts with a
 * higher per-file cap and build the multi-passage preview from the bubbles
 * the line judge accepts, in transcript order. Failure leaves rows with
 * empty passages — the frontend falls back to the single snippet.
 */
async function attachPassages(
  conn: Parameters<typeof discoverIdentitySessionFile>[0],
  hostId: number,
  rows: ConversationSearchResult[],
  query: string,
  topN: number,
  cancels: CancelVerdicts,
): Promise<ConversationSearchResult[]> {
  const top = [...rows]
    .sort((a, b) => b.transcriptMtime - a.transcriptMtime)
    .slice(0, topN);
  if (top.length === 0) return rows;
  let hits: RawHit[];
  try {
    const stdout = await runGrep(
      conn,
      composeGrepCommand(
        query,
        top.map((r) => r.transcriptPath),
        PASSAGE_SCAN_LINES,
      ),
    );
    hits = parseGrepOutput(stdout);
  } catch (err) {
    systemLogger.warn("conversation-search: passage pass failed — rows keep single snippet", {
      operation: "search_passage_pass_error",
      hostId,
      rowCount: top.length,
      error: err instanceof Error ? err.message : String(err),
    });
    return rows;
  }
  const byPath = new Map<
    string,
    {
      found: Array<{ hit: RawHit; judged: JudgedLine; passage: SearchPassage }>;
      lines: number;
      judge: ReturnType<typeof createSearchLineJudge>;
    }
  >();
  const ask = new Map<string, number[]>();
  for (const hit of hits) {
    let entry = byPath.get(hit.path);
    if (!entry) {
      entry = { found: [], lines: 0, judge: createSearchLineJudge() };
      byPath.set(hit.path, entry);
    }
    entry.lines += 1;
    const judged = entry.judge.judge(hit.rawLine);
    const passage = judged ? passageForJudged(judged, query) : null;
    if (!judged || !passage) continue;
    entry.found.push({ hit, judged, passage });
    if (CancelVerdicts.askable(judged, hit.rawLine)) {
      const list = ask.get(hit.path) ?? [];
      list.push(hit.lineno);
      ask.set(hit.path, list);
    }
  }
  await cancels.settle(ask);
  return rows.map((row) => {
    const entry = byPath.get(row.transcriptPath);
    if (!entry) return row;
    const passages = entry.found
      .filter((f) => !cancels.isCancelled(f.hit.path, f.hit.lineno))
      .map((f) => f.passage);
    if (passages.length === 0) return row;
    return {
      ...row,
      passages: passages.slice(0, MAX_PASSAGES),
      matchCount: passages.length,
      matchCountCapped: entry.lines >= PASSAGE_SCAN_LINES,
    };
  });
}

async function runOneHost(
  conn: Parameters<typeof discoverIdentitySessionFile>[0],
  hostId: number,
  hostName: string,
  query: string,
  cancels: CancelVerdicts,
): Promise<ConversationSearchResult[]> {
  const identities = await resolveIdentityPaths(conn);
  if (identities.length === 0) return [];

  // Build a map path → { key, isArchived } so we can reattach each hit to its
  // originating identity + archived flag after the grep.
  const pathIndex = new Map<string, { key: string; isArchived: boolean }>();
  for (const id of identities) {
    // If two identities share the same JSONL path (rare but possible), the
    // LIVE identity wins — matches the "live is authoritative" preference.
    if (!pathIndex.has(id.path) || !id.isArchived) {
      pathIndex.set(id.path, { key: id.key, isArchived: id.isArchived });
    }
  }

  const stdout = await runGrep(conn, composeGrepCommand(query, Array.from(pathIndex.keys())));
  const hits = parseGrepOutput(stdout);

  // The scan is a coarse pre-filter; the line judge decides. A hit counts
  // only if it is a bubble the conversation shows AND the query is in the
  // words that bubble displays (shape-search-matches-conversation). Every
  // hit of a file goes through its judge, in order — the dedup steps are
  // stateful.
  const matchesByPath = new Map<string, Array<{ hit: RawHit; judged: JudgedLine }>>();
  const judges = new Map<string, ReturnType<typeof createSearchLineJudge>>();
  for (const hit of hits) {
    if (!pathIndex.has(hit.path)) continue; // grep matched a path we didn't feed in — shouldn't happen
    let judge = judges.get(hit.path);
    if (!judge) {
      judge = createSearchLineJudge();
      judges.set(hit.path, judge);
    }
    const judged = judge.judge(hit.rawLine);
    if (judged === null || !judgedMatches(judged, query)) continue;
    const list = matchesByPath.get(hit.path) ?? [];
    list.push({ hit, judged });
    matchesByPath.set(hit.path, list);
  }

  // A file's row comes from its first match the conversation still shows. The
  // user's own messages ahead of its first other match might have been
  // cancelled; settle those before picking.
  const ask = new Map<string, number[]>();
  for (const [path, matches] of matchesByPath) {
    const lines: number[] = [];
    for (const { hit, judged } of matches) {
      if (!CancelVerdicts.askable(judged, hit.rawLine)) break;
      lines.push(hit.lineno);
    }
    if (lines.length > 0) ask.set(path, lines);
  }
  await cancels.settle(ask);

  const rows: ConversationSearchResult[] = [];
  for (const [path, matches] of matchesByPath) {
    const meta = pathIndex.get(path)!;
    const first = matches.find((m) => !cancels.isCancelled(path, m.hit.lineno));
    if (!first) continue;
    const { hit, judged } = first;
    const { snippet, hitStart, hitLength } = snippetForJudged(judged, query);
    rows.push({
      transcriptPath: hit.path,
      transcriptMtime: hit.mtime * 1000, // shell emits seconds; contract is ms
      identityKey: meta.key,
      hostId,
      hostName,
      aiTitle: null, // deferred per plan Task 2 action item 7 (Open Question 3)
      snippet,
      hitStart,
      hitLength,
      isArchived: meta.isArchived,
      // Fleet convention: identity directory name (meta.key) IS the tmux
      // session name (case-preserving). See conversation-store.ts:906 —
      // fleet sessions populate `targetTmuxSession: session.sessionName`
      // and sessionMatchKey lowercases sessionName to derive identityKey.
      // So the inverse ("identityKey → tmux session") is identity here.
      tmuxSessionName: meta.key,
      // Appearance fields — populated by gateHostRows (which already reads
      // the frontmatter for the visibility gate). Null-initialized here so
      // the defensive callerUsername===null short-circuit path still emits
      // a well-shaped row; the frontend row falls back to identityKey /
      // fallback hue when null.
      displayName: null,
      colorHue: null,
      task: null,
      roles: [],
      avatarUrl: null,
      passages: [],
      matchCount: 0,
      matchCountCapped: false,
    });
  }
  return rows;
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
      const rows = (await SimpleDBOps.select(
        db.select().from(hosts).where(eq(hosts.userId, userId)),
        "ssh_data",
        userId,
      )) as Array<Record<string, unknown>>;
      candidates = rows.filter((h) => {
        if (!h.enableSsh) return false;
        let cfg: Record<string, unknown> = {};
        if (typeof h.terminalConfig === "string" && h.terminalConfig) {
          try {
            cfg = JSON.parse(h.terminalConfig as string);
          } catch {
            /* ignore */
          }
        } else if (h.terminalConfig && typeof h.terminalConfig === "object") {
          cfg = h.terminalConfig as Record<string, unknown>;
        }
        return cfg.autoTmux !== false;
      });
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
          // The whole SSH motion (connect + grep / gate batch / passage execs +
          // conn.end) holds ONE per-host semaphore slot (verify:ssh-cap). One
          // slot per request is the right granularity: the per-host pipeline
          // opens at most two channels at once (live + archived key listing) and
          // is otherwise serial, and nothing below re-acquires this semaphore.
          return await getHostSemaphore(hostId).run(async () => {
            const conn = await connectOneShot(
              resolved as unknown as Parameters<typeof connectOneShot>[0],
              CONNECT_TIMEOUT_MS,
            );
            try {
              const c = conn as unknown as Parameters<
                typeof discoverIdentitySessionFile
              >[0];
              // Every SSH exec for this host — grep, gate frontmatter batch,
              // passage pass — runs inside ONE per-host timeout, so a host that
              // stalls at any step costs its own rows, never the whole request.
              return await Promise.race<ConversationSearchResult[]>([
                (async () => {
                  const cancels = new CancelVerdicts(c, hostId, Date.now() + perHostTimeoutMs);
                  const rows = await runOneHost(c, hostId, hostName, query, cancels);
                  // Phase 129 Plan 129-04: D-7 deep-gate seam #4 — batched
                  // frontmatter fetch, fail-CLOSED filter. Applied AFTER
                  // runOneHost so live and archived hits share one pass; BEFORE
                  // flatten so hidden hits never enter the aggregated response.
                  // See gateHostRows docblock for the fail-closed rationale.
                  const gatedRows = await gateHostRows(c, hostId, callerUsername, rows);
                  return attachPassages(
                    c,
                    hostId,
                    gatedRows,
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
