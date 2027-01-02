/**
 * sweep-schema.ts — v1 JSONL wire contract for the Phase 92 fleet-status batch sweep.
 *
 * ┌─────────────────────────────────────────────────────────────────────────┐
 * │  WHY TWO-TIER (SweepIdentityLine + SweepPidLine), NOT ONE-LINE-PER-ID?  │
 * ├─────────────────────────────────────────────────────────────────────────┤
 * │  The current poller has TWO keying axes:                                │
 * │    • Source A is PID-keyed  (iterates ~/.claude/sessions/*.json).       │
 * │    • Source B is identity-keyed (iterates ~/.claude/identities/*).      │
 * │  A single flat "one line per identity" shape would (a) force null-pad-  │
 * │  ding of the PID axis for identities with no live claude process, and   │
 * │  (b) force array-nesting when one identity has multiple live PIDs (rare │
 * │  but real — coordinator identities can run parallel claude sessions).   │
 * │  Two-tier keeps each JSONL line flat, matches the caller's own internal │
 * │  decomposition (livenessMap keyed by PID, condensing state keyed       │
 * │  by identity), and keeps the wire small. Rows are joined by `identity`. │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Every line carries `schema_version: 1` and a `line_kind` discriminator so the
 * parser can dispatch. The parser is deliberately LENIENT (never throws): a
 * single malformed line is discarded, mismatched schema_version is REPORTED on
 * the result (not thrown), and the caller — not the parser — owns the "fall
 * back to legacy plumbing" policy (see RESEARCH.md § Backward-compat).
 *
 * Consumers:
 *   - Plan 02: substrate/scripts/fleet-status-sweep.py — emits lines with these
 *     exact field names + shapes (contract enforced by parser tests here).
 *   - Plan 04: ssh-poll-orchestrator.ts — imports parseSweepJsonl +
 *     SWEEP_SCHEMA_VERSION; wires the fallback branch when schemaMismatch=true.
 *   - Plan 05: regression tests — use these types + parser as fixtures.
 */

// ---------------------------------------------------------------------------
// Schema version constant
// ---------------------------------------------------------------------------

/**
 * The current wire schema version. Bump on any breaking field-name / field-
 * shape change. Consumers compare their expected version against every line's
 * `schema_version`; mismatch triggers the caller's fall-back-to-legacy branch.
 */
export const SWEEP_SCHEMA_VERSION = 1 as const;
export type SweepSchemaVersion = typeof SWEEP_SCHEMA_VERSION;

// ---------------------------------------------------------------------------
// Stat-result discriminated union — mirrors StatReadResult in ssh-poll-orchestrator.ts
// ---------------------------------------------------------------------------

/**
 * Server-side stat outcome for a per-PID `/proc/<pid>/stat` read. MUST match
 * the shape of `StatReadResult` in ssh-poll-orchestrator.ts so the caller can
 * feed it into `isStaleFromStat` unchanged (Bounty 9c8d4a72 fix — distinguish
 * transport failure from real PID-dead ENOENT).
 *
 * The sweep script (Plan 02) is responsible for classifying the read outcome
 * server-side and emitting one of these three shapes verbatim. The caller
 * does NOT re-classify — the wire IS the classification.
 */
export type SweepStatResult =
  | { ok: true; content: string }
  | { ok: false; reason: "enoent" | "transport" };

// ---------------------------------------------------------------------------
// SweepRawCosmetics — raw cosmetics shape as emitted by the sweep script
// ---------------------------------------------------------------------------

/**
 * Raw cosmetics shape emitted by the Plan 111-01 sweep script's frontmatter
 * parser. Every field is optional because identity and role files may omit any
 * subset. Field names and types are BYTE-IDENTICAL to the Python emission
 * (sweep script rule: "Field names + types below must be BYTE-IDENTICAL to
 * the TypeScript").
 *
 * Used by SweepIdentityLine.identity_cosmetics and SweepIdentityLine.role_cosmetics.
 * NOT the same as RawCosmetics in identity-appearance.ts — that type is used
 * after the merge; this one is the pre-merge wire shape.
 */
export interface SweepRawCosmetics {
  displayName?: string;
  title?: string;
  colorHue?: number;
  voice?: string;
  task?: string;
  avatar?: string;
  coordinator?: boolean;
  /** The long-term setting; identity side only, present only when on. */
  longTerm?: boolean;
  /**
   * Phase 117 M6 follow-up: project slug from identity frontmatter (validated
   * by the sweep script against PROJECT_SLUG_RE = /^[a-z0-9-]{1,64}$/ before
   * emission — see fleet-status-sweep.py `_read_frontmatter_cosmetics`).
   * Only emitted for identity files, never role files (allowed_keys gate).
   * Consumed by `resolveIdentityAppearance` which threads it into
   * `IdentityAppearance.project`; the frontend's identities-store then keys
   * project-membership derivations on the resulting field.
   */
  project?: string;
  /**
   * Per-user visibility gate list — YAML list of Skynet usernames from
   * frontmatter (`users: [alice, bob]` OR `users:\n  - alice\n  - bob`).
   * Emitted on BOTH identity and role sides; `isIdentityVisibleToUser`
   * (identity-visibility-gate.ts) intersects the two lists at gate-apply
   * time. Empty / absent / non-array falls open per D-3 (zero-migration
   * invariant — every user with host access sees the identity when either
   * side omits `users`). Mirrors `users?: string[]` in
   * extractCosmeticsFromFrontmatter (identity-artifact-reader.ts L2544)
   * and the emission at fleet-status-sweep.py `_read_frontmatter_cosmetics`.
   */
  users?: string[];
}

// ---------------------------------------------------------------------------
// SweepIdentityLine — one per identity folder under ~/.claude/identities/
// ---------------------------------------------------------------------------

/**
 * Source-B parity — one JSONL line per identity name emitted by the sweep
 * script's server-side enumeration of subdirectories under `~/.claude/identities/`.
 *
 * Field ↔ RESEARCH.md exec-site parity (see SWEEP_FIELD_PARITY):
 *   • dormant           ↔ B1 (`.dormant` sentinel present)
 *   • compact_requested ↔ B2 (`.compact-queued` sentinel present — the
 *                          agent or the app asked the supervisor to condense)
 *   • compacting        ↔ B3 (`.compacting` sentinel present — the supervisor
 *                          is running the compaction right now)
 *                          The identity is "condensing" while EITHER is true.
 *   • jsonl_path        ↔ B4 (Phase 32 discovery result, null when no match)
 *   • (B5 retired — the `/id reset` transcript scan went away with reset)
 *   • identity_cosmetics ↔ B6 (Plan 111-01: raw identity frontmatter cosmetics;
 *                          `role` from the same read also arrives here — see B6
 *                          comment in SWEEP_FIELD_PARITY)
 *   • role_cosmetics    ↔ B7 (Plan 111-01: raw role frontmatter cosmetics,
 *                          resolved via per-tick memo; null when no role)
 *   • pinned            ↔ B8 (Plan 111-01: `.pinned` sentinel present — a pin for
 *                          everyone who can see the agent)
 *   • pinned_by         ↔ B12 (the people who have it pinned for themselves,
 *                          one per line of `.pinned-by`)
 *   • archived          ↔ B9 (Phase 115 Plan 115-05 disk-root axis. Retired
 *                          in the Phase 122 shape follow-up alongside the
 *                          sidebar Archived section + wire pump; the Python
 *                          sweep no longer walks identities-archive/ so this
 *                          field is now always undefined on new sweeps. Kept
 *                          on the TS shape as optional to survive rolling-
 *                          deploy windows where a peer host still runs a
 *                          pre-Phase-122 sweep script.)
 */
export interface SweepIdentityLine {
  line_kind: "identity";
  schema_version: SweepSchemaVersion;
  identity: string;
  dormant: boolean;
  // Condense sentinels — optional so a peer host still running an older
  // sweep script (which emits neither key, and may still emit retired keys
  // that the lenient cast simply ignores) parses cleanly. Consumers MUST read
  // these with `=== true` so absent ⇒ not condensing.
  compact_requested?: boolean;
  compacting?: boolean;
  jsonl_path: string | null;
  // Phase 111 Plan 111-01: appearance fields — optional (?: not required) so
  // a mid-distribution older box that emits a line without these keys still
  // parses without error. isSweepLineOfCurrentSchema checks only schema_version
  // and line_kind; the bare cast at the parse loop admits lines with these keys
  // absent, yielding undefined values. The source-B adapter in
  // ssh-poll-orchestrator treats undefined appearance identically to null
  // (fail-open: hold the last resolved appearance, never blank the row).
  role?: string | null;
  identity_cosmetics?: SweepRawCosmetics | null;
  role_cosmetics?: SweepRawCosmetics | null;
  // Multi-role: every role named in the identity's `role:` frontmatter, in
  // file order ([] when none). `role` / `role_cosmetics` above stay null for
  // a multi-role identity (no inherited look); `roles_cosmetics` carries each
  // listed role's cosmetics, index-aligned with `roles`, for the visibility
  // gate — emitted only when there is more than one role.
  roles?: string[];
  roles_cosmetics?: Array<SweepRawCosmetics | null>;
  pinned?: boolean;
  // The people who have it pinned for themselves (`.pinned-by`). A gate-only
  // list: the server turns it into each person's own `pinned` and never sends
  // it on. Absent on older sweeps (nobody).
  pinned_by?: string[];
  // Digest of the identity's avatar sibling files + role avatar files (mtime +
  // size). Baked into avatarUrl as `&v=` so browsers can cache avatar bytes as
  // immutable. null when the appearance read failed; absent on older sweeps.
  avatar_version?: string | null;
  // True while the identity's agent-desktop X server is alive (the pane's
  // desktop button). Absent on older sweeps → treated as not running.
  desktop_running?: boolean;
  // Phase 115 Plan 115-05 archived axis retired in the Phase 122 shape
  // follow-up. Kept as optional so the orchestrator's belt-and-braces
  // `line.archived === true` skip still typechecks during rolling-deploy
  // windows where a peer host runs the older sweep script that still emits
  // archived rows; on Phase 122+ sweeps the field is always undefined.
  archived?: boolean;
}

// ---------------------------------------------------------------------------
// SweepPidLine — one per live claude PID discovered under ~/.claude/sessions/*.json
// ---------------------------------------------------------------------------

/**
 * Source-A parity — one JSONL line per live claude PID emitted by the sweep
 * script's server-side enumeration of `~/.claude/sessions/*.json`.
 *
 * Field ↔ RESEARCH.md exec-site parity (see SWEEP_FIELD_PARITY):
 *   • identity                 ↔ A4+A5 folded server-side (PID → tmux pane →
 *                                tmux session name = identity). Replaces the
 *                                two-exec `resolvePidToTmuxSession` fan-out.
 *   • pid                      ↔ A0 (PID lifted from filename)
 *   • session_json             ↔ A1 (~/.claude/sessions/<pid>.json contents;
 *                                null when file missing/unreadable; caller
 *                                still runs parseSessionJson unchanged)
 *   • stat_result              ↔ A2 (discriminated union — see SweepStatResult)
 *   • per_session_stop_mtime_ms ↔ A6 (Phase 59 `stop-<sid>.json` mtime → ms)
 *   • activity_mtime_ms         ↔ A7 (Phase 62 `activity` marker mtime → ms)
 *   • stopped_mtime_ms          ↔ A8 (Phase 62 `stopped` marker mtime → ms)
 *   • per_session_stop_payload  ↔ A9 (per-session Stop payload; null when
 *                                absent; caller runs parseStopHookPayload
 *                                unchanged)
 *   • dormant_a                 ↔ A10 (dormant sentinel probed via source-A
 *                                path; equal to SweepIdentityLine.dormant in
 *                                the common case per RESEARCH G7, but kept
 *                                as a distinct field so the caller's dual-
 *                                frame code path in Plan 04 stays byte-for-
 *                                byte unchanged)
 *   • jsonl_tail                ↔ A12 (up-to-256KB tail of the identity's
 *                                active JSONL for the ai-title scan; null
 *                                when path unknown/unreadable; caller runs
 *                                scanTailForLatestAiTitle unchanged). When
 *                                jsonl_tail_base is a number it is NOT the
 *                                tail but only the whole lines appended past
 *                                that byte offset (see --known-tails in the
 *                                sweep script); the caller splices it onto
 *                                the tail it already holds.
 *   • jsonl_tail_file / _end    ↔ which file was read ("<dev>:<inode>:<path
 *                                hash>") and the byte offset just past the
 *                                last whole line read — what the caller
 *                                sends back as its known position.
 *                                Absent from older sweep scripts.
 *
 * G6 note (safe-char guard): sessionIds failing the /^[a-zA-Z0-9_-]+$/ regex
 * cause the server-side script to emit null for per_session_stop_mtime_ms,
 * activity_mtime_ms, stopped_mtime_ms, and per_session_stop_payload — matches
 * the caller's existing fail-open contract for path-traversal defense.
 */
export interface SweepPidLine {
  line_kind: "pid";
  schema_version: SweepSchemaVersion;
  identity: string;
  pid: number;
  session_json: string | null;
  stat_result: SweepStatResult;
  per_session_stop_mtime_ms: number | null;
  activity_mtime_ms: number | null;
  stopped_mtime_ms: number | null;
  per_session_stop_payload: string | null;
  dormant_a: boolean;
  jsonl_tail: string | null;
  jsonl_tail_file?: string | null;
  jsonl_tail_end?: number | null;
  jsonl_tail_base?: number | null;
}

// ---------------------------------------------------------------------------
// SweepAppLine — one per `~/fleet/apps/<slug>/` folder that passes D-01 or D-02
// ---------------------------------------------------------------------------

/**
 * Source-C parity (Phase 118, D-05) — one JSONL line per app folder emitted by
 * the sweep script's server-side enumeration of `~/fleet/apps/*` (added by
 * Plan 118-01's `_enumerate_apps` + `_build_app_line` in
 * `substrate/scripts/fleet-status-sweep.py`).
 *
 * Field ↔ D-05 wire spec (see SWEEP_FIELD_PARITY C0..C8):
 *   • slug            ↔ folder name (kebab-case, APP_SLUG_RE-validated on emit)
 *   • title           ↔ app.json `title` (D-05 required string)
 *   • description     ↔ app.json `description` (D-05 required string)
 *   • port            ↔ `Environment=PORT=<n>` parsed directly from the unit
 *                      file text at `~/.config/systemd/user/app-<slug>.service`
 *                      (2026-09-19 revision — the pre-fix path shelled out to
 *                      `systemctl --user show`, which fails inside the Skynet
 *                      container's self-poll where dbus/systemd is unreachable).
 *                      Nullable when the unit exposes no PORT (D-05: port may
 *                      be null).
 *   • has_icon        ↔ existence of `icon.webp` in the app folder (D-06:
 *                      BOOLEAN, not a URL — shape 4 owns the serving path).
 *   • created_at_ms   ↔ folder mtime × 1000 (D-08: presence-is-meaning; no
 *                      stored field on disk).
 *   • is_healthy      ↔ true iff a TCP connect to `127.0.0.1:<port>` succeeds
 *                      within APP_PORT_PROBE_TIMEOUT_SEC (2026-09-19 revision;
 *                      pre-fix this was ActiveState=active from systemctl).
 *                      D-01 (c) + D-02 carve-out: app with unit-exists but
 *                      port-not-listening still emits with is_healthy=false.
 *   • health_message  ↔ D-03 human-readable diagnostic; present only when
 *                      is_healthy=false. the user's steer:
 *                      "not running — ask an agent to check on it" (Plan 118-01
 *                      landed the literal Python-side string).
 *
 * Wire-name discipline: byte-identical snake_case to the Python emit dict in
 * `_build_app_line`. The parser dispatch below (`parseSweepJsonl`) casts, does
 * NOT runtime-validate — downstream (118-04 orchestrator adapter → 118-03 Zod
 * schema) is the runtime-validation gate. See threat model T-118-02-IV.
 *
 * Rolling-deploy safety: adding this line kind is ADDITIVE per RESEARCH.md
 * § Pitfall 6. SWEEP_SCHEMA_VERSION is NOT bumped — older parsers hit the
 * `else { unknownLines += 1 }` branch for `line_kind: "app"` and continue
 * processing identity + pid lines fine. Newer parser with older Python gets
 * an empty appLines array (valid state — box has no apps to report).
 */
export interface SweepAppLine {
  line_kind: "app";
  schema_version: SweepSchemaVersion;
  slug: string;
  title: string;
  description: string;
  port: number | null;
  has_icon: boolean;
  /**
   * Short digest of icon.webp's stat (null when there is no icon). Baked into
   * the icon URL as `?v=` so browsers cache the bytes as immutable — same
   * scheme as SweepIdentityLine.avatar_version. Optional: older emitters
   * don't send it.
   */
  icon_version?: string | null;
  created_at_ms: number;
  is_healthy: boolean;
  health_message: string | null;
  /**
   * Phase 130: per-user visibility gate list from app.json's optional
   * `users` field. Read by `_build_app_line` in
   * substrate/scripts/fleet-status-sweep.py; well-formed list of strings →
   * verbatim, everything else → null (D-3 fallback, falls open at the gate
   * seam — mirrors identity/role/project discipline).
   *
   * Rolling-deploy safety: this field is ADDITIVE (Pitfall 6). Older TS
   * parsers pre-130 simply drop the unknown key when destructuring
   * SweepAppLine; older Python emitters pre-130 don't send the key, so
   * the field is `undefined` on the parsed object and downstream code
   * coerces to `null` via `?? null` at the adapter seam (Plan 118-04's
   * adaptAppLineToState in ssh-poll-orchestrator.ts).
   *
   * Field is on the wire snake_case — the frontend-facing AppState uses
   * camelCase `users` (same word — no rename needed).
   */
  users: string[] | null;
  /**
   * convo-scoped apps: the identity that owns a conversation app (it lives
   * under ~/fleet/identities/<owner>/apps/), or null for a sidebar app.
   * Additive — older emitters don't send it (undefined → null at the adapter).
   */
  owner?: string | null;
  /**
   * convo-scoped apps: true while a current-style app is asleep, false while
   * awake, null when not applicable (old-style app) or unknown. Additive.
   */
  asleep?: boolean | null;
  /**
   * project-scoped apps: the project a project app belongs to (it lives under
   * ~/fleet/projects/<project>/apps/), or null for sidebar and conversation
   * apps. Its `users` then carries the project's audience. Additive.
   */
  project?: string | null;
}

// ---------------------------------------------------------------------------
// Union + narrow validator
// ---------------------------------------------------------------------------

/**
 * Source E: the host's full non-archived project list, ONE line per tick from
 * `_enumerate_projects` in `fleet-status-sweep.py`. A single array-carrying
 * line (not one line per project) so "zero projects" (line present, empty
 * array) is distinguishable from "older sweep that doesn't enumerate projects"
 * (line absent). Lets projects created straight on disk reach open clients —
 * the /projects HTTP routes are not the only way a project appears.
 */
export interface SweepProjectListLine {
  line_kind: "project-list";
  schema_version: SweepSchemaVersion;
  projects: Array<{
    slug: string;
    display_name: string;
    users: string[] | null;
    /**
     * Nested projects: the parent project's slug from project.md's
     * `parent:` frontmatter (slug-validated, never the project's own slug),
     * or null for top level. Absent on lines from an older sweep — read as
     * null.
     */
    parent?: string | null;
  }>;
}

/**
 * Source F: the machine's open changes, ONE line per tick from `_enumerate_changes` in
 * `fleet-status-sweep.py` — changes waiting their turn or running, people's refusals and
 * failures from the last day, archives stuck 10 minutes or more, agents on their way back
 * from the archive. `audience` / `to_audience` / `by_user` / `by_agent` are gate-only: the
 * per-user filter reads them and strips them (app-frame-filter.ts).
 */
export type SweepChangeState =
  | "waiting"
  | "running"
  | "returning"
  | "refused"
  | "failed"
  | "unfiled"
  | "taken"
  | "stuck";

export interface SweepChangeEntry {
  id: string;
  seq: number | null;
  kind: string;
  state: SweepChangeState;
  target: { type: "agent" | "app" | "project" | "role"; name: string | null; display_name?: string; task?: string };
  /** Who can see the target: null = everyone on the machine. */
  audience: string[] | null;
  at: number | null;
  /** Where a move goes: a project (null = out of any), a parent (null = top level), or pinned. */
  to?: { project?: string | null; parent?: string | null; pinned?: boolean };
  to_audience?: string[] | null;
  by_user?: string;
  by_agent?: string;
  reason?: string;
  code?: string;
  /** An agent on its way back: what its row shows, and where it lands. */
  card?: { display_name: string; project: string | null; task?: string };
  /** Who can see the project an agent coming back lands in (gate-only). */
  card_audience?: string[] | null;
}

export interface SweepChangesLine {
  line_kind: "changes";
  schema_version: SweepSchemaVersion;
  changes: SweepChangeEntry[];
}

export type SweepLine =
  | SweepIdentityLine
  | SweepPidLine
  | SweepAppLine
  | SweepProjectListLine
  | SweepChangesLine;

/**
 * Narrow type-guard used by parseSweepJsonl (and available to tests). Returns
 * true only when `obj` is a plain object with the current schema_version AND a
 * recognised line_kind. Deliberately does NOT deep-validate every field — the
 * parser's job is "shape it enough for the caller"; the caller's own consumers
 * (parseSessionJson, parseStopHookPayload, isStaleFromStat) handle deeper
 * validation of the payload fields.
 */
export function isSweepLineOfCurrentSchema(obj: unknown): obj is SweepLine {
  if (obj === null || typeof obj !== "object") return false;
  const rec = obj as Record<string, unknown>;
  if (rec.schema_version !== SWEEP_SCHEMA_VERSION) return false;
  // Phase 118 Plan 118-02: widened for `line_kind: "app"` (source-C, D-20).
  // `interactive-message` (retired widget system) is deliberately NOT known —
  // an older sweep script still emitting it is counted in unknownLines.
  // The schema_version gate ABOVE this check still applies — a line at a
  // mismatched version is rejected before the line_kind branch is reached.
  return (
    rec.line_kind === "identity" ||
    rec.line_kind === "pid" ||
    rec.line_kind === "app" ||
    rec.line_kind === "project-list" ||
    rec.line_kind === "changes"
  );
}

// ---------------------------------------------------------------------------
// parseSweepJsonl — the lenient parser
// ---------------------------------------------------------------------------

export interface SweepParseResult {
  identityLines: SweepIdentityLine[];
  pidLines: SweepPidLine[];
  /**
   * Phase 118 (source C): app enumeration lines from `_enumerate_apps` in
   * `fleet-status-sweep.py`. Empty when no `~/fleet/apps/` folder exists on
   * the box or when no app passes D-01/D-02 inclusion checks. Downstream
   * consumers (118-04 orchestrator adapter) iterate this array to publish
   * per-app frames + reconcile `lastTickLiveApps` between ticks.
   */
  appLines: SweepAppLine[];
  /**
   * Source E: the host's project list, or null when the sweep emitted no
   * well-formed `project-list` line (older script, or enumeration failed).
   * null means "unknown — keep the last picture", NOT "zero projects".
   */
  projectList: SweepProjectListLine | null;
  /**
   * Source F: the machine's open changes (well-formed entries only), or null when the sweep
   * emitted no `changes` line (older script, or the machine has no front door yet).
   */
  changes: SweepChangeEntry[] | null;
  /**
   * Count of JSON-parseable lines whose `line_kind` was none of "identity",
   * "pid", "app", or "project-list". Observability only; not a failure
   * signal — the parser stays forward-compatible if a future schema adds line
   * kinds, and backward-compatible with retired kinds (e.g. the
   * `interactive-message` widget lines an older sweep script may still emit).
   * Phase 118 (Plan 118-02) added `app` to the known set.
   */
  unknownLines: number;
  /**
   * True iff ANY successfully-JSON-parsed line carried `schema_version !== 1`.
   *
   * SCHEMA_VERSION_MISMATCH_FALLBACK: Plan 04 wires this flag to the "fall
   * back to legacy plumbing this cycle" branch (mirroring the perSessionUsable
   * pattern at ssh-poll-orchestrator.ts L1770–L1790). The parser deliberately
   * does not throw — the caller, not the parser, owns the fallback policy per
   * RESEARCH.md § Backward-compat.
   */
  schemaMismatch: boolean;
}

/**
 * Parse a raw JSONL blob (one JSON object per line) emitted by the sweep
 * script into typed identity + pid buckets.
 *
 * Contract:
 *   - Splits on \n, trims empty lines.
 *   - Each line goes through JSON.parse in a try/catch: broken JSON is
 *     silently discarded (a single garbled line MUST NOT fail the batch,
 *     matches "prefer sweep, fall back to legacy" contract).
 *   - Successfully parsed objects with `schema_version !== 1` flip
 *     `schemaMismatch` to true but are otherwise dropped.
 *   - Objects with a known line_kind land in the appropriate bucket; objects
 *     with an unrecognised line_kind increment `unknownLines`.
 *   - NEVER throws.
 */
export function parseSweepJsonl(raw: string): SweepParseResult {
  const identityLines: SweepIdentityLine[] = [];
  const pidLines: SweepPidLine[] = [];
  // Phase 118 Plan 118-02 (D-20): source-C app lines from `_enumerate_apps`.
  // Sibling to identityLines / pidLines; the empty-input fast-path below
  // returns this array so consumers can safely destructure appLines.
  const appLines: SweepAppLine[] = [];
  let projectList: SweepProjectListLine | null = null;
  let changes: SweepChangeEntry[] | null = null;
  let unknownLines = 0;
  let schemaMismatch = false;

  if (raw === "") {
    return {
      identityLines,
      pidLines,
      appLines,
      projectList,
      changes,
      unknownLines,
      schemaMismatch,
    };
  }

  for (const rawLine of raw.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Malformed JSON: silently discard. This matches the "single bad line
      // must not fail the batch" contract; observability lives in the sweep
      // script's own logging, not here.
      continue;
    }

    if (parsed === null || typeof parsed !== "object") {
      // JSON-legal but not an object (e.g. a bare number or string). Discard.
      continue;
    }

    const rec = parsed as Record<string, unknown>;

    if (rec.schema_version !== SWEEP_SCHEMA_VERSION) {
      // Any mismatched-version line flips the flag; caller decides policy.
      schemaMismatch = true;
      continue;
    }

    if (rec.line_kind === "identity") {
      identityLines.push(parsed as SweepIdentityLine);
    } else if (rec.line_kind === "pid") {
      pidLines.push(parsed as SweepPidLine);
    } else if (rec.line_kind === "app") {
      // Phase 118 Plan 118-02 (D-20): source-C dispatch. Matches the
      // identity/pid lenience discipline — cast, no runtime validation
      // beyond the schema_version + line_kind gates above. Downstream
      // (118-04 orchestrator adapter → 118-03 Zod schema) is the runtime-
      // validation gate for the ten-key D-05 shape. Threat T-118-02-IV.
      appLines.push(parsed as SweepAppLine);
    } else if (rec.line_kind === "project-list") {
      // Source E: unlike the lenient casts above, validate here — a malformed
      // array would otherwise be published as the host's whole project list
      // and wipe its sidebar sections. Bad entries drop the line entirely
      // (projectList stays null = "keep last picture").
      if (isWellFormedProjectList(rec.projects)) {
        projectList = parsed as SweepProjectListLine;
      }
    } else if (rec.line_kind === "changes") {
      // Source F: each entry checked; a malformed one is dropped on its own.
      if (Array.isArray(rec.changes)) {
        changes = rec.changes.filter(isWellFormedChange);
      }
    } else {
      // Unknown line_kind at the current schema version — forward-compat
      // marker (or a retired kind such as `interactive-message` from an older
      // sweep script), not a failure. Bump the counter for observability.
      unknownLines += 1;
    }
  }

  return {
    identityLines,
    pidLines,
    appLines,
    projectList,
    changes,
    unknownLines,
    schemaMismatch,
  };
}

const CHANGE_STATES = new Set(["waiting", "running", "returning", "refused", "failed", "unfiled", "stuck", "taken"]);
const CHANGE_TARGETS = new Set(["agent", "app", "project", "role"]);

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((u) => typeof u === "string");
}

function isWellFormedChange(raw: unknown): raw is SweepChangeEntry {
  if (raw === null || typeof raw !== "object") return false;
  const e = raw as Record<string, unknown>;
  const t = e.target as Record<string, unknown> | null | undefined;
  if (typeof e.id !== "string" || typeof e.kind !== "string" || !CHANGE_STATES.has(e.state as string)) return false;
  if (!t || typeof t !== "object" || !CHANGE_TARGETS.has(t.type as string)) return false;
  if (!(t.name === null || typeof t.name === "string")) return false;
  if (!(e.audience === null || isStringList(e.audience))) return false;
  if (e.to_audience !== undefined && !(e.to_audience === null || isStringList(e.to_audience))) return false;
  if (e.to !== undefined && (e.to === null || typeof e.to !== "object")) return false;
  if (e.by_user !== undefined && typeof e.by_user !== "string") return false;
  if (e.by_agent !== undefined && typeof e.by_agent !== "string") return false;
  return true;
}

function isWellFormedProjectList(
  raw: unknown,
): raw is SweepProjectListLine["projects"] {
  if (!Array.isArray(raw)) return false;
  return raw.every((p: unknown) => {
    if (p === null || typeof p !== "object") return false;
    const r = p as Record<string, unknown>;
    return (
      typeof r.slug === "string" &&
      typeof r.display_name === "string" &&
      (r.users === null ||
        (Array.isArray(r.users) && r.users.every((u) => typeof u === "string"))) &&
      (r.parent === undefined || r.parent === null || typeof r.parent === "string")
    );
  });
}

// ---------------------------------------------------------------------------
// SWEEP_FIELD_PARITY — parity map (RESEARCH.md exec sites → schema fields)
// ---------------------------------------------------------------------------

/**
 * Parity map from RESEARCH.md's per-host / per-PID / per-identity exec
 * inventory to the v1 schema fields that carry those reads (or a documented
 * reason the read is NOT collected in this phase's sweep).
 *
 * Row keys mirror RESEARCH.md § "Current per-identity / per-host exec inventory":
 *   • A0                — per-host source-A enumeration driver
 *   • A1..A12           — per-PID source-A exec sites
 *   • B0                — per-host source-B enumeration driver
 *   • B1..B9            — per-identity source-B exec sites
 *   • C0                — per-host source-C (Phase 118) app enumeration driver
 *   • C1..C8            — per-app source-C fields (D-05 seven emitted fields
 *                        + D-03 health_message carve-out)
 *
 * A `field: string` value means "this read lands in that named field on one of
 * the SweepLine types". A `field: null` + `skipped_reason: string` value means
 * "this read is intentionally NOT emitted this phase" — the reason must be
 * grep-able and match the sweep script's own comment about why.
 *
 * The unit test walks every key and asserts:
 *   (a) declared `field` values exist as actual keys on SweepIdentityLine,
 *       SweepPidLine, or SweepAppLine (typo protection), and
 *   (b) skipped rows have a non-empty `skipped_reason` (documentation
 *       protection).
 */
export type SweepFieldParityEntry =
  | { field: string; skipped_reason?: never }
  | { field: null; skipped_reason: string };

export const SWEEP_FIELD_PARITY: Record<
  | "A0"
  | "A1"
  | "A2"
  | "A3"
  | "A4"
  | "A5"
  | "A6"
  | "A7"
  | "A8"
  | "A9"
  | "A10"
  | "A11"
  | "A12"
  | "B0"
  | "B1"
  | "B2"
  | "B3"
  | "B4"
  | "B5"
  | "B6"
  | "B7"
  | "B8"
  | "B9"
  | "B10"
  | "B11"
  | "B12"
  | "C0"
  | "C1"
  | "C2"
  | "C3"
  | "C4"
  | "C5"
  | "C6"
  | "C7"
  | "C8"
  | "C9"
  | "C10",
  SweepFieldParityEntry
> = {
  // --- Per-host source-A / source-B enumeration drivers ---
  A0: {
    field: null,
    skipped_reason:
      "server-side enumeration driver (ls ~/.claude/sessions/*.json) — no wire field needed; each live PID becomes its own SweepPidLine",
  },
  B0: {
    field: null,
    skipped_reason:
      "server-side enumeration driver (find ~/.claude/identities/) — no wire field needed; each identity folder becomes its own SweepIdentityLine",
  },

  // --- Per-PID source-A exec sites ---
  A1: { field: "session_json" },
  A2: { field: "stat_result" },
  A3: {
    field: null,
    skipped_reason:
      "box-wide last-stop-payload.json is legacy per RESEARCH.md G9; per-session A9 supersedes it. Sweep does NOT emit A3; Plan 04 caller MUST NOT fall back to A3 when per_session_stop_payload is null (matches today's perSessionUsable branch)",
  },
  A4: {
    field: null,
    skipped_reason:
      "PID→tmux pane resolution (cat /proc/<pid>/environ) folded server-side; result surfaces as SweepPidLine.identity",
  },
  A5: {
    field: null,
    skipped_reason:
      "tmux display-message pane→session resolution folded server-side alongside A4; result surfaces as SweepPidLine.identity",
  },
  A6: { field: "per_session_stop_mtime_ms" },
  A7: { field: "activity_mtime_ms" },
  A8: { field: "stopped_mtime_ms" },
  A9: { field: "per_session_stop_payload" },
  A10: { field: "dormant_a" },
  A11: {
    field: null,
    skipped_reason:
      "per-PID Phase 32 JSONL discovery folded into SweepIdentityLine.jsonl_path; source-A PIDs whose identity matches a SweepIdentityLine reuse that path — no separate per-PID discovery on the wire",
  },
  A12: { field: "jsonl_tail" },

  // --- Per-identity source-B exec sites ---
  B1: { field: "dormant" },
  B2: { field: "compact_requested" },
  B3: { field: "compacting" },
  B4: { field: "jsonl_path" },
  B5: {
    field: null,
    skipped_reason:
      "retired: the `/id reset` transcript tail-scan died with agent reset (Condense replaced it); condensing is read from the B2/B3 sentinels instead",
  },
  // Phase 111 Plan 111-01 appearance fields (Plan 111-02 adds TypeScript coverage).
  // Note for B6: the `role` field on SweepIdentityLine also arrives from the same
  // identity-frontmatter read (B6 exec site). A separate B10 was not invented
  // because `role` is a side-effect of the same read as identity_cosmetics.
  B6: { field: "identity_cosmetics" },
  B7: { field: "role_cosmetics" },
  B8: { field: "pinned" },
  // Phase 115 Plan 115-05 disk-root axis retired in the Phase 122 shape
  // follow-up. Field stays here for the parity table so B9 keeps its wire slot
  // documented, but the Python sweep no longer walks identities-archive/, so
  // Phase 122+ sweeps never emit archived: true.
  B9: { field: "archived" },
  B10: { field: "avatar_version" },
  B11: { field: "desktop_running" },
  B12: { field: "pinned_by" },

  // --- Per-host source-C enumeration driver (Phase 118 Plan 118-02, D-20) ---
  C0: {
    field: null,
    skipped_reason:
      "server-side enumeration driver (os.scandir ~/fleet/apps/*/) — no wire field needed; each app folder that passes D-01 or D-02 becomes its own SweepAppLine",
  },

  // --- Per-app source-C fields (Phase 118, D-05 seven fields + D-03 carve-out) ---
  // Byte-name parity with the Python emit dict in _build_app_line (Plan 118-01):
  // snake_case names verbatim, no camelCase drift at this boundary.
  C1: { field: "slug" },
  C2: { field: "title" },
  C3: { field: "description" },
  C4: { field: "port" },
  C5: { field: "has_icon" },
  C6: { field: "created_at_ms" },
  C7: { field: "is_healthy" },
  // C8 covers the D-03 optional carve-out: health_message is only populated
  // when is_healthy=false. Still a wire slot — the field always exists on the
  // interface (nullable). Python emits null when is_healthy=true.
  C8: { field: "health_message" },
  // C9 (Phase 130): per-user visibility gate list from app.json's optional
  // `users` field. Nullable — Python emits null when the field is absent /
  // malformed / empty. Downstream consumer (Plan 118-04 adapter →
  // isAppVisibleToUser gate) reads the list; empty/null falls open per D-3
  // (matches identity + project discipline).
  C9: { field: "users" },
  // C10: icon_version, the icon-file digest baked into the icon URL as `?v=`.
  C10: { field: "icon_version" },
};
