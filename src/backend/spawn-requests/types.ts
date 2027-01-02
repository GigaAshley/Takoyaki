/**
 * spawn-requests/types.ts
 *
 * Wire types for the spawn-request protocol (D-04, D-09, D-10, D-19).
 * Internal-to-backend — not exported to frontend (Phase 99 Plan 01).
 *
 * No runtime imports — types-only file.
 */

/**
 * Request file body schema (D-04, D-12).
 * The request-id (uuid) lives in the filename, NOT the body.
 * Extra fields (coord_mxid, target-host, priority, ordinal, retry_count) are
 * rejected by parseRequestBody as malformed (D-05).
 */
export interface SpawnRequestBody {
  // Zero or more role names (replaces single role: string — D-12). Required
  // field; `[]` births a roleless agent with a bare-name identity key.
  roles: string[];
  prompt: string;        // first user message to the newborn agent (D-05)
  task: string | null;   // kept for coord-drop backwards compat; wake fires set null (D-12)
  requested_at: string;  // ISO-Z timestamp for debug tracing
  // Spec-provided user tag for the newborn's frontmatter `users:` field.
  // When present + non-empty, overrides the host-owner creatorUsername auto-tag
  // at birth. Used by scheduled-agent specs that name whose box this spawn
  // belongs to (e.g. news-watcher-riley-email → users:["riley"] so the newborn
  // lands under Riley, not the host owner). For a roleless request without
  // `users`, the worker copies the requester's (`requested_by`) own identity
  // `users:` list when it has one; otherwise the newborn is open.
  users?: string[];
  // Optional typed name (pretty name → slug, same as the dialog's "name it
  // myself"). Absent → pool-picked name.
  name?: string;
  // Optional project slug → newborn's `project:` frontmatter.
  project?: string;
  // Optional tag naming who dropped the request. Logged; never written to
  // the newborn's identity file. When it names an identity on the same host,
  // a roleless request without `users` inherits that identity's `users:`.
  requested_by?: string;
  // Set by a scheduled conversation's fire: its slug, and whether a sensor
  // fired it. Goes into the machine's activity log as who created the agent.
  scheduled?: ScheduledBy;
}

/** A scheduled conversation's fire, named in a new-agent request. */
export interface ScheduledBy {
  slug: string;
  sensor?: boolean;
}

/**
 * Role-request body — a file in the same `~/fleet/spawn-requests/` drop
 * folder, told apart by `kind: "role"`. Creates a role folder the way the
 * new-role dialog does, with a generated avatar and a random color. Unknown
 * fields are rejected as malformed.
 */
export interface RoleRequestBody {
  kind: "role";
  name: string;          // typed pretty name; the backend derives the slug
  description: string;   // seeds the role file's `## Role` section and (one line) its frontmatter `description:`
  requested_at: string;  // ISO-Z timestamp for debug tracing
  requested_by?: string; // the asking agent; on a shared machine, the role goes to whoever can see it when `asker` is absent
  asker?: string;        // username of the person who asked; on a shared machine, the role is shared with just them
}

/**
 * An in-flight pending birth item held in the in-memory queue (D-06, D-08).
 * Carries the parsed request contents plus sweep-provided metadata needed to
 * route the birth.
 */
export interface PendingBirth {
  hostId: string;      // HostRecord.id (string from PerHostState)
  hostIdNum: number;   // parseInt(hostId, 10) for BirthOptions.hostId (Pitfall 2)
  uuid: string;        // from filename (strip .json)
  roles: string[];     // zero or more role names (replaces role: string — D-12)
  prompt: string;      // first user message to the newborn agent (D-05)
  task: string | null;
  requested_at: string;
  users?: string[];    // spec-provided user tag (see SpawnRequestBody.users)
  name?: string;       // typed name (see SpawnRequestBody.name)
  project?: string;    // project slug (see SpawnRequestBody.project)
  requested_by?: string; // log-only (see SpawnRequestBody.requested_by)
  scheduled?: ScheduledBy; // a scheduled conversation's fire (see SpawnRequestBody.scheduled)

  /**
   * Sweep-side decrypted SSH connection bag threaded down from `scanSpawnRequests`
   * (quick-260923-9x1). Consumed directly by `writeResponseFile`'s REMOTE branch
   * via `connectOneShot` — replaces the previous `resolveHostById(hostId, userId)`
   * lookup that silently failed when `userId` was `""` (as it always was on the
   * queue-emitted PendingBirth items produced by `parseSpawnRequestBatch`).
   *
   * OPTIONAL because the LOCAL branch (`isLocalHostId(hostIdNum) === true`) writes
   * to the container's bind-mounted `~/fleet/spawn-requests/` and bypasses SSH
   * entirely — no connection bag needed on that path.
   *
   * Sweep invariant: if a host reaches the queue over the REMOTE branch, its
   * credentials have already been proven decryptable through the defense-in-depth
   * CSKEK filter at `list-substrate-hosts.ts:130`, so `hostConnDetails` will be
   * populated on every REMOTE-emitted item. Absence on a REMOTE item is a hard
   * invariant violation (see writeResponseFile's error-log branch).
   *
   * Source: `list-substrate-hosts.ts:168-177` (CSKEK-decrypted `_connDetails` bag)
   * → threaded through `scanSpawnRequests(host, channel)` reading
   * `(host as SubstrateHostRecord)._connDetails` → `parseSpawnRequestBatch(stdout,
   * hostId, hostConnDetails)` → this field on every emitted PendingBirth.
   */
  hostConnDetails?: Record<string, unknown>;

  /**
   * Sweep-side validation failure (post-code-review M2/M3).
   *
   * When the sweep's parseSpawnRequestBatch runs full parseRequestBody
   * validation and finds the request body malformed (bad JSON / missing
   * fields / invalid role pattern / task too long / etc.), it still enqueues
   * a PendingBirth so the request-id gets a failure file back to coord (rather
   * than silently disappearing). The malformed reason travels here.
   *
   * When present: processBirth short-circuits, skips getHostOwnerUserId +
   * birthIdentity entirely, and drops a `{reason:"malformed", message}`
   * failure file at ~/fleet/spawn-requests/<uuid>.failure.json so coord can
   * potentially iterate on the request body.
   * When absent: normal birth path.
   */
  malformedReason?: string;

  /**
   * Present when the claimed file was a role request (`kind: "role"`). The
   * queue routes these to processRoleRequest instead of an identity birth;
   * the identity fields above are left at their empty defaults.
   */
  roleRequest?: RoleRequestBody;

  /**
   * Sent over the machine's direct route (a `fleet-service` request) rather than
   * dropped in the machine's request folder: `uuid` is the request's id, the
   * newborn's folder records it (`.birth-request`), and the same request sent
   * again answers with the agent it already made.
   */
  direct?: true;

  /**
   * Where the answer goes for a direct-route request: called once with what
   * would otherwise be written to `<uuid>.success.json` / `<uuid>.failure.json`.
   */
  respond?: (kind: "success" | "failure", body: string) => void;
}

/**
 * Success response file body (D-09).
 * Written to ~/fleet/spawn-requests/<uuid>.success.json.
 *
 * The `mxid` field is intentionally omitted. The birth-orchestrator's `ended`
 * event does NOT carry the server-side-derived MXID localpart (which, for
 * pool-picked identities, is `<PoolName>-<Role>[-N]` PascalCase-hyphenated and
 * differs from `name`). Deriving it in the worker would require a redundant
 * `deriveMxidWithOrdinal` call against the Synapse admin API per birth. Since
 * `name` is what coord dispatches on (and directory-search resolves name → mxid
 * unambiguously when needed), the mxid field would be either wrong or wasteful
 * — dropped as YAGNI. If a future consumer genuinely needs the mxid up-front,
 * revisit by either extending the orchestrator's ended event (violates D-20
 * today) or adding a targeted redirection lookup.
 */
export interface SuccessResponse {
  name: string;       // identity folder name (lowercase) — the name to `/id` / DM by
  birthed_at: string; // ISO-Z audit timestamp
  /** Asked into a project that was gone by the time it was filed: it's in Conversations, and why. */
  notFiled?: string;
}

/**
 * Role-request success body, written to ~/fleet/spawn-requests/<uuid>.success.json.
 */
export interface RoleSuccessResponse {
  name: string;       // role slug (folder name under ~/fleet/roles/)
  created_at: string; // ISO-Z audit timestamp
}

/**
 * Failure reason enum (D-10).
 *
 * `peer_host_unreachable` — birth step 1/2/8 hit an SSH-level failure
 * (connect timeout, connection refused, network unreachable) talking to the
 * PEER host (the box the identity is being birthed on). Steps 1/2 do folder
 * probes and mkdir; step 8 does the SFTP relay.json write.
 *
 * `matrix_homeserver_unreachable` — birth step 6 hit a network failure
 * talking to the Matrix Synapse admin API (mint the identity's Matrix
 * account). Distinct from peer-host issues; the fleet Synapse could
 * be down while every managed peer is reachable, or vice versa.
 *
 * Historically these were one enum value (`homeserver_unreachable`) which
 * mixed SSH-to-peer and Matrix-API failures under a name that suggested only
 * the Matrix case — operators wasted debugging cycles looking at Synapse when
 * the real problem was SSH to the peer. Split at the point where the
 * information is already available: `ended.failedStep`.
 *
 * `avatar_failed` / `role_create_failed` — role requests only. The avatar is
 * generated BEFORE anything is written, so `avatar_failed` means no role
 * folder exists and the request can simply be retried.
 *
 * `birth_timeout` — the worker's per-attempt wall-clock timeout fired. Can
 * strike AFTER the peer-side birth has actually started or even completed, so
 * the accompanying `message` carries a "may have been born as X — verify
 * before retrying" instruction to avoid the operator creating a duplicate.
 */
export type FailureReason =
  | "malformed"
  | "role_unknown"
  | "birth_failed"
  | "peer_host_unreachable"
  | "matrix_homeserver_unreachable"
  | "pool_exhausted"
  | "matrix_creds_missing"
  | "birth_timeout"
  // A roleless spawn naming its requester, whose visibility couldn't be read:
  | "visibility_unresolved"
  // Role requests:
  | "avatar_failed"        // avatar generation failed; nothing was created
  | "role_create_failed"   // provisioning the role folder failed
  | "unknown_person";      // the asker isn't someone on the machine; nothing was created

/**
 * Failure response file body (D-10).
 * Written to ~/fleet/spawn-requests/<uuid>.failure.json.
 * message is PRESENT and descriptive when reason === "malformed" (coord can iterate);
 * ABSENT or terse for all other reasons (coord escalates opaquely).
 */
export interface FailureResponse {
  reason: FailureReason;
  message?: string;
}
