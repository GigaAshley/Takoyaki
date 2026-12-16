// shape-mid-turn-order: a message sent to a busy agent is written when it is
// queued and again where the agent picks it up. Both copies reach the view
// stamped so it can pair them: the queued one marked `queued`, user messages
// carrying a `pairKey` both copies share.

import { describe, it, expect } from "vitest";
import { parseSessionLine } from "./session-file-parser.js";
import { markQueuePickup, queuePairKey, type QueuePickupState } from "./queue-dedup.js";
import { reshapeParsedLineToWireFrame } from "./claude-session-server.js";

const line = (obj: Record<string, unknown>) => JSON.stringify(obj);
const TS = "2026-12-16T18:00:00.000Z";

function frameOf(raw: string) {
  return reshapeParsedLineToWireFrame(parseSessionLine(raw, "sess-1"), raw, 7);
}

describe("queuePairKey", () => {
  it("matches a plain message word for word, ignoring whitespace runs", () => {
    expect(queuePairKey("also do X")).toBe(queuePairKey("also  do\nX"));
    expect(queuePairKey("also do X")).not.toBe(queuePairKey("also do Y"));
  });

  it("matches a queued slash command with its expanded pickup", () => {
    const expanded =
      "<command-message>build</command-message>\n<command-name>/build</command-name>\n<command-args>a thing</command-args>";
    expect(queuePairKey("/build a thing")).toBe(queuePairKey(expanded));
    expect(queuePairKey("/build other")).not.toBe(queuePairKey(expanded));
  });

  it("matches a slash command whose arguments contain angle brackets", () => {
    const expanded =
      "<command-message>build</command-message>\n<command-name>/build</command-name>\n<command-args>fix the <div> layout</command-args>";
    expect(queuePairKey("/build fix the <div> layout")).toBe(queuePairKey(expanded));
  });

  it("matches pasted image paths with their [Image #N] pickup", () => {
    expect(queuePairKey("look /tmp/uploads/shot.png please")).toBe(
      queuePairKey("look [Image #1] please"),
    );
  });

  it("text that starts with a file path is not a slash command", () => {
    expect(queuePairKey("/tmp/a.png what is this")).toBe(queuePairKey("[Image #1] what is this"));
  });
});

describe("wire frames for queued messages", () => {
  it("the queued copy is marked queued and shares its pickup's pair key", () => {
    const queued = frameOf(line({ type: "queue-operation", operation: "enqueue", timestamp: TS, content: "also do X" }));
    const midTurn = frameOf(
      line({ type: "attachment", uuid: "u-att", timestamp: TS, attachment: { type: "queued_command", prompt: "also do X" } }),
    );
    const afterTurn = frameOf(line({ type: "user", uuid: "u-user", timestamp: TS, message: { role: "user", content: "also do X" } }));
    expect(queued).toMatchObject({ type: "message", role: "user", queued: true, line: 7 });
    for (const pickup of [midTurn, afterTurn]) {
      expect(pickup).toMatchObject({ type: "message", role: "user" });
      expect(pickup).not.toHaveProperty("queued");
      expect((pickup as { pairKey?: string }).pairKey).toBe((queued as { pairKey?: string }).pairKey);
    }
  });

  it("agent messages carry no pair key", () => {
    const f = frameOf(
      line({ type: "assistant", uuid: "a1", timestamp: TS, message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }),
    );
    expect(f).toMatchObject({ type: "message", role: "assistant" });
    expect(f).not.toHaveProperty("pairKey");
  });

  it("another agent's message is marked queued only on its queued copy", () => {
    const body = "<task-notification>[room !R:hs] [@peer:hs] (event $EV1): hello</event></task-notification>";
    const queued = frameOf(line({ type: "queue-operation", operation: "enqueue", timestamp: TS, content: body }));
    const read = frameOf(
      line({ type: "attachment", uuid: "r-att", timestamp: TS, attachment: { type: "queued_command", prompt: body } }),
    );
    expect(queued).toMatchObject({ type: "relay_inbound", matrixEventId: "$EV1", queued: true });
    expect(read).toMatchObject({ type: "relay_inbound", matrixEventId: "$EV1" });
    expect(read).not.toHaveProperty("queued");
  });
});

describe("markQueuePickup (live tail)", () => {
  const q = (pairKey: string) => ({ role: "user", pairKey, queued: true as const });
  const u = (pairKey: string): { role: string; pairKey: string; pickup?: true } => ({ role: "user", pairKey });
  const agent = (extra: { turnEnd?: true; interrupted?: true } = {}) => ({ role: "assistant", ...extra });
  const fresh = (): QueuePickupState => ({ waiting: new Map(), turnOver: false });

  it("marks the later copy of a queued message as its pickup, once", () => {
    const st = fresh();
    markQueuePickup(q("k"), st, 10);
    const pickup = u("k");
    markQueuePickup(pickup, st, 10);
    expect(pickup.pickup).toBe(true);
    const again = u("k");
    markQueuePickup(again, st, 10);
    expect(again.pickup).toBeUndefined();
  });

  it("pairs identical queued messages one pickup each", () => {
    const st = fresh();
    markQueuePickup(q("k"), st, 10);
    markQueuePickup(q("k"), st, 10);
    const [p1, p2, p3] = [u("k"), u("k"), u("k")];
    for (const p of [p1, p2, p3]) markQueuePickup(p, st, 10);
    expect([p1.pickup, p2.pickup, p3.pickup]).toEqual([true, true, undefined]);
  });

  it("a message sent while idle is not a pickup", () => {
    const p = u("k");
    markQueuePickup(p, fresh(), 10);
    expect(p.pickup).toBeUndefined();
  });

  it("a pickup right after the turn ends still counts", () => {
    const st = fresh();
    markQueuePickup(agent(), st, 10);
    markQueuePickup(q("k"), st, 10);
    markQueuePickup(agent({ turnEnd: true }), st, 10);
    const p = u("k");
    markQueuePickup(p, st, 10);
    expect(p.pickup).toBe(true);
  });

  it("once the next turn is under way, an unread queued message no longer waits", () => {
    const st = fresh();
    markQueuePickup(q("yes"), st, 10);
    markQueuePickup(agent({ turnEnd: true }), st, 10);
    markQueuePickup(u("other"), st, 10);
    markQueuePickup(agent(), st, 10);
    const later = u("yes");
    markQueuePickup(later, st, 10);
    expect(later.pickup).toBeUndefined();
  });

  it("an interrupt hands queued messages back, so a re-send is fresh", () => {
    const st = fresh();
    markQueuePickup(agent(), st, 10);
    markQueuePickup(q("yes"), st, 10);
    markQueuePickup(agent({ interrupted: true }), st, 10);
    const resend = u("yes");
    markQueuePickup(resend, st, 10);
    expect(resend.pickup).toBeUndefined();
  });

  it("drops the oldest waiting key past the cap", () => {
    const st = fresh();
    markQueuePickup(q("a"), st, 2);
    markQueuePickup(q("b"), st, 2);
    markQueuePickup(q("c"), st, 2);
    expect([...st.waiting.keys()]).toEqual(["b", "c"]);
  });
});
