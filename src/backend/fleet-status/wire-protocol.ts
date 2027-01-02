/**
 * Fleet-status wire protocol — versioned zod schemas for every frame shape
 * the fleet-status channel carries (frontend↔backend AND watcher↔backend).
 *
 * schemaVersion is stamped on every frame so future changes can be gated
 * without breaking already-deployed watchers on managed boxes.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Schema version
// ---------------------------------------------------------------------------

export const FRAME_SCHEMA_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// BackgroundTask — mirrors Stop hook background_tasks[] entry (RESEARCH §1)
// ---------------------------------------------------------------------------

const BackgroundTaskBaseSchema = z.object({
  id: z.string(),
  status: z.string(),
  description: z.string().optional(),
});

const ShellTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("shell"),
  command: z.string().optional(),
});

const SubagentTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("subagent"),
  agent_type: z.string().optional(),
});

const MonitorTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("monitor"),
  server: z.string().optional(),
  tool: z.string().optional(),
});

const WorkflowTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("workflow"),
  name: z.string().optional(),
});

const TeammateTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("teammate"),
});

const CloudSessionTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("cloud session"),
});

const McpTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.literal("MCP task"),
  server: z.string().optional(),
  tool: z.string().optional(),
});

// Fallback for unknown task types
const UnknownTaskSchema = BackgroundTaskBaseSchema.extend({
  type: z.string(),
});

export const BackgroundTaskSchema = z.union([
  ShellTaskSchema,
  SubagentTaskSchema,
  MonitorTaskSchema,
  WorkflowTaskSchema,
  TeammateTaskSchema,
  CloudSessionTaskSchema,
  McpTaskSchema,
  UnknownTaskSchema,
]);

export type BackgroundTask = z.infer<typeof BackgroundTaskSchema>;

// ---------------------------------------------------------------------------
// SessionState — mirrors the watcher's published state for a (host, tmuxSession)
//
// Phase 41 Plan 03 (2026-08-15): added `lastMessageAt` as an OPTIONAL,
// NULLABLE numeric field carrying the unix-millis timestamp of the newest
// message-bearing frame in the underlying session JSONL, EITHER DIRECTION
// (user-sent OR assistant-sent). Tool-use, thinking blocks, streaming ticks,
// lifecycle events, and background-task starts/stops do NOT contribute to
// this signal — the recency signal is edge-triggered ONLY on messages either
// direction (user 2026-08-14 lock: "activity = message either direction,
// and only that"). Semantics:
//   - number (unix millis) → newest message-bearing frame timestamp.
//   - null                → no message-bearing history known for this session.
//   - undefined           → emitting watcher pre-dates Phase 41 Plan 03; the
//                           frontend consumer treats undefined and null
//                           identically (both flip the row to the top of the
//                           middle zone per user's no-history-to-top rule).
// Because the field is `.optional().nullable()`, FRAME_SCHEMA_VERSION is
// deliberately HELD AT 1 — additive+optional extensions never require a
// version bump (T-41-03-05 mitigation). If a future breaking change lands,
// THAT change bumps the version.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 47 Plan 01 (2026-08-20): added `aiTitle` as an OPTIONAL, NULLABLE
// string field carrying the harness-produced current-work hint for a session.
// Source: the LAST JSONL line matching `{"type":"ai-title","aiTitle":"…",
// "sessionId":"…"}` in the session's `.claude/projects/<hash>/<uuid>.jsonl`,
// discovered via the same Phase 32 `discoverIdentitySessionFile` flow the
// lastMessageAt scan uses (see Phase 47 CONTEXT.md § domain). Semantics:
//   - string  → the current ai-title from the session harness (evolves
//               across turns — the LAST line wins).
//   - null    → session has no ai-title yet (fresh session pre-harness-write,
//               or empty JSONL, or malformed line).
//   - undefined → emitting watcher pre-dates Phase 47 Plan 01; the frontend
//               consumer treats undefined and null identically (both flow
//               into the working-store as null → row subtitle renders the
//               fallback ellipsis per the LOCKED v14 design).
// Reconciliation rule at the working-store is LAST-WINS (not max-wins like
// lastMessageAt) — ai-titles evolve as the topic drifts (CONTEXT.md § working-
// store third axis). This schema is purely the wire; reconciliation lives
// downstream in Plan 47-03.
// Because the field is `.optional().nullable()`, FRAME_SCHEMA_VERSION is
// deliberately HELD AT 1 — additive+optional extensions never require a
// version bump (same T-41-03-05 mitigation invariant that Phase 41 Plan 03
// established for lastMessageAt).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 52 Plan 01 (2026-08-20): added `dormant` as an OPTIONAL, NULLABLE
// boolean field carrying the inline supervisor-dormancy signal for a session.
// Source: the `~/fleet/identities/<tmuxSession>/.dormant` sentinel file on
// the target host. Presence of the sentinel ⇔ identity is dormant
// (supervisor-managed pause). Semantics:
//   - true      → sentinel file present; the identity has been parked by the
//                 supervisor and has no live claude process.
//   - false     → sentinel file absent; the identity is in normal operation.
//   - null      → normalised-null in transit (backend may emit null when it
//                 cannot distinguish true/false due to SSH error — treated as
//                 false by the frontend per the AND-of-negations Ready predicate).
//   - undefined → emitting watcher pre-dates Phase 52 Plan 01; frontend
//                 treats undefined and null identically (both → false).
// This field is published by TWO sources in ssh-poll-orchestrator:
//   Source A: per-PID tick — stats the sentinel for live-PID identities.
//   Source B: per-host tick — enumerates ~/fleet/identities/*/ and stats
//             each sentinel for dormant-only identities with no live PID.
// Because the field is `.optional().nullable()`, FRAME_SCHEMA_VERSION is
// deliberately HELD AT 1 — additive+optional extensions never require a
// version bump (same T-41-03-05 mitigation invariant established for
// lastMessageAt and inherited by aiTitle).
//
// Phase 52 Plan 01 Task 3 relaxes `pid` to z.number().int().nullable() so
// source B (dormant-only identities with no live claude process) can publish
// frames with pid:null. Source A still publishes numeric PIDs. Frontend
// consumers treat pid as opaque (Plan 03 only reads dormant + isWorking).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// `condensing` — an OPTIONAL, NULLABLE boolean carrying the backend-
// authoritative "this agent's context is being condensed" signal. (Phase 53
// introduced the slot as `recycling` for the retired agent-reset flow;
// Condense replaced reset and the field was renamed.)
//
// Source: two sentinel files under `~/fleet/identities/<tmuxSession>/` on the
// target host — `.compact-queued` (dropped by the agent or the app to ask
// the supervisor for a compaction) and `.compacting` (held by the supervisor,
// agent-supervisor.sh handle_compaction, while the compaction runs). The
// agent is condensing while EITHER is present. Compaction happens in place:
// the same claude process and the same JSONL session file carry on.
//
// Semantics:
//   - true      → a compaction is queued or in flight.
//   - false     → neither sentinel present.
//   - null      → normalised-null in transit — frontend store treats as
//                 `false` at Axis E because `null === true` is false. Source B
//                 never emits null in practice; defensive only.
//   - undefined → the emitting source does NOT participate in the condensing
//                 axis for this frame. Frontend store Axis E preserves the
//                 cached value (session-working-store.ts). See below.
//
// Sole authority: source B (per-identity enumeration in pollDormantOnlyIdentities)
// is the ONLY publisher that stamps condensing. Source A OMITS the field
// (inline-260830-source-a-omit) — if source A stamped `false` on every
// per-PID publish it would wipe the frontend cache right after source B
// flipped it true, and source B's fingerprint dedup would then suppress the
// re-publish, leaving the store stuck at false for the rest of the window.
//
// Additive-optional invariant: FRAME_SCHEMA_VERSION deliberately HELD AT 1
// (same T-41-03-05 mitigation established for lastMessageAt in Phase 41 and
// inherited by aiTitle in Phase 47 + dormant in Phase 52).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 62 Plan 03 (WIP hook-based rewrite 2026-08-30): added `activityMtime`
// and `stoppedMtime` as OPTIONAL, NULLABLE numeric fields carrying the two
// per-session marker-file mtimes that back the new direct-signal WIP
// predicate. The frontend Plan 62-04 will compute the whole predicate as one
// comparison per session per render:
//
//   `activityMtime > stoppedMtime` → working (affordance lit); else → not
//    working (affordance off).
//
// No state machine, no smoothing, no shell-idle gate — just one comparison.
//
// Sources:
//   - `activityMtime`: mtime of `~/.claude/fleet-status/hooks/<sessionId>/activity`
//     on the target host, × 1000 (seconds → unix millis). Touched by the
//     Plan 62-01 activity-hook.sh, installed via Plan 62-02, on two hook
//     events: UserPromptSubmit (user submitted a prompt) and PreToolUse
//     (agent began invoking a tool).
//   - `stoppedMtime`: mtime of `~/.claude/fleet-status/hooks/<sessionId>/stopped`
//     on the target host, × 1000. Touched by the Plan 62-01 stopped-hook.sh,
//     installed via Plan 62-02, on three hook events: Stop (turn finished
//     cleanly), StopFailure (turn ended in error), PermissionRequest (agent
//     blocked waiting on user for a permission decision — same as done from
//     the affordance's perspective).
//
// Semantics (both fields):
//   - number    → mtime present (unix millis).
//   - null      → marker file absent OR SSH-hiccup normalised-null. The
//                 frontend treats both cases IDENTICALLY at the
//                 session-working-store boundary: both signal "no direct
//                 hook signal available for this session — Option-1 rollout
//                 fallback engages, use the retained Phase 59 predicate."
//   - undefined → emitting backend pre-dates Phase 62. Frontend treats
//                 undefined and null identically at the working-store
//                 boundary (matches the Phase 59 pattern established for
//                 lastStopAt).
//
// Additive-optional invariant: FRAME_SCHEMA_VERSION deliberately HELD AT 1
// — SIXTH iteration of the T-41-03-05 mitigation. Phase lineage:
//   Phase 41 lastMessageAt (2026-08-15)     → held at 1
//   Phase 47 aiTitle       (2026-08-20)     → held at 1
//   Phase 52 dormant       (2026-08-20)     → held at 1
//   Phase 53 condensing    (2026-08-21)     → held at 1
//   Phase 59 lastStopAt+lastStatusChangeAt  (2026-08-29) → held at 1
//   Phase 62 activityMtime + stoppedMtime   (2026-08-30) → held at 1 (this)
//
// Rollout note (CONTEXT.md § Rollout — Option 1, LOCKED for this phase):
// The Phase 59 lastStopAt + lastStatusChangeAt fields (added directly below
// this comment block, see next section) are RETAINED — NOT retired — for the
// entire duration of Phase 62's rollout window. The backend publishes BOTH
// signal sets simultaneously on every frame; the frontend session-working-
// store (Plan 62-04) chooses which predicate applies per-session based on
// marker presence:
//   - activityMtime !== null || stoppedMtime !== null → new predicate
//     (Plan 62-04 mtime comparison).
//   - both null → fall through to the retained Phase 59 shell-idle-gate
//     predicate (user has adapted to the known bugs on unupgraded boxes;
//     adaptation is intact until each box gets the Plan 62-02 installer).
// A follow-up phase (orchestrator-tracked, post-full-rollout) retires the
// Phase 59 fields cleanly once every managed box is confirmed installed.
// Retention over deletion is the blast-radius-safe direction (CLAUDE.md —
// a bad deploy loses user access to her whole fleet).
//
// Cache-preservation cross-reference: the two mtime reads in
// ssh-poll-orchestrator.ts's processPid loop fail-open on SSH hiccup (null
// return) and absent-file (empty stdout) — the cached value is preserved,
// matching the lastMessageAt / aiTitle / dormant / lastStopAt patterns.
// See ssh-poll-orchestrator.ts PidCacheEntry.activityMtime + stoppedMtime.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 90 Plan 00 (Wave 0, 2026-09-08): added `contextPct` as an OPTIONAL,
// NULLABLE numeric field carrying the per-session context-window fill %
// (0-100) — the same value PrettyView's compose-box meter reads today.
//
// D-10 delivery mechanism (user 2026-09-08 plan-checker resolution): rather
// than let contextPct live ONLY in PrettyView's local `useState`, it is
// PROMOTED to a per-session field on fleet-status. Both surfaces subscribe
// via the frontend hook `useSessionContextPct(hostId, tmuxSession)`:
//   - PrettyView (D-03 mechanical waiver): swaps `useState<number|null>` for
//     the hook; the WS `context_pct` frame handler becomes a no-op.
//   - Plan 06 relay-pane badge appendage (future): the badge meter reads from
//     the same hook. Same session key format, same source of truth.
//
// Source: dual-write from the two existing `context_pct` WS emission sites in
// `claude-session-server.ts` into a per-session in-memory shared map
// (`contextpct-store.ts`), read at fleet-status frame publish time
// (subscription-registry.ts) so every snapshot + update frame carries this
// field.
//
// Semantics:
//   - number    → context% present (0-100, integer).
//   - null      → no value known yet for this session (fresh session pre-scrape,
//                 or dormant → null sentinel, or SSH-hiccup normalised-null).
//                 Frontend treats null as "no meter reading — hold last known
//                 value or render nothing" per the existing PrettyView
//                 hold-last discipline (see PrettyView.tsx L566-569 comment).
//   - undefined → emitting backend pre-dates Phase 90 Plan 00. Frontend
//                 consumer treats undefined and null identically at the hook
//                 boundary. (Same additive-optional discipline as every prior
//                 extension.)
//
// Additive-optional invariant: FRAME_SCHEMA_VERSION deliberately HELD AT 1
// — seventh iteration of the T-41-03-05 mitigation. Lineage:
//   Phase 41 lastMessageAt                       → held at 1
//   Phase 47 aiTitle                             → held at 1
//   Phase 52 dormant                             → held at 1
//   Phase 53 condensing                          → held at 1
//   Phase 59 lastStopAt + lastStatusChangeAt     → held at 1
//   Phase 62 activityMtime + stoppedMtime        → held at 1
//   Phase 90 contextPct  (2026-09-08)            → held at 1 (this)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 111 Plan 111-02 (2026-09-16): added `identityAppearance` as an
// OPTIONAL, NULLABLE nested object carrying the resolved identity cosmetics +
// role inheritance — the appearance the conversation list row needs to dress
// itself without a separate GET /identities round-trip.
//
// What and when: Phase 111 appearance resolved from the host-side sweep's raw
// identity + role frontmatter (Plan 111-01 widened the sweep to emit
// `identity_cosmetics`, `role_cosmetics`, `role`, `pinned`). The merge
// (`identity ?? role ?? null`, with the D-05 carve-outs) is applied
// server-side in `ssh-poll-orchestrator`'s source-B adapter (Plan 111-03)
// via `resolveIdentityAppearance` from `fleet-status/identity-appearance.ts`.
// (Phase 115 Plan 115-02: `hidden` retired from the sweep-line appearance set per D-21.)
//
// Source of the value: the sweep's `identity_cosmetics` / `role_cosmetics` /
// `role` / `pinned` fields on each `SweepIdentityLine`, merged in
// the source-B adapter. The resolved object is placed on `SessionState.identityAppearance`
// and flows through `publishSessionState` → `subscription-registry` → snapshot
// and update frames untouched. NOT re-stamped by `subscription-registry`
// (unlike `contextPct` which re-stamps because its source is an out-of-band
// store) — appearance arrives ON the frame already resolved, so re-stamping
// would require a second server-side appearance store, a second authority, which
// D-09 (Plan 111 CONTEXT.md) explicitly forbids.
//
// Semantics (three-valued):
//   - object    → appearance fully resolved from sweep line this tick (Plan
//                 111-04 frontend merge: write these fields onto the identity
//                 row using the names verbatim from `publicIdentity()`).
//   - null      → identity file could not be read on this tick (fail-closed).
//                 Consumer holds its last known appearance and NEVER blanks the
//                 row — an answer that knows less must never blank one that
//                 knew more (D-09). Null is a "hold" signal, not a "clear" signal.
//   - undefined → emitting host predates Plan 111-01 (no appearance fields on
//                 sweep line) OR this is a source-A frame (PID-keyed, not
//                 identity-keyed). Frontend consumer treats undefined identically
//                 to null: hold last, never blank.
//
// Additive-optional invariant: FRAME_SCHEMA_VERSION deliberately HELD AT 1
// — eighth iteration of the T-41-03-05 mitigation. Lineage:
//   Phase 41 lastMessageAt                       → held at 1
//   Phase 47 aiTitle                             → held at 1
//   Phase 52 dormant                             → held at 1
//   Phase 53 condensing                          → held at 1
//   Phase 59 lastStopAt + lastStatusChangeAt     → held at 1
//   Phase 62 activityMtime + stoppedMtime        → held at 1
//   Phase 90 contextPct  (2026-09-08)            → held at 1
//   Phase 111 identityAppearance (2026-09-16)    → held at 1 (this)
// ---------------------------------------------------------------------------

export const IdentityAppearanceSchema = z.object({
  // Field names are publicIdentity()'s names verbatim so the frontend merge
  // (Plan 111-04) is a straight field copy, not a translation layer.
  displayName: z.string(),
  title: z.string().nullable(),
  colorHue: z.number().nullable(),
  voice: z.string().nullable(),
  // The identity's own voice (null = inherits). Optional for older publishers.
  ownVoice: z.string().nullable().optional(),
  task: z.string().nullable(),
  coordinator: z.boolean(),
  // Long-term agent. Optional: older publishers don't emit it (read as false).
  longTerm: z.boolean().optional(),
  role: z.string().nullable(),
  // Multi-role: every role the identity holds. Optional for older publishers.
  roles: z.array(z.string()).optional(),
  // Three-valued semantics: null → no role; {} → role with no cosmetics; {...} → role values.
  roleDefaults: z.record(z.string(), z.unknown()).nullable(),
  avatarUrl: z.string(),
  // The viewer's own pin: a pin for everyone, or theirs (see pin-projection.ts).
  pinned: z.boolean(),
  // Gate-only: the people who have it pinned for themselves. The server turns
  // it into each viewer's `pinned` and strips it before anything is sent.
  pinnedBy: z.array(z.string()).optional(),
  // Phase 117 M6 fix (2026-09-18): `project` field from the identity file's
  // frontmatter (D-05 identity carrier). resolveIdentityAppearance already
  // returns this on the resolved appearance, and the source-B publisher hands
  // it to the frontend via SessionState.identityAppearance — but pre-fix,
  // this schema did NOT declare it, so zod's default strip behavior removed
  // it in transit. Combined with H1, that made live-updating identity
  // project assignments impossible over the WS. Nullable (identity file
  // has no project frontmatter) + optional (backward compat with older
  // publishers that don't emit the field yet).
  project: z.string().nullable().optional(),
  // True while the identity's desktop is running (the pane's desktop button).
  // Optional: older publishers don't emit it.
  desktopRunning: z.boolean().optional(),
  // True when the identity file was read this tick, so a null `task` means
  // the line is gone rather than an unreadable file. Optional: older
  // publishers don't emit it.
  identityFileRead: z.boolean().optional(),
});

export type IdentityAppearance =z.infer<typeof IdentityAppearanceSchema>;

// ---------------------------------------------------------------------------
// Phase 59 Plan 01 (2026-08-29): added `lastStopAt` and `lastStatusChangeAt`
// as OPTIONAL, NULLABLE numeric fields carrying the two axes that back the
// WIP-shell-idle-gate predicate on the frontend.
//
// Sources:
//   - `lastStopAt`: UNCONDITIONALLY the mtime of the per-session Stop file
//     `~/.claude/fleet-status/stop-<sessionId>.json` on the target host,
//     derived via `stat -c %Y * 1000` (seconds → unix millis). Does NOT
//     fall back to the box-wide `last-stop-payload.json` mtime — the
//     box-wide file's mtime bumps on EVERY session's turn-end and would
//     be a false positive for any session that is not the last one to end
//     a turn on that box.
//   - `lastStatusChangeAt`: derived SERVER-SIDE by comparing this-tick
//     `sessionJson.status` to the previous-tick cached status held in
//     `PidCacheEntry.lastStatus`. Updated ONLY when the two differ; on
//     first appearance seeded to `deps.now()`. MUST NOT be sourced from
//     `sessionJson.updatedAt` — the harness bumps `updatedAt` on
//     compose-box typing without a real state transition (would defeat
//     the whole point of the stop-gate).
//
// Semantics (both fields):
//   - number    → value present (unix millis).
//   - null      → normalised-null in transit (backend may emit null when
//                 it cannot distinguish — treated as "no signal" by the
//                 frontend predicate, which then default-ons per rollout
//                 safety).
//   - undefined → emitting backend pre-dates Phase 59 Plan 01. Frontend
//                 consumer treats undefined and null identically at the
//                 session-working-store boundary (see 59-03).
//
// Additive-optional invariant: FRAME_SCHEMA_VERSION deliberately HELD AT 1
// — fifth iteration of the T-41-03-05 mitigation established for
// lastMessageAt in Phase 41 and inherited by aiTitle in Phase 47 + dormant
// in Phase 52 + condensing (then `recycling`) in Phase 53.
// ---------------------------------------------------------------------------

export const SessionStateSchema = z.object({
  hostId: z.string(),
  tmuxSession: z.string().nullable(),
  sessionId: z.string(),
  // Phase 52 Plan 01 Task 3 — relaxed from z.number() to z.number().int().nullable()
  // so source B (dormant-only identity frames with no live claude process) can
  // publish pid:null. Source A still publishes numeric PIDs from /proc enumeration.
  pid: z.number().int().nullable(),
  status: z.enum(["busy", "shell", "idle", "waiting"]),
  waitingFor: z.string().optional(),
  backgroundTasks: z.array(BackgroundTaskSchema),
  updatedAt: z.number(),
  // Phase 41 Plan 03 — recency signal (see block comment above).
  lastMessageAt: z.number().nullable().optional(),
  // Phase 47 Plan 01 — inline current-work hint (see block comment above).
  aiTitle: z.string().nullable().optional(),
  // Phase 52 Plan 01 — inline supervisor-dormancy signal (see block comment above).
  dormant: z.boolean().nullable().optional(),
  // Inline backend-authoritative condensing signal (see block comment above).
  condensing: z.boolean().nullable().optional(),
  // Phase 59 Plan 01 — mtime of the per-session Stop file (see block comment above).
  lastStopAt: z.number().nullable().optional(),
  // Phase 59 Plan 01 — server-derived status-transition timestamp (see block comment above).
  lastStatusChangeAt: z.number().nullable().optional(),
  // Phase 62 Plan 03 — mtime of the per-session activity marker (see block comment above).
  activityMtime: z.number().nullable().optional(),
  // Phase 62 Plan 03 — mtime of the per-session stopped marker (see block comment above).
  stoppedMtime: z.number().nullable().optional(),
  // When this identity's agent last finished a turn — the per-session Stop
  // file mtime, kept durably per (host, identity) by the attention
  // turn-finish store so it survives session rotation, relaunches and
  // dormancy (lastStopAt above resets with the session). Carried on live AND
  // dormant frames. Drives the sidebar unread mark + recency ordering.
  lastFinishAt: z.number().nullable().optional(),
  // Phase 90 Plan 00 (Wave 0, D-10 delivery mechanism) — per-session context %
  // fill (0-100, integer). Populated by subscription-registry.publishSessionState
  // + getSnapshot at frame-publish time from the contextpct-store shared map,
  // which is dual-written by the two `context_pct` WS emission sites in
  // claude-session-server.ts. See block comment above.
  contextPct: z.number().nullable().optional(),
  // The conversation's prompt cache — when its last model call was sent
  // (epoch ms) and the cache lifetime in seconds (300 or 3600). Stamped
  // beside contextPct from the same store; null = unknown. Feeds the task
  // pill's cache timer.
  promptCache: z
    .object({ lastCallAt: z.number(), ttlSeconds: z.number() })
    .nullable()
    .optional(),
  // Phase 111 Plan 111-02 — resolved identity appearance (see block comment above).
  identityAppearance: IdentityAppearanceSchema.nullable().optional(),
});

export type SessionState = z.infer<typeof SessionStateSchema>;

// ---------------------------------------------------------------------------
// WatcherInboundFrame — frames sent FROM watcher TO backend
// ---------------------------------------------------------------------------

const WatcherHelloFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("hello"),
  hostname: z.string(),
});

const WatcherSessionStateFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("session_state"),
  state: SessionStateSchema,
});

const WatcherSessionGoneFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("session_gone"),
  tmuxSession: z.string().nullable(),
  sessionId: z.string(),
});

export const WatcherInboundFrame = z.discriminatedUnion("type", [
  WatcherHelloFrameSchema,
  WatcherSessionStateFrameSchema,
  WatcherSessionGoneFrameSchema,
]);

export type WatcherInboundFrameType = z.infer<typeof WatcherInboundFrame>;

// ---------------------------------------------------------------------------
// FrontendInboundFrame — frames sent FROM frontend client TO backend
// ---------------------------------------------------------------------------

const FrontendSubscribeFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("subscribe"),
});

const FrontendPingFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("ping"),
});

export const FrontendInboundFrame = z.discriminatedUnion("type", [
  FrontendSubscribeFrameSchema,
  FrontendPingFrameSchema,
]);

export type FrontendInboundFrameType = z.infer<typeof FrontendInboundFrame>;

// ---------------------------------------------------------------------------
// FrontendOutboundFrame — frames sent FROM backend TO frontend clients
// ---------------------------------------------------------------------------

const FrontendSnapshotFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("snapshot"),
  states: z.array(SessionStateSchema),
});

const FrontendUpdateFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("update"),
  state: SessionStateSchema,
});

// `reason` discriminator disambiguates the two upstream publishers of `gone`:
//   - "identity_gone": the identity folder disappeared between sweep ticks
//     (self-archive, folder deletion) — the identity is truly gone.
//   - "pid_stale":     a claude PID died but the tmux session persists — the
//     process cycled (e.g. a crash relaunch) and a fresh claude will re-attach in
//     seconds. NOT a true identity-ending event.
// Frontend gates tab-close on `identity_gone` only, so a relaunch never nukes
// the open tab. Sidebar row cleanup applies to both. Optional at the schema
// level for over-the-wire tolerance (drift-lock makes older-clients
// non-issue, but keeping it optional is cheap defense-in-depth).
const FrontendGoneFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("gone"),
  hostId: z.string(),
  tmuxSession: z.string().nullable(),
  sessionId: z.string(),
  reason: z.enum(["identity_gone", "pid_stale"]).optional(),
});

const FrontendPongFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("pong"),
});

// ---------------------------------------------------------------------------
// (Phase 115 Plan 115-06 FrontendIdentityArchivedFrame retired in the Phase 122
//  shape follow-up alongside the sidebar Archived section + wire pump.)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Phase 117 Plan 117-03 (D-37): FrontendProjectListChangedFrame — DISTINCT
// wire message for the projects pool.
//
// Locked wire-shape decision (from 117-03 plan `<action>` block): projects
// are NOT bolted onto SessionState — they get their OWN frame kind. Rationale:
//   1. D-37 lock: projects are a distinct pool (host-level, not session-level
//      or identity-level).
//   2. Full-array-on-every-emit (RESEARCH § Open Q #4): projects are cheap
//      (< 20 typical), and a full replace is simpler than a delta. Frontend
//      snapshotVersion invalidates on every publish which is fine per
//      RESEARCH § Pitfall 4.
//   3. Registry-cache-then-fanout discipline (matches Phase 115): the
//      subscription-registry maintains a single-cell cache and byte-compares
//      on publish to skip idempotent republishes. Snapshot-on-subscribe
//      replays the cached array to reconnecting clients.
//
// Shape: { schemaVersion, type: "project-list-changed", projects: [...] }
//   - projects: Array of { slug, displayName, hostId, hostname, archived, parent }.
//     Each project field is server-derived from the project's frontmatter
//     (Wave 1's Phase 117 Plan 01 primitives).
//
// FRAME_SCHEMA_VERSION deliberately HELD AT 1 — ninth iteration of the
// T-41-03-05 mitigation. Adding a new discriminated-union entry is additive
// and does NOT break older clients (they see a `type` value they don't
// handle and drop it silently at the default branch of the WS switch).
// ---------------------------------------------------------------------------

export const FrontendProjectListChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("project-list-changed"),
  // hostId scopes this frame to ONE host — the frame carries the full
  // projects list FOR THAT HOST, not the whole fleet. Client merges by
  // dropping existing entries with matching hostId and splicing the
  // incoming rows. Empty projects[] means "this host has zero projects
  // now" (last-project-archived case) and is a legitimate delta.
  hostId: z.string(),
  projects: z.array(
    z.object({
      slug: z.string(),
      displayName: z.string(),
      hostId: z.string(),
      hostname: z.string(),
      archived: z.boolean(),
      // Nested projects: parent project slug on the same host, null = top
      // level. Defaults to null so frames from an older producer still parse.
      parent: z.string().nullable().default(null),
    }),
  ),
});

// ---------------------------------------------------------------------------
// session-project-changed — per-session membership ping.
//
// Fires when a single identity's `project:` frontmatter field is written
// (e.g. from the sidebar drag-drop-onto-project gesture). The projects[]
// array itself does NOT change on such a write — only which identity
// belongs to which project — so this frame is DISTINCT from
// project-list-changed and carries only the delta.
//
// The `project` field is nullable: string = assigned to slug; null = cleared
// (the identity is now unassociated with any project).
//
// No idempotent-skip cache; publisher fans out on every call. Additive
// discriminated-union member — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const FrontendSessionProjectChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("session-project-changed"),
  identityKey: z.string(),
  hostId: z.number(),
  project: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Phase 118 Plan 118-03 (D-05, D-06, D-08, D-14): AppState + three new outbound
// frame kinds for source-C apps (~/fleet/apps/<slug>/ + systemd unit +
// three-check inclusion filter).
//
// AppStateSchema mirrors the seven D-05 fields but in FRONTEND camelCase — the
// sweep wire uses snake_case (see SweepAppLine in sweep-schema.ts:211-266) and
// the ssh-poll-orchestrator adapts it to this shape in Plan 118-04. Same
// convention SessionStateSchema uses against SweepIdentityLine's snake_case.
//
// Field-by-field:
//   - hostId, slug: identity for the app (compound key `${hostId}:${slug}`
//     in the registry's apps map per D-09).
//   - title, description: from the app's app.json metadata card
//     (substrate/skills/app-development/templates/app-starter/app.json).
//   - port: from the systemd unit's `PORT=<n>` env (D-07). Nullable — the
//     Python sweep sets port: null when PORT extraction fails.
//   - hasIcon: boolean per D-06 (NOT a URL; shape 4 owns the proxy design).
//   - createdAtMs: unix millis, folder mtime * 1000 per D-08. Frontend
//     formats however it likes.
//   - isHealthy: boolean per D-01 + D-02. False iff the unit exists but is
//     currently stopped (the ONE carve-out that still emits — D-02).
//   - healthMessage: nullable per D-03. Ready-to-render string when
//     isHealthy is false ("not running — ask an agent to check on it");
//     null when the app is healthy.
//
// Three new frame kinds mirror the session snapshot/update/gone trio. Kebab-
// case `type` values.
//
// Additive-optional invariant: FRAME_SCHEMA_VERSION deliberately HELD AT 1 —
// iterations of the T-41-03-05 mitigation. Phase lineage:
//   Phase 41 lastMessageAt                       → held at 1
//   Phase 47 aiTitle                             → held at 1
//   Phase 52 dormant                             → held at 1
//   Phase 53 condensing                          → held at 1
//   Phase 59 lastStopAt + lastStatusChangeAt     → held at 1
//   Phase 62 activityMtime + stoppedMtime        → held at 1
//   Phase 90 contextPct                          → held at 1
//   Phase 111 identityAppearance                 → held at 1
//   Phase 117 project-list-changed (new frame)   → held at 1
//   Phase 118 app-snapshot/update/gone (this)    → held at 1
// (Phase 115 identity-archived frame retired in the Phase 122 shape follow-up.)
// Frontend consumers drop unknown frame kinds at the ws.onmessage default
// branch (fleet-status-client.ts § "Unknown frame type — drop silently"),
// so older clients receiving app frames simply ignore them.
// ---------------------------------------------------------------------------

export const AppStateSchema = z.object({
  hostId: z.string(),
  /**
   * The box's machine id, shared by every user's host row for it. App links
   * name the machine (`/apps/<machineId>/<slug>/pane/`), so a viewer whose
   * own row has a different id matches the link on this. Optional for older
   * clients' cached frames.
   */
  machineId: z.string().optional(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  port: z.number().nullable(),
  hasIcon: z.boolean(),
  // Icon-file digest from the sweep; the client appends it to the icon URL
  // as `?v=` so the bytes cache as immutable. Optional for older clients'
  // cached frames; null when the app has no icon or the emitter predates it.
  iconVersion: z.string().nullable().optional(),
  createdAtMs: z.number(),
  isHealthy: z.boolean(),
  healthMessage: z.string().nullable(),
  /**
   * Phase 130: per-user visibility gate list from app.json's optional
   * `users` field. Adapter (`adaptAppLineToState` in ssh-poll-orchestrator.ts)
   * populates this from SweepAppLine.users with `?? null` coercion for
   * rolling-deploy safety (older Python emitters don't send `users`).
   *
   * WIRE DISCIPLINE (Phase 129 HIGH-1 mirror — gate-only field, MUST NOT
   * leak to subscribers): the app-frame-filter's app-update and
   * app-snapshot branches STRIP this field before emit. Test 22e/22f/22g
   * (app-frame-filter.test.ts) pin the strip discipline. If a caller
   * bypasses the filter and emits an AppState directly, this field WOULD
   * leak — the strip is load-bearing.
   *
   * The field is nullable-AND-optional at the Zod schema level. Rationale:
   *   - Nullable so the adapter can explicitly set `users: null` when the
   *     source has no users list (`?? null` coercion at adaptAppLineToState).
   *   - Optional so the app-frame-filter's `stripAppUsers()` can OMIT the
   *     field entirely from the wire frame — a stripped frame with no
   *     `users` key must survive Zod .parse() at the client. If users were
   *     nullable-required, the client's .parse() would reject a stripped
   *     frame, defeating the wire-strip discipline.
   *
   * Empty array is a valid state (matches identity/role/project discipline
   * — falls open at the gate seam per D-3).
   */
  users: z.array(z.string()).nullable().optional(),
  /**
   * convo-scoped apps: the identity (folder name) that owns a conversation
   * app, or null for a sidebar app. Conversation apps are visible to exactly
   * the users who can see that identity (app-frame-filter), never shown in
   * the sidebar grid, and listed in the identity modal's Apps tab.
   */
  owner: z.string().nullable().optional(),
  /** convo-scoped apps: whether a sleep-capable app is asleep right now (null = n/a). */
  asleep: z.boolean().nullable().optional(),
  /**
   * project-scoped apps: the project a project app belongs to, or null.
   * Shown as a row under that project in the sidebar and in the project
   * window's Apps tab; visible to whoever can see the project (its `users`
   * carries the project's audience).
   */
  project: z.string().nullable().optional(),
});

export type AppState = z.infer<typeof AppStateSchema>;

const AppSnapshotFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("app-snapshot"),
  apps: z.array(AppStateSchema),
  // Hosts whose apps this snapshot speaks for. A client replaces its saved
  // apps only for these hosts and keeps the rest; absent = every host
  // (servers that predate the field).
  reportedHostIds: z.array(z.string()).optional(),
});

const AppUpdateFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("app-update"),
  app: AppStateSchema,
});

const AppGoneFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("app-gone"),
  hostId: z.string(),
  slug: z.string(),
});

// ---------------------------------------------------------------------------
// read-state-changed — one user's "seen up to" mark for one agent
// conversation advanced. Sent ONLY to that user's own subscribers (every tab
// and device they have open) so reading on one clears the unread mark on all.
// `seenFinishAt` is the agent's finished-turn time the user has now seen —
// compared against SessionState.lastFinishAt, never against a clock.
// Additive discriminated-union member — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const FrontendReadStateChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("read-state-changed"),
  hostId: z.string(),
  identityName: z.string(),
  seenFinishAt: z.number(),
});

// ---------------------------------------------------------------------------
// dm-state-changed — an agent DM'd one user, or that user saw the DM. Sent
// ONLY to that user's own subscribers. The conversation is DM'd while
// lastDmAt > seenDmAt (both the DM's Matrix server time; seenDmAt is an echo
// of lastDmAt, 0 when never seen). Additive — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

// held-sends-changed — this user's outside sends waiting for approval (or
// their decided lines) changed. Sent ONLY to that user's own subscribers; it
// carries nothing, and the tab reads them again. Additive —
// FRAME_SCHEMA_VERSION stays at 1.
export const FrontendHeldSendsChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("held-sends-changed"),
});

export const FrontendDmStateChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("dm-state-changed"),
  hostId: z.string(),
  identityName: z.string(),
  lastDmAt: z.number(),
  seenDmAt: z.number(),
});

// ---------------------------------------------------------------------------
// agent-notified — an agent just notified one user (the same event that sends
// their Telegram notification). Sent ONLY to that user's own subscribers, so
// an open tab can show it as a browser notification. `notificationId` is the
// Matrix event id — the same on every tab, used to show it only once.
// Additive — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const FrontendAgentNotifiedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("agent-notified"),
  notificationId: z.string(),
  hostId: z.string(),
  identityName: z.string(),
  agentMxid: z.string(),
  title: z.string(),
  body: z.string(),
});

// ---------------------------------------------------------------------------
// relay-rooms-changed — the user was added to a relay room, left one, or one
// of theirs was renamed. Sent ONLY to that user's own subscribers; the tab
// re-reads its sidebar list. Additive — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const FrontendRelayRoomsChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("relay-rooms-changed"),
});

// ---------------------------------------------------------------------------
// relay-room-attention-changed — someone posted in one of the user's relay
// rooms, or the user saw it / posted there. Sent ONLY to that user's own
// subscribers. The room is unread while lastMessageAt > seenMessageAt, and
// notified (a person posted) while lastDmAt > seenDmAt — all Matrix server
// times, 0 when none. Additive — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const FrontendRelayRoomAttentionChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("relay-room-attention-changed"),
  roomId: z.string(),
  lastMessageAt: z.number(),
  seenMessageAt: z.number(),
  lastDmAt: z.number(),
  seenDmAt: z.number(),
});

// ---------------------------------------------------------------------------
// relay-room-notified — a person just posted in one of the user's relay rooms
// (the same event that sends their Telegram notification), so an open tab can
// show it as a browser notification. `notificationId` is the Matrix event id.
// Additive — FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const FrontendRelayRoomNotifiedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("relay-room-notified"),
  notificationId: z.string(),
  roomId: z.string(),
  title: z.string(),
  body: z.string(),
});

// ---------------------------------------------------------------------------
// relay-room-placement-changed — the user pinned, unpinned or moved one of
// their relay rooms (pinned and in a project are exclusive: `project` is null
// whenever `pinned` is true). Sent ONLY to that user's own subscribers, so
// their other tabs and devices follow. Additive — FRAME_SCHEMA_VERSION stays
// at 1.
// ---------------------------------------------------------------------------

export const FrontendRelayRoomPlacementChangedFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("relay-room-placement-changed"),
  roomId: z.string(),
  project: z.string().nullable(),
  pinned: z.boolean(),
});

// ---------------------------------------------------------------------------
// machine-changes — one machine's open changes (its front door), per host.
//
// The full list for that host on every emit (like project-list-changed): changes waiting
// their turn or running, agents on their way back from the archive, and — for the person
// they're for — refusals, failures, new agents left out of their project, and archives
// whose clean-up is stuck. Each subscriber gets only entries about things they can see,
// and notices only for themselves (app-frame-filter.ts); `mine` = this person asked.
// `to.hidden` = the move's destination is hidden from them. Additive frame kind —
// FRAME_SCHEMA_VERSION stays at 1.
// ---------------------------------------------------------------------------

export const MachineChangeSchema = z.object({
  id: z.string(),
  kind: z.string(),
  state: z.enum(["waiting", "running", "returning", "refused", "failed", "unfiled", "stuck", "taken"]),
  target: z.object({
    type: z.enum(["agent", "app", "project", "role"]),
    name: z.string().nullable(),
    displayName: z.string().optional(),
    task: z.string().optional(),
  }),
  to: z
    .object({
      project: z.string().nullable().optional(),
      parent: z.string().nullable().optional(),
      pinned: z.boolean().optional(),
      hidden: z.boolean().optional(),
    })
    .optional(),
  at: z.number().nullable(),
  reason: z.string().optional(),
  code: z.string().optional(),
  mine: z.boolean(),
  card: z.object({ displayName: z.string(), project: z.string().nullable(), task: z.string().optional() }).optional(),
});

export type MachineChange = z.infer<typeof MachineChangeSchema>;

/** A change as the registry holds it: with the gate-only fields the filter reads and strips. */
export type GatedMachineChange = MachineChange & {
  audience: string[] | null;
  toAudience?: string[] | null;
  byUser?: string;
  byAgent?: string;
  cardAudience?: string[] | null;
};

export const FrontendMachineChangesFrameSchema = z.object({
  schemaVersion: z.literal(FRAME_SCHEMA_VERSION),
  type: z.literal("machine-changes"),
  hostId: z.string(),
  changes: z.array(MachineChangeSchema),
});

export const FrontendOutboundFrame = z.discriminatedUnion("type", [
  FrontendSnapshotFrameSchema,
  FrontendUpdateFrameSchema,
  FrontendGoneFrameSchema,
  FrontendPongFrameSchema,
  FrontendProjectListChangedFrameSchema,
  FrontendSessionProjectChangedFrameSchema,
  FrontendReadStateChangedFrameSchema,
  FrontendDmStateChangedFrameSchema,
  FrontendHeldSendsChangedFrameSchema,
  FrontendAgentNotifiedFrameSchema,
  FrontendRelayRoomsChangedFrameSchema,
  FrontendRelayRoomAttentionChangedFrameSchema,
  FrontendRelayRoomNotifiedFrameSchema,
  FrontendRelayRoomPlacementChangedFrameSchema,
  FrontendMachineChangesFrameSchema,
  AppSnapshotFrameSchema,
  AppUpdateFrameSchema,
  AppGoneFrameSchema,
]);

export type FrontendOutboundFrameType = z.infer<typeof FrontendOutboundFrame>;

// ---------------------------------------------------------------------------
// Helper: build outbound frames with schemaVersion stamped automatically
// ---------------------------------------------------------------------------

export function makeSnapshotFrame(
  states: SessionState[],
): FrontendOutboundFrameType {
  return { schemaVersion: FRAME_SCHEMA_VERSION, type: "snapshot", states };
}

export function makeUpdateFrame(state: SessionState): FrontendOutboundFrameType {
  return { schemaVersion: FRAME_SCHEMA_VERSION, type: "update", state };
}

export function makeGoneFrame(
  hostId: string,
  tmuxSession: string | null,
  sessionId: string,
  reason?: "identity_gone" | "pid_stale",
): FrontendOutboundFrameType {
  return {
    schemaVersion: FRAME_SCHEMA_VERSION,
    type: "gone",
    hostId,
    tmuxSession,
    sessionId,
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function makePongFrame(): FrontendOutboundFrameType {
  return { schemaVersion: FRAME_SCHEMA_VERSION, type: "pong" };
}

/**
 * Phase 117 Plan 117-03 (D-37): construct a `project-list-changed` frame
 * carrying the projects array FOR ONE HOST (scoped by hostId — see schema
 * comment). Called by subscription-registry's publishProjectListChanged
 * after cache-hit deduplication. Wave 2 write routes invoke
 * publishProjectListChanged (not this helper directly).
 */
export function makeProjectListChangedFrame(
  hostId: string,
  projects: Array<{
    slug: string;
    displayName: string;
    hostId: string;
    hostname: string;
    archived: boolean;
    /**
     * Phase 130: accepts `users` on the input type so the internal
     * publish→filter path can carry the gate list; the app-frame-filter
     * project-list-changed branch STRIPS this field before emit so it
     * never reaches the wire (Phase 129 HIGH-1 mirror: `users` is
     * gate-only). The Zod schema at L586-598 deliberately has no `users`
     * key, so client-side parse strips it as a defense-in-depth belt if
     * a caller ever forgets to strip server-side.
     */
    users?: string[] | null;
    /** Nested projects: parent slug or null. Normalized to null when absent. */
    parent?: string | null;
  }>,
): FrontendOutboundFrameType {
  return {
    schemaVersion: FRAME_SCHEMA_VERSION,
    type: "project-list-changed",
    hostId,
    projects: projects.map((p) => ({ ...p, parent: p.parent ?? null })),
  };
}

/** A `machine-changes` frame for one host (gate-only fields stripped by the filter). */
export function makeMachineChangesFrame(
  hostId: string,
  changes: Array<MachineChange | GatedMachineChange>,
): FrontendOutboundFrameType {
  return { schemaVersion: FRAME_SCHEMA_VERSION, type: "machine-changes", hostId, changes };
}

/**
 * Construct a `session-project-changed` frame carrying the identity that
 * just had its `project:` frontmatter field written. Called by
 * subscription-registry's publishSessionProjectChanged from the write
 * route that mutated the file.
 */
export function makeSessionProjectChangedFrame(
  identityKey: string,
  hostId: number,
  project: string | null,
): FrontendOutboundFrameType {
  return {
    schemaVersion: FRAME_SCHEMA_VERSION,
    type: "session-project-changed",
    identityKey,
    hostId,
    project,
  };
}

/**
 * Phase 118 Plan 118-03 (D-14, D-16): construct an `app-snapshot` frame
 * carrying every app currently in the registry's apps map. Emitted by
 * subscription-registry.subscribe() alongside the existing session snapshot +
 * archived-identity re-emit, so a fresh client sees the current app picture
 * without waiting for the next 2s sweep tick.
 *
 * NOTE (Plan 118-03 scope): fan-out at this phase is UNFILTERED. Plan 118-05
 * will layer the per-user host-visibility filter on top (see the plan's
 * T-118-03-IL threat entry — 118-05 must land in the same deploy).
 */
export function makeAppSnapshotFrame(
  apps: AppState[],
  reportedHostIds?: string[],
): FrontendOutboundFrameType {
  return {
    schemaVersion: FRAME_SCHEMA_VERSION,
    type: "app-snapshot",
    apps,
    ...(reportedHostIds !== undefined ? { reportedHostIds } : {}),
  };
}

/**
 * Phase 118 Plan 118-03 (D-13, D-14): construct an `app-update` frame for
 * one app-state add / mutate. Emitted by publishAppUpdate on every publish
 * call — D-13 requires that a health-flip (same slug, isHealthy changed)
 * always emits, so there is NO byte-equality idempotence guard on the
 * registry side.
 */
export function makeAppUpdateFrame(app: AppState): FrontendOutboundFrameType {
  return {
    schemaVersion: FRAME_SCHEMA_VERSION,
    type: "app-update",
    app,
  };
}

/**
 * Phase 118 Plan 118-03 (D-11, D-14): construct an `app-gone` frame for
 * a slug that has dropped out of the sweep between two successful ticks
 * (per-host reconciliation-on-success in ssh-poll-orchestrator, Plan
 * 118-04). Payload is (hostId, slug) — the registry does not need to
 * carry any per-app identifier beyond the compound key.
 */
export function makeAppGoneFrame(
  hostId: string,
  slug: string,
): FrontendOutboundFrameType {
  return {
    schemaVersion: FRAME_SCHEMA_VERSION,
    type: "app-gone",
    hostId,
    slug,
  };
}
