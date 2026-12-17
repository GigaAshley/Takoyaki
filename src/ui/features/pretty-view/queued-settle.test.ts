import { describe, it, expect } from "vitest";
import { isRelayDuplicate, waitingBehindWorkIds, settleQueued, settledQueuedIds } from "./queued-settle";

const agent = (eventId: string, turnEnd = false) => ({
  type: "message",
  role: "assistant",
  eventId,
  ...(turnEnd ? { turnEnd: true as const } : {}),
});
const user = (eventId: string, pairKey: string, queued = false) => ({
  type: "message",
  role: "user",
  eventId,
  pairKey,
  ...(queued ? { queued: true as const } : {}),
});
const relay = (eventId: string, matrixEventId: string, queued = false) => ({
  type: "relay_inbound",
  eventId,
  matrixEventId,
  ...(queued ? { queued: true as const } : {}),
});

describe("settleQueued", () => {
  it("hides a queued copy once its pickup is in the list", () => {
    const list = [agent("a1"), user("q1", "k", true), agent("a2"), user("p1", "k")];
    expect(settleQueued(list).map((m) => m.eventId)).toEqual(["a1", "a2", "p1"]);
  });

  it("keeps a queued copy with no pickup yet", () => {
    const list = [agent("a1"), user("q1", "k", true), agent("a2")];
    expect(settleQueued(list)).toBe(list);
  });

  it("pairs identical messages first-in-first-out", () => {
    const list = [user("q1", "k", true), user("q2", "k", true), user("p1", "k")];
    expect(settleQueued(list).map((m) => m.eventId)).toEqual(["q2", "p1"]);
  });

  it("a pickup only settles a queued copy before it", () => {
    const list = [user("u1", "k"), user("q1", "k", true)];
    expect(settledQueuedIds(list).size).toBe(0);
  });

  it("an image pickup settles a queued text copy with the same key", () => {
    const list = [user("q1", "k", true), { type: "image", role: "user", eventId: "i1", pairKey: "k" }];
    expect(settleQueued(list).map((m) => m.eventId)).toEqual(["i1"]);
  });

  it("settles other agents' messages by Matrix event", () => {
    const list = [relay("rq", "$m", true), agent("a1"), relay("rp", "$m"), relay("other", "$n", true)];
    expect(settleQueued(list).map((m) => m.eventId)).toEqual(["a1", "rp", "other"]);
  });
});

describe("isRelayDuplicate", () => {
  it("keeps one queued and one read copy", () => {
    const existing = [relay("rq", "$m", true)];
    expect(isRelayDuplicate(existing, relay("rp", "$m"))).toBe(false);
    expect(isRelayDuplicate(existing, relay("rq2", "$m", true))).toBe(true);
    expect(isRelayDuplicate([...existing, relay("rp", "$m")], relay("rp2", "$m"))).toBe(true);
  });
});

describe("waitingBehindWorkIds", () => {
  it("marks a waiting message queued during a turn, while working", () => {
    const list = [user("u1", "a"), agent("a1"), user("q1", "k", true)];
    expect([...waitingBehindWorkIds(list, true)]).toEqual(["q1"]);
    expect(waitingBehindWorkIds(list, false).size).toBe(0);
  });

  it("never marks a message queued after the agent's turn ended (asleep)", () => {
    const list = [agent("a1", true), user("q1", "k", true)];
    expect(waitingBehindWorkIds(list, true).size).toBe(0);
  });

  it("a message whose turn ended without reading it stops saying so", () => {
    const list = [agent("a1"), user("q1", "k", true), agent("a2", true), user("u2", "b"), agent("a3")];
    expect(waitingBehindWorkIds(list, true).size).toBe(0);
    const interrupted = [agent("a1"), user("q1", "k", true), { type: "message", role: "assistant", eventId: "i", interrupted: true as const }];
    expect(waitingBehindWorkIds(interrupted, true).size).toBe(0);
  });

  it("a new message after a finished turn starts a turn again", () => {
    const list = [agent("a1", true), user("u2", "b"), user("q1", "k", true)];
    expect([...waitingBehindWorkIds(list, true)]).toEqual(["q1"]);
  });
});
