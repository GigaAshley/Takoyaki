import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  BENCH_MS,
  PcmResampler,
  RESUME_CHARS_PER_SEC,
  audioCoversText,
  benchProvider,
  clearProviderBench,
  isProviderBenched,
  resumeText,
} from "./tts-fallback.js";

vi.mock("../utils/logger.js", () => ({
  databaseLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function pcm(samples: number[]): Buffer {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((v, k) => b.writeInt16LE(v, k * 2));
  return b;
}
function samples(b: Buffer): number[] {
  return Array.from({ length: b.length / 2 }, (_, k) => b.readInt16LE(k * 2));
}

describe("resumeText", () => {
  const s = ["One two three.", "Four five six.", "Seven eight nine."]; // 14, 14, 17 chars
  const chunk = s.join(" ");

  it("nothing played → the whole failed chunk and everything after it", () => {
    expect(resumeText([chunk, "Later chunk."], 0, 0)).toBe(`${chunk} Later chunk.`);
    expect(resumeText(["Done.", chunk], 1, 0)).toBe(chunk);
  });

  it("backs up to the start of the sentence before the one the guess falls in", () => {
    expect(resumeText([chunk], 0, 10 / RESUME_CHARS_PER_SEC)).toBe(chunk); // inside sentence 0
    expect(resumeText([chunk], 0, 20 / RESUME_CHARS_PER_SEC)).toBe(chunk); // inside sentence 1
    expect(resumeText([chunk, "Later."], 0, 35 / RESUME_CHARS_PER_SEC)).toBe(`${s[1]} ${s[2]} Later.`);
  });

  it("a guess past the chunk's end still repeats its last sentences", () => {
    expect(resumeText([chunk, "Later."], 0, 999)).toBe(`${s[1]} ${s[2]} Later.`);
  });

  it("text read slower than the estimate (a code) is not skipped while it's being read", () => {
    const text = "Your code is 4 8 1 9 2 7. Enter it now. Then press go. Thanks.";
    // 3 s in, read at ~6 chars/sec: still inside the code; the estimate (36) is already past it.
    expect(resumeText([text], 0, 3)).toBe(text);
  });

  it("a long unpunctuated run resumes at a clause break, not the whole run", () => {
    const items = Array.from({ length: 30 }, (_, k) => `item number ${k}`); // 13-14 chars each
    const run = items.join(", ");
    const out = resumeText([run], 0, 200 / RESUME_CHARS_PER_SEC);
    expect(out.length).toBeLessThan(run.length - 150);
    expect(run.endsWith(out)).toBe(true);
  });
});

describe("audioCoversText", () => {
  it("Gemini: audio at a plausible full-message pace counts as finished", () => {
    expect(audioCoversText("gemini", 315, 18.52)).toBe(true); // 17 chars/s
    expect(audioCoversText("gemini", 180, 10)).toBe(true); // exactly 18 chars/s
  });
  it("Gemini: audio too short for the text is not finished", () => {
    expect(audioCoversText("gemini", 1324, 66)).toBe(false); // 20 chars/s
    expect(audioCoversText("gemini", 315, 0)).toBe(false);
  });
  it("providers without a known pace never count as finished early", () => {
    expect(audioCoversText("elevenlabs", 100, 60)).toBe(false);
    expect(audioCoversText("polly", 100, 60)).toBe(false);
  });
});

describe("bench", () => {
  beforeEach(() => clearProviderBench());

  it("benches for BENCH_MS, then lets the provider be tried again", () => {
    const t0 = 1_000_000;
    expect(isProviderBenched("gemini", "r", t0)).toBe(false);
    benchProvider("gemini", "r", "stall", t0);
    expect(isProviderBenched("gemini", "r", t0 + BENCH_MS - 1)).toBe(true);
    expect(isProviderBenched("elevenlabs", "r", t0 + 1)).toBe(false);
    expect(isProviderBenched("gemini", "r", t0 + BENCH_MS)).toBe(false);
    expect(isProviderBenched("gemini", "r", t0 + BENCH_MS + 1)).toBe(false);
  });
});

describe("PcmResampler", () => {
  it("16 kHz → 24 kHz produces 1.5× the samples and interpolates between them", () => {
    const r = new PcmResampler(16000, 24000);
    const out = samples(r.push(pcm([0, 300, 600, 900])));
    expect(out.slice(0, 5)).toEqual([0, 200, 400, 600, 800]);
  });

  it("24 kHz → 16 kHz keeps 2 of every 3 sample positions", () => {
    const out = samples(new PcmResampler(24000, 16000).push(pcm([0, 30, 60, 90, 120, 150, 180])));
    expect(out).toEqual([0, 45, 90, 135]);
  });

  it("is continuous across pushes, including a sample split between buffers", () => {
    const whole = pcm(Array.from({ length: 200 }, (_, k) => k * 10));
    const one = samples(new PcmResampler(16000, 24000).push(whole));
    const split = new PcmResampler(16000, 24000);
    const parts = [whole.subarray(0, 7), whole.subarray(7, 151), whole.subarray(151)];
    const pieces = samples(Buffer.concat(parts.map((p) => split.push(p))));
    expect(pieces).toEqual(one);
    expect(Math.abs(pieces.length - 300)).toBeLessThanOrEqual(2);
  });
});
