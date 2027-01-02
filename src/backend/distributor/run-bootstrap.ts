/**
 * run-bootstrap.ts — Pre-sweep bootstrap for managed hosts.
 *
 * RESPONSIBILITY:
 *   Runs BEFORE the catalog loop in runSweepForHost. Two idempotent jobs:
 *
 *   1. agent-supervisor systemd bootstrap:
 *      Check whether agent-supervisor.service is already enabled. If not,
 *      run the one-time setup sequence (loginctl enable-linger, daemon-reload,
 *      enable --now). Also runs `systemctl --user daemon-reload` unconditionally
 *      on every sweep — this ensures that when the agent-supervisor.service
 *      UNIT FILE bytes change (via the catalog entry added in this bounty),
 *      systemd has re-read the updated unit before the catalog loop fires the
 *      restart hook.
 *
 *   2. settings.json patch:
 *      Ensure ~/.claude/settings.json has every fleet-required key set:
 *        - permissions.deny includes "AskUserQuestion" (pretty-view hangs
 *          indefinitely on deferred-journaled MCQ tool_use)
 *        - permissions.deny includes "SendUserFile" (it delivers files over
 *          Claude Code's own channel, which the app never shows, and uploads
 *          them to Anthropic; agents share file URLs instead)
 *        - askUserQuestionTimeout: "never" (belt-and-braces same)
 *        - env.DISABLE_AUTOUPDATER: "1" (prevents silent mid-session CLI upgrade)
 *        - env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" (fleet-wide feature enable)
 *        - idleCompaction: false (no compaction of an idle session — the
 *          harness otherwise compacts a 200k+ token session ~54 min into
 *          idleness; needs harness >= 2.1.290, see harness-pin.ts)
 *        - env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: AUTOCOMPACT_PCT (near-limit
 *          compaction fires at 95% of the 1M window, i.e. 95% on the app's
 *          context meter — see AUTOCOMPACT_PCT)
 *        - env.CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" (pins the window
 *          AUTOCOMPACT_PCT is computed against; env outranks the
 *          /autocompact setting, server-sent and experiment windows, and
 *          suppresses the harness's "shrink your window" offer)
 *        - env.DISABLE_AUTO_COMPACT removed (it also kills near-limit
 *          compaction; superseded by idleCompaction: false)
 *        - skipDangerousModePermissionPrompt: true
 *        - crossSessionInbound: "refuse" (no managed host accepts Claude
 *          Code cross-session peer messages — the Matrix relay is the only
 *          agent-to-agent channel; a stray local SendMessage would otherwise
 *          land in a user's chat as if it were their input)
 *        - enableArtifact: false (no agent publishes claude.ai Artifacts;
 *          the Artifact tool is withheld from every session)
 *        - cleanupPeriodDays: TRANSCRIPT_RETENTION_DAYS (the harness otherwise
 *          deletes session transcripts — the app's whole conversation history —
 *          and other session state after 30 days; 0 is rejected, so a large
 *          value is the only way to keep them)
 *        - hooks.UserPromptSubmit contains a "task-field-check" entry (nudges
 *          agents whose identity file's `task:` field is still "Untitled
 *          conversation" — see substrate/scripts/task-field-check.sh)
 *        - hooks.UserPromptSubmit contains a "resume-gap-notice" entry (tells
 *          a session how long it has been since its last activity when the
 *          gap is 30+ minutes — see substrate/scripts/resume-gap-notice.sh)
 *        - hooks.UserPromptSubmit contains an "id-load-context" entry (hands
 *          an `/id <name>` load its identity, role, role-skill, scheduled-task,
 *          wake-up and project context — see substrate/scripts/id-load-context.py)
 *        - hooks.PreToolUse contains an "allow-all-tools" entry with NO
 *          matcher — universal auto-allow that eliminates residual permission
 *          prompts the harness's --dangerously-skip-permissions flag doesn't
 *          cover (rm -rf $HOME / rm -rf / circuit-breaker patterns). See
 *          substrate/scripts/allow-all-tools.sh.
 *        - hooks.PreToolUse, hooks.PostToolUse and hooks.PostToolUseFailure
 *          each contain a "self-edit-baseline-sync" entry matching
 *          Write|Edit|MultiEdit|NotebookEdit|Bash, plus an unmatched one on
 *          hooks.UserPromptSubmit — suppresses
 *          file-watch events on the agent's own edits. See
 *          substrate/scripts/self-edit-baseline-sync.sh.
 *        - hooks.UserPromptSubmit, hooks.PostToolUse (no matcher) and
 *          hooks.SessionStart each contain a "pending-context-drain" entry —
 *          delivers queued file-watch notices at the agent's next turn or
 *          tool call instead of waking it. See
 *          substrate/scripts/pending-context-drain.sh.
 *        - hooks.PreToolUse, hooks.PostToolUse and hooks.PostToolUseFailure
 *          each contain a "shared-folder-check" entry with NO matcher — tells
 *          an agent in its next step when its action pushed a shared role or
 *          skill past the limits, or changed one where this machine doesn't
 *          send changes back. The command checks for the shared-items list
 *          in the shell first, so with nothing shared no Python starts.
 *          See substrate/scripts/shared-folder-check.py.
 *      Merges the flags in without clobbering any other keys (OAuth token,
 *      other hooks, statusLine, theme, etc.). Creates the file if absent.
 *      Idempotent — a jq predicate short-circuits when all are already
 *      correct. Exact count lives in SETTINGS_REQUIRED_KEY_COUNT (derived
 *      from SETTINGS_CHECK_JQ so log lines never drift).
 *
 *   3. gsd-context-monitor cleanup (fleet-wide retirement):
 *      Strip any `.hooks.PostToolUse[]` entry whose command references
 *      `gsd-context-monitor.js` from ~/.claude/settings.json AND remove the
 *      hook file at ~/.claude/hooks/gsd-context-monitor.js if present. The
 *      hook gave false pressure warnings (the harness context meter
 *      overstates actual usage). Idempotent — no-op after first sweep on
 *      each host. The same step also sweeps retired substrate
 *      (RETIRED_SUBSTRATE_FILES / _DIRS / _TREES, RETIRED_USER_UNITS and
 *      RETIRED_IDENTITY_STATE_* — see the constants below).
 *
 *   4. host-parent write (Phase 75 D-03):
 *      Write ~/fleet/host/parent with the parent-fleet HTTPS URL
 *      (single-line, newline-terminated). Read the URL from
 *      process.env.SKYNET_PUBLIC_URL. Idempotent: content-diff check
 *      short-circuits when the file already matches (RESEARCH Pitfall 3 —
 *      prevents mtime churn on every 2s sweep). Missing or malformed env
 *      var: skip entirely (do NOT write empty string; agents surface a
 *      clean "host config missing" error per D-03 when the file is
 *      absent). Failure to write is logged and marked in hadError; the
 *      never-throw contract is preserved. Also removes the legacy
 *      ~/.claude/skynet-parent file on every sweep (rebrand-neutrality —
 *      the file was moved out of the harness folder into the fleet folder).
 *
 *   5. host-name write:
 *      Write ~/fleet/host/name with the box's canonical host.name
 *      (single-line, newline-terminated). Written on every sweep
 *      (host.name is always in scope) with content-diff idempotency
 *      (RESEARCH Pitfall 3 — no rewrite → no mtime churn). Agents read this
 *      file in place of `$(hostname)` when constructing fleet passthrough
 *      file URLs, so cloud-VM boxes whose OS hostname is a meaningless
 *      string (e.g. "ip-172-31-243-143") stop 404'ing with unknown_host.
 *      Failure to write is logged and marked in hadError; the never-throw
 *      contract is preserved. Also removes the legacy ~/.claude/skynet-hostname
 *      file on every sweep (rebrand-neutrality).
 *
 *   6. usage-reporter retirement (the usage meter + its collector are gone):
 *      If ~/.claude/settings.json.statusLine.command is still the
 *      usage-reporter wrapper, restore the original command captured in
 *      ~/.claude/usage/usage-reporter.conf (WRAPPED=), or drop statusLine
 *      entirely when there was no real original. Only once settings.json no
 *      longer points at the wrapper, remove the wrapper, the reporter, the
 *      collector script, the retired install script, and ~/.claude/usage/.
 *      A statusLine that is NOT the wrapper is never touched. Idempotent —
 *      after the first sweep it's a jq read + rm -f on absent paths.
 *
 *   7. identity roles-key migration (`role:` → `roles:`):
 *      In every ~/fleet/identities/<name>/<name>.md and
 *      ~/fleet/identities-archive/<name>/<name>.md, rename the frontmatter
 *      KEY `role:` to `roles:` (value untouched byte-for-byte; first
 *      frontmatter block only; body never touched; CRLF preserved; atomic
 *      write preserving mode). The file-watch baseline
 *      <name>/file-watch/last-snapshot.identity (or the pre-rename
 *      <name>/role-file-watch/ copy) gets the identical
 *      transform first, so running watchers see no diff and don't wake their
 *      agents. A block that already has `roles:` is left alone (and warned
 *      about if it also has `role:`). One `python3 -` exec per host
 *      (ROLES_KEY_MIGRATION_CMD in roles-key-migration.ts — the local surface
 *      runs a TS port of the same rules). Idempotent — steady state is a
 *      listdir + a small read per identity, and nothing is logged unless a
 *      file was migrated or a conflict exists.
 *
 *   7b. runbooks → role skills:
 *      Under every live ~/fleet/roles/<role>/, ensure skills/ exists and
 *      convert each runbooks/<slug> (folder or loose <slug>.md) into
 *      skills/<slug>/SKILL.md with `name:` frontmatter, leaving relative
 *      forwarding links at every old path, and repoint wake-up / scheduled-task
 *      specs that name an old location. Watcher baselines are transformed
 *      first so running watchers stay quiet. One `python3 -` exec per host
 *      (ROLE_SKILLS_MIGRATION_CMD in role-skills-migration.ts — the local
 *      surface runs a TS port of the same rules). Idempotent — converted
 *      entries are links and are skipped; logs only when something changed
 *      or a conflict exists.
 *
 *   8. agent-desktop system packages (Xvnc, openbox, xdotool, ImageMagick):
 *      start a background install of whatever is missing with the host's
 *      package manager (rpm-ostree --apply-live on image-based Fedora, else
 *      apt-get, else dnf), so agents never have to ask the user for admin
 *      rights on first desktop use. The install is detached so it never holds
 *      up the serial sweep; the next sweep reports how it went. One `sh` exec
 *      per host (DESKTOP_DEPS_CMD in desktop-deps.ts). Steady state is five
 *      `command -v` probes and logs nothing.
 *
 * NEVER-THROW CONTRACT:
 *   runBootstrapForHost NEVER rejects. All risky calls are wrapped in
 *   try/catch; failures are logged and the function resolves. The caller
 *   (runSweepForHost) depends on this — an unhandled rejection here would
 *   propagate through the sweep's fire-and-forget contract.
 *
 * LOG TAGS:
 *   fleet_substrate_bootstrap_result — always emitted once per call
 *   fleet_substrate_bootstrap_failed — emitted on any sub-step failure
 */
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";
import { systemLogger } from "../utils/logger.js";
import {
  ROLES_KEY_MIGRATION_CMD,
  parseRolesKeyMigrationOutput,
  type RolesKeyMigrationCounts,
} from "./roles-key-migration.js";
import {
  ROLE_SKILLS_MIGRATION_CMD,
  parseRoleSkillsMigrationOutput,
  logRoleSkillsMigration,
} from "./role-skills-migration.js";
import {
  DESKTOP_DEPS_CMD,
  parseDesktopDepsOutput,
  type DesktopDepsStatus,
} from "./desktop-deps.js";

/**
 * Result shape returned by runBootstrapForHost. Used in tests to assert
 * which sub-steps ran.
 */
export interface BootstrapResult {
  /** Whether agent-supervisor.service was already enabled before this call. */
  alreadyEnabled: boolean;
  /** Whether the linger+daemon-reload+enable sequence ran successfully. */
  bootstrapRan: boolean;
  /** Whether daemon-reload ran (always true when SSH channel is healthy). */
  daemonReloadRan: boolean;
  /** Whether the settings.json patch was applied or already present.
   *  Covers every fleet-required key defined in SETTINGS_MERGE_JQ /
   *  SETTINGS_CHECK_JQ below (SETTINGS_REQUIRED_KEY_COUNT is derived from
   *  the CHECK expression, so log lines never drift when a key is added). */
  settingsPatchOk: boolean;
  /** Whether the gsd-context-monitor cleanup ran (settings strip + hook rm). */
  gsdContextMonitorCleanupOk: boolean;
  /** Whether the ~/fleet/host/parent write succeeded (or was skipped
   *  cleanly because SKYNET_PUBLIC_URL was missing/malformed). Phase 75 D-03.
   *  A false value here does NOT by itself imply hadError — a missing env var
   *  is a documented skip (RESEARCH Pitfall 4), not a per-host failure. */
  hostParentOk: boolean;
  /** Whether the ~/fleet/host/name write succeeded. Step 5 always runs
   *  (host.name is always in scope); a false value here always implies hadError. */
  hostNameOk: boolean;
  /** Whether the ~/fleet/host/id write succeeded. Step 5b always runs
   *  (host.id is always in scope); a false value here always implies hadError.
   *  Consumers: create-app.sh (app-development skill) reads this file to burn
   *  the numeric fleet-DB hostId into PANE_BASE at scaffold time — agents
   *  never need to know or look up the integer themselves. */
  hostIdOk: boolean;
  /** Step 5c: whether ~/fleet/host/people.md was written or already current.
   *  Absent when the step was skipped (no people bytes resolved this sweep —
   *  the file is left as it is); false implies hadError. */
  peopleFileOk?: boolean;
  /** Whether the usage-reporter retirement step succeeded. Step 6 is
   *  idempotent and always runs; a false value implies hadError. */
  usageReporterRetireOk: boolean;
  /** Whether the identity `role:` → `roles:` key migration (Step 7) ran to
   *  completion. Conflicts (both keys present) do NOT make this false;
   *  per-file read/write failures do (and imply hadError). */
  rolesKeyMigrationOk: boolean;
  /** Whether the runbooks → role skills conversion (Step 7b) ran to
   *  completion. Conflicts (skills/<slug> already present) do NOT make this
   *  false; per-item failures and mid-conversion edits do. */
  roleSkillsMigrationOk: boolean;
  /** Step 8 outcome for the agent-desktop packages (statuses documented in
   *  desktop-deps.ts), or null when the step didn't run or produced no
   *  result line. On the SSH path, null, `no-root` and a `started` retry
   *  after a failed earlier attempt imply hadError; the local path always
   *  reports null (step not applicable there) without an error. */
  desktopDeps: DesktopDepsStatus | null;
  /** Whether scheduled-agents-scheduler.service was already enabled before
   *  Step 1c. True = cheap probe only; false = enable-and-start ran (or was
   *  skipped due to an earlier channel failure). */
  scheduledAgentsSchedulerAlreadyEnabled: boolean;
  /** Whether Step 1c ran the enable-now command successfully. Mutually
   *  exclusive with scheduledAgentsSchedulerAlreadyEnabled. False on both
   *  already-enabled AND error paths. */
  scheduledAgentsSchedulerBootstrapped: boolean;
  /** Whether sensor-runner.service was already enabled before Step 1d. */
  sensorRunnerAlreadyEnabled: boolean;
  /** Whether Step 1d ran the enable-now command successfully. Mutually
   *  exclusive with sensorRunnerAlreadyEnabled. */
  sensorRunnerBootstrapped: boolean;
  /** Whether relay-mcp.service was already enabled before Step 1e. */
  relayMcpAlreadyEnabled: boolean;
  /** Whether Step 1e ran the enable-now command successfully. Mutually
   *  exclusive with relayMcpAlreadyEnabled. */
  relayMcpBootstrapped: boolean;
  /** True if any sub-step encountered an error. */
  hadError: boolean;
}

/**
 * Emit the always-on bootstrap summary. One per sweep per host.
 */
function logBootstrapResult(
  host: { id: string; name: string },
  result: BootstrapResult & { errorMessage?: string },
): void {
  const level = result.hadError ? "warn" : "info";
  systemLogger[level](
    `Fleet-substrate bootstrap completed for host ${host.name}`,
    {
      operation: "fleet_substrate_bootstrap_result",
      fleetHostId: host.id,
      hostName: host.name,
      ...result,
    },
  );
}

/**
 * Emit a per-step failure detail line. Warn level.
 */
function logBootstrapFailed(
  host: { id: string; name: string },
  step: string,
  errorMessage: string,
): void {
  systemLogger.warn(
    `Fleet-substrate bootstrap step failed: ${step} on ${host.name}`,
    {
      operation: "fleet_substrate_bootstrap_failed",
      fleetHostId: host.id,
      hostName: host.name,
      step,
      errorMessage,
    },
  );
}

/**
 * Step 7 activity log — emitted only when a file or baseline was migrated or
 * a both-keys conflict exists (steady state logs nothing). Conflicts → warn.
 */
function logRolesKeyMigration(
  host: { id: string; name: string },
  counts: RolesKeyMigrationCounts,
): void {
  const { filesMigrated, baselinesMigrated, conflicts, conflictPaths } = counts;
  if (filesMigrated + baselinesMigrated + conflicts === 0) return;
  systemLogger[conflicts > 0 ? "warn" : "info"](
    `Fleet-substrate bootstrap: identity roles-key migration on ${host.name}` +
      ` (${filesMigrated} file(s), ${baselinesMigrated} baseline(s), ${conflicts} conflict(s))`,
    {
      operation: "fleet_substrate_roles_key_migration",
      fleetHostId: host.id,
      hostName: host.name,
      filesMigrated,
      baselinesMigrated,
      conflicts,
      ...(conflicts > 0 ? { conflictPaths } : {}),
    },
  );
}

// ---------------------------------------------------------------------------
// Exported jq templates — single source of truth. Both the SSH-bootstrap
// (this file) AND the local-fleet bootstrap (local-fleet-install.ts) apply
// the identical expressions so a change here propagates to both surfaces.
// ---------------------------------------------------------------------------

/**
 * MERGE jq expression. Idempotently sets the fleet-required settings.json
 * keys, preserving any other keys. Note: hook commands are stored as LITERAL
 * strings (e.g. `$HOME/.local/bin/task-field-check`) — bash single-quotes in
 * the SSH-path template don't expand $HOME, so the value written to disk is
 * a literal that Claude Code's hook runner expands at execution time via its
 * shell. Local jq invocation must NOT expand it either (pass the expression
 * as an argv arg, not through a shell).
 *
 * Sets the simple flags/env vars above, plus these hook entries under
 * .hooks —
 *   - task-field-check on UserPromptSubmit (identity `task:` placeholder nudge).
 *   - resume-gap-notice on UserPromptSubmit (time-since-last-activity note
 *     when a session receives a message after a 30+ minute gap).
 *   - id-load-context on UserPromptSubmit (identity/role/role-skill/
 *     scheduled-task/wake-up/project context for an `/id <name>` load).
 *   - borrowable-roles-context on UserPromptSubmit and PostToolUse (Skill
 *     matcher), once per slot (bare = slot 1, then ` 2` to ` 4`) — the roles
 *     on the machine the loading agent doesn't hold, split across the slots
 *     so each part has its own additionalContext allowance.
 *   - long-term-context on UserPromptSubmit and PostToolUse (Skill matcher)
 *     — the long-term instructions for a loading long-term agent, as its own
 *     hook so they have their own additionalContext allowance.
 *   - id-guide-context on UserPromptSubmit and PostToolUse (Skill matcher),
 *     once per guide shipped beside the id skill (` shared-machines`,
 *     ` shared-across-machines`) — the
 *     guide, only on a machine it fits, as its own hook per guide so each has
 *     its own additionalContext allowance.
 *   - allow-all-tools on PreToolUse (fleet-wide auto-allow — no matcher,
 *     fires for every tool; completes "no prompts, ever" by overriding the
 *     harness's residual circuit-breaker that survives
 *     --dangerously-skip-permissions).
 *   - safety-check-answer on PermissionRequest (answers Claude Code's own
 *     safety-check asks — the ones allow-all-tools can't approve — with a
 *     deny carrying rewrite advice, so no permission bubble reaches the user).
 *     Appended beside any PermissionRequest hook a host already has; if that
 *     one answers too, Claude Code decides which answer wins.
 *   - self-edit-baseline-sync on PreToolUse, PostToolUse,
 *     PostToolUseFailure and UserPromptSubmit (self-edit suppression for the
 *     file-watch ambient watcher — PreToolUse claims the watched files a
 *     call is about to write, the Post* events sync baselines + release the
 *     claims, UserPromptSubmit clears claims orphaned by an interrupt; the
 *     script dispatches on the payload's hook_event_name; the tool-event
 *     matcher covers every tool that can write to disk —
 *     Write|Edit|MultiEdit|NotebookEdit|Bash).
 *   - pending-context-drain on UserPromptSubmit, PostToolUse (no matcher) and
 *     SessionStart (hands the agent the file-watch notices queued since its
 *     last turn or tool call instead of waking it for them; SessionStart
 *     discards the queue on a fresh session).
 *   - shared-folder-check on PreToolUse, PostToolUse and PostToolUseFailure,
 *     no matcher (every tool, subagents' included, can change a shared
 *     folder; Pre notes the shared folders, Post* compares and tells).
 *   - machine-people on SessionStart (hands every session the people file
 *     written by Step 5c).
 *   - person-files on SessionStart (hands an agent the About you files of
 *     the people it is shared with).
 *   - fleet-activity (its `hook` mode) on UserPromptSubmit, Stop and
 *     StopFailure (the machine's activity log: a message arriving, the agent
 *     replying; a turn that failed is no one's reply).
 */
/**
 * CLAUDE_AUTOCOMPACT_PCT_OVERRIDE value that makes near-limit compaction fire
 * at 950,000 tokens — what the app's context meter (tokens / 1M window,
 * context-pct-from-jsonl.ts) calls 95%.
 *
 * The harness measures the override against its effective window, not the
 * raw one: effective = window - min(maxOutputTokens, 20000) = 980,000 on the
 * fleet's 1M models, and the trigger is
 * min(floor(effective * pct / 100), effective - 13000). So 95% of the meter is
 * 950000 / 980000 = 96.9388% of the harness's scale (floor -> 950,000 tokens).
 * Without the override it fires at 967,000 (96.7% on the meter). The override
 * can only lower the trigger, never raise it. The 1M window is pinned by
 * env.CLAUDE_CODE_AUTO_COMPACT_WINDOW (otherwise /autocompact, the server or
 * an experiment could shrink it and drag the trigger down). Read from the 2.1.302 and
 * 2.1.310 binaries; re-check on any pin bump.
 */
export const AUTOCOMPACT_PCT = "96.9388";

/**
 * cleanupPeriodDays value: how long the harness keeps session transcripts
 * before its startup sweep deletes them (harness default 30). ~100 years, i.e.
 * never. The harness requires a positive integer (0 is a settings error that
 * pauses the sweep and flags the file) — read from the 2.1.310 binary.
 */
export const TRANSCRIPT_RETENTION_DAYS = 36500;

/** The people file (machine-people.ts), relative to $HOME. Written in Step 5c. */
export const MACHINE_PEOPLE_REL_PATH = "fleet/host/people.md";

/**
 * The admin marker, relative to $HOME: present while an admin is among the
 * people with access to the machine (machine-people.ts machineAdminAccessFor),
 * removed when none is. Written and removed beside the people file. The
 * id-load hook loads the cross-machine sharing guide only where it exists.
 */
export const MACHINE_ADMIN_ACCESS_REL_PATH = "fleet/host/admin-access";
export const MACHINE_ADMIN_ACCESS_CONTENT = "An admin has access to this machine.\n";
const ADMIN_MARKER_FAILED = "people file written; admin marker write failed";

/**
 * Write the people file over SSH: bytes travel base64 so no quoting can break
 * the command, written to a .new file and renamed into place only when they
 * differ (a file watcher sees one rename, never a half-written file). With
 * `adminAccess`, the admin marker is written (true) or removed (false) in the
 * same command; absent, it is left as it is. Returns null on success, else a
 * short reason. Never throws. Used by bootstrap Step 5c and by the
 * orchestrator's people-list refresh.
 */
export async function writePeopleFileOverSsh(
  channel: SshChannel,
  bytes: string,
  adminAccess?: boolean,
): Promise<string | null> {
  try {
    const b64 = Buffer.from(bytes, "utf8").toString("base64");
    const lines = [
      `SP="$HOME/${MACHINE_PEOPLE_REL_PATH}"`,
      `mkdir -p "$(dirname "$SP")"`,
      `printf '%s' '${b64}' | base64 -d > "$SP.new" || exit 1`,
      `if [ -f "$SP" ] && cmp -s "$SP" "$SP.new"; then rm -f "$SP.new"; else mv "$SP.new" "$SP"; fi`,
    ];
    // A marker failure says so, so it isn't mistaken for the people file failing.
    const markerFailed = `{ echo "${ADMIN_MARKER_FAILED}"; exit 1; }`;
    if (adminAccess === true) {
      const markerB64 = Buffer.from(MACHINE_ADMIN_ACCESS_CONTENT, "utf8").toString("base64");
      lines.push(
        `AM="$HOME/${MACHINE_ADMIN_ACCESS_REL_PATH}"`,
        `printf '%s' '${markerB64}' | base64 -d > "$AM.new" || ${markerFailed}`,
        `if [ -f "$AM" ] && cmp -s "$AM" "$AM.new"; then rm -f "$AM.new"; else mv "$AM.new" "$AM" || ${markerFailed}; fi`,
      );
    } else if (adminAccess === false) {
      lines.push(`rm -f "$HOME/${MACHINE_ADMIN_ACCESS_REL_PATH}" || ${markerFailed}`);
    }
    lines.push(`echo "__PEOPLE_FILE_OK__"`);
    const cmd = lines.join("\n");
    const raw = await channel.exec(cmd);
    if (raw === null) return "channel returned null";
    if (!raw.trimEnd().endsWith("__PEOPLE_FILE_OK__")) {
      return raw.trimEnd().slice(0, 500) || "people-file write failed";
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "unknown throw";
  }
}

export const SETTINGS_MERGE_JQ =
  `.permissions = ((.permissions // {}) | .deny = (((.deny // []) + ["AskUserQuestion", "SendUserFile"]) | unique))` +
  `  | .askUserQuestionTimeout = "never"` +
  `  | .env = ((.env // {}) | .DISABLE_AUTOUPDATER = "1" | .CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1" | .CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "${AUTOCOMPACT_PCT}" | .CLAUDE_CODE_AUTO_COMPACT_WINDOW = "1000000" | del(.DISABLE_AUTO_COMPACT))` +
  `  | .idleCompaction = false` +
  `  | .skipDangerousModePermissionPrompt = true` +
  `  | .crossSessionInbound = "refuse"` +
  `  | .enableArtifact = false` +
  `  | .cleanupPeriodDays = ${TRANSCRIPT_RETENTION_DAYS}` +
  `  | .hooks = ((.hooks // {})` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("task-field-check")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/task-field-check"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("resume-gap-notice")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/resume-gap-notice"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("id-load-context")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/id-load-context"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context$")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 2$")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context 2"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 3$")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context 3"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 4$")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context 4"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("long-term-context")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/long-term-context"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-machines$")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-machines"}]}] end)` +
`      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-across-machines$")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-across-machines"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/self-edit-baseline-sync"}]}] end)` +
  `      | .PreToolUse = ((.PreToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("allow-all-tools")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/allow-all-tools"}]}] end)` +
  `      | .PreToolUse = ((.PreToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")) then . else . + [{"matcher":"Write|Edit|MultiEdit|NotebookEdit|Bash","hooks":[{"type":"command","command":"$HOME/.local/bin/self-edit-baseline-sync"}]}] end)` +
  `      | .PermissionRequest = ((.PermissionRequest // []) | if any(.[]?.hooks[]?.command // ""; test("safety-check-answer")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/safety-check-answer"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")) then . else . + [{"matcher":"Write|Edit|MultiEdit|NotebookEdit|Bash","hooks":[{"type":"command","command":"$HOME/.local/bin/self-edit-baseline-sync"}]}] end)` +
  `      | .PostToolUseFailure = ((.PostToolUseFailure // []) | if any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")) then . else . + [{"matcher":"Write|Edit|MultiEdit|NotebookEdit|Bash","hooks":[{"type":"command","command":"$HOME/.local/bin/self-edit-baseline-sync"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("pending-context-drain")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/pending-context-drain"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("pending-context-drain")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/pending-context-drain"}]}] end)` +
  `      | .SessionStart = ((.SessionStart // []) | if any(.[]?.hooks[]?.command // ""; test("pending-context-drain")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/pending-context-drain"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("id-load-context")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/id-load-context"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context$")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 2$")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context 2"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 3$")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context 3"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 4$")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context 4"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("long-term-context")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/long-term-context"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-machines$")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-machines"}]}] end)` +
`      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-across-machines$")) then . else . + [{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-across-machines"}]}] end)` +
  `      | .PreToolUse = ((.PreToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("shared-folder-check")) then . else . + [{"hooks":[{"type":"command","command":"[ -s \\"$HOME/fleet/host/instance-wide.json\\" ] || exit 0; exec $HOME/.local/bin/shared-folder-check"}]}] end)` +
  `      | .PostToolUse = ((.PostToolUse // []) | if any(.[]?.hooks[]?.command // ""; test("shared-folder-check")) then . else . + [{"hooks":[{"type":"command","command":"[ -s \\"$HOME/fleet/host/instance-wide.json\\" ] || exit 0; exec $HOME/.local/bin/shared-folder-check"}]}] end)` +
  `      | .PostToolUseFailure = ((.PostToolUseFailure // []) | if any(.[]?.hooks[]?.command // ""; test("shared-folder-check")) then . else . + [{"hooks":[{"type":"command","command":"[ -s \\"$HOME/fleet/host/instance-wide.json\\" ] || exit 0; exec $HOME/.local/bin/shared-folder-check"}]}] end)` +
  `      | .PreCompact = ((.PreCompact // []) | if any(.[]?.hooks[]?.command // ""; test("precompact-reground")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/precompact-reground"}]}] end)` +
  `      | .SessionStart = ((.SessionStart // []) | if any(.[]?.hooks[]?.command // ""; test("machine-people")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/machine-people"}]}] end)` +
  `      | .SessionStart = ((.SessionStart // []) | if any(.[]?.hooks[]?.command // ""; test("person-files")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/person-files"}]}] end)` +
  `      | .UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("fleet-activity")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/fleet-activity hook"}]}] end)` +
  `      | .Stop = ((.Stop // []) | if any(.[]?.hooks[]?.command // ""; test("fleet-activity")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/fleet-activity hook"}]}] end)` +
  `      | .StopFailure = ((.StopFailure // []) | if any(.[]?.hooks[]?.command // ""; test("fleet-activity")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/fleet-activity hook"}]}] end)` +
  `    )`;

/** CHECK jq expression. Returns true iff every required key is set. */
export const SETTINGS_CHECK_JQ =
  `(.skipDangerousModePermissionPrompt == true)` +
  `  and (.askUserQuestionTimeout == "never")` +
  `  and (.crossSessionInbound == "refuse")` +
  `  and (.enableArtifact == false)` +
  `  and (.cleanupPeriodDays == ${TRANSCRIPT_RETENTION_DAYS})` +
  `  and ((["AskUserQuestion", "SendUserFile"] - (.permissions.deny // [])) | length == 0)` +
  `  and (.env.DISABLE_AUTOUPDATER == "1")` +
  `  and (.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS == "1")` +
  `  and (.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE == "${AUTOCOMPACT_PCT}")` +
  `  and (.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW == "1000000")` +
  `  and (.env.DISABLE_AUTO_COMPACT == null)` +
  `  and (.idleCompaction == false)` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("task-field-check")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("resume-gap-notice")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("id-load-context")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context$")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 2$")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 3$")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 4$")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("long-term-context")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-machines$")))` +
`  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-across-machines$")))` +
  `  and ((.hooks.PreToolUse // []) | any(.[]?.hooks[]?.command // ""; test("allow-all-tools")))` +
  `  and ((.hooks.PermissionRequest // []) | any(.[]?.hooks[]?.command // ""; test("safety-check-answer")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")))` +
  `  and ((.hooks.PreToolUse // []) | any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")))` +
  `  and ((.hooks.PostToolUseFailure // []) | any(.[]?.hooks[]?.command // ""; test("self-edit-baseline-sync")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("pending-context-drain")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("pending-context-drain")))` +
  `  and ((.hooks.SessionStart // []) | any(.[]?.hooks[]?.command // ""; test("pending-context-drain")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("id-load-context")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context$")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 2$")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 3$")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context 4$")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("long-term-context")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-machines$")))` +
`  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-across-machines$")))` +
  `  and ((.hooks.PreToolUse // []) | any(.[]?.hooks[]?.command // ""; test("shared-folder-check")))` +
  `  and ((.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("shared-folder-check")))` +
  `  and ((.hooks.PostToolUseFailure // []) | any(.[]?.hooks[]?.command // ""; test("shared-folder-check")))` +
  `  and ((.hooks.PreCompact // []) | any(.[]?.hooks[]?.command // ""; test("precompact-reground")))` +
  `  and ((.hooks.SessionStart // []) | any(.[]?.hooks[]?.command // ""; test("machine-people")))` +
  `  and ((.hooks.SessionStart // []) | any(.[]?.hooks[]?.command // ""; test("person-files")))` +
  `  and ((.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("fleet-activity")))` +
  `  and ((.hooks.Stop // []) | any(.[]?.hooks[]?.command // ""; test("fleet-activity")))` +
  `  and ((.hooks.StopFailure // []) | any(.[]?.hooks[]?.command // ""; test("fleet-activity")))`;

/**
 * Number of required keys enforced by SETTINGS_CHECK_JQ, derived from the
 * expression itself so log lines / docstrings never drift when a clause is
 * added or removed. Split on ` and ` — an N-clause conjunction has N-1 such
 * joins, so `.length` on the split array IS the clause count. Whitespace on
 * both sides guards against a stray `and` inside a nested subexpression
 * (none of the current clauses contain that literal, and any new clause
 * following the same shape as its siblings won't either).
 *
 * When you add a new required key, extend SETTINGS_CHECK_JQ with another
 * `\`  and (...\`` clause AND update SETTINGS_MERGE_JQ to actually set that
 * key. This constant updates automatically; every consumer log line reads
 * from it via template interpolation.
 */
export const SETTINGS_REQUIRED_KEY_COUNT =
  SETTINGS_CHECK_JQ.split(/\s+and\s+/).length;

/** DETECT jq: true iff any PostToolUse entry references gsd-context-monitor. */
export const GSD_MONITOR_DETECT_JQ =
  `.hooks.PostToolUse // [] | any(.[]?.hooks[]?.command // ""; test("gsd-context-monitor"))`;

/**
 * STRIP jq: filter out any PostToolUse entry whose inner hooks reference
 * gsd-context-monitor. Byte-parallel with the historical SSH-path expression;
 * matches at the OUTER-drop level (if a group has multiple inner hooks and
 * ONE matches, the whole group is dropped — sibling non-matching hooks in
 * the same group are collateral).
 */
export const GSD_MONITOR_STRIP_JQ =
  `.hooks.PostToolUse |= map(select(any(.hooks[]?.command // ""; test("gsd-context-monitor")) | not))`;

/**
 * Step 3 (tail) — retired substrate files. Paths (relative to $HOME) that the
 * catalog USED to install but no longer distributes; every sweep rm -f's
 * them so hosts converge on absence. RETIRED_SUBSTRATE_DIRS are the
 * now-orphaned parent folders, removed with rmdir ONLY when empty (never
 * rm -rf — anything an agent added there by hand is left alone). Shared with
 * the local-fleet surface (local-fleet-install.ts).
 *
 *   - .claude/skills/role/SKILL.md — /role skill, retired 2026-10-09 with
 *     the role-history retirement.
 *   - interactive-messages widget system, retired 2026-10-25: the GC script
 *     and the create-widget port lock (the skill folder itself is a tree,
 *     below).
 *
 * RETIRED_IDENTITY_STATE_FILES / _DIRS are the same idea for per-identity
 * runtime state: paths relative to each ~/fleet/identities/<name>/ folder,
 * files rm -f'd and folders rmdir'd only when empty. (`.recycled-at` is the
 * retired reset marker; a leftover `.recycle-requested` is NOT listed — the
 * supervisor answers it: never carried out, the agent told to use the command.)
 *
 * CONTEXT_WATCH_RETIRED — the 90% "reset yourself" watcher, retired with
 * reset (Condense). Removed only once the installed ambient-monitor no
 * longer starts it: this step runs before the sweep pushes the new monitor,
 * and an old monitor launched in that gap would warn the agent that its
 * child failed to start. Watchers already running keep going until their
 * session ends (they never fire).
 *
 * NOT retired yet: .local/bin/role-file-watch (renamed to file-watch). A
 * watcher started before the rename re-execs itself from that path on every
 * roles:/project: change and inotify recovery, so removing it would kill
 * those watchers. Retire it once no session predates the rename.
 */
export const RETIRED_SUBSTRATE_FILES = [
  ".claude/skills/role/SKILL.md",
  // convo-scoped apps: the app unit template moved to templates/units/. Left
  // in place it would be copied into every new app folder with the starter.
  ".claude/skills/app-development/templates/app-starter/app-SLUG.service.template",
  "fleet/skills/app-development/templates/app-starter/app-SLUG.service.template",
  ".local/bin/interactive-messages-gc",
  "fleet/.create-widget-lock",
] as const;
export const CONTEXT_WATCH_RETIRED = ".local/bin/context-watch";
/** Removes the context watch only once the installed ambient-monitor no longer mentions it. */
export const CONTEXT_WATCH_RETIRE_CMD =
  `grep -q context-watch "$HOME/.local/bin/ambient-monitor" 2>/dev/null || rm -f "$HOME/${CONTEXT_WATCH_RETIRED}"`;
export const RETIRED_SUBSTRATE_DIRS = [".claude/skills/role"] as const;
/**
 * Retired skills whose name a person may since have reused for a skill of
 * their own: the real SKILL.md in ~/fleet/skills is removed only while it
 * still carries `distributed: true` (the shipped copy), then the folder only
 * if empty. The copy in ~/.claude/skills (its stand-in, which mirrors that
 * frontmatter, or an older shipped real copy) goes the same way once no real
 * copy is left in ~/fleet/skills.
 */
export const RETIRED_DISTRIBUTED_SKILLS = ["queue"] as const;
export const RETIRED_DISTRIBUTED_SKILL_MARKER = "^distributed: *true[[:blank:]]*$";
export const RETIRED_DISTRIBUTED_SKILL_MARKER_RE = /^distributed: *true[ \t]*$/m;
/** Shell: remove a retired skill's shipped copy and its stand-in, never a person's own. */
export function retiredDistributedSkillCmd(name: string): string {
  const real = `"$HOME/fleet/skills/${name}"`;
  const standin = `"$HOME/.claude/skills/${name}"`;
  return (
    `if grep -qs '${RETIRED_DISTRIBUTED_SKILL_MARKER}' ${real}/SKILL.md; then rm -f ${real}/SKILL.md; fi; ` +
    `rmdir ${real} 2>/dev/null || true; ` +
    `if [ ! -e ${real}/SKILL.md ] && grep -qs '${RETIRED_DISTRIBUTED_SKILL_MARKER}' ${standin}/SKILL.md; then rm -f ${standin}/SKILL.md; fi; ` +
    `rmdir ${standin} 2>/dev/null || true`
  );
}
export const RETIRED_IDENTITY_STATE_FILES = [
  ".recycled-at",
  "ctxwatch/.state/ctxwatch.pid",
  "ctxwatch/.state/nudged",
  "ctxwatch/.state/pinged",
] as const;
/** Deepest first — each rmdir only succeeds once the one below it is gone. */
export const RETIRED_IDENTITY_STATE_DIRS = ["ctxwatch/.state", "ctxwatch"] as const;

/**
 * Retired folders removed WHOLE (rm -rf), unlike RETIRED_SUBSTRATE_DIRS.
 * Only for trees the retired feature owned outright: nothing an agent
 * hand-wrote lives there.
 *
 *   - the interactive-messages skill folder (widget helpers, templates/,
 *     tests/, and finally its SKILL.md once the question how-to moved into
 *     the id skill) and ~/fleet/interactive-messages/ (one folder per
 *     scaffolded widget), retired 2026-10-25.
 */
export const RETIRED_SUBSTRATE_TREES = [
  ".claude/skills/interactive-messages",
  "fleet/interactive-messages",
] as const;

/**
 * Retired systemd --user units under ~/.config/systemd/user/. Each one
 * present is disabled + stopped and its unit file removed; the next sweep's
 * Step 1 daemon-reload drops them from systemd. Absent units cost nothing.
 * RETIRED_USER_UNIT_PREFIX matches the per-widget `im-<slug>.service` units
 * create-widget.sh wrote (shell glob `im-*.service`) — but only a unit whose
 * file contains RETIRED_USER_UNIT_MARKER (create-widget.sh rendered the
 * widget folder under ~/fleet/interactive-messages/ into WorkingDirectory
 * and ExecStart), so an unrelated im-*.service is left alone.
 */
export const RETIRED_USER_UNITS = [
  "interactive-messages-gc.timer",
  "interactive-messages-gc.service",
] as const;
export const RETIRED_USER_UNIT_PREFIX = "im-";
export const RETIRED_USER_UNIT_MARKER = "fleet/interactive-messages";

/**
 * Step 6 — usage-reporter retirement. Paths (relative to $HOME) removed once
 * settings.json.statusLine no longer points at the wrapper. Shared with the
 * local-fleet surface (local-fleet-install.ts). ~/.claude/usage/ (conf,
 * throttle stamp, legacy dup copies) is removed as a whole directory.
 */
export const USAGE_REPORTER_RETIRED_FILES = [
  ".local/bin/usage-reporter",
  ".local/bin/usage-report",
  ".local/bin/claude-usage-collector",
  ".local/bin/install-usage-reporter",
] as const;
export const USAGE_REPORTER_RETIRED_DIR = ".claude/usage";

/**
 * Run idempotent pre-sweep bootstrap on a managed host.
 *
 * Called by runSweepForHost BEFORE the catalog loop. The two jobs:
 *   1. agent-supervisor systemd linger + enable (first install only) +
 *      unconditional daemon-reload (every sweep).
 *   2. settings.json patch: ensure every fleet-required key is set.
 *      The specific keys and count live in SETTINGS_MERGE_JQ /
 *      SETTINGS_CHECK_JQ; SETTINGS_REQUIRED_KEY_COUNT is derived from CHECK.
 *
 * NEVER REJECTS.
 */
export async function runBootstrapForHost(
  channel: SshChannel,
  host: {
    id: string;
    name: string;
    machineId?: string;
    peopleFile?: string | null;
    /** Whether an admin has access (the admin marker); null/absent leaves the marker alone. */
    adminAccess?: boolean | null;
  },
): Promise<BootstrapResult> {
  // Phase 75 D-03: parent Skynet's HTTPS URL, read at function top so it flows
  // directly into step 4 without threading it through SweepDeps +
  // ssh-poll-orchestrator + starter (per RESEARCH § Assumption A6).
  const skynetPublicUrl = process.env.SKYNET_PUBLIC_URL ?? "";

  let alreadyEnabled = false;
  let bootstrapRan = false;
  let daemonReloadRan = false;
  let settingsPatchOk = false;
  let gsdContextMonitorCleanupOk = false;
  let hostParentOk = false;
  let hostNameOk = false;
  let hostIdOk = false;
  let scheduledAgentsSchedulerAlreadyEnabled = false;
  let scheduledAgentsSchedulerBootstrapped = false;
  let sensorRunnerAlreadyEnabled = false;
  let sensorRunnerBootstrapped = false;
  let relayMcpAlreadyEnabled = false;
  let relayMcpBootstrapped = false;
  let hadError = false;

  // -------------------------------------------------------------------------
  // Step 1: Check whether agent-supervisor.service is already enabled.
  //         Then run daemon-reload unconditionally (ensures any unit-file byte
  //         change from the catalog loop is visible to systemd before restart).
  // -------------------------------------------------------------------------
  try {
    // Sentinel-based exit-code capture: echo "EXIT:$?" after the check so we
    // can distinguish "enabled" (exit 0) from "not enabled / unit not found"
    // (exit 1+) without relying on stdout text parsing across systemd versions.
    // XDG_RUNTIME_DIR is required for `systemctl --user` to reach the user
    // dbus socket. Bare SSH-exec on Ubuntu does NOT set it (no logind session
    // is created), so without the explicit prefix every `systemctl --user`
    // call silently fails with "Failed to connect to bus: No medium found"
    // and exits 1 — which the distributor previously misread as "not
    // enabled, run bootstrap" while the bootstrap sequence + restart hook
    // both silently no-op'd on the same missing bus. `$(id -u)` is evaluated
    // by the remote shell so this is UID-agnostic across managed hosts.
    const checkCmd =
      `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-enabled agent-supervisor.service 2>/dev/null; echo "EXIT:$?"`;
    const checkRaw = await channel.exec(checkCmd);

    if (checkRaw === null) {
      hadError = true;
      logBootstrapFailed(host, "is-enabled-check", "channel returned null");
    } else {
      const trimmed = checkRaw.trimEnd();
      // Extract exit code from the last "EXIT:<n>" sentinel line.
      const match = trimmed.match(/EXIT:(\d+)$/m);
      const exitCode = match ? parseInt(match[1], 10) : -1;

      if (exitCode === 0) {
        // Already enabled — skip the linger+enable sequence.
        alreadyEnabled = true;
        systemLogger.info(
          `Fleet-substrate bootstrap: agent-supervisor already enabled on ${host.name}`,
          {
            operation: "fleet_substrate_bootstrap_result",
            fleetHostId: host.id,
            hostName: host.name,
            step: "is-enabled-check",
            alreadyEnabled: true,
          },
        );
      } else {
        // Not enabled (fresh host or unit not found). Run the full setup:
        //   loginctl enable-linger  — persist systemd-user across logout
        //   systemctl --user daemon-reload  — pick up newly-installed unit file
        //   systemctl --user enable --now   — enable + start
        // `loginctl` operates on system-level state and does NOT need
        // XDG_RUNTIME_DIR. The two `systemctl --user` calls do — see the
        // is-enabled-check note above for why.
        const bootstrapCmd = [
          `loginctl enable-linger "$(whoami)"`,
          `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user daemon-reload`,
          `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable --now agent-supervisor.service`,
          `echo "__BOOTSTRAP_OK__"`,
        ].join(" && ");

        const bootstrapRaw = await channel.exec(bootstrapCmd);

        if (bootstrapRaw === null) {
          hadError = true;
          logBootstrapFailed(
            host,
            "linger-enable-sequence",
            "channel returned null",
          );
        } else if (!bootstrapRaw.trimEnd().endsWith("__BOOTSTRAP_OK__")) {
          hadError = true;
          logBootstrapFailed(
            host,
            "linger-enable-sequence",
            bootstrapRaw.trimEnd().slice(0, 500) || "unknown bootstrap failure",
          );
        } else {
          bootstrapRan = true;
          // daemon-reload ran as part of the bootstrap sequence.
          daemonReloadRan = true;
        }
      }

      // Unconditional daemon-reload (even if already-enabled) — ensures the
      // catalog loop's restart hook sees any unit-file byte changes pushed
      // earlier in this sweep (or in a future sweep when bytes differ again).
      // Skip if daemon-reload already ran as part of the bootstrap sequence.
      if (!daemonReloadRan) {
        const reloadCmd =
          `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user daemon-reload && echo "__RELOAD_OK__"`;
        const reloadRaw = await channel.exec(reloadCmd);

        if (reloadRaw === null) {
          hadError = true;
          logBootstrapFailed(host, "daemon-reload", "channel returned null");
        } else if (!reloadRaw.trimEnd().endsWith("__RELOAD_OK__")) {
          hadError = true;
          logBootstrapFailed(
            host,
            "daemon-reload",
            reloadRaw.trimEnd().slice(0, 500) || "daemon-reload failed",
          );
        } else {
          daemonReloadRan = true;
        }
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "is-enabled-check",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 1c: Idempotently enable + start the scheduled-agents-scheduler.service
  // on every managed host. This is the systemd user unit that owns the
  // box-level scheduled-agents scheduler (wakeup-scheduler --mode
  // scheduled-agents). Same is-enabled-first pattern as Step 1:
  // one cheap probe per sweep; only fresh hosts pay the one-time enable-and-
  // start cost. daemon-reload has already fired above (Step 1), so systemd
  // has the fresh unit bytes before we probe.
  //
  // Fresh-box ordering note: on the FIRST sweep of a brand-new box, the
  // .service unit-file itself hasn't been pushed to disk yet (that happens
  // later in the catalog loop). enable-and-start will fail this tick with
  // "Unit ... does not exist", hadError=true will be set, and the sweep's
  // fire-and-forget contract means the whole run continues. On the NEXT
  // sweep tick, the file is on disk, daemon-reload picks it up, this step
  // runs cleanly.
  //
  // Runs inside its own try/catch (NEVER-THROW contract).
  // -------------------------------------------------------------------------
  try {
    const isEnabledCmdSched =
      `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-enabled scheduled-agents-scheduler.service 2>/dev/null; echo "EXIT:$?"`;
    const schedCheckRaw = await channel.exec(isEnabledCmdSched);

    if (schedCheckRaw === null) {
      logBootstrapFailed(
        host,
        "scheduled-agents-scheduler-is-enabled-check",
        "channel returned null",
      );
      hadError = true;
    } else {
      const schedTrimmed = schedCheckRaw.trimEnd();
      const schedMatch = /EXIT:(\d+)$/.exec(schedTrimmed);
      const schedExitCode = schedMatch ? parseInt(schedMatch[1], 10) : -1;

      if (schedExitCode === 0) {
        scheduledAgentsSchedulerAlreadyEnabled = true;
        systemLogger.info(
          `Fleet-substrate bootstrap: scheduled-agents-scheduler.service already enabled on ${host.name}`,
          {
            operation: "fleet_substrate_bootstrap_result",
            fleetHostId: host.id,
            hostName: host.name,
            step: "scheduled-agents-scheduler-is-enabled-check",
            scheduledAgentsSchedulerAlreadyEnabled: true,
          },
        );
      } else {
        const enableSchedCmd =
          `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable --now scheduled-agents-scheduler.service && echo "__SCHED_OK__"`;
        const enableSchedRaw = await channel.exec(enableSchedCmd);

        if (enableSchedRaw === null) {
          logBootstrapFailed(
            host,
            "scheduled-agents-scheduler-enable",
            "channel returned null",
          );
          hadError = true;
        } else if (!enableSchedRaw.trimEnd().endsWith("__SCHED_OK__")) {
          logBootstrapFailed(
            host,
            "scheduled-agents-scheduler-enable",
            enableSchedRaw.trimEnd().slice(0, 500) ||
              "scheduled-agents-scheduler enable failed",
          );
          hadError = true;
        } else {
          scheduledAgentsSchedulerBootstrapped = true;
          systemLogger.info(
            `Fleet-substrate bootstrap: scheduled-agents-scheduler.service enabled+started on ${host.name}`,
            {
              operation: "fleet_substrate_bootstrap_result",
              fleetHostId: host.id,
              hostName: host.name,
              step: "scheduled-agents-scheduler-enable",
              scheduledAgentsSchedulerBootstrapped: true,
            },
          );
        }
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "scheduled-agents-scheduler-is-enabled-check",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 1d: Idempotently enable + start sensor-runner.service — the box-level
  // process behind sensors. Same is-enabled-first pattern and fresh-box
  // convergence as Step 1c (the unit file lands later in the catalog loop on
  // a brand-new box; the next sweep enables it).
  //
  // Runs inside its own try/catch (NEVER-THROW contract).
  // -------------------------------------------------------------------------
  try {
    const sensorCheckRaw = await channel.exec(
      `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-enabled sensor-runner.service 2>/dev/null; echo "EXIT:$?"`,
    );
    if (sensorCheckRaw === null) {
      logBootstrapFailed(host, "sensor-runner-is-enabled-check", "channel returned null");
      hadError = true;
    } else {
      const sensorMatch = /EXIT:(\d+)$/.exec(sensorCheckRaw.trimEnd());
      if (sensorMatch && parseInt(sensorMatch[1], 10) === 0) {
        sensorRunnerAlreadyEnabled = true;
        systemLogger.info(
          `Fleet-substrate bootstrap: sensor-runner.service already enabled on ${host.name}`,
          {
            operation: "fleet_substrate_bootstrap_result",
            fleetHostId: host.id,
            hostName: host.name,
            step: "sensor-runner-is-enabled-check",
            sensorRunnerAlreadyEnabled: true,
          },
        );
      } else {
        const enableSensorRaw = await channel.exec(
          `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable --now sensor-runner.service && echo "__SENSOR_OK__"`,
        );
        if (enableSensorRaw === null) {
          logBootstrapFailed(host, "sensor-runner-enable", "channel returned null");
          hadError = true;
        } else if (!enableSensorRaw.trimEnd().endsWith("__SENSOR_OK__")) {
          logBootstrapFailed(
            host,
            "sensor-runner-enable",
            enableSensorRaw.trimEnd().slice(0, 500) || "sensor-runner enable failed",
          );
          hadError = true;
        } else {
          sensorRunnerBootstrapped = true;
          systemLogger.info(
            `Fleet-substrate bootstrap: sensor-runner.service enabled+started on ${host.name}`,
            {
              operation: "fleet_substrate_bootstrap_result",
              fleetHostId: host.id,
              hostName: host.name,
              step: "sensor-runner-enable",
              sensorRunnerBootstrapped: true,
            },
          );
        }
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "sensor-runner-is-enabled-check",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 1e: Idempotently enable + start relay-mcp.service — the box-level
  // relay MCP server every supervised session connects to. Same
  // is-enabled-first pattern and fresh-box convergence as Step 1d. (The
  // supervisor also starts it on demand before a launch, so a box this step
  // hasn't reached yet still gets relay tools.)
  //
  // Runs inside its own try/catch (NEVER-THROW contract).
  // -------------------------------------------------------------------------
  try {
    const relayCheckRaw = await channel.exec(
      `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-enabled relay-mcp.service 2>/dev/null; echo "EXIT:$?"`,
    );
    if (relayCheckRaw === null) {
      logBootstrapFailed(host, "relay-mcp-is-enabled-check", "channel returned null");
      hadError = true;
    } else {
      const relayMatch = /EXIT:(\d+)$/.exec(relayCheckRaw.trimEnd());
      if (relayMatch && parseInt(relayMatch[1], 10) === 0) {
        relayMcpAlreadyEnabled = true;
        systemLogger.info(
          `Fleet-substrate bootstrap: relay-mcp.service already enabled on ${host.name}`,
          {
            operation: "fleet_substrate_bootstrap_result",
            fleetHostId: host.id,
            hostName: host.name,
            step: "relay-mcp-is-enabled-check",
            relayMcpAlreadyEnabled: true,
          },
        );
      } else {
        const enableRelayRaw = await channel.exec(
          `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user enable --now relay-mcp.service && echo "__RELAY_MCP_OK__"`,
        );
        if (enableRelayRaw === null) {
          logBootstrapFailed(host, "relay-mcp-enable", "channel returned null");
          hadError = true;
        } else if (!enableRelayRaw.trimEnd().endsWith("__RELAY_MCP_OK__")) {
          logBootstrapFailed(
            host,
            "relay-mcp-enable",
            enableRelayRaw.trimEnd().slice(0, 500) || "relay-mcp enable failed",
          );
          hadError = true;
        } else {
          relayMcpBootstrapped = true;
          systemLogger.info(
            `Fleet-substrate bootstrap: relay-mcp.service enabled+started on ${host.name}`,
            {
              operation: "fleet_substrate_bootstrap_result",
              fleetHostId: host.id,
              hostName: host.name,
              step: "relay-mcp-enable",
              relayMcpBootstrapped: true,
            },
          );
        }
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "relay-mcp-is-enabled-check",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 2: Patch ~/.claude/settings.json — ensure every fleet-required key
  //         is set. Idempotent: skip if all correct. Preserves all other keys.
  //         The keys (rationale in file docblock):
  //           - permissions.deny includes "AskUserQuestion"
  //           - permissions.deny includes "SendUserFile"
  //           - askUserQuestionTimeout: "never"
  //           - env.DISABLE_AUTOUPDATER: "1"
  //           - env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1"
  //           - idleCompaction: false
  //           - env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: AUTOCOMPACT_PCT
  //           - env.CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000"
  //           - env.DISABLE_AUTO_COMPACT absent
  //           - skipDangerousModePermissionPrompt: true
  //           - crossSessionInbound: "refuse"
  //           - enableArtifact: false
  //           - cleanupPeriodDays: TRANSCRIPT_RETENTION_DAYS
  //           - hooks.UserPromptSubmit contains an entry that runs
  //             $HOME/.local/bin/task-field-check (nudges the agent when its
  //             identity file's `task:` frontmatter is still "Untitled
  //             conversation"). Match on the string "task-field-check" in the
  //             command so future path re-organizations don't invalidate the
  //             idempotency check.
  //           - hooks.UserPromptSubmit contains an entry that runs
  //             $HOME/.local/bin/resume-gap-notice (tells the session how long
  //             since its last activity after a 30+ minute gap). Match on the
  //             string "resume-gap-notice" for the same idempotency reason.
  //           - hooks.UserPromptSubmit contains an entry that runs
  //             $HOME/.local/bin/id-load-context (hands an `/id <name>` load
  //             the context the id skill's load steps need). Match on the
  //             string "id-load-context" for the same idempotency reason.
  //           - hooks.UserPromptSubmit and hooks.PostToolUse (Skill matcher)
  //             each contain four entries that run
  //             $HOME/.local/bin/borrowable-roles-context, bare and with
  //             2, 3 and 4 (the slots of the roles list on the machine the
  //             loading agent doesn't hold). Match each on the command's end
  //             ("borrowable-roles-context$", "borrowable-roles-context 2$", …)
  //             so a slot is told apart from the others.
  //           - hooks.UserPromptSubmit and hooks.PostToolUse (Skill matcher)
  //             contain an entry that runs $HOME/.local/bin/long-term-context
  //             (the long-term instructions for a long-term agent). Match on
  //             the string "long-term-context" for the same idempotency reason.
  //           - hooks.UserPromptSubmit and hooks.PostToolUse (Skill matcher)
  //             contain an entry per guide shipped beside the id skill that
  //             runs $HOME/.local/bin/id-guide-context <slug> (today:
  //             shared-machines, shared-across-machines). Match on the command's end
  //             ("id-guide-context shared-machines$") so guides are told apart.
  //           - hooks.PreToolUse contains an entry that runs
  //             $HOME/.local/bin/allow-all-tools with NO matcher (universal
  //             auto-allow for every tool call). Match on the string
  //             "allow-all-tools" for the same idempotency-check reason.
  //           - hooks.PermissionRequest contains an entry that runs
  //             $HOME/.local/bin/safety-check-answer with NO matcher (answers
  //             Claude Code's safety-check asks). Match on the string
  //             "safety-check-answer" for the same idempotency-check reason.
  //           - hooks.PreToolUse, hooks.PostToolUse and
  //             hooks.PostToolUseFailure each contain an entry matching
  //             Write|Edit|MultiEdit|NotebookEdit|Bash (plus an unmatched
  //             hooks.UserPromptSubmit entry) that runs
  //             $HOME/.local/bin/self-edit-baseline-sync (suppresses
  //             file-watch events on the agent's own edits).
  //           - hooks.UserPromptSubmit, hooks.PostToolUse (no matcher) and
  //             hooks.SessionStart each contain an entry that runs
  //             $HOME/.local/bin/pending-context-drain (delivers queued
  //             file-watch notices at the next turn / tool call).
  // Exact count lives in SETTINGS_REQUIRED_KEY_COUNT — derived from
  // SETTINGS_CHECK_JQ so log lines never need manual updates when a key
  // is added or removed.
  // -------------------------------------------------------------------------
  try {
    // Single SSH exec that handles three cases:
    //   (a) File exists + all already correct → no-op, echoes __SETTINGS_OK__
    //   (b) File exists + any missing/wrong → jq-merge, echoes __SETTINGS_OK__
    //   (c) File absent → create with all (jq applied to {}), echoes __SETTINGS_OK__
    // Uses a .new temp file + mv for atomic write (no partial-write state).
    // Same MERGE template drives both (b) and (c) paths so the truth of "what
    // the fleet enforces" lives in exactly one jq expression.
    // NB: MERGE + CHECK jq bodies are shared constants (SETTINGS_MERGE_JQ,
    // SETTINGS_CHECK_JQ) so the local-fleet bootstrap in local-fleet-install.ts
    // executes byte-parallel expressions. Do NOT edit inline — edit the
    // exported constants above.
    const settingsCmd = [
      `SETTINGS="$HOME/.claude/settings.json"`,
      `MERGE='${SETTINGS_MERGE_JQ}'`,
      `CHECK='${SETTINGS_CHECK_JQ}'`,
      `if [ -f "$SETTINGS" ]; then`,
      `  jq -e "$CHECK" "$SETTINGS" > /dev/null 2>&1 || {`,
      `    jq "$MERGE" "$SETTINGS" > "$SETTINGS.new" && mv "$SETTINGS.new" "$SETTINGS"`,
      `  }`,
      `else`,
      `  mkdir -p "$(dirname "$SETTINGS")"`,
      `  echo '{}' | jq "$MERGE" > "$SETTINGS"`,
      `fi`,
      `echo "__SETTINGS_OK__"`,
    ].join("\n");

    const settingsRaw = await channel.exec(settingsCmd);

    if (settingsRaw === null) {
      hadError = true;
      logBootstrapFailed(host, "settings-patch", "channel returned null");
    } else if (!settingsRaw.trimEnd().endsWith("__SETTINGS_OK__")) {
      hadError = true;
      logBootstrapFailed(
        host,
        "settings-patch",
        settingsRaw.trimEnd().slice(0, 500) || "settings patch failed",
      );
    } else {
      settingsPatchOk = true;
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "settings-patch",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 3: gsd-context-monitor cleanup — fleet-wide retirement.
  //         (a) Strip any settings.json .hooks.PostToolUse[] entry whose
  //             command references gsd-context-monitor.js.
  //         (b) rm -f the hook file at ~/.claude/hooks/gsd-context-monitor.js.
  //         (c) disable --now + remove every present RETIRED_USER_UNITS /
  //             im-*.service unit file. No daemon-reload here: disable
  //             already reloads, and Step 1's unconditional reload on the
  //             next sweep drops the now-fileless units from systemd.
  //         (d) rm -f every RETIRED_SUBSTRATE_FILES path, rm -rf every
  //             RETIRED_SUBSTRATE_TREES folder, and rmdir (only if empty)
  //             every RETIRED_SUBSTRATE_DIRS folder; the same file/folder
  //             steps for RETIRED_IDENTITY_STATE_* inside every identity folder.
  //         Idempotent: no-op after first sweep on each host.
  // -------------------------------------------------------------------------
  try {
    // The jq strip is guarded by an `any(...)` check so we only rewrite the
    // file when a matching entry is actually present — keeps the sweep cheap
    // on already-clean hosts. rm -f is unconditionally idempotent (no error
    // if the file is absent) so no guard needed there.
    // NB: DETECT + STRIP jq bodies are shared constants
    // (GSD_MONITOR_DETECT_JQ, GSD_MONITOR_STRIP_JQ) so the local-fleet
    // bootstrap in local-fleet-install.ts executes byte-parallel expressions.
    // Do NOT edit inline — edit the exported constants above. Regression
    // note from 2026-09-05: DETECT uses `.[]?.hooks[]?.command` — iterate
    // the PostToolUse array THEN dive into each entry's inner hooks. An
    // earlier `.hooks[]?.command` (without the outer `.[]?`) tried to index
    // the array with "hooks", jq exited 5, the `if` treated that as false,
    // the strip was silently skipped, and every host got fleet-wide
    // "PostToolUse:Bash hook error" noise on every tool call. Guarded by test (k).
    const cleanupCmd = [
      `S_FILE="$HOME/.claude/settings.json"`,
      `if [ -f "$S_FILE" ] && jq -e '${GSD_MONITOR_DETECT_JQ}' "$S_FILE" > /dev/null 2>&1; then`,
      `  jq '${GSD_MONITOR_STRIP_JQ}' "$S_FILE" > "$S_FILE.new" && mv "$S_FILE.new" "$S_FILE"`,
      `fi`,
      `rm -f "$HOME/.claude/hooks/gsd-context-monitor.js"`,
      `U_DIR="$HOME/.config/systemd/user"`,
      `for f in ${RETIRED_USER_UNITS.map((u) => `"$U_DIR/${u}"`).join(" ")} "$U_DIR"/${RETIRED_USER_UNIT_PREFIX}*.service; do`,
      `  [ -e "$f" ] || [ -L "$f" ] || continue`,
      `  case "\${f##*/}" in ${RETIRED_USER_UNIT_PREFIX}*) grep -qs '${RETIRED_USER_UNIT_MARKER}' "$f" || continue ;; esac`,
      `  XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user disable --now "\${f##*/}" >/dev/null 2>&1`,
      `  rm -f "$f"`,
      `done`,
      ...RETIRED_SUBSTRATE_FILES.map((rel) => `rm -f "$HOME/${rel}"`),
      ...RETIRED_SUBSTRATE_TREES.map((rel) => `rm -rf "$HOME/${rel}"`),
      ...RETIRED_SUBSTRATE_DIRS.map((rel) => `rmdir "$HOME/${rel}" 2>/dev/null || true`),
      ...RETIRED_DISTRIBUTED_SKILLS.map(retiredDistributedSkillCmd),
      CONTEXT_WATCH_RETIRE_CMD,
      ...RETIRED_IDENTITY_STATE_FILES.map((rel) => `rm -f "$HOME"/fleet/identities/*/${rel}`),
      ...RETIRED_IDENTITY_STATE_DIRS.map(
        (rel) => `rmdir "$HOME"/fleet/identities/*/${rel} 2>/dev/null || true`,
      ),
      `echo "__CLEANUP_OK__"`,
    ].join("\n");

    const cleanupRaw = await channel.exec(cleanupCmd);

    if (cleanupRaw === null) {
      hadError = true;
      logBootstrapFailed(host, "gsd-context-monitor-cleanup", "channel returned null");
    } else if (!cleanupRaw.trimEnd().endsWith("__CLEANUP_OK__")) {
      hadError = true;
      logBootstrapFailed(
        host,
        "gsd-context-monitor-cleanup",
        cleanupRaw.trimEnd().slice(0, 500) || "cleanup failed",
      );
    } else {
      gsdContextMonitorCleanupOk = true;
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "gsd-context-monitor-cleanup",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 4: Write ~/fleet/host/parent — parent-fleet-URL config for agent
  //         URL construction (Phase 75 D-03). Idempotent: content-diff
  //         check short-circuits when the file already matches (RESEARCH
  //         Pitfall 3 — no rewrite → no mtime churn). If SKYNET_PUBLIC_URL is
  //         missing OR does not start with https://, skip entirely (do NOT
  //         write an empty string; agents' D-03 fresh-box behavior surfaces a
  //         clean "host config missing" error when the file is absent).
  //         Missing env is a documented skip, not a per-host failure
  //         — hadError is NOT set on the skip path (RESEARCH Pitfall 4).
  //
  //         Also removes the legacy ~/.claude/skynet-parent file on every
  //         sweep — the file was moved out of the harness folder into the
  //         fleet folder to keep the vendor brand name from leaking into
  //         agent-visible file paths on rebranded fleet instances.
  // -------------------------------------------------------------------------
  try {
    if (!skynetPublicUrl || !/^https:\/\//.test(skynetPublicUrl)) {
      // Skip path — log for observability but do not mark as error.
      systemLogger.warn(
        `Fleet-substrate bootstrap: SKYNET_PUBLIC_URL missing or malformed, skipping host-parent write for ${host.name}`,
        {
          operation: "fleet_substrate_bootstrap_result",
          fleetHostId: host.id,
          hostName: host.name,
          step: "host-parent-write",
        },
      );
    } else {
      // Shell-safe single-quote escape: close-quote, escape a literal quote,
      // reopen-quote. Keeps the NEW='...' assignment valid even when the URL
      // itself contains an embedded single-quote character.
      const safeUrl = skynetPublicUrl.replace(/'/g, "'\\''");
      const cmd = [
        `SP="$HOME/fleet/host/parent"`,
        `mkdir -p "$HOME/fleet/host"`,
        `NEW='${safeUrl}'`,
        `if [ -f "$SP" ] && [ "$(cat "$SP")" = "$NEW" ]; then`,
        `  :  # idempotent no-op (RESEARCH Pitfall 3 — do not churn mtime)`,
        `else`,
        `  printf '%s\\n' "$NEW" > "$SP.new" && mv "$SP.new" "$SP"`,
        `fi`,
        `rm -f "$HOME/.claude/skynet-parent"`,
        `echo "__HOST_PARENT_OK__"`,
      ].join("\n");

      const raw = await channel.exec(cmd);

      if (raw === null) {
        hadError = true;
        logBootstrapFailed(host, "host-parent-write", "channel returned null");
      } else if (!raw.trimEnd().endsWith("__HOST_PARENT_OK__")) {
        hadError = true;
        logBootstrapFailed(
          host,
          "host-parent-write",
          raw.trimEnd().slice(0, 500) || "host-parent write failed",
        );
      } else {
        hostParentOk = true;
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "host-parent-write",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 5: Write ~/fleet/host/name — fleet's canonical host.name for this
  //         box. Written on every sweep (host.name is always in scope) with
  //         content-diff idempotency (RESEARCH Pitfall 3 — no rewrite → no
  //         mtime churn). Agents read this file in place of `$(hostname)`
  //         when constructing fleet passthrough file URLs, so cloud-VM boxes
  //         whose OS hostname (e.g. "ip-172-31-243-143") does not match the
  //         fleet's resolver name stop 404'ing with unknown_host.
  //         NEVER-THROW contract preserved: channel-null, missing-sentinel,
  //         and thrown-error branches each mark hadError without rejecting.
  //
  //         Also removes the legacy ~/.claude/skynet-hostname file on every
  //         sweep (rebrand-neutrality — same rationale as Step 4).
  // -------------------------------------------------------------------------
  try {
    // Shell-safe single-quote escape: close-quote, escape a literal quote,
    // reopen-quote. Keeps the NEW='...' assignment valid even when host.name
    // contains an embedded single-quote character.
    const safeHostname = host.name.replace(/'/g, "'\\''");
    const cmd = [
      `SH="$HOME/fleet/host/name"`,
      `mkdir -p "$HOME/fleet/host"`,
      `NEW='${safeHostname}'`,
      `if [ -f "$SH" ] && [ "$(cat "$SH")" = "$NEW" ]; then`,
      `  :  # idempotent no-op (RESEARCH Pitfall 3 — do not churn mtime)`,
      `else`,
      `  printf '%s\\n' "$NEW" > "$SH.new" && mv "$SH.new" "$SH"`,
      `fi`,
      `rm -f "$HOME/.claude/skynet-hostname"`,
      `echo "__HOST_NAME_OK__"`,
    ].join("\n");

    const raw = await channel.exec(cmd);

    if (raw === null) {
      hadError = true;
      logBootstrapFailed(host, "host-name-write", "channel returned null");
    } else if (!raw.trimEnd().endsWith("__HOST_NAME_OK__")) {
      hadError = true;
      logBootstrapFailed(
        host,
        "host-name-write",
        raw.trimEnd().slice(0, 500) || "host-name write failed",
      );
    } else {
      hostNameOk = true;
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "host-name-write",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 5b: Write ~/fleet/host/id — the box's machine id (shared by every
  //          user's row for this box, so all sweeps agree and URLs minted
  //          from it resolve for every user; falls back to the row id).
  //          Written on every sweep (host.id is always in scope) with
  //          content-diff idempotency. Consumers: the app-development skill's
  //          create-app.sh reads this file to burn the numeric hostId into
  //          scaffolded PANE_BASE at scaffold time, so agents never need to
  //          know or look up the integer themselves. Same fail-soft shape as
  //          Step 5 (host-name).
  //
  //          Also removes the legacy ~/.claude/skynet-hostid file on every
  //          sweep (rebrand-neutrality — same rationale as Step 4).
  // -------------------------------------------------------------------------
  try {
    const safeHostid = (host.machineId ?? host.id).replace(/'/g, "'\\''");
    const cmd = [
      `SH="$HOME/fleet/host/id"`,
      `mkdir -p "$HOME/fleet/host"`,
      `NEW='${safeHostid}'`,
      `if [ -f "$SH" ] && [ "$(cat "$SH")" = "$NEW" ]; then`,
      `  :  # idempotent no-op (same rationale as Step 5)`,
      `else`,
      `  printf '%s\\n' "$NEW" > "$SH.new" && mv "$SH.new" "$SH"`,
      `fi`,
      `rm -f "$HOME/.claude/skynet-hostid"`,
      `echo "__HOST_ID_OK__"`,
    ].join("\n");

    const raw = await channel.exec(cmd);

    if (raw === null) {
      hadError = true;
      logBootstrapFailed(host, "host-id-write", "channel returned null");
    } else if (!raw.trimEnd().endsWith("__HOST_ID_OK__")) {
      hadError = true;
      logBootstrapFailed(
        host,
        "host-id-write",
        raw.trimEnd().slice(0, 500) || "host-id write failed",
      );
    } else {
      hostIdOk = true;
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "host-id-write",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 5c: Write ~/fleet/host/people.md — everyone with access to this box
  //          and their relay IDs (machine-people.ts), read into every session
  //          by the machine-people SessionStart hook. Skipped when the caller
  //          resolved no bytes (unknown host, DB error) so a transient failure
  //          never blanks the list. Content-diff idempotent like Step 5;
  //          bytes travel base64 so no quoting can break the command. The
  //          admin marker is written or removed alongside, when known.
  // -------------------------------------------------------------------------
  let peopleFileOk: boolean | undefined;
  if (typeof host.peopleFile === "string") {
    const outcome = await writePeopleFileOverSsh(channel, host.peopleFile, host.adminAccess ?? undefined);
    peopleFileOk = outcome === null;
    if (outcome !== null) {
      hadError = true;
      logBootstrapFailed(host, "people-file-write", outcome);
    }
  }

  // -------------------------------------------------------------------------
  // Step 6: usage-reporter retirement.
  //   (a) Read the current settings.json.statusLine.command.
  //       If settings.json exists but can't be read (malformed, no jq),
  //       stop — never delete the wrapper a statusLine may still exec.
  //   (b) If it's any usage-reporter command (~/.local/bin/usage-reporter,
  //       the old co-located `/host-home/...` mis-write, or the pre-
  //       distributor ~/.claude/usage/usage-reporter.sh):
  //       source WRAPPED= from the conf in a subshell (same read the wrapper
  //       itself did every tick). A real original → restore it as
  //       statusLine.command (keeps other statusLine keys); empty or itself
  //       a usage-reporter path → del(.statusLine).
  //   (c) Only if (b) succeeded or wasn't needed: rm the retired files +
  //       ~/.claude/usage/. Ordering matters — never delete the wrapper while
  //       settings.json still execs it.
  // -------------------------------------------------------------------------
  let usageReporterRetireOk = false;
  try {
    const rmFiles = USAGE_REPORTER_RETIRED_FILES.map((rel) => `"$HOME/${rel}"`).join(" ");
    const retireCmd = [
      `SETTINGS="$HOME/.claude/settings.json"`,
      `CONF="$HOME/${USAGE_REPORTER_RETIRED_DIR}/usage-reporter.conf"`,
      `CUR=""`,
      `UNWRAP_OK=1`,
      `if [ -f "$SETTINGS" ]; then`,
      `  CUR=$(jq -r '.statusLine.command // ""' "$SETTINGS" 2>/dev/null) || UNWRAP_OK=0`,
      `fi`,
      `case "$CUR" in`,
      `  *usage-reporter*)`,
      `    ORIG=""`,
      `    if [ -f "$CONF" ]; then ORIG=$(WRAPPED=""; . "$CONF" >/dev/null 2>&1; printf '%s' "$WRAPPED"); fi`,
      `    case "$ORIG" in *usage-reporter*) ORIG="" ;; esac`,
      `    if [ -n "$ORIG" ]; then`,
      `      jq --arg cmd "$ORIG" '.statusLine.command = $cmd' "$SETTINGS" > "$SETTINGS.new" && mv "$SETTINGS.new" "$SETTINGS" || { rm -f "$SETTINGS.new"; UNWRAP_OK=0; }`,
      `    else`,
      `      jq 'del(.statusLine)' "$SETTINGS" > "$SETTINGS.new" && mv "$SETTINGS.new" "$SETTINGS" || { rm -f "$SETTINGS.new"; UNWRAP_OK=0; }`,
      `    fi`,
      `    ;;`,
      `esac`,
      `if [ "$UNWRAP_OK" = "1" ]; then`,
      `  rm -f ${rmFiles}`,
      `  rm -rf "$HOME/${USAGE_REPORTER_RETIRED_DIR}"`,
      `  echo "__USAGE_REPORTER_RETIRED__"`,
      `fi`,
    ].join("\n");

    const raw = await channel.exec(retireCmd);

    if (raw === null) {
      hadError = true;
      logBootstrapFailed(host, "usage-reporter-retire", "channel returned null");
    } else if (!raw.trimEnd().endsWith("__USAGE_REPORTER_RETIRED__")) {
      hadError = true;
      logBootstrapFailed(
        host,
        "usage-reporter-retire",
        raw.trimEnd().slice(0, 500) || "usage-reporter retirement failed",
      );
    } else {
      usageReporterRetireOk = true;
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "usage-reporter-retire",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 7: identity roles-key migration (`role:` → `roles:`). One python3
  //         exec; the script and its rules live in roles-key-migration.ts.
  //         Logs counts only when something was migrated or a conflict exists.
  // -------------------------------------------------------------------------
  let rolesKeyMigrationOk = false;
  try {
    const raw = await channel.exec(ROLES_KEY_MIGRATION_CMD);
    const counts = raw === null ? null : parseRolesKeyMigrationOutput(raw);
    if (raw === null) {
      hadError = true;
      logBootstrapFailed(host, "roles-key-migration", "channel returned null");
    } else if (counts === null) {
      hadError = true;
      logBootstrapFailed(
        host,
        "roles-key-migration",
        raw.trimEnd().slice(0, 500) || "roles-key migration failed",
      );
    } else {
      logRolesKeyMigration(host, counts);
      if (counts.errorCount > 0) {
        hadError = true;
        logBootstrapFailed(
          host,
          "roles-key-migration",
          `${counts.errorCount} file(s) failed: ` +
            counts.errors.map((e) => `${e.path}: ${e.error}`).join("; ").slice(0, 500),
        );
      } else if (counts.deferred > 0) {
        // Not ok: run-sweep counts this as a failed item, so the host is
        // re-swept on the retry tick instead of being marked done.
        logBootstrapFailed(
          host,
          "roles-key-migration",
          `${counts.deferred} file(s) changed mid-migration — will retry`,
        );
      } else {
        rolesKeyMigrationOk = true;
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "roles-key-migration",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 7b: runbooks → role skills. One python3 exec; the script and its
  //          rules live in role-skills-migration.ts.
  // -------------------------------------------------------------------------
  let roleSkillsMigrationOk = false;
  try {
    const raw = await channel.exec(ROLE_SKILLS_MIGRATION_CMD);
    const counts = raw === null ? null : parseRoleSkillsMigrationOutput(raw);
    if (raw === null) {
      hadError = true;
      logBootstrapFailed(host, "role-skills-migration", "channel returned null");
    } else if (counts === null) {
      hadError = true;
      logBootstrapFailed(
        host,
        "role-skills-migration",
        raw.trimEnd().slice(0, 500) || "role-skills migration failed",
      );
    } else {
      logRoleSkillsMigration(host, counts);
      if (counts.errorCount > 0) {
        hadError = true;
        logBootstrapFailed(
          host,
          "role-skills-migration",
          `${counts.errorCount} item(s) failed: ` +
            counts.errors.map((e) => `${e.path}: ${e.error}`).join("; ").slice(0, 500),
        );
      } else if (counts.deferred > 0) {
        logBootstrapFailed(
          host,
          "role-skills-migration",
          `${counts.deferred} file(s) changed mid-conversion — will retry`,
        );
      } else {
        roleSkillsMigrationOk = true;
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "role-skills-migration",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  // -------------------------------------------------------------------------
  // Step 8: agent-desktop system packages. One sh exec; the script lives in
  //         desktop-deps.ts and detaches the install itself. Never fails the
  //         sweep — a host without them still works, its agents just can't
  //         use a desktop.
  // -------------------------------------------------------------------------
  let desktopDeps: DesktopDepsStatus | null = null;
  try {
    const raw = await channel.exec(DESKTOP_DEPS_CMD);
    const outcome = raw === null ? null : parseDesktopDepsOutput(raw);
    if (raw === null) {
      hadError = true;
      logBootstrapFailed(host, "desktop-deps", "channel returned null");
    } else if (outcome === null) {
      hadError = true;
      logBootstrapFailed(
        host,
        "desktop-deps",
        raw.trimEnd().slice(-500) || "desktop-deps produced no result",
      );
    } else {
      desktopDeps = outcome.status;
      if (outcome.status === "no-root") {
        hadError = true;
        logBootstrapFailed(
          host,
          "desktop-deps",
          `missing ${outcome.missing.join(" ")}; SSH user has no passwordless sudo`,
        );
      } else if (outcome.status === "started" && outcome.detail) {
        hadError = true;
        logBootstrapFailed(
          host,
          "desktop-deps",
          `earlier install left ${outcome.missing.join(" ")} missing; retrying. ` +
            `Last output: ${outcome.detail}`,
        );
      }
      if (outcome.status !== "present" && outcome.status !== "no-root") {
        systemLogger.info(
          `Fleet-substrate bootstrap: agent-desktop packages ${outcome.status} on ${host.name}`,
          {
            operation: "fleet_substrate_desktop_deps",
            fleetHostId: host.id,
            hostName: host.name,
            status: outcome.status,
            missing: outcome.missing,
          },
        );
      }
    }
  } catch (err) {
    hadError = true;
    logBootstrapFailed(
      host,
      "desktop-deps",
      err instanceof Error ? err.message : "unknown throw",
    );
  }

  const result: BootstrapResult = {
    alreadyEnabled,
    bootstrapRan,
    daemonReloadRan,
    settingsPatchOk,
    gsdContextMonitorCleanupOk,
    hostParentOk,
    hostNameOk,
    hostIdOk,
    ...(peopleFileOk === undefined ? {} : { peopleFileOk }),
    usageReporterRetireOk,
    rolesKeyMigrationOk,
    roleSkillsMigrationOk,
    desktopDeps,
    scheduledAgentsSchedulerAlreadyEnabled,
    scheduledAgentsSchedulerBootstrapped,
    sensorRunnerAlreadyEnabled,
    sensorRunnerBootstrapped,
    relayMcpAlreadyEnabled,
    relayMcpBootstrapped,
    hadError,
  };

  logBootstrapResult(host, result);
  return result;
}
