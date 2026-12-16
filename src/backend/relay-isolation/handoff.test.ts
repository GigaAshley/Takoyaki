import { describe, expect, it, vi } from "vitest";

vi.mock("../matrix/matrix-admin-creds-store.js", () => ({ getMatrixAdminCreds: vi.fn() }));
vi.mock("../utils/logger.js", () => ({
  systemLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { createHandoff, FULL_RESEND_MS, type HandoffDeps } from "./handoff.js";
import type { ReachInputs } from "./reach.js";

function harness() {
  let now = 1_000_000;
  let inputs: ReachInputs = {
    agents: [{ mxid: "@a:s", machineId: "1" }],
    people: [],
    openings: [],
    adminMxid: "@admin:s",
    directoryRooms: [],
  };
  const sent: Array<{ version: number; open_all: boolean }> = [];
  let relayUp = true;
  const deps: HandoffDeps = {
    gatherInputs: async () => inputs,
    backfill: vi.fn(async () => false),
    send: async (list) => {
      if (!relayUp) return { ok: false, error: "relay answered 502" };
      sent.push({ version: list.version, open_all: list.open_all });
      return { ok: true, version: list.version };
    },
    now: () => now,
  };
  const handoff = createHandoff(deps);
  return {
    handoff,
    deps,
    sent,
    advance: (ms: number) => (now += ms),
    setInputs: (next: Partial<ReachInputs>) => (inputs = { ...inputs, ...next }),
    setRelayUp: (up: boolean) => (relayUp = up),
  };
}

describe("reach list hand-off", () => {
  it("hands the list over on the first pass and reports it in effect", async () => {
    const h = harness();
    expect(h.handoff.status().inEffect).toBe(false);
    await h.handoff.runOnce();
    expect(h.sent).toHaveLength(1);
    expect(h.handoff.status()).toMatchObject({ inEffect: true, lastError: null });
  });

  it("doesn't resend an unchanged list until the full resend is due", async () => {
    const h = harness();
    await h.handoff.runOnce();
    h.advance(5_000);
    await h.handoff.runOnce();
    expect(h.sent).toHaveLength(1);
    h.advance(FULL_RESEND_MS);
    await h.handoff.runOnce();
    expect(h.sent).toHaveLength(2);
  });

  it("sends a changed list on the next pass, with a newer version", async () => {
    const h = harness();
    await h.handoff.runOnce();
    h.setInputs({ openings: [{ kind: "all" }] });
    await h.handoff.runOnce();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].open_all).toBe(true);
    expect(h.sent[1].version).toBeGreaterThan(h.sent[0].version);
  });

  it("a failed hand-off is not in effect, keeps the error, and retries until it lands", async () => {
    const h = harness();
    await h.handoff.runOnce();
    h.setRelayUp(false);
    h.setInputs({ openings: [{ kind: "all" }] });
    await h.handoff.runOnce();
    expect(h.handoff.status()).toMatchObject({ inEffect: false, lastError: "relay answered 502" });
    h.setRelayUp(true);
    await h.handoff.runOnce();
    expect(h.handoff.status()).toMatchObject({ inEffect: true, lastError: null });
    expect(h.sent.at(-1)?.open_all).toBe(true);
  });

  it("a relay confirming a different version doesn't count as in effect", async () => {
    const h = harness();
    h.deps.send = async () => ({ ok: true, version: 1 });
    await h.handoff.runOnce();
    expect(h.handoff.status().inEffect).toBe(false);
    expect(h.handoff.status().lastError).toMatch(/expected/);
  });

  it("places pre-isolation agents before working the list out, and survives a failed placement", async () => {
    const h = harness();
    h.deps.backfill = vi.fn(async () => {
      throw new Error("db busy");
    });
    await h.handoff.runOnce();
    expect(h.deps.backfill).toHaveBeenCalled();
    expect(h.sent).toHaveLength(1);
  });

  it("overlapping requests run one pass at a time and pick up the latest change", async () => {
    const h = harness();
    const first = h.handoff.runOnce();
    h.setInputs({ openings: [{ kind: "all" }] });
    const second = h.handoff.runOnce();
    await Promise.all([first, second]);
    expect(h.sent.at(-1)?.open_all).toBe(true);
    expect(h.handoff.status().inEffect).toBe(true);
  });
});
