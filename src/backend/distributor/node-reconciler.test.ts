/**
 * node-reconciler.test.ts — The Node job on the shared pinned-tool
 * reconciler: its own log tags, skipped machines settle without retry, and
 * it runs independently of the harness job when the two are combined.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";

vi.mock("../utils/logger.js", () => ({
  systemLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { systemLogger } from "../utils/logger.js";
import { createNodeReconciler } from "./node-reconciler.js";
import { createHarnessReconciler } from "./harness-reconciler.js";
import { combinePinReconcilers, type PinReconcilerDeps } from "./pin-reconciler.js";
import { NODE_PIN } from "./node-pin.js";

const host = { id: "1", name: "alpha" };

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function opsLogged(): string[] {
  return [...vi.mocked(systemLogger.info).mock.calls, ...vi.mocked(systemLogger.warn).mock.calls]
    .map((c) => (c[1] as { operation?: string } | undefined)?.operation ?? "");
}

function makeDeps(exec: SshChannel["exec"]): PinReconcilerDeps & { advance(ms: number): void } {
  let clock = 1_000_000;
  const channel: SshChannel = { exec };
  return {
    acquireChannel: vi.fn(async () => channel),
    releaseChannel: vi.fn(),
    isLocalHost: () => false,
    runLocal: vi.fn(async () => null),
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("node reconciler", () => {
  it("ships the Node script for the Node pin and logs under its own tag", async () => {
    const exec = vi.fn(async () => `NODE_RESULT action=installed wanted=${NODE_PIN} found=none detail=ok`);
    const r = createNodeReconciler(makeDeps(exec));
    r.queue(host);
    await flush();
    const cmd = exec.mock.calls[0][0] as string;
    expect(cmd).toContain(`'${NODE_PIN}'`);
    expect(cmd).toContain("NODE_EXIT");
    expect(opsLogged()).toEqual(["fleet_substrate_node_result"]);
  });

  it("treats a skipped machine as settled — no retry, no alert", async () => {
    const exec = vi.fn(async () => `NODE_RESULT action=skipped wanted=${NODE_PIN} found=unknown reason=musl detail=x`);
    const deps = makeDeps(exec);
    const r = createNodeReconciler(deps);
    r.queue(host);
    await flush();
    deps.advance(24 * 60 * 60 * 1000);
    r.queue(host);
    await flush();
    expect(exec).toHaveBeenCalledTimes(1);
    expect(vi.mocked(systemLogger.warn)).not.toHaveBeenCalled();
  });

  it("ignores a harness result line (each tool reads only its own)", async () => {
    const exec = vi.fn(async () => `HARNESS_RESULT action=none wanted=${NODE_PIN} found=${NODE_PIN}`);
    const r = createNodeReconciler(makeDeps(exec));
    r.queue(host);
    await flush();
    const warn = vi.mocked(systemLogger.warn).mock.calls[0];
    expect((warn[1] as { reason?: string }).reason).toBe("no-result");
  });
});

describe("combined pinned-tool reconciler", () => {
  it("runs Node even while the harness job on the same host is still in flight", async () => {
    let releaseHarness: (v: string) => void = () => {};
    const harnessExec = vi.fn(() => new Promise<string>((res) => (releaseHarness = res)));
    const nodeExec = vi.fn(async () => `NODE_RESULT action=none wanted=${NODE_PIN} found=${NODE_PIN}`);
    const both = combinePinReconcilers([
      createHarnessReconciler(makeDeps(harnessExec)),
      createNodeReconciler(makeDeps(nodeExec)),
    ]);
    both.queue(host);
    await flush();
    expect(nodeExec).toHaveBeenCalledTimes(1);
    expect(opsLogged()).toEqual(["fleet_substrate_node_result"]);
    releaseHarness("HARNESS_RESULT action=none wanted=x found=x");
    await flush();
    expect(opsLogged()).toContain("fleet_substrate_harness_result");
  });

  it("a failing Node job backs off on its own without holding the harness job", async () => {
    const harnessExec = vi.fn(async () => "HARNESS_RESULT action=none wanted=x found=x");
    const nodeExec = vi.fn(async () => `NODE_RESULT action=failed wanted=${NODE_PIN} found=none reason=low-disk`);
    const hDeps = makeDeps(harnessExec);
    const nDeps = makeDeps(nodeExec);
    const both = combinePinReconcilers([createHarnessReconciler(hDeps), createNodeReconciler(nDeps)]);
    both.queue(host);
    await flush();
    both.queue(host); // node is backing off, harness converged
    await flush();
    expect(nodeExec).toHaveBeenCalledTimes(1);
    expect(harnessExec).toHaveBeenCalledTimes(1);
    nDeps.advance(2 * 60 * 1000);
    both.queue(host);
    await flush();
    expect(nodeExec).toHaveBeenCalledTimes(2);
    expect(harnessExec).toHaveBeenCalledTimes(1);
  });

  it("stop() stops every tool", async () => {
    const exec = vi.fn(async () => "x");
    const both = combinePinReconcilers([createHarnessReconciler(makeDeps(exec)), createNodeReconciler(makeDeps(exec))]);
    both.stop();
    both.queue(host);
    await flush();
    expect(exec).not.toHaveBeenCalled();
  });
});
