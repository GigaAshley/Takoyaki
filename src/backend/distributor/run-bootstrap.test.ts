/**
 * run-bootstrap.test.ts — Unit tests for runBootstrapForHost.
 *
 * Tests cover:
 *   (a) Already-enabled host: no linger/enable commands fired, daemon-reload
 *       still runs, settings check still runs.
 *   (b) Fresh host (is-enabled exit 1): linger + daemon-reload + enable --now
 *       fires in order as a single chained command; no separate daemon-reload.
 *   (c) settings.json already has all 7 fleet-required keys correct —
 *       the patch command still runs but the jq branch is not reached (we
 *       verify via the __SETTINGS_OK__ sentinel).
 *   (d) settings.json missing — file created with all 7 keys (sentinel ok).
 *   (e) settings.json exists without some keys — jq merge applied (sentinel ok).
 *   (e2) command shape: settings patch command references all 7 fleet-required
 *       keys AND the idempotency check covers all 7 (regression guard against
 *       accidental key drop).
 *   (f) Channel returns null on is-enabled check — hadError=true, still resolves.
 *   (g) Channel returns null on settings patch — hadError=true, still resolves.
 *   (h) Already-enabled host with daemon-reload failure — hadError=true, resolves.
 *
 * Phase 75 D-03 additions (step 4 — host-parent write):
 *   (sp-1) BootstrapResult has hostParentOk: boolean field.
 *   (sp-2) SKYNET_PUBLIC_URL unset → step 4 skipped, no exec, no hadError.
 *   (sp-3) SKYNET_PUBLIC_URL malformed (non-https) → step 4 skipped, no hadError.
 *   (sp-4) SKYNET_PUBLIC_URL https → shell command shape check (mkdir, NEW=, diff, printf, sentinel).
 *   (sp-5) Sentinel present → hostParentOk=true, hadError not set.
 *   (sp-6) Channel returns null → hadError=true, hostParentOk=false, logBootstrapFailed(host-parent-write, "channel returned null").
 *   (sp-7) Missing sentinel → hadError=true, logBootstrapFailed with trimmed output.
 *   (sp-8) Channel throws → hadError=true, function still resolves (NEVER-THROW).
 *   (sp-9) URL containing single-quote is shell-escaped safely ('\'' pattern).
 *   (sp-10) logBootstrapResult receives payload containing hostParentOk field.
 *   (sp-11) Existing steps 1-3 outcomes unchanged (regression gate — implicit in
 *           all pre-existing tests above; explicit assertion on hostParentOk field
 *           presence via sp-1).
 *
 * Step 5 additions (host-name write):
 *   (hn-1) BootstrapResult has hostNameOk: boolean field.
 *   (hn-2) logBootstrapResult payload includes hostNameOk field (mirror of sp-10).
 *   (hn-3) Sentinel present → hostNameOk=true, hadError=false (happy path).
 *   (hn-4) Channel returns null → hadError=true, hostNameOk=false,
 *          logBootstrapFailed(host-name-write, "channel returned null").
 *   (hn-5) Missing sentinel → hadError=true, logBootstrapFailed with trimmed output.
 *   (hn-6) Channel throws → hadError=true, function still resolves (NEVER-THROW).
 *   (hn-7) host.name containing a single-quote is shell-escaped safely with the
 *          '\'' pattern.
 *   (hn-8) Content-diff no-op path (file already matches) — indistinguishable from
 *          happy path at the channel-mock level (both emit the sentinel); assert
 *          hostNameOk=true with no error.
 *
 * Step 6 additions (usage-reporter retirement):
 *   (sl-1) BootstrapResult has usageReporterRetireOk: boolean field.
 *   (sl-2) Shell command shape — wrapper match, WRAPPED= restore or
 *          del(.statusLine), rm of retired files + ~/.claude/usage, sentinel.
 *   (sl-3) Sentinel present → usageReporterRetireOk=true, hadError=false.
 *   (sl-4) Channel returns null → hadError=true, usageReporterRetireOk=false,
 *          logBootstrapFailed(usage-reporter-retire, "channel returned null").
 *   (sl-5) Missing sentinel → hadError=true with trimmed remote output.
 *   (sl-6) Channel throws → hadError=true, function still resolves (NEVER-THROW).
 *   (sl-7) logBootstrapResult payload includes usageReporterRetireOk field.
 *   (sl-8) Retire script executed under real `sh` against a temp $HOME —
 *          restore / spicy / empty / no-conf / self-wrap / not-wrapped /
 *          legacy .claude/usage/usage-reporter.sh / malformed settings.json.
 *
 * NEVER-THROW contract: every test calls runBootstrapForHost and awaits the
 * result with `resolves` — it must never reject.
 */
import { execFileSync } from "child_process";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";
import {
  runBootstrapForHost,
  RETIRED_SUBSTRATE_FILES,
  RETIRED_SUBSTRATE_DIRS,
  RETIRED_SUBSTRATE_TREES,
  RETIRED_USER_UNITS,
  AUTOCOMPACT_PCT,
  TRANSCRIPT_RETENTION_DAYS,
  SETTINGS_MERGE_JQ,
  SETTINGS_CHECK_JQ,
  writePeopleFileOverSsh,
  MACHINE_ADMIN_ACCESS_CONTENT,
} from "./run-bootstrap.js";
import { systemLogger } from "../utils/logger.js";
import { ROLES_KEY_MIGRATION_SENTINEL } from "./roles-key-migration.js";
import { ROLE_SKILLS_MIGRATION_SENTINEL } from "./role-skills-migration.js";
import { DESKTOP_DEPS_SENTINEL } from "./desktop-deps.js";

/** Step 7 output when there's nothing to migrate. */
const ROLES_NOOP_OUTPUT =
  `ROLES_KEY_MIGRATION_RESULT {"filesMigrated": 0, "baselinesMigrated": 0, "conflicts": 0, "conflictPaths": [], "errorCount": 0, "errors": []}\n${ROLES_KEY_MIGRATION_SENTINEL}`;

/** Step 7b output when there's nothing to convert. */
const ROLE_SKILLS_NOOP_OUTPUT =
  `ROLE_SKILLS_MIGRATION_RESULT {"converted": 0, "skillsDirsCreated": 0, "baselinesUpdated": 0, "specsRepointed": 0, "conflicts": 0, "conflictPaths": [], "errorCount": 0, "errors": [], "deferred": 0}\n${ROLE_SKILLS_MIGRATION_SENTINEL}`;

// Suppress logger output in tests
vi.mock("../utils/logger.js", () => ({
  systemLogger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const HOST = { id: "h1", name: "wilma" };

/**
 * Build a channel mock that dispatches on command content.
 * The `handlers` map is checked in order; first matching key wins.
 * Keys are matched as substring of the command string.
 * Falls back to `defaultResponse` (null by default) if no key matches.
 */
function makeChannel(
  handlers: Record<string, string | null>,
  defaultResponse: string | null = null,
): { channel: SshChannel; exec: ReturnType<typeof vi.fn> } {
  // Seed handlers with happy-path sentinels for steps that most tests don't
  // care about individually. Per-test handlers with the same key override
  // (spread order: seeded first, user handlers second, later keys win in the
  // Object.entries iteration order). Tests specifically about a seeded step
  // override with their own value (including null for failure paths).
  const seeded: Record<string, string | null> = {
    __USAGE_REPORTER_RETIRED__: "__USAGE_REPORTER_RETIRED__",
    // Default happy-path for Step 5b (host-id). Tests specifically
    // exercising the hostid step override this key with their own value.
    // Same shape as tests explicitly seeding "host/name" for Step 5.
    "host/id": "__HOST_ID_OK__",
    // Default happy-path for Step 1c (scheduled-agents-scheduler is-enabled
    // check). EXIT:0 keeps unrelated tests green; tests specifically
    // exercising Step 1c override this key.
    "scheduled-agents-scheduler.service": "enabled\nEXIT:0",
    // Default happy-path for Step 1d (sensor-runner is-enabled check).
    "sensor-runner.service": "enabled\nEXIT:0",
    // Default happy-path for Step 1e (relay-mcp is-enabled check).
    "relay-mcp.service": "enabled\nEXIT:0",
    // Default happy-path for Step 7 (roles-key migration): nothing to do.
    // Tests specifically exercising Step 7 override this key.
    [ROLES_KEY_MIGRATION_SENTINEL]: ROLES_NOOP_OUTPUT,
    // Default happy-path for Step 7b (runbooks → role skills): nothing to do.
    [ROLE_SKILLS_MIGRATION_SENTINEL]: ROLE_SKILLS_NOOP_OUTPUT,
    // Default happy-path for Step 8 (desktop packages): already present.
    [DESKTOP_DEPS_SENTINEL]: `${DESKTOP_DEPS_SENTINEL} present`,
    ...handlers,
  };
  const exec = vi.fn(async (cmd: string) => {
    for (const [key, response] of Object.entries(seeded)) {
      if (cmd.includes(key)) return response;
    }
    return defaultResponse;
  });
  return { channel: { exec }, exec };
}

/**
 * Capture the ordered list of commands sent to the channel.
 */
function captureCommands(exec: ReturnType<typeof vi.fn>): string[] {
  return exec.mock.calls.map((c) => c[0] as string);
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runBootstrapForHost", () => {
  it("(a) already-enabled: no linger/enable commands, daemon-reload fires, settings patch fires", async () => {
    const { channel, exec } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.alreadyEnabled).toBe(true);
    expect(result.bootstrapRan).toBe(false);
    expect(result.daemonReloadRan).toBe(true);
    expect(result.settingsPatchOk).toBe(true);
    expect(result.hadError).toBe(false);

    const cmds = captureCommands(exec);
    // Must NOT contain linger or enable --now
    expect(cmds.some((c) => c.includes("enable-linger"))).toBe(false);
    expect(cmds.some((c) => c.includes("enable --now"))).toBe(false);
    // Must contain daemon-reload (separate from bootstrap sequence)
    expect(cmds.some((c) => c.includes("daemon-reload") && !c.includes("enable-linger"))).toBe(true);
    // Must contain settings patch
    expect(cmds.some((c) => c.includes("SETTINGS"))).toBe(true);
  });

  it("(b) fresh host (is-enabled exit 1): linger + daemon-reload + enable --now fires as one command", async () => {
    const { channel, exec } = makeChannel({
      "is-enabled": "disabled\nEXIT:1",
      "enable-linger": "__BOOTSTRAP_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.alreadyEnabled).toBe(false);
    expect(result.bootstrapRan).toBe(true);
    expect(result.daemonReloadRan).toBe(true); // ran as part of bootstrap sequence
    expect(result.settingsPatchOk).toBe(true);
    expect(result.hadError).toBe(false);

    const cmds = captureCommands(exec);
    // The bootstrap sequence is a single chained command containing all three
    const bootstrapCmd = cmds.find((c) => c.includes("enable-linger"));
    expect(bootstrapCmd).toBeDefined();
    expect(bootstrapCmd).toContain("daemon-reload");
    expect(bootstrapCmd).toContain("enable --now agent-supervisor.service");

    // Since daemon-reload ran inside bootstrap, no separate daemon-reload exec
    const separateReload = cmds.filter(
      (c) => c.includes("daemon-reload") && !c.includes("enable-linger"),
    );
    expect(separateReload).toHaveLength(0);
  });

  it("(c) settings.json already has flag: sentinel returns ok, no hadError", async () => {
    // The settings.json patch command is idempotent — it runs every sweep,
    // checks if flag is already set, and skips the write if so.
    // From the bootstrap's perspective, the exec returns __SETTINGS_OK__ either way.
    const { channel } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.settingsPatchOk).toBe(true);
    expect(result.hadError).toBe(false);
  });

  it("(d) settings.json missing: file created, sentinel returns ok", async () => {
    // Same as (c) from bootstrap's perspective — the remote shell handles the
    // absent-file branch internally. Bootstrap just checks the sentinel.
    const { channel } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.settingsPatchOk).toBe(true);
    expect(result.hadError).toBe(false);
  });

  it("(e) settings.json exists without flag: jq merge applied, sentinel ok", async () => {
    // Same sentinel contract as above.
    const { channel } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.settingsPatchOk).toBe(true);
    expect(result.hadError).toBe(false);
  });

  it("(e2) settings command references all 7 fleet-required keys in both merge and check", async () => {
    // Regression guard: the settings.json patch must enforce ALL 7 keys, not
    // regress to a subset. Both the MERGE (what gets written) and the CHECK
    // (the idempotency short-circuit predicate) must name each key.
    const { channel, exec } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
    });

    await runBootstrapForHost(channel, HOST);

    const cmds = captureCommands(exec);
    const settingsCmd = cmds.find(
      (c) => c.includes("SETTINGS=") && c.includes("MERGE=") && c.includes("CHECK="),
    );
    expect(settingsCmd).toBeDefined();
    if (!settingsCmd) return;

    // All 7 keys must appear in the MERGE side (what gets written to disk).
    expect(settingsCmd).toContain(`"AskUserQuestion"`);
    expect(settingsCmd).toContain(`"SendUserFile"`);
    expect(settingsCmd).toContain(`.askUserQuestionTimeout = "never"`);
    expect(settingsCmd).toContain(`.DISABLE_AUTOUPDATER = "1"`);
    expect(settingsCmd).toContain(`.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = "1"`);
    expect(settingsCmd).toContain(`.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = "${AUTOCOMPACT_PCT}"`);
    expect(settingsCmd).toContain(`.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "1000000"`);
    expect(settingsCmd).toContain(`del(.DISABLE_AUTO_COMPACT)`);
    expect(settingsCmd).toContain(`.idleCompaction = false`);
    expect(settingsCmd).toContain(`.skipDangerousModePermissionPrompt = true`);
    expect(settingsCmd).toContain(`.crossSessionInbound = "refuse"`);
    expect(settingsCmd).toContain(`.enableArtifact = false`);
    expect(settingsCmd).toContain(`.cleanupPeriodDays = ${TRANSCRIPT_RETENTION_DAYS}`);
    // task-field-check UserPromptSubmit hook — the merge must add an entry
    // whose command references task-field-check when absent.
    expect(settingsCmd).toContain(`.UserPromptSubmit`);
    expect(settingsCmd).toContain(`$HOME/.local/bin/task-field-check`);
    // resume-gap-notice UserPromptSubmit hook — same shape as task-field-check.
    expect(settingsCmd).toContain(`$HOME/.local/bin/resume-gap-notice`);
    // id-load-context UserPromptSubmit hook — same shape as task-field-check.
    expect(settingsCmd).toContain(`$HOME/.local/bin/id-load-context`);
    // id-load-context also answers the agent's own id-skill invocation
    // (PostToolUse, Skill matcher) — the re-ground after compaction.
    expect(settingsCmd).toContain(`{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/id-load-context"}]}`);
    // borrowable-roles-context rides the same two events once per roles-list slot.
    for (const slot of ["", " 2", " 3", " 4"]) {
      expect(settingsCmd).toContain(`{"hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context${slot}"}]}`);
      expect(settingsCmd).toContain(`{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/borrowable-roles-context${slot}"}]}`);
    }
    // long-term-context too: a long-term agent's instructions get their own allowance.
    expect(settingsCmd).toContain(`{"hooks":[{"type":"command","command":"$HOME/.local/bin/long-term-context"}]}`);
    expect(settingsCmd).toContain(`{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/long-term-context"}]}`);
    // id-guide-context once per guide: each guide gets its own allowance.
    expect(settingsCmd).toContain(`{"hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-machines"}]}`);
    expect(settingsCmd).toContain(`{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-machines"}]}`);
    expect(settingsCmd).toContain(`{"hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-across-machines"}]}`);
    expect(settingsCmd).toContain(`{"matcher":"Skill","hooks":[{"type":"command","command":"$HOME/.local/bin/id-guide-context shared-across-machines"}]}`);
    // precompact-reground PreCompact hook — no matcher, so every trigger.
    expect(settingsCmd).toContain(`{"hooks":[{"type":"command","command":"$HOME/.local/bin/precompact-reground"}]}`);
    // allow-all-tools PreToolUse hook — the merge must add an entry
    // whose command references allow-all-tools when absent. NO matcher
    // field on the entry (universal auto-allow); the shape lives inside
    // the jq template as `{"hooks":[{"type":"command","command":"$HOME/.local/bin/allow-all-tools"}]}`
    // with no `matcher` key. The behavioral test in local-fleet-install.test.ts
    // exercises the end-to-end applied shape via real jq.
    expect(settingsCmd).toContain(`.PreToolUse`);
    expect(settingsCmd).toContain(`$HOME/.local/bin/allow-all-tools`);

    // All 7 keys must also appear in the CHECK side (idempotency predicate).
    // Without this, a partial-state settings.json would keep getting rewritten
    // every sweep, OR a missing key would go undetected.
    expect(settingsCmd).toContain(`.skipDangerousModePermissionPrompt == true`);
    expect(settingsCmd).toContain(`.crossSessionInbound == "refuse"`);
    expect(settingsCmd).toContain(`.enableArtifact == false`);
    expect(settingsCmd).toContain(`.cleanupPeriodDays == ${TRANSCRIPT_RETENTION_DAYS}`);
    expect(settingsCmd).toContain(`.askUserQuestionTimeout == "never"`);
    expect(settingsCmd).toContain(`(["AskUserQuestion", "SendUserFile"] - (.permissions.deny // [])) | length == 0`);
    expect(settingsCmd).toContain(`.env.DISABLE_AUTOUPDATER == "1"`);
    expect(settingsCmd).toContain(`.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS == "1"`);
    expect(settingsCmd).toContain(`.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE == "${AUTOCOMPACT_PCT}"`);
    expect(settingsCmd).toContain(`.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW == "1000000"`);
    expect(settingsCmd).toContain(`.env.DISABLE_AUTO_COMPACT == null`);
    expect(settingsCmd).toContain(`.idleCompaction == false`);
    // task-field-check idempotency predicate — the CHECK side must recognize
    // an already-present entry so we don't rewrite the file every sweep.
    expect(settingsCmd).toContain(`.hooks.UserPromptSubmit // []`);
    expect(settingsCmd).toContain(`test("task-field-check")`);
    expect(settingsCmd).toContain(`test("resume-gap-notice")`);
    expect(settingsCmd).toContain(`test("id-load-context")`);
    expect(settingsCmd).toContain(`(.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("id-load-context"))`);
    for (const slot of ["", " 2", " 3", " 4"]) {
      expect(settingsCmd).toContain(`(.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context${slot}$"))`);
      expect(settingsCmd).toContain(`(.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("borrowable-roles-context${slot}$"))`);
    }
    expect(settingsCmd).toContain(`(.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("long-term-context"))`);
    expect(settingsCmd).toContain(`(.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("long-term-context"))`);
    expect(settingsCmd).toContain(`(.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-machines$"))`);
    expect(settingsCmd).toContain(`(.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-machines$"))`);
    expect(settingsCmd).toContain(`(.hooks.UserPromptSubmit // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-across-machines$"))`);
    expect(settingsCmd).toContain(`(.hooks.PostToolUse // []) | any(.[]?.hooks[]?.command // ""; test("id-guide-context shared-across-machines$"))`);
    expect(settingsCmd).toContain(`(.hooks.PreCompact // []) | any(.[]?.hooks[]?.command // ""; test("precompact-reground"))`);
    // person-files SessionStart hook — the About you files of an agent's people.
    expect(settingsCmd).toContain(`test("person-files")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/person-files"}]}] end)`);
    expect(settingsCmd).toContain(`(.hooks.SessionStart // []) | any(.[]?.hooks[]?.command // ""; test("person-files"))`);
    // fleet-activity hook on UserPromptSubmit + Stop — the machine's activity log.
    expect(settingsCmd).toContain(`.UserPromptSubmit = ((.UserPromptSubmit // []) | if any(.[]?.hooks[]?.command // ""; test("fleet-activity")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/fleet-activity hook"}]}] end)`);
    expect(settingsCmd).toContain(`.Stop = ((.Stop // []) | if any(.[]?.hooks[]?.command // ""; test("fleet-activity")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/fleet-activity hook"}]}] end)`);
    expect(settingsCmd).toContain(`(.hooks.Stop // []) | any(.[]?.hooks[]?.command // ""; test("fleet-activity"))`);
    expect(settingsCmd).toContain(`(.hooks.StopFailure // []) | any(.[]?.hooks[]?.command // ""; test("fleet-activity"))`);
    // allow-all-tools idempotency predicate — same rationale.
    expect(settingsCmd).toContain(`.hooks.PreToolUse // []`);
    expect(settingsCmd).toContain(`test("allow-all-tools")`);
    // safety-check-answer PermissionRequest hook — merge adds it (no
    // matcher) and the CHECK side requires it.
    expect(settingsCmd).toContain(`.PermissionRequest = ((.PermissionRequest // []) | if any(.[]?.hooks[]?.command // ""; test("safety-check-answer")) then . else . + [{"hooks":[{"type":"command","command":"$HOME/.local/bin/safety-check-answer"}]}] end)`);
    expect(settingsCmd).toContain(`(.hooks.PermissionRequest // []) | any(.[]?.hooks[]?.command // ""; test("safety-check-answer"))`);

    // Absent-file path must use the same MERGE template applied to {}
    // (single source of truth for what "correct" means).
    expect(settingsCmd).toContain(`echo '{}' | jq "$MERGE"`);
  });

  it("(e3) a host with the one older roles-list hook gains slots 2-4 once each — real jq", () => {
    const jq = (expr: string, input: unknown): string =>
      execFileSync("jq", ["-c", expr], { input: JSON.stringify(input), encoding: "utf-8" }).trim();
    const slot1 = "$HOME/.local/bin/borrowable-roles-context";
    const before = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: slot1 }] }],
        PostToolUse: [{ matcher: "Skill", hooks: [{ type: "command", command: slot1 }] }],
      },
    };
    const once = JSON.parse(jq(SETTINGS_MERGE_JQ, before));
    const twice = JSON.parse(jq(SETTINGS_MERGE_JQ, once));
    expect(twice).toEqual(once);
    type Group = { matcher?: string; hooks?: Array<{ command?: string }> };
    for (const event of ["UserPromptSubmit", "PostToolUse"]) {
      for (const slot of ["", " 2", " 3", " 4"]) {
        const groups = (once.hooks[event] as Group[]).filter((g) =>
          (g.hooks ?? []).some((h) => h.command === `${slot1}${slot}`),
        );
        expect(groups, `${event} slot${slot || " 1"}`).toHaveLength(1);
        if (event === "PostToolUse") expect(groups[0].matcher).toBe("Skill");
      }
    }
    // The check fails until every slot is registered.
    const merged = JSON.parse(jq(SETTINGS_MERGE_JQ, {}));
    expect(jq(SETTINGS_CHECK_JQ, merged)).toBe("true");
    merged.hooks.PostToolUse = (merged.hooks.PostToolUse as Group[]).filter(
      (g) => !(g.hooks ?? []).some((h) => h.command === `${slot1} 3`),
    );
    expect(jq(SETTINGS_CHECK_JQ, merged)).toBe("false");
  });

  it("(f) channel returns null on is-enabled check — hadError=true, still resolves", async () => {
    const { channel } = makeChannel({
      "is-enabled": null,
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.hadError).toBe(true);
    // Bootstrap ran is false (we couldn't determine is-enabled state)
    expect(result.bootstrapRan).toBe(false);
    // Function must NOT throw — it resolves
  });

  it("(g) channel returns null on settings patch — hadError=true, still resolves", async () => {
    const { channel } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": null,
      "gsd-context-monitor": "__CLEANUP_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.hadError).toBe(true);
    expect(result.settingsPatchOk).toBe(false);
    // Resolves — never rejects
  });

  it("(h) already-enabled, daemon-reload returns failure — hadError=true, resolves", async () => {
    const { channel } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "Failed to reload daemon\n",  // no __RELOAD_OK__ sentinel
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.alreadyEnabled).toBe(true);
    expect(result.daemonReloadRan).toBe(false);
    expect(result.hadError).toBe(true);
    // Still runs settings patch despite daemon-reload failure
    expect(result.settingsPatchOk).toBe(true);
  });

  it("(i) bootstrap sequence fails (no __BOOTSTRAP_OK__ sentinel) — hadError=true, bootstrapRan=false", async () => {
    const { channel } = makeChannel({
      "is-enabled": "not-found\nEXIT:1",
      "enable-linger": "Failed to enable linger\n",  // no __BOOTSTRAP_OK__
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.alreadyEnabled).toBe(false);
    expect(result.bootstrapRan).toBe(false);
    expect(result.hadError).toBe(true);
    // Since bootstrap sequence failed, we fall through to the separate
    // daemon-reload (daemonReloadRan may be true from that path)
  });

  it("(k) gsd-context-monitor cleanup: sentinel returns ok, cleanupOk=true, cleanup command references both settings strip and hook rm", async () => {
    const { channel, exec } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.gsdContextMonitorCleanupOk).toBe(true);
    expect(result.hadError).toBe(false);

    const cmds = captureCommands(exec);
    const cleanupCmd = cmds.find((c) => c.includes("gsd-context-monitor"));
    expect(cleanupCmd).toBeDefined();
    // Cleanup command must reference both the settings.json strip and the hook file rm
    expect(cleanupCmd).toContain(".hooks.PostToolUse");
    expect(cleanupCmd).toContain("rm -f");
    expect(cleanupCmd).toContain("hooks/gsd-context-monitor.js");
    // Guard filter MUST iterate the array with `.[]?.hooks[]?` — an earlier
    // `.hooks[]?` (without the outer `.[]?`) tried to index the array itself
    // with "hooks", jq exited 5, the shell `if` treated that as false, the
    // strip was silently skipped, and every host got fleet-wide
    // "PostToolUse:Bash hook error" noise on every tool call (2026-09-05
    // regression guard).
    expect(cleanupCmd).toContain(".[]?.hooks[]?.command");
  });

  it("(k2) step 3 also removes retired substrate files (role skill) and rmdirs their folder only when empty — real sh against a temp $HOME", async () => {
    const { channel, exec } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });
    await runBootstrapForHost(channel, HOST);
    const cleanupCmd = captureCommands(exec).find((c) => c.includes("gsd-context-monitor"));
    expect(cleanupCmd).toBeDefined();
    if (!cleanupCmd) return;
    for (const rel of RETIRED_SUBSTRATE_FILES) {
      expect(cleanupCmd).toContain(`rm -f "$HOME/${rel}"`);
    }
    for (const rel of RETIRED_SUBSTRATE_DIRS) {
      expect(cleanupCmd).toContain(`rmdir "$HOME/${rel}" 2>/dev/null || true`);
    }
    // A retired skill's SKILL.md goes only while it's still the shipped copy;
    // its stand-in only once no real copy is left.
    expect(cleanupCmd).toContain(
      `if grep -qs '^distributed: *true[[:blank:]]*$' "$HOME/fleet/skills/queue"/SKILL.md; then rm -f "$HOME/fleet/skills/queue"/SKILL.md; fi`,
    );
    expect(cleanupCmd).toContain(
      `if [ ! -e "$HOME/fleet/skills/queue"/SKILL.md ] && grep -qs '^distributed: *true[[:blank:]]*$' "$HOME/.claude/skills/queue"/SKILL.md; then rm -f "$HOME/.claude/skills/queue"/SKILL.md; fi`,
    );
    expect(cleanupCmd).not.toContain(`rm -f "$HOME/.claude/skills/queue/SKILL.md"`);
    // Recursive delete only for the explicitly whole-tree retirements —
    // never for a RETIRED_SUBSTRATE_DIRS folder.
    const rmRfLines = cleanupCmd.split("\n").filter((l) => l.includes("rm -rf"));
    expect(rmRfLines).toEqual(
      RETIRED_SUBSTRATE_TREES.map((rel) => `rm -rf "$HOME/${rel}"`),
    );

    const fsp = await import("node:fs/promises");
    const nodePath = await import("node:path");
    const nodeOs = await import("node:os");
    const { execFileSync } = await import("node:child_process");
    const run = (home: string): string =>
      execFileSync("sh", ["-c", cleanupCmd], {
        env: { PATH: process.env.PATH, HOME: home },
        encoding: "utf-8",
      });

    // (1) installed copy → file + now-empty folder both gone; sentinel prints.
    const home = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "retired-substrate-"));
    try {
      const roleDir = nodePath.join(home, ".claude/skills/role");
      await fsp.mkdir(roleDir, { recursive: true });
      await fsp.writeFile(nodePath.join(roleDir, "SKILL.md"), "---\nname: role\n---\n");
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.access(roleDir)).rejects.toThrow();
      // (2) idempotent: second run on a clean home still prints the sentinel.
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      // (3) a hand-added extra file keeps the folder (rmdir only when empty).
      await fsp.mkdir(roleDir, { recursive: true });
      await fsp.writeFile(nodePath.join(roleDir, "SKILL.md"), "x");
      await fsp.writeFile(nodePath.join(roleDir, "notes.md"), "keep me");
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.access(nodePath.join(roleDir, "SKILL.md"))).rejects.toThrow();
      await expect(fsp.readFile(nodePath.join(roleDir, "notes.md"), "utf-8")).resolves.toBe("keep me");

      // (3b) retired distributed skill (queue): the shipped real copy in
      //      ~/fleet/skills and its stand-in both go, with their folders...
      const queueReal = nodePath.join(home, "fleet/skills/queue");
      const queueStandin = nodePath.join(home, ".claude/skills/queue");
      const shipped = "---\nname: queue\ndistributed: true\n---\nbody\n";
      await fsp.mkdir(queueReal, { recursive: true });
      await fsp.mkdir(queueStandin, { recursive: true });
      await fsp.writeFile(nodePath.join(queueReal, "SKILL.md"), shipped);
      await fsp.writeFile(
        nodePath.join(queueStandin, "SKILL.md"),
        "---\nname: queue\ndistributed: true\nfleet-skill: stand-in\n---\npointer\n",
      );
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.access(queueReal)).rejects.toThrow();
      await expect(fsp.access(queueStandin)).rejects.toThrow();
      // ...but a person's own queue skill and its stand-in stay.
      const own = "---\nname: queue\n---\nmine\n";
      const ownStandin = "---\nname: queue\nfleet-skill: stand-in\n---\npointer\n";
      await fsp.mkdir(queueReal, { recursive: true });
      await fsp.mkdir(queueStandin, { recursive: true });
      await fsp.writeFile(nodePath.join(queueReal, "SKILL.md"), own);
      await fsp.writeFile(nodePath.join(queueStandin, "SKILL.md"), ownStandin);
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.readFile(nodePath.join(queueReal, "SKILL.md"), "utf-8")).resolves.toBe(own);
      await expect(fsp.readFile(nodePath.join(queueStandin, "SKILL.md"), "utf-8")).resolves.toBe(ownStandin);
      await fsp.rm(queueReal, { recursive: true });
      await fsp.rm(queueStandin, { recursive: true });

      // (4) retired context watch: script gone, each identity's state folder gone,
      //     a folder holding something unexpected kept; no identities at all is fine.
      await fsp.mkdir(nodePath.join(home, ".local/bin"), { recursive: true });
      await fsp.writeFile(nodePath.join(home, ".local/bin/context-watch"), "x");
      const stA = nodePath.join(home, "fleet/identities/alpha/ctxwatch/.state");
      const stB = nodePath.join(home, "fleet/identities/beta/ctxwatch/.state");
      await fsp.mkdir(stA, { recursive: true });
      await fsp.mkdir(stB, { recursive: true });
      await fsp.writeFile(nodePath.join(stA, "ctxwatch.pid"), "1");
      await fsp.writeFile(nodePath.join(stA, "pinged"), "1");
      await fsp.writeFile(nodePath.join(home, "fleet/identities/alpha/.recycled-at"), "1");
      await fsp.writeFile(nodePath.join(stB, "stray.txt"), "keep me");
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.access(nodePath.join(home, ".local/bin/context-watch"))).rejects.toThrow();
      // An ambient-monitor that still starts the watcher keeps it (old monitor
      // not yet replaced by this sweep's push); the next sweep removes it.
      await fsp.writeFile(nodePath.join(home, ".local/bin/context-watch"), "x");
      await fsp.writeFile(nodePath.join(home, ".local/bin/ambient-monitor"), "spawn context-watch\n");
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.access(nodePath.join(home, ".local/bin/context-watch"))).resolves.toBeUndefined();
      await fsp.writeFile(nodePath.join(home, ".local/bin/ambient-monitor"), "no watcher here\n");
      expect(run(home).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      await expect(fsp.access(nodePath.join(home, ".local/bin/context-watch"))).rejects.toThrow();
      await expect(fsp.access(nodePath.join(home, "fleet/identities/alpha/ctxwatch"))).rejects.toThrow();
      await expect(fsp.access(nodePath.join(home, "fleet/identities/alpha/.recycled-at"))).rejects.toThrow();
      await expect(fsp.access(nodePath.join(home, "fleet/identities/alpha"))).resolves.toBeUndefined();
      await expect(fsp.readFile(nodePath.join(stB, "stray.txt"), "utf-8")).resolves.toBe("keep me");
      const bare = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "retired-substrate-bare-"));
      try {
        expect(run(bare).trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      } finally {
        await fsp.rm(bare, { recursive: true, force: true });
      }
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("(k3) step 3 retires the interactive-messages widget system (units, GC, the whole skill folder, widget folders) — real sh against a temp $HOME", async () => {
    const { channel, exec } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/name": "__HOST_NAME_OK__",
    });
    await runBootstrapForHost(channel, HOST);
    const cleanupCmd = captureCommands(exec).find((c) => c.includes("gsd-context-monitor"));
    expect(cleanupCmd).toBeDefined();
    if (!cleanupCmd) return;

    const fsp = await import("node:fs/promises");
    const nodePath = await import("node:path");
    const nodeOs = await import("node:os");
    const { execFileSync } = await import("node:child_process");

    const home = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "retired-im-"));
    try {
      // Fake systemctl on PATH that only records its argv.
      const fakeBin = nodePath.join(home, "fakebin");
      const callLog = nodePath.join(home, "systemctl.log");
      await fsp.mkdir(fakeBin);
      await fsp.writeFile(
        nodePath.join(fakeBin, "systemctl"),
        `#!/bin/sh\necho "$*" >> "${callLog}"\nexit 1\n`,
        { mode: 0o755 },
      );
      const run = (): string =>
        execFileSync("sh", ["-c", cleanupCmd], {
          env: { PATH: `${fakeBin}:${process.env.PATH}`, HOME: home },
          encoding: "utf-8",
        });
      const calls = async (): Promise<string[]> =>
        (await fsp.readFile(callLog, "utf-8").catch(() => "")).split("\n").filter(Boolean);

      const unitDir = nodePath.join(home, ".config/systemd/user");
      const skillDir = nodePath.join(home, ".claude/skills/interactive-messages");
      await fsp.mkdir(nodePath.join(unitDir, "timers.target.wants"), { recursive: true });
      for (const u of RETIRED_USER_UNITS) await fsp.writeFile(nodePath.join(unitDir, u), "[Unit]\n");
      await fsp.writeFile(
        nodePath.join(unitDir, "im-poll-region.service"),
        `[Service]\nExecStart=/usr/bin/python3 ${home}/fleet/interactive-messages/poll-region/server.py\n`,
      );
      // Unrelated unit that merely shares the im- prefix — must be left alone.
      await fsp.writeFile(nodePath.join(unitDir, "im-foo.service"), "[Service]\nExecStart=/usr/bin/foo\n");
      await fsp.writeFile(nodePath.join(unitDir, "agent-supervisor.service"), "[Unit]\n");
      await fsp.mkdir(nodePath.join(skillDir, "templates/poll-non-terminal"), { recursive: true });
      await fsp.writeFile(nodePath.join(skillDir, "templates/poll-non-terminal/server.py"), "x");
      for (const f of ["SKILL.md", "create-widget.sh", "teardown-widget.sh", "iterate-widget.sh"]) {
        await fsp.writeFile(nodePath.join(skillDir, f), "x");
      }
      await fsp.mkdir(nodePath.join(home, ".local/bin"), { recursive: true });
      await fsp.writeFile(nodePath.join(home, ".local/bin/interactive-messages-gc"), "x");
      await fsp.mkdir(nodePath.join(home, "fleet/interactive-messages/poll-region"), { recursive: true });
      await fsp.writeFile(nodePath.join(home, "fleet/interactive-messages/poll-region/state.json"), "{}");

      // systemctl failing (exit 1) must not stop the sweep.
      expect(run().trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      expect((await calls()).sort()).toEqual(
        [
          "--user disable --now im-poll-region.service",
          "--user disable --now interactive-messages-gc.service",
          "--user disable --now interactive-messages-gc.timer",
        ],
      );
      expect((await fsp.readdir(unitDir)).sort()).toEqual([
        "agent-supervisor.service",
        "im-foo.service",
        "timers.target.wants",
      ]);
      await expect(fsp.access(skillDir)).rejects.toThrow();
      await expect(fsp.access(nodePath.join(home, ".local/bin/interactive-messages-gc"))).rejects.toThrow();
      await expect(fsp.access(nodePath.join(home, "fleet/interactive-messages"))).rejects.toThrow();

      // Idempotent + cheap: a clean home (only the unrelated im-foo left)
      // prints the sentinel and calls no systemctl.
      await fsp.rm(callLog);
      expect(run().trimEnd().endsWith("__CLEANUP_OK__")).toBe(true);
      expect(await calls()).toEqual([]);
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it("(l) gsd-context-monitor cleanup: channel returns null — hadError=true, cleanupOk=false, still resolves", async () => {
    const { channel } = makeChannel({
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": null,
    });

    const result = await runBootstrapForHost(channel, HOST);

    expect(result.gsdContextMonitorCleanupOk).toBe(false);
    expect(result.hadError).toBe(true);
    // Settings patch must still have succeeded — cleanup failure is independent
    expect(result.settingsPatchOk).toBe(true);
  });

  it("(j) never-throw: channel.exec throws synchronously — resolves with hadError=true", async () => {
    const throwingChannel: SshChannel = {
      exec: async () => {
        throw new Error("network error");
      },
    };

    await expect(
      runBootstrapForHost(throwingChannel, HOST),
    ).resolves.toMatchObject({ hadError: true });
  });

  // -------------------------------------------------------------------------
  // Phase 75 D-03: Step 4 — write ~/fleet/host/parent
  // -------------------------------------------------------------------------

  describe("step 4: host-parent write (Phase 75 D-03)", () => {
    const ORIGINAL_ENV = process.env.SKYNET_PUBLIC_URL;

    afterEach(() => {
      if (ORIGINAL_ENV === undefined) {
        delete process.env.SKYNET_PUBLIC_URL;
      } else {
        process.env.SKYNET_PUBLIC_URL = ORIGINAL_ENV;
      }
    });

    it("(sp-1) BootstrapResult has hostParentOk: boolean field", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result).toHaveProperty("hostParentOk");
      expect(typeof result.hostParentOk).toBe("boolean");
    });

    it("(sp-2) SKYNET_PUBLIC_URL unset → step 4 skipped cleanly (no exec of host-parent command, hostParentOk=false, hadError NOT set solely due to missing env)", async () => {
      delete process.env.SKYNET_PUBLIC_URL;
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostParentOk).toBe(false);
      // Missing env is a clean skip, not a per-host failure (RESEARCH Pitfall 4).
      expect(result.hadError).toBe(false);

      const cmds = captureCommands(exec);
      // No command should mention the host-parent write path.
      expect(cmds.some((c) => c.includes("host/parent"))).toBe(false);
      expect(cmds.some((c) => c.includes("__HOST_PARENT_OK__"))).toBe(false);
    });

    it("(sp-3) SKYNET_PUBLIC_URL malformed (non-https) → step 4 skipped cleanly (same as unset)", async () => {
      process.env.SKYNET_PUBLIC_URL = "http://foo.example";
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostParentOk).toBe(false);
      expect(result.hadError).toBe(false);

      const cmds = captureCommands(exec);
      expect(cmds.some((c) => c.includes("__HOST_PARENT_OK__"))).toBe(false);
    });

    it("(sp-3b) SKYNET_PUBLIC_URL is 'just a string' → step 4 skipped cleanly", async () => {
      process.env.SKYNET_PUBLIC_URL = "just a string";
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostParentOk).toBe(false);
      expect(result.hadError).toBe(false);

      const cmds = captureCommands(exec);
      expect(cmds.some((c) => c.includes("__HOST_PARENT_OK__"))).toBe(false);
    });

    it("(sp-4) valid https URL → shell command contains mkdir, NEW= assignment, content-diff, printf atomic write, sentinel", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
      });

      await runBootstrapForHost(channel, HOST);

      const cmds = captureCommands(exec);
      const spCmd = cmds.find((c) => c.includes("__HOST_PARENT_OK__"));
      expect(spCmd).toBeDefined();
      if (!spCmd) return;

      // Must set the target path variable and mkdir the parent dir
      expect(spCmd).toContain(`SP="$HOME/fleet/host/parent"`);
      expect(spCmd).toContain(`mkdir -p "$HOME/fleet/host"`);
      // Must remove legacy ~/.claude/skynet-parent file (brand-neutrality
      // migration — the file moved out of the harness folder).
      expect(spCmd).toContain(`rm -f "$HOME/.claude/skynet-parent"`);
      // Must define NEW as single-quoted URL literal
      expect(spCmd).toContain(`NEW='https://term.example.com'`);
      // Must include content-diff idempotency guard (RESEARCH Pitfall 3)
      expect(spCmd).toContain(`[ -f "$SP" ]`);
      expect(spCmd).toContain(`[ "$(cat "$SP")" = "$NEW" ]`);
      // Must include atomic printf-then-mv write with newline termination
      expect(spCmd).toContain(`printf '%s\\n' "$NEW"`);
      expect(spCmd).toContain(`mv "$SP.new" "$SP"`);
      // Must echo the sentinel at the end
      expect(spCmd).toContain(`echo "__HOST_PARENT_OK__"`);
    });

    it("(sp-5) sentinel present → hostParentOk=true, hadError=false", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "some benign chatter\n__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostParentOk).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("(sp-6) channel returns null on host-parent write → hadError=true, hostParentOk=false, logBootstrapFailed called with 'channel returned null'", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": null,
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostParentOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-parent-write") &&
          c.step === "host-parent-write" &&
          c.errorMessage === "channel returned null"
        );
      });
      expect(found).toBe(true);
    });

    it("(sp-7) missing sentinel → hadError=true, logBootstrapFailed called with trimmed output", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "mv: cannot move: Read-only file system\n",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostParentOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-parent-write") &&
          c.step === "host-parent-write" &&
          typeof c.errorMessage === "string" &&
          (c.errorMessage as string).includes("Read-only file system")
        );
      });
      expect(found).toBe(true);
    });

    it("(sp-8) channel.exec throws during step 4 → hadError=true, function still resolves (NEVER-THROW)", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) {
          throw new Error("boom");
        }
        return null;
      });
      const throwingChannel: SshChannel = { exec };

      const result = await runBootstrapForHost(throwingChannel, HOST);

      expect(result.hostParentOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-parent-write") &&
          c.step === "host-parent-write" &&
          c.errorMessage === "boom"
        );
      });
      expect(found).toBe(true);
    });

    it("(sp-9) URL containing single-quote is shell-escaped safely with the '\\'' pattern", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://example.com/a'b";
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);
      expect(result.hostParentOk).toBe(true);

      const cmds = captureCommands(exec);
      const spCmd = cmds.find((c) => c.includes("__HOST_PARENT_OK__"));
      expect(spCmd).toBeDefined();
      if (!spCmd) return;

      // The generated assignment must escape the embedded single-quote via
      // '\'' (close-quote, escaped literal quote, reopen-quote) so the assign
      // stays within a valid single-quoted string.
      expect(spCmd).toContain(`NEW='https://example.com/a'\\''b'`);
    });

    it("(sp-10) logBootstrapResult payload includes hostParentOk field", async () => {
      process.env.SKYNET_PUBLIC_URL = "https://term.example.com";
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      await runBootstrapForHost(channel, HOST);

      const infoCalls = vi.mocked(systemLogger.info).mock.calls;
      const summary = infoCalls.find(([_msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return c.operation === "fleet_substrate_bootstrap_result" && "hadError" in c;
      });
      expect(summary).toBeDefined();
      if (!summary) return;
      const ctx = summary[1] as Record<string, unknown>;
      expect(ctx).toHaveProperty("hostParentOk");
      expect(ctx.hostParentOk).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // Step 5: write ~/fleet/host/name
  // -------------------------------------------------------------------------

  describe("step 5: host-name write", () => {
    it("(hn-1) BootstrapResult has hostNameOk: boolean field", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result).toHaveProperty("hostNameOk");
      expect(typeof result.hostNameOk).toBe("boolean");
    });

    it("(hn-2) logBootstrapResult payload includes hostNameOk field", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      await runBootstrapForHost(channel, HOST);

      const infoCalls = vi.mocked(systemLogger.info).mock.calls;
      const summary = infoCalls.find(([_msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return c.operation === "fleet_substrate_bootstrap_result" && "hadError" in c;
      });
      expect(summary).toBeDefined();
      if (!summary) return;
      const ctx = summary[1] as Record<string, unknown>;
      expect(ctx).toHaveProperty("hostNameOk");
      expect(ctx.hostNameOk).toBe(true);
    });

    it("(hn-3) sentinel present → hostNameOk=true, hadError=false", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "some benign chatter\n__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostNameOk).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("(hn-4) channel returns null on host-name write → hadError=true, hostNameOk=false, logBootstrapFailed called with 'channel returned null'", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": null,
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostNameOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-name-write") &&
          c.step === "host-name-write" &&
          c.errorMessage === "channel returned null"
        );
      });
      expect(found).toBe(true);
    });

    it("(hn-5) missing sentinel → hadError=true, logBootstrapFailed called with trimmed output", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "mv: cannot move: Read-only file system\n",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostNameOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-name-write") &&
          c.step === "host-name-write" &&
          typeof c.errorMessage === "string" &&
          (c.errorMessage as string).includes("Read-only file system")
        );
      });
      expect(found).toBe(true);
    });

    it("(hn-6) channel.exec throws during step 5 → hadError=true, function still resolves (NEVER-THROW)", async () => {
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) {
          throw new Error("boom");
        }
        return null;
      });
      const throwingChannel: SshChannel = { exec };

      const result = await runBootstrapForHost(throwingChannel, HOST);

      expect(result.hostNameOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-name-write") &&
          c.step === "host-name-write" &&
          c.errorMessage === "boom"
        );
      });
      expect(found).toBe(true);
    });

    it("(hn-7) host.name containing a single-quote is shell-escaped safely with the '\\'' pattern", async () => {
      const HOST_SQ = { id: "h1", name: "o'brien-box" };
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST_SQ);
      expect(result.hostNameOk).toBe(true);

      const cmds = captureCommands(exec);
      const shCmd = cmds.find((c) => c.includes("__HOST_NAME_OK__"));
      expect(shCmd).toBeDefined();
      if (!shCmd) return;

      // The generated assignment must escape the embedded single-quote via
      // '\'' (close-quote, escaped literal quote, reopen-quote) so the assign
      // stays within a valid single-quoted string.
      expect(shCmd).toContain(`NEW='o'\\''brien-box'`);
    });

    it("(hn-8) content-diff no-op path — file already matches, sentinel still emitted → hostNameOk=true, hadError=false", async () => {
      // hn-8: The no-op path (file already matches on the remote) still emits
      // the sentinel because the shell's `:` branch falls through to the final
      // `echo "__HOST_NAME_OK__"`. From the test's POV (channel-mock
      // level), the happy path and the no-op path are indistinguishable — both
      // return the sentinel. This is intentional: idempotency is a property of
      // the remote shell, not of the client-side result parsing.
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostNameOk).toBe(true);
      expect(result.hadError).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // Step 5b: write ~/fleet/host/id
  //
  // Numeric Skynet DB id, written on every sweep with content-diff
  // idempotency. Same fail-soft shape as Step 5 (host-name).
  // Consumer: app-development skill's create-app.sh reads this at scaffold
  // time to burn the numeric hostId into PANE_BASE.
  //
  // The seeded default in makeChannel supplies __HOST_ID_OK__ so all
  // pre-existing tests keep passing; these tests explicitly override.
  // -------------------------------------------------------------------------

  describe("step 5c: people-file write", () => {
    const HAPPY = {
      "is-enabled": "enabled\nEXIT:0",
      "daemon-reload": "__RELOAD_OK__",
      "SETTINGS": "__SETTINGS_OK__",
      "gsd-context-monitor": "__CLEANUP_OK__",
      "host/parent": "__HOST_PARENT_OK__",
      "host/name": "__HOST_NAME_OK__",
    };
    const FILE = "People on this machine — x\n\n- amy · relay ID @amy:x\n";

    it("skips the step (file left alone) when no people bytes were resolved", async () => {
      for (const peopleFile of [undefined, null]) {
        const { channel, exec } = makeChannel(HAPPY);
        const result = await runBootstrapForHost(channel, { ...HOST, peopleFile });
        expect(captureCommands(exec).some((c) => c.includes("host/people.md"))).toBe(false);
        expect(result).not.toHaveProperty("peopleFileOk");
        expect(result.hadError).toBe(false);
      }
    });

    it("writes the bytes base64-encoded with content-diff idempotency", async () => {
      const { channel, exec } = makeChannel({ ...HAPPY, "host/people.md": "__PEOPLE_FILE_OK__" });
      const result = await runBootstrapForHost(channel, { ...HOST, peopleFile: FILE });
      const cmd = captureCommands(exec).find((c) => c.includes("host/people.md"));
      expect(cmd).toBeDefined();
      expect(cmd).toContain(Buffer.from(FILE, "utf8").toString("base64"));
      expect(cmd).toContain("cmp -s");
      expect(result.peopleFileOk).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("missing sentinel → peopleFileOk=false, hadError=true", async () => {
      const { channel } = makeChannel({ ...HAPPY, "host/people.md": "base64: invalid input" });
      const result = await runBootstrapForHost(channel, { ...HOST, peopleFile: FILE });
      expect(result.peopleFileOk).toBe(false);
      expect(result.hadError).toBe(true);
    });

    it("channel null → peopleFileOk=false, hadError=true", async () => {
      const { channel } = makeChannel({ ...HAPPY, "host/people.md": null });
      const result = await runBootstrapForHost(channel, { ...HOST, peopleFile: FILE });
      expect(result.peopleFileOk).toBe(false);
      expect(result.hadError).toBe(true);
    });

    it("the admin marker is written, removed or left alone with the people file", async () => {
      for (const [adminAccess, expected] of [
        [true, "write"],
        [false, "remove"],
        [null, "leave"],
        [undefined, "leave"],
      ] as const) {
        const { channel, exec } = makeChannel({ ...HAPPY, "host/people.md": "__PEOPLE_FILE_OK__" });
        await runBootstrapForHost(channel, { ...HOST, peopleFile: FILE, adminAccess });
        const cmd = captureCommands(exec).find((c) => c.includes("host/people.md")) ?? "";
        expect(cmd.includes("host/admin-access")).toBe(expected !== "leave");
        expect(cmd.includes(`rm -f "$HOME/fleet/host/admin-access"`)).toBe(expected === "remove");
      }
    });

    it("writePeopleFileOverSsh's command, run in a real shell, keeps the marker in step", async () => {
      const fsp = await import("node:fs/promises");
      const nodePath = await import("node:path");
      const nodeOs = await import("node:os");
      const home = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "admin-marker-"));
      const shell: SshChannel = {
        exec: async (cmd: string) =>
          execFileSync("sh", ["-c", cmd], { env: { PATH: process.env.PATH, HOME: home }, encoding: "utf-8" }),
      } as unknown as SshChannel;
      const marker = nodePath.join(home, "fleet/host/admin-access");
      try {
        expect(await writePeopleFileOverSsh(shell, FILE, true)).toBeNull();
        expect(await fsp.readFile(marker, "utf-8")).toBe(MACHINE_ADMIN_ACCESS_CONTENT);
        const before = (await fsp.stat(marker)).mtimeMs;
        await new Promise((r) => setTimeout(r, 20));
        expect(await writePeopleFileOverSsh(shell, FILE, true)).toBeNull();
        expect((await fsp.stat(marker)).mtimeMs).toBe(before);
        expect(await writePeopleFileOverSsh(shell, FILE)).toBeNull();
        expect(await fsp.readFile(marker, "utf-8")).toBe(MACHINE_ADMIN_ACCESS_CONTENT);
        expect(await writePeopleFileOverSsh(shell, FILE, false)).toBeNull();
        await expect(fsp.access(marker)).rejects.toThrow();
        expect(await writePeopleFileOverSsh(shell, FILE, false)).toBeNull();
        expect(await fsp.readFile(nodePath.join(home, "fleet/host/people.md"), "utf-8")).toBe(FILE);
        // A marker that can't be written says so, rather than blaming the people file.
        await fsp.mkdir(marker);
        await fsp.writeFile(nodePath.join(marker, "x"), "");
        expect(await writePeopleFileOverSsh(shell, FILE, false)).toContain("admin marker write failed");
      } finally {
        await fsp.rm(home, { recursive: true, force: true });
      }
    });
  });

  describe("step 5b: host-id write", () => {
    it("writes the machine id (shared across users' rows) when present, else the row id", async () => {
      const withMachine = makeChannel({});
      await runBootstrapForHost(withMachine.channel, { ...HOST, machineId: "7" });
      const cmdA = withMachine.exec.mock.calls
        .map(([c]) => String(c))
        .find((c) => c.includes("host/id"));
      expect(cmdA).toContain("NEW='7'");

      const rowOnly = makeChannel({});
      await runBootstrapForHost(rowOnly.channel, HOST);
      const cmdB = rowOnly.exec.mock.calls
        .map(([c]) => String(c))
        .find((c) => c.includes("host/id"));
      expect(cmdB).toContain("NEW='h1'");
    });

    it("(hid-1) BootstrapResult has hostIdOk: boolean field", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
        "host/id": "__HOST_ID_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result).toHaveProperty("hostIdOk");
      expect(typeof result.hostIdOk).toBe("boolean");
    });

    it("(hid-2) logBootstrapResult payload includes hostIdOk field", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
        "host/id": "__HOST_ID_OK__",
      });

      await runBootstrapForHost(channel, HOST);

      const infoCalls = vi.mocked(systemLogger.info).mock.calls;
      const summary = infoCalls.find(([_msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return c.operation === "fleet_substrate_bootstrap_result" && "hadError" in c;
      });
      expect(summary).toBeDefined();
      if (!summary) return;
      const ctx = summary[1] as Record<string, unknown>;
      expect(ctx).toHaveProperty("hostIdOk");
      expect(ctx.hostIdOk).toBe(true);
    });

    it("(hid-3) sentinel present → hostIdOk=true, hadError=false", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
        "host/id": "some benign chatter\n__HOST_ID_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostIdOk).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("(hid-4) channel returns null on host-id write → hadError=true, hostIdOk=false, logBootstrapFailed called with 'channel returned null'", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
        "host/id": null,
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostIdOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-id-write") &&
          c.step === "host-id-write" &&
          c.errorMessage === "channel returned null"
        );
      });
      expect(found).toBe(true);
    });

    it("(hid-5) missing sentinel → hadError=true, logBootstrapFailed called with trimmed output", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
        "host/id": "mv: cannot move: Read-only file system\n",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.hostIdOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-id-write") &&
          c.step === "host-id-write" &&
          typeof c.errorMessage === "string" &&
          (c.errorMessage as string).includes("Read-only file system")
        );
      });
      expect(found).toBe(true);
    });

    it("(hid-6) channel.exec throws during step 5b → hadError=true, function still resolves (NEVER-THROW)", async () => {
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("host/id")) {
          throw new Error("boom");
        }
        return null;
      });
      const throwingChannel: SshChannel = { exec };

      const result = await runBootstrapForHost(throwingChannel, HOST);

      expect(result.hostIdOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("host-id-write") &&
          c.step === "host-id-write" &&
          c.errorMessage === "boom"
        );
      });
      expect(found).toBe(true);
    });

    it("(hid-7) writes host.id (numeric string) as the file content", async () => {
      const HOST_NUM = { id: "42", name: "the-nasty" };
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/parent": "__HOST_PARENT_OK__",
        "host/name": "__HOST_NAME_OK__",
        "host/id": "__HOST_ID_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST_NUM);
      expect(result.hostIdOk).toBe(true);

      const cmds = captureCommands(exec);
      const shCmd = cmds.find((c) => c.includes("__HOST_ID_OK__"));
      expect(shCmd).toBeDefined();
      if (!shCmd) return;

      // host.id "42" gets shell-escaped (no-op — pure digits) into NEW='42'.
      expect(shCmd).toContain(`NEW='42'`);
      // Target path is ~/fleet/host/id.
      expect(shCmd).toContain(`SH="$HOME/fleet/host/id"`);
    });
  });

  // -------------------------------------------------------------------------
  // Step 6: usage-reporter retirement.
  //   (sl-1) BootstrapResult has usageReporterRetireOk: boolean field.
  //   (sl-2) Shell command shape — wrapper match, WRAPPED= restore or
  //          del(.statusLine), rm of retired files + ~/.claude/usage, sentinel.
  //   (sl-3) Sentinel present → usageReporterRetireOk=true, hadError=false.
  //   (sl-4) Channel returns null → hadError=true, usageReporterRetireOk=false,
  //          logBootstrapFailed(usage-reporter-retire, "channel returned null").
  //   (sl-5) Missing sentinel → hadError=true with trimmed remote output.
  //   (sl-6) Channel throws → hadError=true, function still resolves (NEVER-THROW).
  //   (sl-7) logBootstrapResult payload includes usageReporterRetireOk field.
  //
  // The seeded default in makeChannel supplies __USAGE_REPORTER_RETIRED__ so all
  // pre-existing tests keep passing; these tests explicitly override.
  // -------------------------------------------------------------------------
  describe("step 6: usage-reporter retirement", () => {
    it("(sl-1) BootstrapResult has usageReporterRetireOk: boolean field", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });
      const result = await runBootstrapForHost(channel, HOST);
      expect(typeof result.usageReporterRetireOk).toBe("boolean");
    });

    it("(sl-2) shell command shape — unwrap before removing files, sentinel", async () => {
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      await runBootstrapForHost(channel, HOST);

      const cmds = captureCommands(exec);
      const retireCmd = cmds.find((c) => c.includes("__USAGE_REPORTER_RETIRED__"));
      expect(retireCmd).toBeDefined();
      if (!retireCmd) return;

      // Read current statusLine.command; only the wrapper path is unwrapped.
      expect(retireCmd).toContain(`jq -r '.statusLine.command // ""' "$SETTINGS"`);
      expect(retireCmd).toContain(`*usage-reporter*)`);
      // Original comes from the conf's WRAPPED=, read in a subshell.
      expect(retireCmd).toContain(`CONF="$HOME/.claude/usage/usage-reporter.conf"`);
      expect(retireCmd).toContain(`. "$CONF"`);
      // A wrapper-of-the-wrapper original is treated as no original.
      expect(retireCmd).toContain(`case "$ORIG" in *usage-reporter*) ORIG="" ;; esac`);
      // Restore or drop, atomically.
      expect(retireCmd).toContain(`jq --arg cmd "$ORIG" '.statusLine.command = $cmd'`);
      expect(retireCmd).toContain(`jq 'del(.statusLine)'`);
      expect(retireCmd).toContain(`mv "$SETTINGS.new" "$SETTINGS"`);
      // Files only removed after the unwrap succeeded.
      const rmIdx = retireCmd.indexOf(`rm -f "$HOME/`);
      expect(rmIdx).toBeGreaterThan(retireCmd.indexOf(`if [ "$UNWRAP_OK" = "1" ]`));
      for (const rel of [
        ".local/bin/usage-reporter",
        ".local/bin/usage-report",
        ".local/bin/claude-usage-collector",
        ".local/bin/install-usage-reporter",
      ]) {
        expect(retireCmd).toContain(`"$HOME/${rel}"`);
      }
      expect(retireCmd).toContain(`rm -rf "$HOME/.claude/usage"`);
      expect(retireCmd).toContain(`echo "__USAGE_REPORTER_RETIRED__"`);
    });

    it("(sl-3) sentinel present → usageReporterRetireOk=true, hadError=false", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
        __USAGE_REPORTER_RETIRED__: "some benign chatter\n__USAGE_REPORTER_RETIRED__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.usageReporterRetireOk).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("(sl-4) channel returns null on usage-reporter-retire → hadError=true, usageReporterRetireOk=false, logBootstrapFailed called with 'channel returned null'", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
        __USAGE_REPORTER_RETIRED__: null,
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.usageReporterRetireOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("usage-reporter-retire") &&
          c.step === "usage-reporter-retire" &&
          c.errorMessage === "channel returned null"
        );
      });
      expect(found).toBe(true);
    });

    it("(sl-5) missing sentinel → hadError=true, logBootstrapFailed called with trimmed output", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
        __USAGE_REPORTER_RETIRED__: "jq: parse error at line 1\n",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.usageReporterRetireOk).toBe(false);
      expect(result.hadError).toBe(true);

      const warnCalls = vi.mocked(systemLogger.warn).mock.calls;
      const found = warnCalls.some(([msg, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return (
          typeof msg === "string" &&
          msg.includes("usage-reporter-retire") &&
          c.step === "usage-reporter-retire" &&
          typeof c.errorMessage === "string" &&
          (c.errorMessage as string).includes("jq: parse error")
        );
      });
      expect(found).toBe(true);
    });

    it("(sl-6) channel.exec throws during step 6 → hadError=true, function still resolves (NEVER-THROW)", async () => {
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("SETTINGS=") && !cmd.includes("__USAGE_REPORTER_RETIRED__"))
          return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("__USAGE_REPORTER_RETIRED__")) {
          throw new Error("boom");
        }
        return null;
      });
      const throwingChannel: SshChannel = { exec };

      await expect(
        runBootstrapForHost(throwingChannel, HOST),
      ).resolves.toBeDefined();

      const result = await runBootstrapForHost(throwingChannel, HOST);
      expect(result.hadError).toBe(true);
      expect(result.usageReporterRetireOk).toBe(false);
    });

    it("(sl-7) logBootstrapResult payload includes usageReporterRetireOk field", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      await runBootstrapForHost(channel, HOST);

      const infoCalls = vi.mocked(systemLogger.info).mock.calls;
      const summary = infoCalls.find(([, ctx]) => {
        const c = (ctx ?? {}) as Record<string, unknown>;
        return c.operation === "fleet_substrate_bootstrap_result" && "usageReporterRetireOk" in c;
      });
      expect(summary).toBeDefined();
      if (!summary) return;
      const ctx = summary[1] as Record<string, unknown>;
      expect(ctx.usageReporterRetireOk).toBe(true);
    });

    it("(sl-8) retire script, executed under a real POSIX shell against a temp $HOME", async () => {
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        SETTINGS: "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });
      await runBootstrapForHost(channel, HOST);
      const retireCmd = captureCommands(exec).find((c) =>
        c.includes("__USAGE_REPORTER_RETIRED__"),
      );
      expect(retireCmd).toBeDefined();
      if (!retireCmd) return;

      const fsp = await import("node:fs/promises");
      const nodePath = await import("node:path");
      const nodeOs = await import("node:os");
      const { execFileSync } = await import("node:child_process");

      const spicy = `my-status --arg "hi $USER's world" -x`;
      const cases: Array<{
        name: string;
        cmd: string;
        conf: string | null;
        expectCmd: string | undefined;
      }> = [
        { name: "restore", cmd: "WRAP", conf: `WRAPPED='my-status --x'\n`, expectCmd: "my-status --x" },
        {
          name: "spicy",
          cmd: "WRAP",
          conf: `WRAPPED='${spicy.replace(/'/g, "'\\''")}'\n`,
          expectCmd: spicy,
        },
        { name: "empty", cmd: "WRAP", conf: `WRAPPED=''\n`, expectCmd: undefined },
        { name: "no-conf", cmd: "WRAP", conf: null, expectCmd: undefined },
        {
          name: "self-wrap",
          cmd: "/host-home/.local/bin/usage-reporter",
          conf: `WRAPPED='/host-home/.local/bin/usage-reporter'\n`,
          expectCmd: undefined,
        },
        { name: "not-wrapped", cmd: "my-own-status", conf: `WRAPPED='x'\n`, expectCmd: "my-own-status" },
        {
          name: "legacy-sh",
          cmd: "LEGACY",
          conf: `WRAPPED='old-status'\n`,
          expectCmd: "old-status",
        },
      ];

      // Unreadable settings.json → no sentinel, wrapper + conf left in place.
      {
        const home = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "retire-malformed-"));
        try {
          await fsp.mkdir(nodePath.join(home, ".local/bin"), { recursive: true });
          await fsp.mkdir(nodePath.join(home, ".claude/usage"), { recursive: true });
          const wrapperPath = nodePath.join(home, ".local/bin/usage-reporter");
          await fsp.writeFile(wrapperPath, "#!/bin/sh\n");
          await fsp.writeFile(nodePath.join(home, ".claude/settings.json"), "{ not json");
          const out = execFileSync("sh", ["-c", retireCmd], {
            env: { PATH: process.env.PATH, HOME: home },
            encoding: "utf-8",
          });
          expect(out.includes("__USAGE_REPORTER_RETIRED__")).toBe(false);
          await expect(fsp.access(wrapperPath)).resolves.toBeUndefined();
          await expect(fsp.access(nodePath.join(home, ".claude/usage"))).resolves.toBeUndefined();
        } finally {
          await fsp.rm(home, { recursive: true, force: true });
        }
      }

      for (const c of cases) {
        const home = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), `retire-${c.name}-`));
        try {
          const bin = nodePath.join(home, ".local/bin");
          const usage = nodePath.join(home, ".claude/usage");
          await fsp.mkdir(bin, { recursive: true });
          await fsp.mkdir(usage, { recursive: true });
          for (const f of ["usage-reporter", "usage-report", "claude-usage-collector", "install-usage-reporter"]) {
            await fsp.writeFile(nodePath.join(bin, f), "#!/bin/sh\n");
          }
          if (c.conf !== null) {
            await fsp.writeFile(nodePath.join(usage, "usage-reporter.conf"), c.conf);
          }
          const wrapper =
            c.cmd === "WRAP"
              ? nodePath.join(home, ".local/bin/usage-reporter")
              : c.cmd === "LEGACY"
                ? nodePath.join(home, ".claude/usage/usage-reporter.sh")
                : c.cmd;
          const settingsPath = nodePath.join(home, ".claude/settings.json");
          await fsp.writeFile(
            settingsPath,
            JSON.stringify({ theme: "dark", statusLine: { type: "command", command: wrapper, padding: 0 } }),
          );

          const out = execFileSync("sh", ["-c", retireCmd], {
            env: { PATH: process.env.PATH, HOME: home, USER: "u" },
            encoding: "utf-8",
          });
          expect(out.trimEnd().endsWith("__USAGE_REPORTER_RETIRED__"), c.name).toBe(true);

          const parsed = JSON.parse(await fsp.readFile(settingsPath, "utf-8"));
          expect(parsed.theme, c.name).toBe("dark");
          expect(parsed.statusLine?.command, c.name).toBe(c.expectCmd);
          if (c.expectCmd !== undefined) expect(parsed.statusLine.padding, c.name).toBe(0);
          expect((await fsp.readdir(bin)).length, c.name).toBe(0);
          await expect(fsp.access(usage), c.name).rejects.toThrow();
        } finally {
          await fsp.rm(home, { recursive: true, force: true });
        }
      }
    });
  });

  describe("step 1d: sensor-runner.service enable", () => {
    function sensorExec(isEnabled: string | null, enableNow: string | null) {
      return vi.fn(async (cmd: string) => {
        if (cmd.includes("enable --now sensor-runner.service")) return enableNow;
        if (cmd.includes("is-enabled sensor-runner.service")) return isEnabled;
        if (cmd.includes("is-enabled")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("__USAGE_REPORTER_RETIRED__")) return "__USAGE_REPORTER_RETIRED__";
        if (cmd.includes(ROLES_KEY_MIGRATION_SENTINEL)) return ROLES_NOOP_OUTPUT;
        if (cmd.includes(ROLE_SKILLS_MIGRATION_SENTINEL)) return ROLE_SKILLS_NOOP_OUTPUT;
        if (cmd.includes(DESKTOP_DEPS_SENTINEL)) return `${DESKTOP_DEPS_SENTINEL} present`;
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("host/id")) return "__HOST_ID_OK__";
        return null;
      });
    }

    it("(sensor-1) already enabled → cheap probe only", async () => {
      const exec = sensorExec("enabled\nEXIT:0", "__SENSOR_OK__");
      const result = await runBootstrapForHost({ exec }, HOST);
      expect(result.sensorRunnerAlreadyEnabled).toBe(true);
      expect(result.sensorRunnerBootstrapped).toBe(false);
      expect(result.hadError).toBe(false);
      expect(captureCommands(exec).some((c) => c.includes("enable --now sensor-runner.service"))).toBe(false);
    });

    it("(sensor-2) not enabled → enable --now sensor-runner.service fired", async () => {
      const exec = sensorExec("disabled\nEXIT:1", "__SENSOR_OK__");
      const result = await runBootstrapForHost({ exec }, HOST);
      expect(result.sensorRunnerAlreadyEnabled).toBe(false);
      expect(result.sensorRunnerBootstrapped).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("(sensor-3) enable fails → hadError, not bootstrapped", async () => {
      const exec = sensorExec("disabled\nEXIT:1", "Failed to enable unit");
      const result = await runBootstrapForHost({ exec }, HOST);
      expect(result.sensorRunnerBootstrapped).toBe(false);
      expect(result.hadError).toBe(true);
    });
  });

  describe("step 1e: relay-mcp.service enable", () => {
    function relayExec(isEnabled: string | null, enableNow: string | null) {
      return vi.fn(async (cmd: string) => {
        if (cmd.includes("enable --now relay-mcp.service")) return enableNow;
        if (cmd.includes("is-enabled relay-mcp.service")) return isEnabled;
        if (cmd.includes("is-enabled")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("__USAGE_REPORTER_RETIRED__")) return "__USAGE_REPORTER_RETIRED__";
        if (cmd.includes(ROLES_KEY_MIGRATION_SENTINEL)) return ROLES_NOOP_OUTPUT;
        if (cmd.includes(ROLE_SKILLS_MIGRATION_SENTINEL)) return ROLE_SKILLS_NOOP_OUTPUT;
        if (cmd.includes(DESKTOP_DEPS_SENTINEL)) return `${DESKTOP_DEPS_SENTINEL} present`;
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("host/id")) return "__HOST_ID_OK__";
        return null;
      });
    }

    it("(relay-1) already enabled → cheap probe only", async () => {
      const exec = relayExec("enabled\nEXIT:0", "__RELAY_MCP_OK__");
      const result = await runBootstrapForHost({ exec }, HOST);
      expect(result.relayMcpAlreadyEnabled).toBe(true);
      expect(result.relayMcpBootstrapped).toBe(false);
      expect(result.hadError).toBe(false);
      expect(captureCommands(exec).some((c) => c.includes("enable --now relay-mcp.service"))).toBe(false);
    });

    it("(relay-2) not enabled → enable --now relay-mcp.service fired", async () => {
      const exec = relayExec("disabled\nEXIT:1", "__RELAY_MCP_OK__");
      const result = await runBootstrapForHost({ exec }, HOST);
      expect(result.relayMcpAlreadyEnabled).toBe(false);
      expect(result.relayMcpBootstrapped).toBe(true);
      expect(result.hadError).toBe(false);
    });

    it("(relay-3) enable fails → hadError, not bootstrapped", async () => {
      const exec = relayExec("disabled\nEXIT:1", "Failed to enable unit");
      const result = await runBootstrapForHost({ exec }, HOST);
      expect(result.relayMcpBootstrapped).toBe(false);
      expect(result.hadError).toBe(true);
    });
  });

  describe("step 1c: scheduled-agents-scheduler.service enable", () => {
    it("(sched-1) BootstrapResult has scheduledAgentsSchedulerAlreadyEnabled and scheduledAgentsSchedulerBootstrapped fields", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result).toHaveProperty("scheduledAgentsSchedulerAlreadyEnabled");
      expect(result).toHaveProperty("scheduledAgentsSchedulerBootstrapped");
      expect(typeof result.scheduledAgentsSchedulerAlreadyEnabled).toBe(
        "boolean",
      );
      expect(typeof result.scheduledAgentsSchedulerBootstrapped).toBe("boolean");
    });

    it("(sched-2) scheduler already enabled → alreadyEnabled=true, bootstrapped=false, no enable --now fired", async () => {
      const { channel, exec } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "host/name": "__HOST_NAME_OK__",
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.scheduledAgentsSchedulerAlreadyEnabled).toBe(true);
      expect(result.scheduledAgentsSchedulerBootstrapped).toBe(false);
      expect(result.hadError).toBe(false);

      const cmds = captureCommands(exec);
      expect(
        cmds.some((c) =>
          c.includes("is-enabled scheduled-agents-scheduler.service"),
        ),
      ).toBe(true);
      expect(
        cmds.some((c) =>
          c.includes("enable --now scheduled-agents-scheduler.service"),
        ),
      ).toBe(false);
    });

    it("(sched-3) scheduler not enabled → bootstrapped=true, enable --now scheduled-agents-scheduler.service fired", async () => {
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled agent-supervisor")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        // Step 1c: enable-now BEFORE is-enabled so the --now variant matches first.
        if (cmd.includes("enable --now scheduled-agents-scheduler.service"))
          return "__SCHED_OK__";
        if (cmd.includes("is-enabled scheduled-agents-scheduler.service"))
          return "disabled\nEXIT:1";
        if (cmd.includes("__USAGE_REPORTER_RETIRED__")) return "__USAGE_REPORTER_RETIRED__";
        if (cmd.includes(ROLES_KEY_MIGRATION_SENTINEL)) return ROLES_NOOP_OUTPUT;
        if (cmd.includes(ROLE_SKILLS_MIGRATION_SENTINEL)) return ROLE_SKILLS_NOOP_OUTPUT;
        if (cmd.includes(DESKTOP_DEPS_SENTINEL)) return `${DESKTOP_DEPS_SENTINEL} present`;
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("host/id")) return "__HOST_ID_OK__";
        if (cmd.includes("is-enabled sensor-runner.service")) return "enabled\nEXIT:0";
        if (cmd.includes("is-enabled relay-mcp.service")) return "enabled\nEXIT:0";
        return null;
      });
      const ch: SshChannel = { exec };

      const result = await runBootstrapForHost(ch, HOST);

      expect(result.scheduledAgentsSchedulerAlreadyEnabled).toBe(false);
      expect(result.scheduledAgentsSchedulerBootstrapped).toBe(true);
      expect(result.hadError).toBe(false);

      const cmds = captureCommands(exec);
      expect(
        cmds.some((c) =>
          c.includes("enable --now scheduled-agents-scheduler.service"),
        ),
      ).toBe(true);
    });

    it("(sched-4) channel returns null on scheduler is-enabled check → hadError=true, both fields false", async () => {
      const { channel } = makeChannel({
        "is-enabled": "enabled\nEXIT:0",
        "daemon-reload": "__RELOAD_OK__",
        "SETTINGS": "__SETTINGS_OK__",
        "gsd-context-monitor": "__CLEANUP_OK__",
        "scheduled-agents-scheduler.service": null,
      });

      const result = await runBootstrapForHost(channel, HOST);

      expect(result.scheduledAgentsSchedulerAlreadyEnabled).toBe(false);
      expect(result.scheduledAgentsSchedulerBootstrapped).toBe(false);
      expect(result.hadError).toBe(true);
    });

    it("(sched-5) channel returns null on scheduler enable-now → hadError=true, bootstrapped=false", async () => {
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled agent-supervisor")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("enable --now scheduled-agents-scheduler.service"))
          return null;
        if (cmd.includes("is-enabled scheduled-agents-scheduler.service"))
          return "disabled\nEXIT:1";
        if (cmd.includes("__USAGE_REPORTER_RETIRED__")) return "__USAGE_REPORTER_RETIRED__";
        if (cmd.includes(ROLES_KEY_MIGRATION_SENTINEL)) return ROLES_NOOP_OUTPUT;
        if (cmd.includes(ROLE_SKILLS_MIGRATION_SENTINEL)) return ROLE_SKILLS_NOOP_OUTPUT;
        if (cmd.includes(DESKTOP_DEPS_SENTINEL)) return `${DESKTOP_DEPS_SENTINEL} present`;
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("host/id")) return "__HOST_ID_OK__";
        return null;
      });
      const ch: SshChannel = { exec };

      const result = await runBootstrapForHost(ch, HOST);

      expect(result.scheduledAgentsSchedulerBootstrapped).toBe(false);
      expect(result.hadError).toBe(true);
    });

    it("(sched-6) enable-now returns without sentinel → hadError=true, bootstrapped=false", async () => {
      const exec = vi.fn(async (cmd: string) => {
        if (cmd.includes("is-enabled agent-supervisor")) return "enabled\nEXIT:0";
        if (cmd.includes("daemon-reload")) return "__RELOAD_OK__";
        if (cmd.includes("enable --now scheduled-agents-scheduler.service"))
          return "Failed to start scheduled-agents-scheduler.service\n";
        if (cmd.includes("is-enabled scheduled-agents-scheduler.service"))
          return "disabled\nEXIT:1";
        if (cmd.includes("__USAGE_REPORTER_RETIRED__")) return "__USAGE_REPORTER_RETIRED__";
        if (cmd.includes(ROLES_KEY_MIGRATION_SENTINEL)) return ROLES_NOOP_OUTPUT;
        if (cmd.includes(ROLE_SKILLS_MIGRATION_SENTINEL)) return ROLE_SKILLS_NOOP_OUTPUT;
        if (cmd.includes(DESKTOP_DEPS_SENTINEL)) return `${DESKTOP_DEPS_SENTINEL} present`;
        if (cmd.includes("SETTINGS=")) return "__SETTINGS_OK__";
        if (cmd.includes("gsd-context-monitor")) return "__CLEANUP_OK__";
        if (cmd.includes("host/parent")) return "__HOST_PARENT_OK__";
        if (cmd.includes("host/name")) return "__HOST_NAME_OK__";
        if (cmd.includes("host/id")) return "__HOST_ID_OK__";
        return null;
      });
      const ch: SshChannel = { exec };

      const result = await runBootstrapForHost(ch, HOST);

      expect(result.scheduledAgentsSchedulerBootstrapped).toBe(false);
      expect(result.hadError).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Step 7: identity roles-key migration (`role:` → `roles:`).
//   (rk-1) Happy path: one python3 exec, rolesKeyMigrationOk=true, no
//          activity log when nothing changed; result log carries the field.
//   (rk-2) Counts > 0 → fleet_substrate_roles_key_migration info log.
//   (rk-3) Conflicts → warn log with conflictPaths, NOT hadError.
//   (rk-4) Per-file errors reported by the script → hadError, Ok=false.
//   (rk-5) Channel null / missing sentinel / throw → hadError, never rejects.
//   (rk-6) The exact command runBootstrapForHost sends, executed under a real
//          `sh` against a temp $HOME (the full case table lives in
//          roles-key-migration.test.ts, against both implementations).
// ---------------------------------------------------------------------------
describe("step 7: identity roles-key migration", () => {
  const out = (counts: Record<string, unknown>) =>
    `ROLES_KEY_MIGRATION_RESULT ${JSON.stringify({
      filesMigrated: 0,
      baselinesMigrated: 0,
      conflicts: 0,
      conflictPaths: [],
      errorCount: 0,
      errors: [],
      ...counts,
    })}\n${ROLES_KEY_MIGRATION_SENTINEL}`;

  const baseHandlers = {
    "is-enabled": "enabled\nEXIT:0",
    "daemon-reload": "__RELOAD_OK__",
    SETTINGS: "__SETTINGS_OK__",
    "gsd-context-monitor": "__CLEANUP_OK__",
    "host/name": "__HOST_NAME_OK__",
  };

  const migrationLogs = (level: "info" | "warn") =>
    vi
      .mocked(systemLogger[level])
      .mock.calls.filter(
        ([, ctx]) =>
          (ctx as Record<string, unknown> | undefined)?.operation ===
          "fleet_substrate_roles_key_migration",
      );

  it("(rk-1) nothing to do → one python3 exec, Ok=true, no activity log, result log has field", async () => {
    const { channel, exec } = makeChannel(baseHandlers);
    const result = await runBootstrapForHost(channel, HOST);

    expect(result.rolesKeyMigrationOk).toBe(true);
    expect(result.hadError).toBe(false);
    const cmds = captureCommands(exec).filter((c) => c.includes(ROLES_KEY_MIGRATION_SENTINEL));
    expect(cmds).toHaveLength(1);
    expect(cmds[0].startsWith("python3 - <<'")).toBe(true);
    expect(migrationLogs("info")).toHaveLength(0);
    expect(migrationLogs("warn")).toHaveLength(0);

    const resultLog = vi
      .mocked(systemLogger.info)
      .mock.calls.find(
        ([msg, ctx]) =>
          typeof msg === "string" &&
          msg.startsWith("Fleet-substrate bootstrap completed") &&
          (ctx as Record<string, unknown>).operation === "fleet_substrate_bootstrap_result",
      );
    expect((resultLog?.[1] as Record<string, unknown>).rolesKeyMigrationOk).toBe(true);
  });

  it("(rk-2) migrated files → info log with counts", async () => {
    const { channel } = makeChannel({
      ...baseHandlers,
      [ROLES_KEY_MIGRATION_SENTINEL]: out({ filesMigrated: 3, baselinesMigrated: 2 }),
    });
    const result = await runBootstrapForHost(channel, HOST);

    expect(result.rolesKeyMigrationOk).toBe(true);
    expect(result.hadError).toBe(false);
    const logs = migrationLogs("info");
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toMatchObject({
      fleetHostId: HOST.id,
      hostName: HOST.name,
      filesMigrated: 3,
      baselinesMigrated: 2,
      conflicts: 0,
    });
    expect(logs[0][1]).not.toHaveProperty("conflictPaths");
  });

  it("(rk-3) conflicts → warn log with paths, not an error", async () => {
    const { channel } = makeChannel({
      ...baseHandlers,
      [ROLES_KEY_MIGRATION_SENTINEL]: out({ conflicts: 1, conflictPaths: ["/h/x/x.md"] }),
    });
    const result = await runBootstrapForHost(channel, HOST);

    expect(result.rolesKeyMigrationOk).toBe(true);
    expect(result.hadError).toBe(false);
    const logs = migrationLogs("warn");
    expect(logs).toHaveLength(1);
    expect(logs[0][1]).toMatchObject({ conflicts: 1, conflictPaths: ["/h/x/x.md"] });
  });

  it("(rk-4) per-file errors → hadError, Ok=false, step failure logged", async () => {
    const { channel } = makeChannel({
      ...baseHandlers,
      [ROLES_KEY_MIGRATION_SENTINEL]: out({
        filesMigrated: 1,
        errorCount: 1,
        errors: [{ path: "/h/y/y.md", error: "Permission denied" }],
      }),
    });
    const result = await runBootstrapForHost(channel, HOST);

    expect(result.rolesKeyMigrationOk).toBe(false);
    expect(result.hadError).toBe(true);
    expect(migrationLogs("info")).toHaveLength(1); // the 1 success is still reported
    const failed = vi
      .mocked(systemLogger.warn)
      .mock.calls.find(
        ([, ctx]) =>
          (ctx as Record<string, unknown>).operation === "fleet_substrate_bootstrap_failed" &&
          (ctx as Record<string, unknown>).step === "roles-key-migration",
      );
    expect(String((failed?.[1] as Record<string, unknown>).errorMessage)).toContain(
      "/h/y/y.md: Permission denied",
    );
  });

  it("(rk-5) channel null / missing sentinel / throw → hadError, still resolves", async () => {
    for (const response of [null, "bash: python3: command not found"]) {
      vi.clearAllMocks();
      const { channel } = makeChannel({
        ...baseHandlers,
        [ROLES_KEY_MIGRATION_SENTINEL]: response,
      });
      const result = await runBootstrapForHost(channel, HOST);
      expect(result.rolesKeyMigrationOk).toBe(false);
      expect(result.hadError).toBe(true);
      expect(result.settingsPatchOk).toBe(true); // other steps unaffected
    }

    const { channel: base } = makeChannel(baseHandlers);
    const throwing: SshChannel = {
      exec: vi.fn(async (cmd: string) => {
        if (cmd.includes(ROLES_KEY_MIGRATION_SENTINEL)) throw new Error("boom");
        return base.exec(cmd);
      }),
    };
    const result = await runBootstrapForHost(throwing, HOST);
    expect(result.rolesKeyMigrationOk).toBe(false);
    expect(result.hadError).toBe(true);
  });

  it("(rk-6) the sent command, executed under a real sh against a temp $HOME", async () => {
    const { channel, exec } = makeChannel(baseHandlers);
    await runBootstrapForHost(channel, HOST);
    const cmd = captureCommands(exec).find((c) => c.includes(ROLES_KEY_MIGRATION_SENTINEL));
    expect(cmd).toBeDefined();
    if (!cmd) return;

    const fsp = await import("node:fs/promises");
    const nodePath = await import("node:path");
    const nodeOs = await import("node:os");
    const { execFileSync } = await import("node:child_process");

    const home = await fsp.mkdtemp(nodePath.join(nodeOs.tmpdir(), "roles-key-bootstrap-"));
    try {
      const dir = nodePath.join(home, "fleet", "identities", "ada");
      await fsp.mkdir(nodePath.join(dir, "role-file-watch"), { recursive: true });
      const original = "---\r\nname: ada\r\nrole:\r\n  - a\r\n---\r\nrole: body\r\n";
      await fsp.writeFile(nodePath.join(dir, "ada.md"), original);
      await fsp.writeFile(nodePath.join(dir, "role-file-watch", "last-snapshot.identity"), original);

      const run = () =>
        execFileSync("sh", ["-c", cmd], {
          env: { PATH: process.env.PATH, HOME: home },
          encoding: "utf-8",
        });

      // Feed the real output back through the step's parser path.
      const first = run();
      const ch1: SshChannel = {
        exec: vi.fn(async (c: string) =>
          c.includes(ROLES_KEY_MIGRATION_SENTINEL) ? first : channel.exec(c),
        ),
      };
      vi.clearAllMocks();
      const r1 = await runBootstrapForHost(ch1, HOST);
      expect(r1.rolesKeyMigrationOk).toBe(true);
      expect(migrationLogs("info")[0]?.[1]).toMatchObject({
        filesMigrated: 1,
        baselinesMigrated: 1,
        conflicts: 0,
      });

      const want = "---\r\nname: ada\r\nroles:\r\n  - a\r\n---\r\nrole: body\r\n";
      expect(await fsp.readFile(nodePath.join(dir, "ada.md"), "utf-8")).toBe(want);
      expect(
        await fsp.readFile(nodePath.join(dir, "role-file-watch", "last-snapshot.identity"), "utf-8"),
      ).toBe(want);

      // Idempotent second run.
      expect(run()).toContain('"filesMigrated": 0, "baselinesMigrated": 0');
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });
});

describe("step 8: agent-desktop packages", () => {
  const depsFailures = () =>
    vi
      .mocked(systemLogger.warn)
      .mock.calls.filter((c) => (c[1] as { step?: string })?.step === "desktop-deps");

  it("(dd-1) already present: desktopDeps=present, no hadError, nothing logged", async () => {
    const { channel } = makeChannel({}, "");
    const r = await runBootstrapForHost(channel, HOST);
    expect(r.desktopDeps).toBe("present");
    expect(depsFailures()).toHaveLength(0);
    expect(
      vi.mocked(systemLogger.info).mock.calls.some(
        (c) => (c[1] as { operation?: string })?.operation === "fleet_substrate_desktop_deps",
      ),
    ).toBe(false);
  });

  it("(dd-2) started / installed: info log with status and missing commands, no hadError", async () => {
    for (const [line, status, missing] of [
      [`${DESKTOP_DEPS_SENTINEL} started Xvnc vncpasswd openbox`, "started", ["Xvnc", "vncpasswd", "openbox"]],
      [`${DESKTOP_DEPS_SENTINEL} installed`, "installed", []],
    ] as const) {
      vi.clearAllMocks();
      const { channel } = makeChannel({ [DESKTOP_DEPS_SENTINEL]: line }, "");
      const r = await runBootstrapForHost(channel, HOST);
      expect(r.desktopDeps).toBe(status);
      expect(depsFailures()).toHaveLength(0);
      const log = vi
        .mocked(systemLogger.info)
        .mock.calls.find(
          (c) => (c[1] as { operation?: string })?.operation === "fleet_substrate_desktop_deps",
        );
      expect(log?.[1]).toMatchObject({ status, missing });
    }
  });

  it("(dd-3) no-root, and a retry after a failed attempt, set hadError with an actionable message", async () => {
    for (const [line, want] of [
      [`${DESKTOP_DEPS_SENTINEL} no-root Xvnc`, "no passwordless sudo"],
      [`E: Unable to locate package\n${DESKTOP_DEPS_SENTINEL} started openbox`, "Unable to locate package"],
    ] as const) {
      vi.clearAllMocks();
      const { channel } = makeChannel({ [DESKTOP_DEPS_SENTINEL]: line }, "");
      const r = await runBootstrapForHost(channel, HOST);
      expect(r.hadError).toBe(true);
      expect(depsFailures()[0]?.[1]).toMatchObject({ errorMessage: expect.stringContaining(want) });
    }
  });

  it("(dd-4) channel null / no result line: hadError, desktopDeps=null, still resolves", async () => {
    for (const resp of [null, "sh: 1: syntax error"]) {
      vi.clearAllMocks();
      const { channel } = makeChannel({ [DESKTOP_DEPS_SENTINEL]: resp }, "");
      const r = await runBootstrapForHost(channel, HOST);
      expect(r.desktopDeps).toBeNull();
      expect(r.hadError).toBe(true);
      expect(depsFailures()).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------
// Step 7b: runbooks → role skills. Full behavior lives in
// role-skills-migration.test.ts (both implementations); here only the step's
// wiring: ok flag, activity log, failure handling.
// ---------------------------------------------------------------------------
describe("step 7b: runbooks → role skills", () => {
  const out = (counts: Record<string, unknown>) =>
    `ROLE_SKILLS_MIGRATION_RESULT ${JSON.stringify({
      converted: 0,
      skillsDirsCreated: 0,
      baselinesUpdated: 0,
      specsRepointed: 0,
      conflicts: 0,
      conflictPaths: [],
      errorCount: 0,
      errors: [],
      deferred: 0,
      ...counts,
    })}\n${ROLE_SKILLS_MIGRATION_SENTINEL}`;

  const baseHandlers = {
    "is-enabled": "enabled\nEXIT:0",
    "daemon-reload": "__RELOAD_OK__",
    SETTINGS: "__SETTINGS_OK__",
    "gsd-context-monitor": "__CLEANUP_OK__",
    "host/name": "__HOST_NAME_OK__",
  };

  const logs = (level: "info" | "warn") =>
    vi
      .mocked(systemLogger[level])
      .mock.calls.filter(
        ([, ctx]) =>
          (ctx as Record<string, unknown> | undefined)?.operation ===
          "fleet_substrate_role_skills_migration",
      );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("(rs-1) nothing to do → ok, one exec, no activity log", async () => {
    const { channel, exec } = makeChannel(baseHandlers);
    const result = await runBootstrapForHost(channel, HOST);
    expect(result.roleSkillsMigrationOk).toBe(true);
    expect(result.hadError).toBe(false);
    expect(captureCommands(exec).filter((c) => c.includes(ROLE_SKILLS_MIGRATION_SENTINEL))).toHaveLength(1);
    expect(logs("info")).toHaveLength(0);
    expect(logs("warn")).toHaveLength(0);
  });

  it("(rs-2) conversions → info log with counts", async () => {
    const { channel } = makeChannel({
      ...baseHandlers,
      [ROLE_SKILLS_MIGRATION_SENTINEL]: out({ converted: 3, skillsDirsCreated: 2, specsRepointed: 1 }),
    });
    const result = await runBootstrapForHost(channel, HOST);
    expect(result.roleSkillsMigrationOk).toBe(true);
    expect(logs("info")[0]?.[1]).toMatchObject({ converted: 3, skillsDirsCreated: 2, specsRepointed: 1 });
  });

  it("(rs-3) conflicts → warn, still ok", async () => {
    const { channel } = makeChannel({
      ...baseHandlers,
      [ROLE_SKILLS_MIGRATION_SENTINEL]: out({ conflicts: 1, conflictPaths: ["/h/fleet/roles/r/skills/x"] }),
    });
    const result = await runBootstrapForHost(channel, HOST);
    expect(result.roleSkillsMigrationOk).toBe(true);
    expect(result.hadError).toBe(false);
    expect(logs("warn")[0]?.[1]).toMatchObject({ conflictPaths: ["/h/fleet/roles/r/skills/x"] });
  });

  it("(rs-4) errors → hadError, not ok; deferred → not ok", async () => {
    const { channel } = makeChannel({
      ...baseHandlers,
      [ROLE_SKILLS_MIGRATION_SENTINEL]: out({ errorCount: 1, errors: [{ path: "/p", error: "EACCES" }] }),
    });
    const r1 = await runBootstrapForHost(channel, HOST);
    expect(r1.roleSkillsMigrationOk).toBe(false);
    expect(r1.hadError).toBe(true);
    const { channel: ch2 } = makeChannel({
      ...baseHandlers,
      [ROLE_SKILLS_MIGRATION_SENTINEL]: out({ deferred: 1 }),
    });
    const r2 = await runBootstrapForHost(ch2, HOST);
    expect(r2.roleSkillsMigrationOk).toBe(false);
  });

  it("(rs-5) channel null / missing sentinel → hadError, never rejects", async () => {
    for (const response of [null, "Traceback: boom"]) {
      const { channel } = makeChannel({ ...baseHandlers, [ROLE_SKILLS_MIGRATION_SENTINEL]: response });
      const result = await runBootstrapForHost(channel, HOST);
      expect(result.roleSkillsMigrationOk).toBe(false);
      expect(result.hadError).toBe(true);
    }
  });
});
