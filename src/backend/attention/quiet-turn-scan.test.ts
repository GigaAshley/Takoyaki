import { describe, expect, it } from "vitest";
import { judgeFinishedTurn } from "./quiet-turn-scan.js";

const at = (iso: string) => Date.parse(iso);
const ts = (s: number) => new Date(at("2026-12-18T00:00:00.000Z") + s * 1000).toISOString();

function agent(s: number, content: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", timestamp: ts(s), message: { role: "assistant", content }, ...extra });
}
function prompt(s: number, content = "<task-notification>…</task-notification>"): string {
  return JSON.stringify({ type: "user", timestamp: ts(s), message: { role: "user", content } });
}
const text = (t: string) => [{ type: "text", text: t }];
const tool = [{ type: "tool_use", id: "t1", name: "Bash", input: {} }];
const tail = (...lines: string[]) => lines.join("\n") + "\n";
const finish = at(ts(10));

describe("judgeFinishedTurn", () => {
  it("a turn whose final answer is NO_REPLY is quiet", () => {
    expect(judgeFinishedTurn(tail(prompt(1), agent(9.5, text("NO_REPLY"))), finish, null)).toEqual({
      kind: "quiet",
      earlierRealAt: null,
    });
  });

  it("a visible note earlier in the turn doesn't stop it being quiet", () => {
    const t = tail(prompt(1), agent(2, text("Checking the logs now.")), agent(3, tool),
      prompt(3.5, [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] as unknown as string),
      agent(9, text("NO_REPLY")));
    expect(judgeFinishedTurn(t, finish, null).kind).toBe("quiet");
  });

  it("a real final answer is real", () => {
    expect(judgeFinishedTurn(tail(prompt(1), agent(5, text("NO_REPLY")), agent(9, text("Deploy finished."))), finish, null))
      .toEqual({ kind: "real" });
  });

  it("a message mentioning NO_REPLY is real", () => {
    expect(judgeFinishedTurn(tail(prompt(1), agent(9, text("I'd say NO_REPLY here."))), finish, null).kind).toBe("real");
  });

  it("a turn stopped on a tool call (waiting on permission) is real", () => {
    expect(judgeFinishedTurn(tail(prompt(1), agent(9, tool)), finish, null).kind).toBe("real");
  });

  it("an API error ending the turn is a real, visible answer", () => {
    const err = agent(9, text("API Error: 529"), { message: { model: "<synthetic>", role: "assistant", content: text("API Error: 529") } });
    expect(judgeFinishedTurn(tail(prompt(1), agent(2, text("NO_REPLY")), prompt(5, "are you there?"), err), finish, null).kind)
      .toBe("real");
  });

  it("a previous turn's NO_REPLY never stands in for a turn with no answer yet", () => {
    const t = tail(prompt(1), agent(2, text("NO_REPLY")), prompt(5, "are you there?"), agent(6, [{ type: "thinking", thinking: "hm" }]));
    expect(judgeFinishedTurn(t, finish, null)).toEqual({ kind: "undetermined" });
  });

  it("the next turn, begun after the finish, is ignored even within the slack", () => {
    const t = tail(prompt(1), agent(9.8, text("Deploy finished.")), prompt(10.2), agent(10.9, text("NO_REPLY")));
    expect(judgeFinishedTurn(t, finish, null).kind).toBe("real");
  });

  it("a real turn finished after the stored finish, just before a quiet one, is reported", () => {
    const t = tail(prompt(1), agent(3, text("Here's the report.")), prompt(5), agent(9, text("NO_REPLY")));
    expect(judgeFinishedTurn(t, finish, null)).toEqual({ kind: "quiet", earlierRealAt: at(ts(3)) });
    expect(judgeFinishedTurn(t, finish, at(ts(4)))).toEqual({ kind: "quiet", earlierRealAt: null });
  });

  it("the already-recorded turn isn't reported again when its finish was stored in whole seconds", () => {
    const t = tail(prompt(1), agent(3.157, text("Here's the report.")), prompt(5), agent(9, text("NO_REPLY")));
    expect(judgeFinishedTurn(t, finish, at(ts(3)))).toEqual({ kind: "quiet", earlierRealAt: null });
  });

  it("sub-agent entries and the harness's 'No response requested.' are passed over", () => {
    const t = tail(prompt(1), agent(8, text("NO_REPLY")),
      agent(8.5, text("sub-agent report"), { isSidechain: true }),
      JSON.stringify({ type: "assistant", timestamp: ts(9.5),
        message: { model: "<synthetic>", role: "assistant", content: text("No response requested.") } }));
    expect(judgeFinishedTurn(t, finish, null).kind).toBe("quiet");
  });

  it("an empty or unreadable tail is undetermined", () => {
    expect(judgeFinishedTurn("", finish, null).kind).toBe("undetermined");
    expect(judgeFinishedTurn("{not json\n", finish, null).kind).toBe("undetermined");
  });
});
