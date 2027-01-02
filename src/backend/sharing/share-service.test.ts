/**
 * Tests for the agents' `share` request: the machine's people, its files and
 * the host connection are mocked; the real change logic (sharing-change.ts,
 * sharing-plan.ts) runs, as it does for the app's Shared with control.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ShareHostState } from "./sharing-plan.js";
import type { ServiceContext } from "../agent-services/engine/types.js";


vi.mock("../utils/logger.js", () => ({
  databaseLogger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const m = vi.hoisted(() => ({
  people: [] as string[],
  names: {} as Record<string, string>,
  state: null as ShareHostState | null,
  writes: [] as Array<{ kind: string; slug: string; users: string[] }>,
  hostOk: true,
  publish: vi.fn(),
  iwBroken: false,
  taskLocked: 0,
  peopleUnknown: false,
}));

vi.mock("./host-conn.js", () => {
  class HttpError extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  }
  return {
    HttpError,
    withHost: async (_h: number, _u: string, fn: (c: null) => Promise<unknown>) => {
      if (!m.hostOk) throw new HttpError(404, "Host not found");
      return fn(null);
    },
  };
});
vi.mock("../ssh/host-resolver.js", () => ({ resolveHostById: vi.fn(async () => ({ name: "box" })) }));
vi.mock("../distributor/machine-people.js", () => ({
  listMachinePeople: vi.fn(async () =>
    m.people.map((username) => ({ username, mxid: null, displayName: m.names[username] ?? null })),
  ),
}));
vi.mock("../utils/host-user-counter.js", () => ({
  getUsernameForUserId: vi.fn(async (id: string) => id.replace(/^u-/, "")),
}));
vi.mock("../instance-wide/production.js", () => ({
  getInstanceWide: () =>
    m.iwBroken
      ? { listNames: async () => { throw new Error("down"); } }
      : null,
}));
vi.mock("../fleet-status/subscription-registry.js", () => ({
  getSubscriptionRegistry: () => ({ publishProjectListChanged: m.publish }),
}));
vi.mock("../database/routes/project-list.js", () => ({ enrichForWire: (p: unknown[]) => p }));
vi.mock("../database/routes/identity-birth-orchestrator.js", () => ({ ROLE_NAME_PATTERN: /^[a-z0-9-]{1,64}$/ }));
vi.mock("../claude-session/identity-artifact-reader.js", () => ({
  IDENTITY_KEY_RE: /^[a-z0-9_-]{1,64}$/,
  IDENTITY_SLUG_RE: /^[a-z0-9_-]{1,80}$/i,
  PROJECT_SLUG_RE: /^[a-z0-9-]{1,64}$/,
  APP_SLUG_RE: /^[a-z0-9-]{1,64}$/,
  listProjects: vi.fn(async () => []),
}));
vi.mock("../database/routes/scheduled-agents-write.js", () => ({
  machineLockKey: (_h: unknown, hostId: number) => `host:${hostId}`,
  withScheduledAgentLock: vi.fn(async (_h: number, _s: string, fn: () => Promise<unknown>) => {
    m.taskLocked += 1;
    return fn();
  }),
}));
vi.mock("./sharing-host.js", () => ({
  readShareHostState: vi.fn(async (_c: unknown, _p: unknown, iw: unknown) => {
    const st = structuredClone(m.state)!;
    if (iw === "all") for (const r of st.roles) r.instanceWide = true;
    return st;
  }),
  writeShareList: vi.fn(async (_c: unknown, w: { kind: string; slug: string; users: string[] }) => {
    m.writes.push(w);
    const s = m.state!;
    const list =
      w.kind === "agent"
        ? s.agents.find((a) => a.name === w.slug)
        : w.kind === "role"
          ? s.roles.find((r) => r.name === w.slug)
          : w.kind === "app"
            ? s.apps.find((a) => a.name === w.slug)
            : w.kind === "task"
              ? s.tasks.find((t) => t.name === w.slug)
              : s.projects.find((p) => p.slug === w.slug);
    if (list) list.users = w.users;
  }),
}));


import { createShareService } from "./share-service.js";
import { applyShare, previewShare } from "./sharing-change.js";

const share = createShareService({
  peopleOn: async () => (m.peopleUnknown ? null : m.people),
  ownerOf: async (hostId) => (hostId === 3 ? "u-owner" : null),
  preview: previewShare,
  apply: applyShare,
});

function ctx(hostIdNum = 3): ServiceContext {
  return {
    requestId: "11111111-2222-3333-4444-555555555555",
    host: { id: String(hostIdNum), idNum: hostIdNum },
    conversation: "helper",
    attachments: {},
    secrets: {},
    settings: {},
    userSecrets: {},
    log: { info: vi.fn(), warn: vi.fn() },
    now: () => 0,
  } as unknown as ServiceContext;
}

const call = (input: Record<string, unknown>, c = ctx()) => share.handle(share.input.parse(input), c);

beforeEach(() => {
  m.people = ["ana", "bo"];
  m.names = {};
  m.writes = [];
  m.hostOk = true;
  m.publish.mockClear();
  m.iwBroken = false;
  m.taskLocked = 0;
  m.peopleUnknown = false;
  m.state = {
    people: ["ana", "bo"],
    agents: [{ name: "scout", label: "Scout", roles: ["painter"], project: "garden", users: ["ana"] }],
    roles: [{ name: "painter", label: "Painter", users: ["ana"], instanceWide: false }],
    projects: [{ slug: "garden", label: "Garden", parent: null, users: ["ana"] }],
    apps: [{ name: "tracker", label: "Tracker", users: ["ana"] }],
    tasks: [{ name: "morning", label: "morning", roles: ["painter"], users: ["ana"] }],
  };
});

describe("share — who may ask", () => {
  it("answers not_shared on a machine with one person, writing nothing", async () => {
    m.people = ["ana"];
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["bo"], apply: true });
    expect(r).toMatchObject({ ok: false, code: "not_shared" });
    expect(m.writes).toEqual([]);
  });

  it("asks to try again, not 'one person', when who uses the machine can't be read", async () => {
    m.peopleUnknown = true;
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["bo"], apply: true });
    expect(r).toMatchObject({ ok: false, code: "try_again" });
  });

  it("refuses an asker who isn't on the machine", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "zed", add: ["bo"] });
    expect(r).toMatchObject({ ok: false, code: "unknown_person" });
  });

  it("requires the asker", () => {
    expect(() => share.input.parse({ kind: "app", name: "tracker", add: ["bo"] })).toThrow();
  });

  it("answers not_found for a thing hidden from the asker, as the app does", async () => {
    const r = await call({ kind: "agent", name: "scout", asker: "bo", add: ["bo"] });
    expect(r).toMatchObject({ ok: false, code: "not_found" });
  });

  it("rejects a bad name", async () => {
    const r = await call({ kind: "agent", name: "../etc", asker: "ana" });
    expect(r).toMatchObject({ ok: false, code: "malformed" });
  });
});

describe("share — preview", () => {
  it("is the default and writes nothing", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["bo"] });
    expect(r).toMatchObject({ ok: true, result: { applied: false, changed: true, reachesFurther: false, added: ["bo"] } });
    expect(m.writes).toEqual([]);
  });

  it("marks a change that leaves an agent hidden behind its role as reaching further", async () => {
    const r = await call({ kind: "agent", name: "scout", asker: "ana", add: ["bo"] });
    expect(r).toMatchObject({
      ok: true,
      result: { reachesFurther: true, rolesToShare: [{ name: "painter", label: "Painter", people: ["bo"] }] },
    });
  });

  it("marks the asker taking themselves off as reaching further", async () => {
    m.state!.apps[0].users = ["ana", "bo"];
    const r = await call({ kind: "app", name: "tracker", asker: "ana", remove: ["ana"] });
    expect(r).toMatchObject({ ok: true, result: { askerLosesIt: true, reachesFurther: true, removed: ["ana"] } });
  });

  it("says nothing would change when the person is already on the list", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["ana"] });
    expect(r).toMatchObject({ ok: true, result: { changed: false, reachesFurther: false } });
  });
});

describe("share — apply", () => {
  it("edits the one list and answers who it's shared with now", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["bo"], apply: true });
    expect(r).toMatchObject({ ok: true, result: { applied: true, changed: true, reachesFurther: false, sharedWith: ["ana", "bo"] } });
    expect(m.writes).toEqual([{ kind: "app", slug: "tracker", users: ["ana", "bo"] }]);
  });

  it("shares a project with what's inside it, the way the app does", async () => {
    const r = await call({ kind: "project", name: "garden", asker: "ana", add: ["bo"], apply: true });
    expect(r).toMatchObject({
      ok: true,
      result: { reachesFurther: true, alsoShared: { agents: ["Scout"], roles: ["Painter"] } },
    });
    expect(m.writes.map((w) => `${w.kind}:${w.slug}`).sort()).toEqual(["agent:scout", "project:garden", "role:painter"]);
    expect(m.publish).toHaveBeenCalled();
  });

  it("shares the hiding role too when asked", async () => {
    await call({ kind: "agent", name: "scout", asker: "ana", add: ["bo"], shareRoles: true, apply: true });
    expect(m.state!.roles[0].users).toEqual(["ana", "bo"]);
    expect(m.state!.agents[0].users).toEqual(["ana", "bo"]);
  });

  it("serializes with a scheduled conversation's own edits", async () => {
    await call({ kind: "task", name: "morning", asker: "ana", add: ["bo"], apply: true });
    expect(m.taskLocked).toBe(1);
  });

  it("answers sharedWith null when the asker took themselves off", async () => {
    m.state!.apps[0].users = ["ana", "bo"];
    const r = await call({ kind: "app", name: "tracker", asker: "ana", remove: ["ana"], apply: true });
    expect(r).toMatchObject({ ok: true, result: { applied: true, askerLosesIt: true, sharedWith: null } });
    expect(m.state!.apps[0].users).toEqual(["bo"]);
  });
});

describe("share — hidden roles and read-backs", () => {
  it("counts, never names, a scheduled conversation's role hidden from the asker", async () => {
    m.people = ["ana", "bo", "cy"];
    m.state!.people = ["ana", "bo", "cy"];
    m.state!.tasks[0].users = ["ana", "bo"];
    m.state!.roles[0].users = ["bo"];
    const r = await call({ kind: "task", name: "morning", asker: "ana", add: ["cy"] });
    expect(r).toMatchObject({ ok: true, result: { rolesToShare: [], rolesToShareHidden: 1, reachesFurther: true } });
  });

  it("answers from what was written when reading it back fails", async () => {
    const { readShareHostState } = await import("./sharing-host.js");
    const real = vi.mocked(readShareHostState).getMockImplementation()!;
    vi.mocked(readShareHostState)
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => { throw new Error("ssh dropped"); });
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["bo"], apply: true });
    expect(r).toMatchObject({ ok: true, result: { applied: true, sharedWith: ["ana", "bo"] } });
  });
});

describe("share — the app's rules", () => {
  it("never empties a list", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "ana", remove: ["ana"], apply: true });
    expect(r).toMatchObject({ ok: false, code: "empty" });
    expect(m.writes).toEqual([]);
  });

  it("only adds people on the machine", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["zed"], apply: true });
    expect(r).toMatchObject({ ok: false, code: "unknown_person" });
  });

  it("leaves a role kept on every machine alone", async () => {
    m.state!.roles[0].instanceWide = true;
    const r = await call({ kind: "role", name: "painter", asker: "ana", add: ["bo"], apply: true });
    expect(r).toMatchObject({ ok: false, code: "instance_wide" });
  });

  it("answers machine_unknown when the server has no record of the machine", async () => {
    const r = await call({ kind: "app", name: "tracker", asker: "ana", add: ["bo"] }, ctx(9));
    expect(r).toMatchObject({ ok: false, code: "machine_unknown" });
  });
});
