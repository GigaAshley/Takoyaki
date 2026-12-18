import { describe, expect, it } from "vitest";
import { turnEndedQuiet } from "./quiet-turn-scan.js";

const at = (iso: string) => Date.parse(iso);

function agent(ts: string, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", timestamp: ts, message: { role: "assistant", content }, ...extra });
}
function user(ts: string, content: string): string {
  return JSON.stringify({ type: "user", timestamp: ts, message: { content } });
}
const text = (t: string) => [{ type: "text", text: t }];
const tail = (...lines: string[]) => lines.join("\n") + "\n";

describe("turnEndedQuiet", () => {
  const finish = at("2026-12-18T00:00:10.000Z");

  it("a turn whose final answer is NO_REPLY is quiet", () => {
    const t = tail(user("2026-12-18T00:00:01.000Z", "<task-notification>…</task-notification>"),
      agent("2026-12-18T00:00:09.500Z", text("NO_REPLY")));
    expect(turnEndedQuiet(t, finish)).toBe(true);
  });

  it("a visible note earlier in the turn doesn't stop it being quiet", () => {
    const t = tail(agent("2026-12-18T00:00:02.000Z", text("Checking the logs now.")),
      agent("2026-12-18T00:00:03.000Z", [{ type: "tool_use", id: "t1", name: "Bash", input: {} }]),
      agent("2026-12-18T00:00:09.000Z", text("NO_REPLY")));
    expect(turnEndedQuiet(t, finish)).toBe(true);
  });

  it("a real final answer is not quiet", () => {
    const t = tail(agent("2026-12-18T00:00:05.000Z", text("NO_REPLY")),
      agent("2026-12-18T00:00:09.000Z", text("Deploy finished.")));
    expect(turnEndedQuiet(t, finish)).toBe(false);
  });

  it("a message mentioning NO_REPLY is not quiet", () => {
    expect(turnEndedQuiet(tail(agent("2026-12-18T00:00:09.000Z", text("I'd say NO_REPLY here."))), finish)).toBe(false);
  });

  it("a turn stopped on a tool call (waiting on permission) is not quiet", () => {
    const t = tail(agent("2026-12-18T00:00:05.000Z", text("NO_REPLY")),
      user("2026-12-18T00:00:06.000Z", "<task-notification>…</task-notification>"),
      agent("2026-12-18T00:00:09.000Z", [{ type: "tool_use", id: "t2", name: "Bash", input: {} }]));
    expect(turnEndedQuiet(t, finish)).toBe(false);
  });

  it("messages from the next turn, written after the finish, are ignored", () => {
    const t = tail(agent("2026-12-18T00:00:09.000Z", text("NO_REPLY")),
      user("2026-12-18T00:00:30.000Z", "hello"),
      agent("2026-12-18T00:00:31.000Z", text("Hi!")));
    expect(turnEndedQuiet(t, finish)).toBe(true);
  });

  it("thinking-only, synthetic and sub-agent entries are passed over", () => {
    const t = tail(agent("2026-12-18T00:00:08.000Z", text("NO_REPLY")),
      agent("2026-12-18T00:00:08.500Z", [{ type: "thinking", thinking: "hm" }]),
      agent("2026-12-18T00:00:09.000Z", text("sub-agent report"), { isSidechain: true }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-18T00:00:09.500Z",
        message: { model: "<synthetic>", role: "assistant", content: text("No response requested.") } }));
    expect(turnEndedQuiet(t, finish)).toBe(true);
  });

  it("an empty or unreadable tail is not quiet", () => {
    expect(turnEndedQuiet("", finish)).toBe(false);
    expect(turnEndedQuiet("{not json\n", finish)).toBe(false);
  });
});
