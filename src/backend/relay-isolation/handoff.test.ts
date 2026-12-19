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

  it("keeps the latest list it worked out, even while the relay is down", async () => {
    const h = harness();
    expect(h.handoff.currentList()).toBeNull();
    h.setRelayUp(false);
    h.setInputs({ openings: [{ kind: "all" }] });
    await h.handoff.runOnce();
    expect(h.handoff.currentList()?.open_all).toBe(true);
    expect(h.handoff.status().inEffect).toBe(false);
  });

  it("confirmAgain hands an unchanged list over again at once", async () => {
    const h = harness();
    await h.handoff.runOnce();
    h.advance(5_000);
    h.handoff.confirmAgain();
    await h.handoff.runOnce();
    expect(h.sent).toHaveLength(2);
    h.advance(5_000);
    await h.handoff.runOnce();
    expect(h.sent).toHaveLength(2);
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

  it("overlapping requests run one pass at a time and pick up the latest change", async () => {
    const h = harness();
    const first = h.handoff.runOnce();
    h.setInputs({ openings: [{ kind: "all" }] });
    const second = h.handoff.runOnce();
    await Promise.all([first, second]);
    expect(h.sent.at(-1)?.open_all).toBe(true);
    expect(h.handoff.status().inEffect).toBe(true);
  });

  it("remembers when a run of failures started, and clears it on success", async () => {
    const h = harness();
    h.setRelayUp(false);
    await h.handoff.runOnce();
    const started = h.handoff.status().failingSince;
    expect(started).not.toBeNull();
    h.advance(10_000);
    await h.handoff.runOnce();
    expect(h.handoff.status().failingSince).toBe(started);
    h.setRelayUp(true);
    await h.handoff.runOnce();
    expect(h.handoff.status()).toMatchObject({ inEffect: true, failingSince: null });
  });

  it("an admin's change reads not in effect until the next pass is confirmed", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      await h.handoff.runOnce();
      expect(h.handoff.status().inEffect).toBe(true);
      h.setInputs({ openings: [{ kind: "all" }] });
      h.handoff.markChanged();
      expect(h.handoff.status().inEffect).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(h.handoff.status().inEffect).toBe(true);
      expect(h.sent.at(-1)?.open_all).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a change that leaves the list as it was is in effect again after the pass, with nothing resent", async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      await h.handoff.runOnce();
      h.handoff.markChanged();
      await vi.advanceTimersByTimeAsync(300);
      expect(h.handoff.status().inEffect).toBe(true);
      expect(h.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a pass that gathered before an admin's change doesn't report the old list as in effect", async () => {
    const h = harness();
    await h.handoff.runOnce();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const realGather = h.deps.gatherInputs;
    let first = true;
    h.deps.gatherInputs = async () => {
      const before = await realGather();
      if (first) {
        first = false;
        await gate; // the old openings were read; the change lands meanwhile
      }
      return before;
    };
    const stale = h.handoff.runOnce();
    await Promise.resolve();
    h.setInputs({ openings: [{ kind: "all" }] });
    h.handoff.markChanged();
    release();
    await stale;
    // The re-run picked up the change and the relay confirmed it.
    expect(h.sent.at(-1)?.open_all).toBe(true);
    expect(h.handoff.status().inEffect).toBe(true);
  });

  it("while the stale pass finishes, the status stays not in effect", async () => {
    const h = harness();
    await h.handoff.runOnce();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const realGather = h.deps.gatherInputs;
    h.deps.gatherInputs = async () => {
      calls++;
      const inputs = await realGather();
      if (calls === 1) await gate;
      if (calls === 2) {
        expect(h.handoff.status().inEffect).toBe(false);
      }
      return inputs;
    };
    const stale = h.handoff.runOnce();
    await Promise.resolve();
    h.setInputs({ openings: [{ kind: "all" }] });
    h.handoff.markChanged();
    release();
    await stale;
    expect(calls).toBe(2);
  });
});
