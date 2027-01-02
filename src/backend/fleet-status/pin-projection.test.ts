/**
 * Per-person pins: each viewer sees their own pin (pin-projection.ts), on every path
 * the frame filter sends a session row, and nobody hears about someone else's pin.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../utils/logger.js", () => ({
  sshLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  databaseLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
  systemLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { projectPinForViewer } from "./pin-projection.js";
import { filterAppFrame } from "./app-frame-filter.js";
import type { AppFrameFilterCtx } from "./app-frame-filter.js";
import {
  makeMachineChangesFrame,
  makeSnapshotFrame,
  makeUpdateFrame,
} from "./wire-protocol.js";
import type { GatedMachineChange, IdentityAppearance, SessionState } from "./wire-protocol.js";

function appearance(pinned: boolean, pinnedBy?: string[]): IdentityAppearance {
  return {
    identityKey: "tina",
    displayName: "Tina",
    title: null,
    colorHue: null,
    voice: null,
    task: null,
    coordinator: false,
    role: null,
    roleDefaults: null,
    avatarUrl: "/x",
    pinned,
    ...(pinnedBy ? { pinnedBy } : {}),
  } as IdentityAppearance;
}

function row(pinned: boolean, pinnedBy?: string[]): SessionState {
  return {
    hostId: "h1",
    tmuxSession: "tina",
    sessionId: "h1-tina",
    pid: 1000,
    status: "idle",
    backgroundTasks: [],
    updatedAt: 1_700_000_000_000,
    identityAppearance: appearance(pinned, pinnedBy),
  } as SessionState;
}

function ctxFor(userId: string, username: string | null): AppFrameFilterCtx {
  return {
    userId,
    resolveHostOwnerById: async () => ({ hostIdNum: 1, hostUserId: userId }),
    resolveIdentityGate: async () => true,
    resolveCallerUsername: async () => username,
  };
}

const allow = vi.fn(async () => true);

describe("projectPinForViewer", () => {
  it("someone's own pin shows for them and not for anyone else", () => {
    const r = row(false, ["ashley"]);
    expect(projectPinForViewer(r, "ashley").identityAppearance?.pinned).toBe(true);
    expect(projectPinForViewer(r, "zoe").identityAppearance?.pinned).toBe(false);
  });

  it("a pin for everyone shows for everyone", () => {
    expect(projectPinForViewer(row(true, []), "zoe").identityAppearance?.pinned).toBe(true);
  });

  it("an unknown viewer is never shown someone's pin, and isn't told 'unpinned' either", () => {
    // Only people hold pins: no pin value at all, so the sidebar keeps what it had.
    const a = projectPinForViewer(row(false, ["ashley"]), null).identityAppearance;
    expect(a).not.toHaveProperty("pinned");
    expect(a).not.toHaveProperty("pinnedBy");
    expect(projectPinForViewer(row(true, ["ashley"]), null).identityAppearance?.pinned).toBe(true);
    expect(projectPinForViewer(row(false, []), null).identityAppearance?.pinned).toBe(false);
  });

  it("never sends the list of who has it pinned", () => {
    expect(projectPinForViewer(row(false, ["ashley"]), "ashley").identityAppearance).not.toHaveProperty("pinnedBy");
  });

  it("leaves a row with no list (older sweep, no appearance) as it is", () => {
    const r = row(true);
    expect(projectPinForViewer(r, "zoe")).toBe(r);
    const bare = { ...row(false), identityAppearance: null } as SessionState;
    expect(projectPinForViewer(bare, "zoe")).toBe(bare);
  });
});

describe("the frame filter sends each person their own pin", () => {
  it("update frames", async () => {
    const frame = makeUpdateFrame(row(false, ["ashley"]));
    const forAshley = await filterAppFrame(frame, ctxFor("A", "ashley"), undefined, allow);
    const forZoe = await filterAppFrame(frame, ctxFor("Z", "zoe"), undefined, allow);
    expect(forAshley?.type === "update" && forAshley.state.identityAppearance?.pinned).toBe(true);
    expect(forZoe?.type === "update" && forZoe.state.identityAppearance?.pinned).toBe(false);
    expect(forZoe?.type === "update" && forZoe.state.identityAppearance).not.toHaveProperty("pinnedBy");
  });

  it("snapshot frames", async () => {
    const frame = makeSnapshotFrame([row(false, ["zoe"])]);
    const forAshley = await filterAppFrame(frame, ctxFor("A", "ashley"), undefined, allow);
    const forZoe = await filterAppFrame(frame, ctxFor("Z", "zoe"), undefined, allow);
    expect(forAshley?.type === "snapshot" && forAshley.states[0].identityAppearance?.pinned).toBe(false);
    expect(forZoe?.type === "snapshot" && forZoe.states[0].identityAppearance?.pinned).toBe(true);
  });

  it("a person's pin change is told only to them; an agent's own pin to everyone", async () => {
    const change = (byUser?: string): GatedMachineChange => ({
      id: "c1",
      kind: "agent-pin",
      state: "waiting",
      target: { type: "agent", name: "tina" },
      to: { pinned: true },
      at: 1,
      mine: false,
      audience: null,
      ...(byUser ? { byUser } : {}),
    });
    const people = makeMachineChangesFrame("h1", [change("A")]);
    const forAshley = await filterAppFrame(people, ctxFor("A", "ashley"), undefined, allow);
    const forZoe = await filterAppFrame(people, ctxFor("Z", "zoe"), undefined, allow);
    expect(forAshley?.type === "machine-changes" && forAshley.changes).toHaveLength(1);
    expect(forZoe?.type === "machine-changes" && forZoe.changes).toHaveLength(0);

    const agents = makeMachineChangesFrame("h1", [change()]);
    const zoeSees = await filterAppFrame(agents, ctxFor("Z", "zoe"), undefined, allow);
    expect(zoeSees?.type === "machine-changes" && zoeSees.changes).toHaveLength(1);
  });
});
