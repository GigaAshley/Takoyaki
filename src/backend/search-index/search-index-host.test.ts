/**
 * The search index for real: the indexer script run in python3 against a
 * throwaway home folder, driven through catch-up and query exactly as a host
 * would be (shape-search-index).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("../utils/logger.js", () => ({
  systemLogger: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const { catchUpHost, queryHost, SEARCH_INDEX_COMMAND, searchRulesVersion, rulesFiles, judgeScan } =
  await import("./search-index-host.js");
type IndexExec = (command: string, stdin: Buffer) => Promise<string>;

let home: string;
let key: string;
let n = 0;

function run(command: string, stdin: Buffer, env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", command], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (err += d.toString("utf8")));
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
    child.stdin.end(stdin);
  });
}
const exec: IndexExec = (command, stdin) => run(command, stdin);

const idLine = (name: string) =>
  JSON.stringify({
    type: "user",
    message: { role: "user", content: `<command-message>id</command-message>\n<command-name>/id</command-name>\n<command-args>${name}</command-args>` },
  });
const user = (text: string, uuid?: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: text }, ...(uuid ? { uuid } : {}) });
const agent = (text: string) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const toolResult = (text: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: text }] } });
const skill = (text: string) =>
  JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: [{ type: "text", text }] } });
const thinking = (text: string) =>
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "thinking", thinking: text }] } });

function folderFor(name: string): string {
  const launch = `${home}/fleet/identities/${name}/workspace`;
  return path.join(home, ".claude", "projects", launch.replace(/[^a-zA-Z0-9]/g, "-"));
}

function seedAgent(name: string, lines: string[], opts: { archived?: boolean; file?: string; mtime?: number } = {}): string {
  fs.mkdirSync(path.join(home, "fleet", opts.archived ? "identities-archive" : "identities", name), { recursive: true });
  const dir = folderFor(name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, opts.file ?? `${name}.jsonl`);
  fs.writeFileSync(file, [idLine(name), ...lines].join("\n") + "\n");
  if (opts.mtime) fs.utimesSync(file, opts.mtime, opts.mtime);
  return file;
}

const append = (file: string, text: string) => fs.appendFileSync(file, text);

async function search(q: string, opts: { budgetBytes?: number } = {}) {
  await catchUpHost(exec, key, opts);
  return queryHost(exec, q, 30);
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "search-index-")));
  key = `test-${++n}`;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("search index — what gets indexed", () => {
  it("indexes the bubbles the conversation shows, not skill text, tool output or thinking", async () => {
    seedAgent("alice", [skill("cheese skill"), user("I want cheese"), toolResult("cheese.txt"), thinking("cheese?"), agent("Cheese it is")]);
    const hits = await search("cheese");
    expect(hits.map((h) => [h.speaker, h.text])).toEqual([
      ["user", "I want cheese"],
      ["agent", "Cheese it is"],
    ]);
    expect(hits[0]).toMatchObject({ agent: "alice", archived: false, line: 3 });
  });

  it("covers archived agents, and a name in both places is live", async () => {
    seedAgent("bob", [user("archived cheese")], { archived: true });
    seedAgent("fig", [user("fig cheese")]);
    fs.mkdirSync(path.join(home, "fleet", "identities-archive", "fig"), { recursive: true });
    const hits = await search("cheese");
    const byAgent = Object.fromEntries(hits.map((h) => [h.agent, h.archived]));
    expect(byAgent).toEqual({ bob: true, fig: false });
  });

  it("covers only the agent's own newest /id file", async () => {
    seedAgent("george", [user("forearm oldest")], { file: "a.jsonl", mtime: 1000 });
    const newest = seedAgent("george", [user("forearm newest")], { file: "b.jsonl", mtime: 3000 });
    const dir = folderFor("george");
    fs.writeFileSync(path.join(dir, "c.jsonl"), user("not an id load — forearm") + "\n");
    fs.utimesSync(path.join(dir, "c.jsonl"), 5000, 5000);
    const hits = await search("forearm");
    expect(hits.map((h) => h.path)).toEqual([newest]);
    expect(hits[0].text).toBe("forearm newest");
  });
});

describe("search index — matching", () => {
  beforeEach(() => {
    seedAgent("alice", [user("Talked to Aetna about the alternate ID"), agent('Say "cheese"\n\nplease'), user("hi")]);
  });

  it("finds any case, including outside plain ASCII, at any length", async () => {
    seedAgent("bob", [user("Да, ΣΟΦΙΑ said so")]);
    expect((await search("да")).map((h) => h.agent)).toEqual(["bob"]);
    expect((await search("σοφια")).map((h) => h.agent)).toEqual(["bob"]);
  });

  it("finds partial words, any case", async () => {
    expect((await search("aetn")).map((h) => h.text)).toEqual(["Talked to Aetna about the alternate ID"]);
    expect((await search("ALTERNATE id")).length).toBe(1);
  });

  it("matches across line breaks the way the bubble shows them, and quote marks as typed", async () => {
    expect((await search('"cheese" please')).length).toBe(1);
  });

  it("answers searches shorter than three characters", async () => {
    expect((await search("hi")).map((h) => h.text)).toContain("hi");
  });

  it("finds nothing for words nobody said", async () => {
    expect(await search("zebra")).toEqual([]);
  });
});

describe("search index — keeping current", () => {
  it("a message said after the last catch-up is found by the next search, nothing doubled", async () => {
    const file = seedAgent("alice", [user("first cheese")]);
    expect(await search("cheese")).toHaveLength(1);
    append(file, agent("second cheese") + "\n");
    const hits = await search("cheese");
    expect(hits.map((h) => h.text)).toEqual(["first cheese", "second cheese"]);
  });

  it("a line still being written is left for the next catch-up", async () => {
    const file = seedAgent("alice", [user("first cheese")]);
    append(file, agent("half-written cheese"));
    expect((await search("cheese")).map((h) => h.text)).toEqual(["first cheese"]);
    append(file, "\n");
    expect((await search("cheese")).map((h) => h.text)).toEqual(["first cheese", "half-written cheese"]);
  });

  it("a transcript that shrank is read again from the start", async () => {
    const file = seedAgent("alice", [user("old cheese"), user("more old cheese")]);
    await search("cheese");
    fs.writeFileSync(file, [idLine("alice"), user("new cheese")].join("\n") + "\n");
    expect((await search("cheese")).map((h) => h.text)).toEqual(["new cheese"]);
  });

  it("an agent whose folder is deleted drops out", async () => {
    seedAgent("alice", [user("alice cheese")]);
    seedAgent("bob", [user("bob cheese")]);
    await search("cheese");
    fs.rmSync(path.join(home, "fleet", "identities", "bob"), { recursive: true });
    expect((await search("cheese")).map((h) => h.agent)).toEqual(["alice"]);
  });

  it("a small budget catches up over several rounds and ends with the same index", async () => {
    const lines = Array.from({ length: 40 }, (_, i) => user(`cheese number ${i}`));
    seedAgent("alice", lines);
    seedAgent("bob", lines);
    const hits = await search("cheese", { budgetBytes: 300 });
    expect(hits).toHaveLength(60); // 30 per conversation, the per-file cap
    const all = await queryHost(exec, "cheese", 100);
    expect(all).toHaveLength(80);
  });

  it("a queued send is one bubble even when its two halves land in different catch-ups", async () => {
    const enqueue = JSON.stringify({ type: "queue-operation", operation: "enqueue", content: "queued cheese", timestamp: "2026-12-10T10:00:00Z" });
    const file = seedAgent("alice", [enqueue]);
    await search("cheese");
    append(file, JSON.stringify({ type: "user", message: { role: "user", content: "queued cheese" }, timestamp: "2026-12-10T10:00:01Z" }) + "\n");
    const direct = (await judgeScan(
      [{ path: "p", startBytes: 0, endBytes: 1, endLines: 2, mtime: 0, judgeState: null }],
      [
        { path: "p", line: 1, raw: enqueue },
        { path: "p", line: 2, raw: JSON.stringify({ type: "user", message: { role: "user", content: "queued cheese" }, timestamp: "2026-12-10T10:00:01Z" }) },
      ],
    )).entries.length;
    expect(direct).toBe(1);
    expect((await search("cheese")).length).toBe(1);
  });

  it("two catch-ups at once never index anything twice", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => user(`cheese ${i}`));
    seedAgent("alice", lines);
    await Promise.all([
      catchUpHost(exec, `${key}-a`, { budgetBytes: 200 }),
      catchUpHost(exec, `${key}-b`, { budgetBytes: 200 }),
      catchUpHost(exec, `${key}-c`),
    ]);
    expect(await queryHost(exec, "cheese", 100)).toHaveLength(20);
  });

  it("another rules version keeps its own index; an index nobody has used for a week is deleted", async () => {
    seedAgent("alice", [user("cheese")]);
    await search("cheese");
    const frame = (req: object) => {
      const src = fs.readFileSync(path.resolve(__dirname, "../../../substrate/scripts/search-index.py"));
      return Buffer.concat([Buffer.from(`${src.length}\n`), src, Buffer.from(JSON.stringify(req))]);
    };
    const dir = path.join(home, ".local", "share", "takoyaki");
    const ours = fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
    expect(ours).toHaveLength(1);
    // Another build scans: its own file appears, ours is untouched and still answers.
    await run(SEARCH_INDEX_COMMAND, frame({ op: "scan", version: `${searchRulesVersion()}-other`, budget: 1 << 20 }));
    const both = fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite"));
    expect(both).toHaveLength(2);
    expect(await search("cheese")).toHaveLength(1);
    // A week unused: the next scan by anyone removes it.
    const other = both.find((f) => !ours.includes(f))!;
    const old = Date.now() / 1000 - 8 * 24 * 3600;
    fs.utimesSync(path.join(dir, other), old, old);
    await search("cheese");
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".sqlite"))).toEqual(ours);
  });

  it("a scan that overlaps another's write never indexes a bubble twice", async () => {
    // The reviewer's case: a run that listed the files before another run
    // created and indexed a new transcript must not start that one over.
    seedAgent("alice", [user("cheese one")]);
    const frame = (req: object) => {
      const src = fs.readFileSync(path.resolve(__dirname, "../../../substrate/scripts/search-index.py"));
      return Buffer.concat([Buffer.from(`${src.length}\n`), src, Buffer.from(JSON.stringify(req))]);
    };
    const version = searchRulesVersion();
    // Run A scans (creating the file's row); run B scans, judges and applies.
    const scanA = await run(SEARCH_INDEX_COMMAND, frame({ op: "scan", version, budget: 1 << 20 }));
    await catchUpHost(exec, `${key}-b`);
    // A applies its now-stale scan: skipped, nothing doubled.
    const done = JSON.parse(scanA.trim().split("\n").pop()!);
    const cands = scanA.trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.t === "cand");
    const judged = await judgeScan(done.files, cands);
    const res = JSON.parse(await run(SEARCH_INDEX_COMMAND, frame({ op: "apply", version, ...judged })));
    expect(res).toEqual({ applied: 0, skipped: 1 });
    expect(await queryHost(exec, "cheese", 100)).toHaveLength(1);
  });

  it("a transcript replaced by a bigger one at the same path is read again from the start", async () => {
    const file = seedAgent("alice", [user("old cheese")]);
    await search("cheese");
    const tmp = `${file}.new`;
    fs.writeFileSync(tmp, [idLine("alice"), user("new cheese"), user("more new cheese"), user("and more")].join("\n") + "\n");
    fs.renameSync(tmp, file);
    expect((await search("cheese")).map((h) => h.text)).toEqual(["new cheese", "more new cheese"]);
  });

  it("an agent folder that can't be read keeps its entries", async () => {
    seedAgent("alice", [user("alice cheese")]);
    await search("cheese");
    fs.chmodSync(folderFor("alice"), 0o000);
    try {
      expect((await search("cheese")).map((h) => h.agent)).toEqual(["alice"]);
    } finally {
      fs.chmodSync(folderFor("alice"), 0o700);
    }
  });

  it("stray lines a login script prints don't break catch-up or search", async () => {
    seedAgent("alice", [user("cheese")]);
    const noisy: IndexExec = async (command, stdin) => `Welcome to the box!\n${await exec(command, stdin)}`;
    await catchUpHost(noisy, key);
    expect(await queryHost(noisy, "cheese", 30)).toHaveLength(1);
  });

  it("long bubbles come back trimmed around the match", async () => {
    const long = `${"a".repeat(5000)} cheese ${"b".repeat(5000)}`;
    seedAgent("alice", [user(long)]);
    const [hit] = await search("cheese");
    expect(hit.text.length).toBeLessThan(2100);
    expect(hit.text).toContain("cheese");
  });
});

describe("search index — privacy", () => {
  it("the index is readable by its owner only", async () => {
    seedAgent("alice", [user("secret cheese")]);
    await search("cheese");
    const dir = path.join(home, ".local", "share", "takoyaki");
    for (const f of fs.readdirSync(dir)) {
      expect({ f, mode: fs.statSync(path.join(dir, f)).mode & 0o077 }).toEqual({ f, mode: 0 });
    }
  });
});

describe("search index — rules version", () => {
  it("is a fingerprint of the line judge and everything it pulls in, logging aside", () => {
    const files = rulesFiles().map((f) => path.basename(f));
    for (const f of ["search-line-judge.ts", "session-file-parser.ts", "queue-dedup.ts", "bubble-text.ts", "relay-pointer-detect.ts"]) {
      expect(files).toContain(f);
    }
    expect(files).not.toContain("logger.ts");
    expect(searchRulesVersion()).toMatch(/^[0-9a-f]{16}$/);
  });
});
