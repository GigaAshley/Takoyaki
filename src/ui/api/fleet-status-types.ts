/**
 * fleet-status-types.ts — browser-side mirror of the Plan 02 wire protocol.
 *
 * These types are intentionally DUPLICATED from src/backend/fleet-status/wire-protocol.ts
 * rather than imported from it. The frontend treats the wire protocol as its
 * own contract; reaching into src/backend/ from src/ui/ would break the build
 * boundary and the tsconfig alias isolation.
 *
 * CONSTRAINT: Field names and discriminants must match wire-protocol.ts EXACTLY.
 * Any change to the backend wire-protocol MUST be mirrored here.
 *
 * The backend validates outbound frames via zod before sending them.
 * The browser trusts frame contents but wraps JSON.parse in try/catch
 * (T-34-18 mitigate — malformed frames logged + dropped, connection stays open).
 * No zod on the browser side — avoids a 10KB+ bundle cost for a validation
 * layer the backend already provides.
 */

// ---------------------------------------------------------------------------
// Schema version — must match FRAME_SCHEMA_VERSION in wire-protocol.ts
// ---------------------------------------------------------------------------

export const FRAME_SCHEMA_VERSION = 1 as const;

import type { MachineChange } from "@/state/machine-changes-store";

// ---------------------------------------------------------------------------
// BackgroundTask — mirrors Stop hook background_tasks[] entry
// ---------------------------------------------------------------------------

interface BackgroundTaskBase {
  id: string;
  status: string;
  description?: string;
}

export interface ShellTask extends BackgroundTaskBase {
  type: "shell";
  command?: string;
}

export interface SubagentTask extends BackgroundTaskBase {
  type: "subagent";
  agent_type?: string;
}

export interface MonitorTask extends BackgroundTaskBase {
  type: "monitor";
  server?: string;
  tool?: string;
}

export interface WorkflowTask extends BackgroundTaskBase {
  type: "workflow";
  name?: string;
}

export interface TeammateTask extends BackgroundTaskBase {
  type: "teammate";
}

export interface CloudSessionTask extends BackgroundTaskBase {
  type: "cloud session";
}

export interface McpTask extends BackgroundTaskBase {
  type: "MCP task";
  server?: string;
  tool?: string;
}

export interface UnknownTask extends BackgroundTaskBase {
  type: string;
}

export type BackgroundTask =
  | ShellTask
  | SubagentTask
  | MonitorTask
  | WorkflowTask
  | TeammateTask
  | CloudSessionTask
  | McpTask
  | UnknownTask;

// ---------------------------------------------------------------------------
// IdentityAppearance — resolved identity cosmetics carried on SessionState
// ---------------------------------------------------------------------------

/**
 * Resolved identity appearance after applying the identity-over-role merge
 * in `resolveIdentityAppearance` (identity-appearance.ts).
 *
 * Field names are publicIdentity()'s names verbatim so the Plan 111-04
 * frontend merge is a straight field copy, not a translation layer.
 *
 * Mirrors backend `SessionStateSchema.identityAppearance` (wire-protocol.ts).
 * MUST stay in lockstep with the backend schema.
 */
export interface IdentityAppearance {
  displayName: string;
  title: string | null;
  colorHue: number | null;
  voice: string | null;
  /** The identity's own voice; null = inherits (optional — older publishers). */
  ownVoice?: string | null;
  task: string | null;
  coordinator: boolean;
  /** Long-term agent (optional — older publishers; read as false). */
  longTerm?: boolean;
  role: string | null;
  /** Multi-role: every role the identity holds (optional — older publishers). */
  roles?: string[];
  /** Three-valued: null = no role; {} = role with no cosmetics; {...} = role values. */
  roleDefaults: Record<string, unknown> | null;
  avatarUrl: string;
  pinned: boolean;
  /** True while the identity's desktop is running (optional — older publishers). */
  desktopRunning?: boolean;
  /** True when the identity file was read this tick, so a null `task` is a
   *  real removal (optional — older publishers). */
  identityFileRead?: boolean;
}

// ---------------------------------------------------------------------------
// SessionState — published state for a (host, tmuxSession)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// AppState — mirror of backend AppStateSchema (wire-protocol.ts:632-644)
// ---------------------------------------------------------------------------

/**
 * Phase 119 Plan 119-01 (D-14, D-16): frontend mirror of the backend
 * `AppStateSchema` at `src/backend/fleet-status/wire-protocol.ts:632-644`.
 * Field-for-field verbatim — `hostId` and `slug` are STRINGS on the wire
 * (matches backend), not numbers.
 *
 * This mirror closes RESEARCH.md Pitfall 1: Phase 118 shipped the backend
 * app-frame types but did NOT extend the frontend type mirror, so the switch
 * in `fleet-status-client.ts` was silently dropping app frames at the default
 * branch. Extending this file + widening `FrontendOutboundFrame` below is the
 * load-bearing first step every downstream 117-* plan depends on.
 *
 * MUST stay in lockstep with the backend schema — any change to
 * wire-protocol.ts `AppStateSchema` MUST be mirrored here.
 */
export interface AppState {
  hostId: string;
  /**
   * The box's machine id, shared by every user's host row for it — what app
   * links name. Absent on frames cached before it existed.
   */
  machineId?: string;
  slug: string;
  title: string;
  description: string;
  port: number | null;
  hasIcon: boolean;
  iconVersion?: string | null;
  createdAtMs: number;
  isHealthy: boolean;
  healthMessage: string | null;
  /**
   * convo-scoped apps: the identity (folder name) that owns a conversation
   * app — it never shows in the sidebar grid, only as chips and in that
   * identity's Apps tab. null/absent for sidebar apps.
   */
  owner?: string | null;
  /** convo-scoped apps: true while a sleep-capable app is asleep (null = n/a). */
  asleep?: boolean | null;
  /** project-scoped apps: the project a project app belongs to, or null. */
  project?: string | null;
}

export interface SessionState {
  hostId: string;
  tmuxSession: string | null;
  sessionId: string;
  // Phase 52 Plan 01 Task 3 — source B (dormant-only identity frames with no
  // live claude process) publishes pid:null. Backend wire schema is
  // z.number().int().nullable(); mirror was missed at Phase 52 and surfaced
  // by Phase 59 unbiased review.
  pid: number | null;
  status: "busy" | "shell" | "idle" | "waiting";
  waitingFor?: string;
  backgroundTasks: BackgroundTask[];
  updatedAt: number;
  // Phase 41 Plan 03 (2026-08-15): the "message either direction" recency
  // signal. Mirrors the backend `SessionStateSchema.lastMessageAt` field
  // (wire-protocol.ts) — carries unix millis of the newest message-bearing
  // JSONL frame (user OR assistant, ignoring tool_use / thinking / lifecycle
  // events). `null` = session has no message-bearing history known;
  // `undefined` = emitting watcher pre-dates Phase 41 Plan 03. Both are
  // treated identically by session-working-store (both cache as null) and
  // both cause the row's compareByRecencyDesc branch to sort no-history-to-top
  // per user's lock. MUST stay in lockstep with the backend schema.
  lastMessageAt?: number | null;
  // Phase 47 Plan 01 (2026-08-20): the inline current-work hint carried
  // from the harness-produced ai-title JSONL line
  // (`{"type":"ai-title","aiTitle":"…","sessionId":"…"}` — see Phase 47
  // CONTEXT.md § domain). Mirrors the backend `SessionStateSchema.aiTitle`
  // field (wire-protocol.ts) — carries the LAST-emitted ai-title string
  // for this session. `null` = session has no ai-title yet (fresh session,
  // or empty/malformed JSONL); `undefined` = emitting watcher pre-dates
  // Phase 47 Plan 01. The frontend consumer treats undefined and null
  // IDENTICALLY (both → working-store cache holds null → row subtitle
  // renders the fallback ellipsis per the LOCKED v14 design). MUST stay
  // in lockstep with the backend schema.
  aiTitle?: string | null;
  // Phase 52 (mirror gap-closure per Phase 53 Plan 02 Task 1): the inline
  // supervisor-dormancy signal. Source: the
  // ~/fleet/identities/<tmuxSession>/.dormant sentinel file on the target
  // host. Semantics: `true` = sentinel present (identity parked by
  // supervisor), `false` = sentinel absent (normal operation), `null` =
  // normalised-null in transit (SSH error), `undefined` = emitting backend
  // pre-dates Phase 52. Frontend treats undefined and null identically (both
  // → false at the session-working-store boundary). Mirrors backend
  // `SessionStateSchema.dormant`. Added only now (Phase 53 Plan 02) because
  // the field was previously undocumented on the browser mirror —
  // tsconfig.app.json's `strict: false` allowed the omission to compile
  // silently; adding it now gives future readers a canonical browser-side
  // type. MUST stay in lockstep with the backend schema.
  dormant?: boolean | null;
  // The backend-authoritative condensing signal: `true` while the agent's
  // context is being condensed in place — `.compact-queued` OR
  // `.compacting` present under ~/fleet/identities/<tmuxSession>/ on the
  // target host. `false` = neither present, `null` = normalised-null in
  // transit, `undefined` = the emitting source does not stamp this axis (or
  // the backend pre-dates it). Frontend treats undefined and null identically
  // at the session-working-store boundary (Axis E). Mirrors backend
  // `SessionStateSchema.condensing`. MUST stay in lockstep with the backend
  // schema.
  condensing?: boolean | null;
  // Phase 59 Plan 01 (WIP-shell-idle-gate 2026-08-29): the two axes that
  // back the WIP-shell-idle-gate predicate. Together they let the frontend
  // decide whether a `shell` status is real mid-turn work or leftover stale
  // state from a completed turn that the harness never rewrote back to idle.
  //
  // `lastStopAt`: unix millis derived UNCONDITIONALLY from the mtime of
  // `~/.claude/fleet-status/stop-<sessionId>.json` on the target host (a
  // per-session file written by the additive Stop hook — separate from the
  // box-wide `last-stop-payload.json` which continues to carry
  // background-tasks for the box-wide consumer path).
  //
  // `lastStatusChangeAt`: unix millis of the most recent poll tick where
  // `sessionJson.status` transitioned to a different value — derived
  // SERVER-SIDE by comparing this-tick status to the previous-tick cached
  // status. NOT sourced from `sessionJson.updatedAt` (which the harness
  // bumps on compose-box typing without a real state transition).
  //
  // Semantics for BOTH fields:
  //   `number` = value present; `null` = normalised-null in transit (backend
  //   may emit when it cannot distinguish); `undefined` = emitting backend
  //   pre-dates Phase 59. Frontend treats undefined and null identically at
  //   the session-working-store boundary — a no-signal `lastStopAt` triggers
  //   the default-on rollout-safety branch of the shell-idle-gate predicate.
  //
  // Mirrors backend `SessionStateSchema.lastStopAt` and
  // `SessionStateSchema.lastStatusChangeAt`. MUST stay in lockstep with the
  // backend schema.
  lastStopAt?: number | null;
  lastStatusChangeAt?: number | null;
  // Phase 62 Plan 04 (WIP hook-based rewrite 2026-08-30): mirror of
  // wire-protocol.ts SessionStateSchema.activityMtime +
  // SessionStateSchema.stoppedMtime (added by Plan 62-03 Task 1 as
  // `z.number().nullable().optional()` — sixth iteration of the
  // T-41-03-05 additive-optional discipline holding FRAME_SCHEMA_VERSION at 1).
  //
  // Source: per-session marker files touched by the Plan 62-01 hook scripts,
  // installed onto managed boxes via Plan 62-02:
  //   - `activityMtime` bumps on `UserPromptSubmit` (user submitted a prompt)
  //     and `PreToolUse` (agent began invoking a tool) via activity-hook.sh.
  //   - `stoppedMtime` bumps on `Stop` (turn finished cleanly), `StopFailure`
  //     (turn ended in error), and `PermissionRequest` (agent blocked waiting on
  //     user for a permission decision — same as done from the affordance's
  //     perspective per CONTEXT.md §Philosophy) via stopped-hook.sh.
  //
  // Consumed by session-working-store's new direct-signal predicate branch
  // (Plan 62-04 Task 2), which computes:
  //   `activityMtime > stoppedMtime` → isWorking = true; else → false.
  // No state machine, no smoothing, no shell-idle gate — just one comparison.
  //
  // Semantics (both fields):
  //   `number`    = mtime present (unix millis).
  //   `null`      = marker file absent OR SSH-hiccup normalised-null. BOTH
  //                 cases trigger the session-working-store's fallback to the
  //                 retained Phase 59 shell-idle-gate predicate (Option-1
  //                 rollout: unupgraded boxes see zero behavior change).
  //   `undefined` = emitting backend pre-dates Phase 62. Frontend treats
  //                 undefined and null identically at the store boundary
  //                 (same convention as Phase 59 lastStopAt).
  //
  // Mirrors backend `SessionStateSchema.activityMtime` and
  // `SessionStateSchema.stoppedMtime`. MUST stay in lockstep with the backend
  // schema — any change to wire-protocol.ts MUST be mirrored here.
  activityMtime?: number | null;
  stoppedMtime?: number | null;
  // When this identity's agent last finished a turn, kept durably per (host,
  // identity) server-side so it survives session rotation and dormancy.
  // Mirrors backend `SessionStateSchema.lastFinishAt`. Feeds the attention
  // store (sidebar unread marks + recency ordering).
  lastFinishAt?: number | null;
  // Phase 90 Plan 00 (Wave 0, 2026-09-08 — D-10 delivery mechanism): per-session
  // context% (0-100). Populated by subscription-registry at frame-publish time
  // from the backend contextpct-store shared map, which is dual-written by the
  // two `context_pct` WS emission sites in claude-session-server.ts.
  //
  // Consumed by both PrettyView (D-03 mechanical waiver — swaps
  // `useState<number|null>` for `useSessionContextPct(hostId, tmuxSession)`)
  // and the future Plan 06 relay-pane badge appendage. Zero drift risk — the
  // same agent viewed on either surface reads identical values.
  //
  // Semantics: `number` → context% present; `null` → no reading yet (fresh
  // session, dormant, or SSH hiccup — hold-last discipline applies at the
  // consumer); `undefined` → emitting backend pre-dates Phase 90 Plan 00,
  // frontend treats as null. Mirrors backend `SessionStateSchema.contextPct`.
  contextPct?: number | null;
  // The conversation's prompt cache: when its last model call was sent (epoch
  // ms) and the cache lifetime in seconds (300 or 3600). Stamped beside
  // contextPct; null/undefined = unknown. Feeds the task pill's cache timer.
  promptCache?: { lastCallAt: number; ttlSeconds: number } | null;
  // Phase 111 Plan 111-02 (2026-09-16): resolved identity appearance from the
  // host-side sweep — display name, title, colorHue, voice, task, coordinator,
  // role, roleDefaults, avatarUrl, pinned. Populated by
  // ssh-poll-orchestrator's source-B adapter via resolveIdentityAppearance;
  // flows through the registry untouched (NOT re-stamped).
  //
  // Semantics: object → fully resolved; null → identity file unreadable this
  // tick (hold last, never blank — D-09); undefined → emitting backend predates
  // Plan 111-01 or this is a source-A frame (treat as null at consumer).
  // Mirrors backend `SessionStateSchema.identityAppearance`. MUST stay in
  // lockstep with the backend schema.
  identityAppearance?: IdentityAppearance | null;
}

// ---------------------------------------------------------------------------
// FrontendInboundFrame — frames sent FROM frontend client TO backend
// ---------------------------------------------------------------------------

export interface FrontendSubscribeFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "subscribe";
}

export interface FrontendPingFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "ping";
}

export type FrontendInboundFrame = FrontendSubscribeFrame | FrontendPingFrame;

// ---------------------------------------------------------------------------
// FrontendOutboundFrame — frames sent FROM backend TO frontend clients
// ---------------------------------------------------------------------------

export interface FrontendSnapshotFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "snapshot";
  states: SessionState[];
}

export interface FrontendUpdateFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "update";
  state: SessionState;
}

export interface FrontendGoneFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "gone";
  hostId: string;
  tmuxSession: string | null;
  sessionId: string;
}

export interface FrontendPongFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "pong";
}

// (Phase 115 Plan 115-06 FrontendIdentityArchivedFrame retired in the Phase 122
//  shape follow-up alongside the sidebar Archived section + wire pump.)

// Phase 117 Plan 117-06 (D-37): project-list-changed frame — DISTINCT wire
// message published by the backend on every project create / archive / session
// project assignment via subscription-registry.publishProjectListChanged
// (117-03). Consumed by fleet-status-client onmessage dispatch (added here) →
// routes into the frontend's projects store slice via the AppShell-provided
// onProjectListChanged callback (setProjects on conversation-store). Mirrors
// wire-protocol.ts FrontendProjectListChangedFrameSchema. MUST stay in
// lockstep — any wire-protocol change is mirrored here.
export interface ProjectListEntry {
  slug: string;
  displayName: string;
  hostId: string;
  hostname: string;
  archived: boolean;
  // Raw `parent:` slug from the project.md (same host), or null for top
  // level. Optional so frames from an older backend still type-check; the
  // sidebar resolves missing parents and loops to top level.
  parent?: string | null;
}
export interface FrontendProjectListChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "project-list-changed";
  // hostId scopes this frame to ONE host — client merges by dropping
  // existing state.projects entries with matching hostId and splicing in
  // the incoming rows. Empty projects[] is a legitimate "this host now
  // has zero projects" delta.
  hostId: string;
  projects: ProjectListEntry[];
}

// session-project-changed frame — per-identity delta from a session-project
// write (sidebar drag-drop onto a project, or clear). Distinct from
// project-list-changed: only which identity belongs to which project has
// changed; the projects[] array itself is unchanged. Mirrors wire-protocol.ts
// FrontendSessionProjectChangedFrameSchema. MUST stay in lockstep — any
// wire-protocol change is mirrored here.
export interface FrontendSessionProjectChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "session-project-changed";
  identityKey: string;
  hostId: number;
  project: string | null;
}

// Phase 119 Plan 119-01 (D-14, D-16): three new frame arms mirroring the
// Phase 118 backend wire-protocol.ts app-snapshot / app-update / app-gone
// schemas (wire-protocol.ts:646-663). Together they carry the sidebar's live
// app-registry view — snapshot on subscribe / update on state change / gone
// on removal. Consumed by the `fleet-status-client.ts` switch dispatch
// (extended in the same plan/task pair) which forwards to three optional
// callbacks that later 117-* plans wire to the app-tiles store slice. MUST
// stay in lockstep with the backend schemas.
export interface FrontendAppSnapshotFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "app-snapshot";
  apps: AppState[];
  /** Hosts this snapshot speaks for; absent = every host. */
  reportedHostIds?: string[];
}

export interface FrontendAppUpdateFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "app-update";
  app: AppState;
}

export interface FrontendAppGoneFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "app-gone";
  hostId: string;
  slug: string;
}

// read-state-changed — this user's "seen up to" mark for one agent
// conversation advanced (on this or another of their tabs/devices). Mirrors
// wire-protocol.ts FrontendReadStateChangedFrameSchema.
export interface FrontendReadStateChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "read-state-changed";
  hostId: string;
  identityName: string;
  seenFinishAt: number;
}

// held-sends-changed — this user's outside sends waiting for approval changed;
// read them again. Mirrors wire-protocol.ts FrontendHeldSendsChangedFrameSchema.
export interface FrontendHeldSendsChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "held-sends-changed";
}

// dm-state-changed — an agent DM'd this user, or they saw the DM (on this or
// another tab/device). DM'd while lastDmAt > seenDmAt. Mirrors wire-protocol.ts
// FrontendDmStateChangedFrameSchema.
export interface FrontendDmStateChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "dm-state-changed";
  hostId: string;
  identityName: string;
  lastDmAt: number;
  seenDmAt: number;
}

// agent-notified — an agent just notified this user; carries the words for a
// browser notification. notificationId is the same on every tab. Mirrors
// wire-protocol.ts FrontendAgentNotifiedFrameSchema.
export interface FrontendAgentNotifiedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "agent-notified";
  notificationId: string;
  hostId: string;
  identityName: string;
  agentMxid: string;
  title: string;
  body: string;
}

// relay-rooms-changed — this user was added to a relay room, left one, or one
// was renamed; the tab re-reads its sidebar list. Mirrors wire-protocol.ts
// FrontendRelayRoomsChangedFrameSchema.
export interface FrontendRelayRoomsChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "relay-rooms-changed";
}

// relay-room-attention-changed — someone posted in one of this user's relay
// rooms, or they saw it / posted there. Unread while lastMessageAt >
// seenMessageAt; notified while lastDmAt > seenDmAt. Mirrors wire-protocol.ts
// FrontendRelayRoomAttentionChangedFrameSchema.
export interface FrontendRelayRoomAttentionChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "relay-room-attention-changed";
  roomId: string;
  lastMessageAt: number;
  seenMessageAt: number;
  lastDmAt: number;
  seenDmAt: number;
}

// relay-room-notified — a person just posted in one of this user's relay
// rooms; carries the words for a browser notification. Mirrors wire-protocol.ts
// FrontendRelayRoomNotifiedFrameSchema.
export interface FrontendRelayRoomNotifiedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "relay-room-notified";
  notificationId: string;
  roomId: string;
  title: string;
  body: string;
}

// relay-room-placement-changed — the user pinned, unpinned or moved one of
// their relay rooms on another tab or device. `project` is null whenever
// `pinned` is true. Mirrors wire-protocol.ts
// FrontendRelayRoomPlacementChangedFrameSchema.
export interface FrontendRelayRoomPlacementChangedFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "relay-room-placement-changed";
  roomId: string;
  project: string | null;
  pinned: boolean;
}

// machine-changes — one machine's open changes (its front door), already cut down to what
// this person can see. Mirrors wire-protocol.ts FrontendMachineChangesFrameSchema; the
// entries are machine-changes-store's MachineChange.
export interface FrontendMachineChangesFrame {
  schemaVersion: typeof FRAME_SCHEMA_VERSION;
  type: "machine-changes";
  hostId: string;
  changes: MachineChange[];
}

export type FrontendOutboundFrame =
  | FrontendSnapshotFrame
  | FrontendUpdateFrame
  | FrontendGoneFrame
  | FrontendPongFrame
  | FrontendProjectListChangedFrame
  | FrontendSessionProjectChangedFrame
  | FrontendReadStateChangedFrame
  | FrontendHeldSendsChangedFrame
  | FrontendDmStateChangedFrame
  | FrontendAgentNotifiedFrame
  | FrontendRelayRoomsChangedFrame
  | FrontendRelayRoomAttentionChangedFrame
  | FrontendRelayRoomNotifiedFrame
  | FrontendRelayRoomPlacementChangedFrame
  | FrontendAppSnapshotFrame
  | FrontendAppUpdateFrame
  | FrontendAppGoneFrame
  | FrontendMachineChangesFrame;
