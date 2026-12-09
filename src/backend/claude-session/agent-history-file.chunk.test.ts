/**
 * A long agent-name list must never become one remote command past the
 * 128 KB single-argument cap: the lookup splits it into several scripts.
 */
import { describe, it, expect } from "vitest";
import { chunkNamesForScript, findAgentHistoryFilesVia } from "./agent-history-file.js";

const idLine = (name: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: `<command-name>/id</command-name><command-args>${name}</command-args>` } });

describe("chunkNamesForScript", () => {
  it("keeps a short list in one chunk", () => {
    expect(chunkNamesForScript(["a", "b", "c"])).toEqual([["a", "b", "c"]]);
  });

  it("splits by quoted size, keeping order and every name", () => {
    const names = Array.from({ length: 10 }, (_, i) => `name-${i}`);
    // 'name-0' quoted is 8 bytes + 1 separator = 9; 20 bytes fits two.
    const chunks = chunkNamesForScript(names, 20);
    expect(chunks.every((c) => c.length === 2)).toBe(true);
    expect(chunks.flat()).toEqual(names);
  });

  it("a name bigger than the budget still gets its own chunk", () => {
    expect(chunkNamesForScript(["x".repeat(50), "y"], 10)).toEqual([["x".repeat(50)], ["y"]]);
  });
});

describe("findAgentHistoryFilesVia — many agents", () => {
  it("runs several scripts, each under the cap, and answers every name", async () => {
    const names = Array.from({ length: 5000 }, (_, i) => `agent-with-a-fairly-long-name-${i}`);
    const scripts: string[] = [];
    const got = await findAgentHistoryFilesVia(async (script) => {
      scripts.push(script);
      const inChunk = names.filter((n) => script.includes(`'${n}'`));
      return inChunk
        .map((n) => `${n}\t1000\t/h/${n}/x.jsonl\n${idLine(n)}\n---AGENT-HISTORY---\n`)
        .join("");
    }, names);
    expect(scripts.length).toBeGreaterThan(1);
    for (const s of scripts) expect(s.length).toBeLessThan(131072);
    expect(got.size).toBe(names.length);
    expect(got.get("agent-with-a-fairly-long-name-4999")).toBe("/h/agent-with-a-fairly-long-name-4999/x.jsonl");
  });
});
