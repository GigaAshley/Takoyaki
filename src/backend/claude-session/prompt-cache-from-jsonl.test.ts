/**
 * The prompt-cache reading (the task pill's cache timer): when the last
 * model call was sent and which cache lifetime it runs on — read by the TS
 * reader (legacy / dormant path) and by the per-host Python sweep, which
 * must agree line for line.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  scanPromptCache,
  promptCacheFromWire,
  PROMPT_CACHE_MAX_REQUEST_LEAD_MS,
} from "./prompt-cache-from-jsonl.js";

const T0 = Date.parse("2026-12-09T09:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function user(at: number, extra: Record<string, unknown> = {}) {
  return { type: "user", timestamp: iso(at), message: { role: "user", content: "hi" }, ...extra };
}
function answer(
  at: number,
  id: string,
  cc: { h1?: number; m5?: number } | null,
  extra: Record<string, unknown> = {},
  model = "claude-opus-5-5",
) {
  const usage: Record<string, unknown> = {
    input_tokens: 2,
    cache_creation_input_tokens: (cc?.h1 ?? 0) + (cc?.m5 ?? 0),
    cache_read_input_tokens: 9000,
    output_tokens: 40,
  };
  if (cc) usage.cache_creation = { ephemeral_1h_input_tokens: cc.h1 ?? 0, ephemeral_5m_input_tokens: cc.m5 ?? 0 };
  return { type: "assistant", timestamp: iso(at), message: { id, model, usage }, ...extra };
}
const jsonl = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

const CASES: Array<{ name: string; tail: string; want: { lastCallAt: number; ttlSeconds: number } | null }> = [
  {
    name: "hour cache — the call is when its request went out (the line before the answer)",
    tail: jsonl(user(T0), answer(T0 + 40_000, "m1", { h1: 500 })),
    want: { lastCallAt: T0, ttlSeconds: 3600 },
  },
  {
    name: "5-minute cache",
    tail: jsonl(user(T0), answer(T0 + 2_000, "m1", { m5: 500 })),
    want: { lastCallAt: T0, ttlSeconds: 300 },
  },
  {
    name: "an answer written as several lines counts from before its first line",
    tail: jsonl(
      user(T0),
      answer(T0 + 5_000, "m1", { h1: 10 }),
      answer(T0 + 9_000, "m1", { h1: 10 }),
      answer(T0 + 12_000, "m1", { h1: 10 }),
    ),
    want: { lastCallAt: T0, ttlSeconds: 3600 },
  },
  {
    name: "the newest call wins; a tool result before it is its trigger",
    tail: jsonl(
      user(T0),
      answer(T0 + 3_000, "m1", { h1: 10 }),
      user(T0 + 600_000, { toolUseResult: {} }),
      answer(T0 + 603_000, "m2", { h1: 10 }),
    ),
    want: { lastCallAt: T0 + 600_000, ttlSeconds: 3600 },
  },
  {
    name: "a call that only read the cache takes the lifetime of the newest call that wrote",
    tail: jsonl(user(T0), answer(T0 + 1_000, "m1", { m5: 10 }), user(T0 + 60_000), answer(T0 + 61_000, "m2", { h1: 0, m5: 0 })),
    want: { lastCallAt: T0 + 60_000, ttlSeconds: 300 },
  },
  {
    name: "side-chain and synthetic answers are not calls",
    tail: jsonl(
      user(T0),
      answer(T0 + 1_000, "m1", { h1: 10 }),
      answer(T0 + 101_000, "s1", { m5: 10 }, { isSidechain: true }),
      answer(T0 + 102_000, "x1", { m5: 10 }, {}, "<synthetic>"),
    ),
    want: { lastCallAt: T0, ttlSeconds: 3600 },
  },
  {
    name: "one answer with tool results between its lines counts from before its first line",
    tail: jsonl(
      user(T0),
      answer(T0 + 240_000, "m1", { m5: 10 }),
      user(T0 + 241_000, { toolUseResult: {} }),
      answer(T0 + 242_000, "m1", { m5: 10 }),
    ),
    want: { lastCallAt: T0, ttlSeconds: 300 },
  },
  {
    name: "a message or tool result after the last answer means the next request has gone out",
    tail: jsonl(user(T0), answer(T0 + 1_000, "m1", { m5: 10 }), user(T0 + 400_000, { toolUseResult: {} })),
    want: { lastCallAt: T0 + 400_000, ttlSeconds: 300 },
  },
  {
    name: "an interrupt notice or a meta line after the last answer sends nothing",
    tail: jsonl(
      user(T0),
      answer(T0 + 1_000, "m1", { m5: 10 }),
      { type: "user", timestamp: iso(T0 + 50_000), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
      user(T0 + 60_000, { isMeta: true }),
    ),
    want: { lastCallAt: T0, ttlSeconds: 300 },
  },
  {
    name: "a line too long before the answer isn't its trigger — the answer's own time stands",
    tail: jsonl(user(T0), answer(T0 + PROMPT_CACHE_MAX_REQUEST_LEAD_MS + 1_000, "m1", { h1: 10 })),
    want: { lastCallAt: T0 + PROMPT_CACHE_MAX_REQUEST_LEAD_MS + 1_000, ttlSeconds: 3600 },
  },
  {
    name: "lines without a timestamp before the answer are skipped over",
    tail: jsonl(user(T0), { type: "file-history-snapshot" }, answer(T0 + 4_000, "m1", { h1: 10 })),
    want: { lastCallAt: T0, ttlSeconds: 3600 },
  },
  {
    name: "no call wrote to the cache — lifetime unknown",
    tail: jsonl(user(T0), answer(T0 + 1_000, "m1", null)),
    want: null,
  },
  { name: "no call at all", tail: jsonl(user(T0)), want: null },
  { name: "a cut-off first line and junk are skipped", tail: 'ant","x":1}\nnot json\n' + jsonl(user(T0), answer(T0 + 1_000, "m1", { h1: 1 })), want: { lastCallAt: T0, ttlSeconds: 3600 } },
];

describe("scanPromptCache", () => {
  it.each(CASES)("$name", ({ tail, want }) => {
    expect(scanPromptCache(tail)).toEqual(want);
  });
});

describe("the per-host sweep agrees (pv-context-pct-sweep.py _scan_prompt_cache)", () => {
  const script = path.resolve(__dirname, "../../../substrate/scripts/pv-context-pct-sweep.py");
  const driver = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('sweep', sys.argv[1])",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "print(json.dumps([m._scan_prompt_cache(t) for t in json.load(sys.stdin)]))",
  ].join("\n");
  it("on every case", () => {
    const out = execFileSync("python3", ["-I", "-c", driver, script], {
      input: JSON.stringify(CASES.map((c) => c.tail)),
      encoding: "utf8",
    });
    const got = (JSON.parse(out) as unknown[]).map(promptCacheFromWire);
    expect(got).toEqual(CASES.map((c) => c.want));
  });
});

describe("promptCacheFromWire", () => {
  it("reads a sweep line's prompt_cache", () => {
    expect(promptCacheFromWire({ last_call_at: 5, ttl_s: 300 })).toEqual({ lastCallAt: 5, ttlSeconds: 300 });
  });
  it.each([null, undefined, {}, { last_call_at: "5", ttl_s: 300 }, { last_call_at: 5, ttl_s: 120 }])(
    "%j → null",
    (v) => {
      expect(promptCacheFromWire(v)).toBeNull();
    },
  );
});
