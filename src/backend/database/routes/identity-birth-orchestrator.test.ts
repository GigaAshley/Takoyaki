/**
 * identity-birth-orchestrator tests — post-2026-09-24 mint-first atomic-birth
 * reshape. The pre-reshape tests exercised a fragmented Step 1 (SSH role +
 * avatar + collision probes) + Step 2 (SSH mkdir + writeMarkdownFileAtomic
 * + writeAvatarSiblingFile) + Step 6/7/8 (Matrix mint + relay.json build +
 * SFTP write + chmod) sequence. That flow is retired: MXID derivation
 * moved to Step 1 (no SSH), Step 2 is a wire-compat placeholder, Steps 6/7
 * remain Skynet-local, and Step 8 executes ONE atomic peer-commit bash
 * script in a single SSH exec. Rollback is via a new matrixDeactivateUser
 * BirthDep.
 *
 * Coverage in this file:
 *   - Nelly-verbatim exported constants (unchanged)
 *   - Mint-first ordering (matrixCreateOrUpdateUser called before any SSH
 *     exec; SSH connect only fires at Step 8)
 *   - Peer-commit script contract (role, identityFolderName, base64 blobs
 *     for identity file body + relay.json body, "birth_committed" sentinel)
 *   - Rollback fires on Step 8 failure (matrixDeactivateUser called with
 *     the derived MXID); rollback does NOT fire on Step 8 success
 *   - Rollback semantics for Step 6/Step 7 failures (mint failure = no
 *     rollback needed; login-as-user failure DOES roll back since mint
 *     succeeded)
 *   - Wire-compat: emits step 1/2/6/7/8 events in order for wire-compat
 *     with the frontend BirthProgress checklist
 *   - Wait-for-supervisor unchanged (poll cadence, timeout, client abort)
 *   - Local branch (isLocalHostId=true) — peer script runs via execLocal
 *   - Custom opts.path pre-created after commit (best-effort)
 */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";
import type {
  BirthEvent,
  BirthOptions,
  BirthDeps,
} from "./identity-birth-orchestrator.js";

// ---------------------------------------------------------------------------
// Mock external modules BEFORE importing the module under test
// ---------------------------------------------------------------------------

vi.mock("../../ssh/ssh-one-shot.js", () => ({
  connectOneShot: vi.fn(),
}));

vi.mock("../../ssh/tmux-helper.js", () => ({
  execCommand: vi.fn(),
}));

vi.mock("../../claude-session/identity-artifact-reader.js", () => ({
  stringifyColorHueForYaml: (obj: Record<string, unknown>) =>
    typeof obj.colorHue === "number"
      ? { ...obj, colorHue: String(obj.colorHue) }
      : obj,
  isLocalHostId: vi.fn(),
  getLocalIdentitiesRoot: vi.fn().mockReturnValue("/tmp/test-fleet/identities"),
  getLocalRolesRoot: vi.fn().mockReturnValue("/tmp/test-fleet/roles"),
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
  MIME_TO_AVATAR_EXT: {
    "image/webp": "webp",
    "image/png": "png",
    "image/jpeg": "jpg",
  },
  AVATAR_EXT_VALUES: ["webp", "png", "jpg"] as const,
  IDMEDIT_MAX_AVATAR_BYTES: 5_000_000,
  getLocalProjectsRoot: vi.fn().mockReturnValue("/tmp/test-fleet/projects"),
  execWithTimeout: vi.fn(),
  readIdentityFile: vi.fn(),
  writeIdentityFile: vi.fn(),
}));
vi.mock("../../fleet-change/front-door.js", () => ({ submitFrontDoor: vi.fn() }));
// Relay isolation records live in the DB; births here only need them to succeed.
vi.mock("../../relay-isolation/index.js", () => ({
  recordAgentCreatedFor: vi.fn(async () => undefined),
  recordedMachineOf: vi.fn(async () => null),
  machineIdForHostRow: vi.fn(async () => "1"),
}));

vi.mock("node:child_process", () => ({
  exec: vi.fn(),
}));

vi.mock("../../relay-sessions/registry-rooms.js", () => ({
  joinAgentToAgentsRegistry: vi
    .fn()
    .mockResolvedValue({ ok: true, roomId: "!agents-registry:example.com" }),
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  rename: vi.fn(),
  chmod: vi.fn(),
  unlink: vi.fn(),
  access: vi.fn().mockResolvedValue(undefined),
  default: {
    readFile: vi.fn(),
    writeFile: vi.fn(),
    rename: vi.fn(),
    chmod: vi.fn(),
    unlink: vi.fn(),
    access: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../../utils/logger.js", () => ({
  databaseLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  sshLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  systemLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  birthIdentity,
  SETTLE_SECONDS,
  SSH_CONNECT_TIMEOUT_MS,
  WAIT_FOR_SUPERVISOR_POLL_MS,
  WAIT_FOR_SUPERVISOR_TIMEOUT_MS,
} from "./identity-birth-orchestrator.js";

import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { execCommand } from "../../ssh/tmux-helper.js";
import { isLocalHostId } from "../../claude-session/identity-artifact-reader.js";
import { databaseLogger } from "../../utils/logger.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockConnectOneShot = connectOneShot as unknown as Mock;
const mockExecCommand = execCommand as unknown as Mock;
const mockIsLocalHostId = isLocalHostId as unknown as Mock;
const mockDatabaseLoggerWarn = databaseLogger.warn as unknown as Mock;

function collectEvents(): {
  events: BirthEvent[];
  emit: (e: BirthEvent) => void;
} {
  const events: BirthEvent[] = [];
  return { events, emit: (e) => events.push(e) };
}

function makeDeps(overrides: Partial<BirthDeps> = {}): BirthDeps {
  return {
    connectOneShot: mockConnectOneShot,
    execCommand: mockExecCommand,
    isLocalHostId: mockIsLocalHostId,
    execLocal: vi.fn().mockResolvedValue("birth_committed"),
    resolveHostById: vi.fn().mockResolvedValue({
      ip: "100.1.2.3",
      port: 22,
      sshPort: 22,
      username: "ubuntu",
      authType: "key",
      key: "fake-key",
    }),
    matrixCreateOrUpdateUser: vi.fn().mockResolvedValue({
      ok: true,
      mxid: "@testkey:example.com",
      password: "pw",
      status: 201,
    }),
    matrixLoginAsUser: vi.fn().mockResolvedValue({
      ok: true,
      accessToken: "syt_fake_access_token",
    }),
    matrixDeactivateUser: vi.fn().mockResolvedValue({ ok: true }),
    matrixHomeserver: "http://synapse.example.com:8008",
    matrixServerName: null,
    relayJsonHomeserverBase: "http://synapse.example.com:8008",
    buildRelayJsonBody: vi.fn().mockReturnValue(
      JSON.stringify({
        base: "http://synapse.example.com:8008/_matrix/client/v3",
        user_id: "@testkey:example.com",
        password: "pw",
        token: "syt_fake_access_token",
        access_token: "syt_fake_access_token",
      }),
    ),
    matrixCountUsersMatching: vi
      .fn()
      .mockResolvedValue({ ok: true, total: 0 }),
    discoverIdentitySessionFile: vi
      .fn()
      .mockResolvedValue("/mock/session.jsonl"),
    ...overrides,
  } as BirthDeps;
}

function makeOpts(overrides: Partial<BirthOptions> = {}): BirthOptions {
  return {
    userId: "user-1",
    hostId: 7,
    name: "testkey",
    title: "Test Identity",
    path: "~/",
    colorHue: 210,
    voice: "Joanna",
    role: "box-maintainer",
    ...overrides,
  } as BirthOptions;
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false });
  mockConnectOneShot.mockReset();
  mockExecCommand.mockReset();
  mockIsLocalHostId.mockReset();
  mockDatabaseLoggerWarn.mockReset();

  mockIsLocalHostId.mockReturnValue(false);
  const mockConn = { end: vi.fn() };
  mockConnectOneShot.mockResolvedValue(mockConn);
  // Default execCommand: the peer commit script returns "birth_committed" on
  // success. Individual tests override to simulate failures.
  mockExecCommand.mockResolvedValue("birth_committed");
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Exported constants (Nelly-verbatim)
// ---------------------------------------------------------------------------

describe("exported constants (Nelly-verbatim)", () => {
  it("SETTLE_SECONDS is 22", () => {
    expect(SETTLE_SECONDS).toBe(22);
  });
  it("SSH_CONNECT_TIMEOUT_MS is 30000", () => {
    expect(SSH_CONNECT_TIMEOUT_MS).toBe(30000);
  });
  it("WAIT_FOR_SUPERVISOR_POLL_MS is 2000", () => {
    expect(WAIT_FOR_SUPERVISOR_POLL_MS).toBe(2000);
  });
  it("WAIT_FOR_SUPERVISOR_TIMEOUT_MS is 300000", () => {
    expect(WAIT_FOR_SUPERVISOR_TIMEOUT_MS).toBe(300000);
  });
});

// ---------------------------------------------------------------------------
// Mint-first ordering + wire-compat step events
// ---------------------------------------------------------------------------

describe("mint-first atomic-birth flow", () => {
  it("happy path emits step 1/2/6/7/8 events in order + ended:ok:true", async () => {
    const { events, emit } = collectEvents();
    const deps = makeDeps();
    const opts = makeOpts();

    const birthPromise = birthIdentity(opts, emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const stepStarts = events
      .filter((e) => e.type === "step" && e.phase === "started")
      .map((e) => (e as { n: number }).n);
    expect(stepStarts).toEqual([1, 2, 6, 7, 8]);

    const stepCompletes = events
      .filter((e) => e.type === "step" && e.phase === "completed")
      .map((e) => (e as { n: number }).n);
    expect(stepCompletes).toEqual([1, 2, 6, 7, 8]);

    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(
      expect.objectContaining({ type: "ended", ok: true }),
    );
  });

  it("made into a project: filed through the front door after the commit; a gone project says why", async () => {
    const { events, emit } = collectEvents();
    const fileIntoProject = vi.fn(async (_c: unknown, _name: string, _project: string) => 'the project "Garden" is archived');
    const deps = makeDeps({ fileIntoProject });
    const birthPromise = birthIdentity({ ...makeOpts(), project: "garden" }, emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;
    expect(fileIntoProject).toHaveBeenCalledTimes(1);
    expect(fileIntoProject.mock.calls[0]?.[2]).toBe("garden");
    const ended = events.find((e) => e.type === "ended");
    expect(ended).toMatchObject({ ok: true, notFiled: 'the project "Garden" is archived' });
  });

  it("the front door can't take the filing (machine updating) and the project is gone: taken out here, with the reason", async () => {
    const { submitFrontDoor } = await import("../../fleet-change/front-door.js");
    const reader = await import("../../claude-session/identity-artifact-reader.js");
    (submitFrontDoor as unknown as Mock).mockResolvedValue({ state: "not_installed", id: "x" });
    (reader.execWithTimeout as unknown as Mock).mockResolvedValue("no\n");
    (reader.readIdentityFile as unknown as Mock).mockResolvedValue({
      markdown: "---\nroles: [eng]\nproject: garden\ntask: \"T\"\n---\n\n# body",
    });
    const { events, emit } = collectEvents();
    const birthPromise = birthIdentity({ ...makeOpts(), project: "garden" }, emit, makeDeps());
    await vi.runAllTimersAsync();
    await birthPromise;
    expect(reader.execWithTimeout).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("fleet/projects/garden/project.md"));
    expect(reader.writeIdentityFile).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "---\nroles: [eng]\ntask: \"T\"\n---\n\n# body\n",
    );
    expect(events.find((e) => e.type === "ended")).toMatchObject({ ok: true, notFiled: "that project is gone" });
  });

  it.each([
    ["the project is there", { state: "not_installed", id: "x" }, "yes"],
    ["its archive was claimed meanwhile", { state: "not_installed", id: "x" }, "claimed"],
    ["the machine refused or failed it (its say, not checked over)", { state: "failed", id: "x", seq: 1, code: "internal", reason: "x" }, "no"],
  ])("filing not taken but %s: left as made", async (_what, outcome, checked) => {
    const { submitFrontDoor } = await import("../../fleet-change/front-door.js");
    const reader = await import("../../claude-session/identity-artifact-reader.js");
    (submitFrontDoor as unknown as Mock).mockResolvedValue(outcome);
    (reader.execWithTimeout as unknown as Mock).mockResolvedValue(`${checked}\n`);
    (reader.writeIdentityFile as unknown as Mock).mockClear();
    const { events, emit } = collectEvents();
    const birthPromise = birthIdentity({ ...makeOpts(), project: "garden" }, emit, makeDeps());
    await vi.runAllTimersAsync();
    await birthPromise;
    expect(reader.writeIdentityFile).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === "ended")).not.toHaveProperty("notFiled");
  });

  it("no project: nothing is filed and the answer has no notFiled", async () => {
    const { events, emit } = collectEvents();
    const fileIntoProject = vi.fn(async () => undefined);
    const birthPromise = birthIdentity(makeOpts(), emit, makeDeps({ fileIntoProject }));
    await vi.runAllTimersAsync();
    await birthPromise;
    expect(fileIntoProject).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === "ended")).not.toHaveProperty("notFiled");
  });

  it("Matrix mint fires BEFORE SSH connect (mint-first invariant)", async () => {
    const { emit } = collectEvents();
    const orderLog: string[] = [];

    const deps = makeDeps({
      matrixCreateOrUpdateUser: vi.fn().mockImplementation(async () => {
        orderLog.push("mint");
        return {
          ok: true,
          mxid: "@testkey:example.com",
          password: "pw",
          status: 201,
        };
      }),
      connectOneShot: vi.fn().mockImplementation(async () => {
        orderLog.push("ssh_connect");
        return { end: vi.fn() };
      }),
    });

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(orderLog[0]).toBe("mint");
    expect(orderLog[1]).toBe("ssh_connect");
  });

  it("execCommand called exactly ONCE (the atomic peer-commit script)", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    // Just the peer-commit script (opts.path is "~/" → normalizes to $HOME,
    // best-effort mkdir is skipped).
    expect(mockExecCommand).toHaveBeenCalledTimes(1);
  });

  it("custom opts.path triggers best-effort mkdir AFTER peer commit", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(
      makeOpts({ path: "~/pdf-inspector" }),
      emit,
      deps,
    );
    await vi.runAllTimersAsync();
    await birthPromise;

    // Peer script exec + custom-path mkdir exec = 2 total
    expect(mockExecCommand).toHaveBeenCalledTimes(2);
    const secondCall = mockExecCommand.mock.calls[1][1] as string;
    expect(secondCall).toContain("mkdir -p");
    expect(secondCall).toContain("$HOME/pdf-inspector");
  });
});

// ---------------------------------------------------------------------------
// Peer-commit script content contract
// ---------------------------------------------------------------------------

describe("peer-commit script content", () => {
  it("contains role name and identity folder key", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(
      makeOpts({ name: "willow", role: "hecate-maintainer", poolPicked: true }),
      emit,
      deps,
    );
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = mockExecCommand.mock.calls[0][1] as string;
    expect(script).toContain("for ROLE in hecate-maintainer; do");
    // poolPicked=true derives identityFolderName = <name>-<role>
    expect(script).toMatch(/KEY="willow-hecate-maintainer"/);
  });

  it("contains base64 identity file body decoded to expected frontmatter", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = mockExecCommand.mock.calls[0][1] as string;
    // Extract the identity-file base64 blob after `printf '%s' '<blob>'`
    // preceding writing "$STAGING/$KEY.md"
    const idFileMatch = script.match(
      /printf '%s' '([^']+)' \| base64 -d > "\$STAGING\/\$KEY\.md"/,
    );
    expect(idFileMatch).not.toBeNull();
    const decoded = Buffer.from(idFileMatch![1], "base64").toString("utf-8");
    expect(decoded).toContain("roles: [box-maintainer]");
    expect(decoded).toContain("displayName: Testkey");
    // # heading at the tail
    expect(decoded).toMatch(/#\s+testkey/i);
  });

  it("contains base64 relay.json body decoded to Matrix creds JSON", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = mockExecCommand.mock.calls[0][1] as string;
    const relayMatch = script.match(
      /printf '%s' '([^']+)' \| base64 -d > "\$STAGING\/relay\.json"/,
    );
    expect(relayMatch).not.toBeNull();
    const decoded = Buffer.from(relayMatch![1], "base64").toString("utf-8");
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    expect(parsed.user_id).toBe("@testkey:example.com");
    expect(parsed.access_token).toBe("syt_fake_access_token");
  });

  it("chmods relay.json to 600 (T-75-18 S-1 lock)", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = mockExecCommand.mock.calls[0][1] as string;
    expect(script).toContain('chmod 600 "$STAGING/relay.json"');
  });

  it("commits via atomic mv rename into $FLEET_ROOT/identities/$KEY", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = mockExecCommand.mock.calls[0][1] as string;
    expect(script).toContain(
      'mv "$STAGING" "$FLEET_ROOT/identities/$KEY"',
    );
  });
});

// ---------------------------------------------------------------------------
// Roleless births — `roles: []`, bare-name handle, creator recorded
// ---------------------------------------------------------------------------

describe("roleless birth", () => {
  function decodeIdentityFile(script: string): string {
    const m = script.match(
      /printf '%s' '([^']+)' \| base64 -d > "\$STAGING\/\$KEY\.md"/,
    );
    expect(m).not.toBeNull();
    return Buffer.from(m![1], "base64").toString("utf-8");
  }

  it("pool-picked, no role → bare-name key, `roles: []`, `users: [creator]`, no role guard", async () => {
    const { events, emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(
      makeOpts({ name: "duet", role: undefined, poolPicked: true, creatorUsername: "alice" }),
      emit,
      deps,
    );
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(events.at(-1)).toMatchObject({ type: "ended", ok: true });
    const script = mockExecCommand.mock.calls[0][1] as string;
    expect(script).toMatch(/KEY="duet"/);
    expect(script).toContain("for ROLE in ; do");
    const decoded = decodeIdentityFile(script);
    expect(decoded).toMatch(/^---\nroles: \[\]\n/);
    expect(decoded).toContain("users:\n  - alice");
    expect(deps.matrixCountUsersMatching).toHaveBeenCalledWith("@duet:synapse.example.com");
  });

  it("bare name taken on Synapse (e.g. a human account) → ordinal suffix `duet-2`", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps({
      matrixCountUsersMatching: vi
        .fn()
        .mockImplementation(async (mxid: string) => ({
          ok: true,
          total: mxid === "@duet:synapse.example.com" ? 1 : 0,
        })),
    });

    const birthPromise = birthIdentity(
      makeOpts({ name: "duet", role: undefined, poolPicked: true }),
      emit,
      deps,
    );
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = mockExecCommand.mock.calls[0][1] as string;
    expect(script).toMatch(/KEY="duet-2"/);
  });

  it("extraRoles without a role → step 1 fails, nothing minted", async () => {
    const { events, emit } = collectEvents();
    const deps = makeDeps();

    const birthPromise = birthIdentity(
      makeOpts({ role: undefined, extraRoles: ["sky-uat"] }),
      emit,
      deps,
    );
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(events.at(-1)).toMatchObject({ type: "ended", ok: false, failedStep: 1 });
    expect(deps.matrixCreateOrUpdateUser).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Rollback semantics — matrixDeactivateUser
// ---------------------------------------------------------------------------

describe("rollback on failure", () => {
  it("Step 8 peer-commit failure → matrixDeactivateUser called with derived MXID", async () => {
    const { emit } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    mockExecCommand.mockRejectedValue(new Error("peer_commit_mv_failed"));

    const deps = makeDeps({ matrixDeactivateUser: deactivateMock });
    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(deactivateMock).toHaveBeenCalledTimes(1);
    expect(deactivateMock).toHaveBeenCalledWith("@testkey:synapse.example.com");
  });

  it("onCommitted fires once, with the folder name, after the peer commit — before the supervisor wait", async () => {
    const { events, emit } = collectEvents();
    const onCommitted = vi.fn(() => {
      // Nothing has ended yet when the folder is committed.
      expect(events.some((e) => e.type === "ended")).toBe(false);
    });
    const deps = makeDeps({ onCommitted });
    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(onCommitted).toHaveBeenCalledWith("testkey");
  });

  it("onCommitted does not fire when the peer commit fails, and a throwing hook doesn't fail the birth", async () => {
    const failed = vi.fn();
    mockExecCommand.mockRejectedValueOnce(new Error("peer_commit_mv_failed"));
    const first = birthIdentity(makeOpts(), collectEvents().emit, makeDeps({ onCommitted: failed }));
    await vi.runAllTimersAsync();
    await first;
    expect(failed).not.toHaveBeenCalled();

    const { events, emit } = collectEvents();
    const throwing = vi.fn(() => {
      throw new Error("boom");
    });
    const second = birthIdentity(makeOpts(), emit, makeDeps({ onCommitted: throwing }));
    await vi.runAllTimersAsync();
    await second;
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "ended")).toEqual(expect.objectContaining({ ok: true }));
  });

  it("Step 8 peer-commit SUCCESS → matrixDeactivateUser NOT called", async () => {
    const { emit } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    const deps = makeDeps({ matrixDeactivateUser: deactivateMock });

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(deactivateMock).not.toHaveBeenCalled();
  });

  it("Step 6 mint failure → NO rollback (nothing was minted)", async () => {
    const { emit, events } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    const deps = makeDeps({
      matrixCreateOrUpdateUser: vi
        .fn()
        .mockResolvedValue({ ok: false, status: 500, error: "synapse_500" }),
      matrixDeactivateUser: deactivateMock,
    });

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(deactivateMock).not.toHaveBeenCalled();
    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(
      expect.objectContaining({ ok: false, failedStep: 6 }),
    );
  });

  it("Step 6 login-as-user failure AFTER mint → rollback DOES fire", async () => {
    const { emit } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    const deps = makeDeps({
      matrixLoginAsUser: vi
        .fn()
        .mockResolvedValue({ ok: false, status: 500, error: "login_500" }),
      matrixDeactivateUser: deactivateMock,
    });

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(deactivateMock).toHaveBeenCalledTimes(1);
    expect(deactivateMock).toHaveBeenCalledWith("@testkey:synapse.example.com");
  });

  it("matrixDeactivateUser failure is warn-logged but does NOT raise", async () => {
    const { emit, events } = collectEvents();
    const deactivateMock = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 500, error: "deact_500" });
    mockExecCommand.mockRejectedValue(new Error("peer_commit_mv_failed"));

    const deps = makeDeps({ matrixDeactivateUser: deactivateMock });
    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(deactivateMock).toHaveBeenCalled();
    // Warn logged
    const warnCalls = mockDatabaseLoggerWarn.mock.calls;
    const rollbackWarn = warnCalls.find(
      (call) =>
        typeof call[0] === "string" &&
        call[0].includes("rollback deactivate failed"),
    );
    expect(rollbackWarn).toBeDefined();
    // Birth still ended with step:8:failed (not with an uncaught throw)
    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(
      expect.objectContaining({ ok: false, failedStep: 8 }),
    );
  });
});

// ---------------------------------------------------------------------------
// Role validation + SSH connect failure
// ---------------------------------------------------------------------------

describe("failure surfaces", () => {
  it("invalid role name → step:1:failed, no mint, no SSH connect", async () => {
    const { emit, events } = collectEvents();
    const mintMock = vi.fn();
    const connectMock = vi.fn();

    const deps = makeDeps({
      matrixCreateOrUpdateUser: mintMock,
      connectOneShot: connectMock,
    });

    const birthPromise = birthIdentity(
      makeOpts({ role: "Invalid_Role" }),
      emit,
      deps,
    );
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(mintMock).not.toHaveBeenCalled();
    expect(connectMock).not.toHaveBeenCalled();
    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(
      expect.objectContaining({ ok: false, failedStep: 1 }),
    );
  });

  it("SSH connect failure at Step 8 → step:8:failed with 'Host unreachable' + rollback fires", async () => {
    const { emit, events } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    mockConnectOneShot.mockRejectedValue(new Error("ECONNREFUSED"));

    const deps = makeDeps({ matrixDeactivateUser: deactivateMock });
    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const step8Failed = events.find(
      (e) => e.type === "step" && e.n === 8 && e.phase === "failed",
    );
    expect(step8Failed).toEqual(
      expect.objectContaining({ reason: "Host unreachable" }),
    );
    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(
      expect.objectContaining({ ok: false, failedStep: 8 }),
    );
    // Rollback fires because we minted before Step 8
    expect(deactivateMock).toHaveBeenCalledTimes(1);
  });

  it("supervisor wait timeout → ended:ok:false with supervisor_wait_timeout reason (NO rollback — Q2 lock preserved)", async () => {
    const { emit, events } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    const deps = makeDeps({
      discoverIdentitySessionFile: vi.fn().mockResolvedValue(null),
      matrixDeactivateUser: deactivateMock,
    });

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    // Advance past the wait timeout
    await vi.advanceTimersByTimeAsync(WAIT_FOR_SUPERVISOR_TIMEOUT_MS + 1000);
    await birthPromise;

    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(
      expect.objectContaining({ ok: false, reason: "supervisor_wait_timeout" }),
    );
    // Q2 no-rollback: birth already committed to peer disk atomically;
    // supervisor may still pick it up. Do NOT deactivate on timeout.
    expect(deactivateMock).not.toHaveBeenCalled();
  });

  it("start held for memory → ended:ok with waitingForMemory, well before the timeout, no rollback", async () => {
    const { emit, events } = collectEvents();
    const deactivateMock = vi.fn().mockResolvedValue({ ok: true });
    const held = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const deps = makeDeps({
      discoverIdentitySessionFile: vi.fn().mockResolvedValue(null),
      isStartHeldForMemory: held,
      matrixDeactivateUser: deactivateMock,
    });

    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.advanceTimersByTimeAsync(60_000);
    await birthPromise;

    const ended = events.find((e) => e.type === "ended");
    expect(ended).toEqual(expect.objectContaining({ ok: true, waitingForMemory: true }));
    expect(held).toHaveBeenCalledTimes(2);
    expect(deactivateMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Step 8 remote-connect credential source
// ---------------------------------------------------------------------------

describe("Step 8 remote connect credential source", () => {
  it("hostConnDetails (system creds) used when present — no per-user key needed", async () => {
    const { emit, events } = collectEvents();
    const sys = { ip: "100.9.9.9", port: 22, username: "sys", authType: "key", key: "k" };
    // Owner's per-user data key not in memory → per-user resolver returns null.
    const resolve = vi.fn().mockResolvedValue(null);
    const deps = makeDeps({ resolveHostById: resolve, hostConnDetails: sys });

    const p = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await p;

    expect(resolve).not.toHaveBeenCalled();
    expect(mockConnectOneShot).toHaveBeenCalledWith(sys, SSH_CONNECT_TIMEOUT_MS);
    expect(events.find((e) => e.type === "ended")).toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(databaseLogger.info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        operation: "identity_birth_remote_host_resolve",
        hostId: 7,
        credSource: "system",
      }),
    );
  });

  it("no hostConnDetails (HTTP route) → resolveHostById with the requesting user", async () => {
    const { emit } = collectEvents();
    const deps = makeDeps();
    const p = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await p;
    expect(deps.resolveHostById).toHaveBeenCalledWith(7, "user-1");
    expect(databaseLogger.info).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ credSource: "user" }),
    );
  });

  it("per-user resolver returns null and no system creds → Host unreachable, never connects", async () => {
    const { emit, events } = collectEvents();
    const deps = makeDeps({ resolveHostById: vi.fn().mockResolvedValue(null) });
    const p = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await p;
    expect(mockConnectOneShot).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === "ended")).toEqual(
      expect.objectContaining({ ok: false, failedStep: 8, reason: "Host unreachable" }),
    );
  });
});

// ---------------------------------------------------------------------------
// Local branch (self-birth)
// ---------------------------------------------------------------------------

describe("local branch (isLocalHostId=true)", () => {
  it("uses execLocal instead of execCommand and NEVER opens SSH", async () => {
    const { emit } = collectEvents();
    mockIsLocalHostId.mockReturnValue(true);
    const execLocalMock = vi.fn().mockResolvedValue("birth_committed");

    const deps = makeDeps({ execLocal: execLocalMock });
    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    expect(execLocalMock).toHaveBeenCalled();
    expect(mockConnectOneShot).not.toHaveBeenCalled();
    expect(mockExecCommand).not.toHaveBeenCalled();
  });

  it("a direct-route birth records its request in the newborn's folder; others record nothing", async () => {
    mockIsLocalHostId.mockReturnValue(true);
    const execLocalMock = vi.fn().mockResolvedValue("birth_committed");
    const deps = makeDeps({ execLocal: execLocalMock });
    const p1 = birthIdentity({ ...makeOpts(), birthRequestId: "req-1.a" }, collectEvents().emit, deps);
    await vi.runAllTimersAsync();
    await p1;
    expect(execLocalMock.mock.calls[0][0] as string).toContain(`printf '%s\\n' 'req-1.a' > "$STAGING/.birth-request"`);
    const p2 = birthIdentity({ ...makeOpts(), birthRequestId: "bad id;rm" }, collectEvents().emit, deps);
    await vi.runAllTimersAsync();
    await p2;
    const p3 = birthIdentity(makeOpts(), collectEvents().emit, deps);
    await vi.runAllTimersAsync();
    await p3;
    for (const call of execLocalMock.mock.calls.slice(1)) expect(call[0] as string).not.toContain(".birth-request");
  });

  it("leaves a note of who asked in the newborn's folder for the activity log, never failing the birth", async () => {
    mockIsLocalHostId.mockReturnValue(true);
    const execLocalMock = vi.fn().mockResolvedValue("birth_committed");
    const deps = makeDeps({ execLocal: execLocalMock });
    const p1 = birthIdentity({ ...makeOpts(), createdBy: { scheduled: "daily-box-check", sensor: true } }, collectEvents().emit, deps);
    await vi.runAllTimersAsync();
    await p1;
    const b64 = Buffer.from(JSON.stringify({ scheduled: "daily-box-check", sensor: true }), "utf-8").toString("base64");
    expect(execLocalMock.mock.calls[0][0] as string).toContain(`printf '%s' '${b64}' | base64 -d > "$STAGING/.created-by" || true`);
    // Who asked isn't known: still a note (an empty one), so the new agent is still logged.
    const p2 = birthIdentity(makeOpts(), collectEvents().emit, deps);
    await vi.runAllTimersAsync();
    await p2;
    const empty = Buffer.from("{}", "utf-8").toString("base64");
    expect(execLocalMock.mock.calls[1][0] as string).toContain(`printf '%s' '${empty}' | base64 -d > "$STAGING/.created-by" || true`);
  });

  it("peer script uses absolute fleet-root path (bind-mount parent), NOT $HOME", async () => {
    const { emit } = collectEvents();
    mockIsLocalHostId.mockReturnValue(true);
    const execLocalMock = vi.fn().mockResolvedValue("birth_committed");

    const deps = makeDeps({ execLocal: execLocalMock });
    const birthPromise = birthIdentity(makeOpts(), emit, deps);
    await vi.runAllTimersAsync();
    await birthPromise;

    const script = execLocalMock.mock.calls[0][0] as string;
    // getLocalIdentitiesRoot() mock returns "/tmp/test-fleet/identities" →
    // parent is "/tmp/test-fleet". FLEET_ROOT substitutes absolute path
    // rather than "$HOME/fleet".
    expect(script).toContain('FLEET_ROOT="/tmp/test-fleet"');
    expect(script).not.toContain('FLEET_ROOT="$HOME/fleet"');
  });
});
