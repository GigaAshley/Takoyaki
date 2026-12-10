import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { MODEL_SLOTS, PROVIDER_LABELS, GROUP_LABELS } from "./catalog.js";
import { isValidModelName } from "./choices.js";

const BACKEND = join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

/** The code without its comments (comments may name models freely). */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** A string literal that looks like a model name from a provider we use. */
const MODEL_LITERAL =
  /["'](gpt-[A-Za-z0-9.-]+|gemini-[A-Za-z0-9.-]+|whisper-[A-Za-z0-9.-]+|eleven_[A-Za-z0-9_]+|scribe_v[0-9][A-Za-z0-9_]*|voxtral[A-Za-z0-9.-]*|amazon\.nova[A-Za-z0-9.:-]+|googlev2_[a-z_]+|deepgram_[A-Za-z0-9.-]+|dall-e[A-Za-z0-9-]*)["']/g;

describe("the model catalog", () => {
  it("has one entry per slot, each with a usable default and labels", () => {
    const ids = MODEL_SLOTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of MODEL_SLOTS) {
      expect(isValidModelName(s.default)).toBe(true);
      expect(PROVIDER_LABELS[s.provider]).toBeTruthy();
      expect(GROUP_LABELS[s.group]).toBeTruthy();
      if (s.fixedOptions) expect(s.fixedOptions).toContain(s.default);
    }
  });

  it("is the only place in the server that names a model", () => {
    const stray: string[] = [];
    for (const file of sourceFiles(BACKEND)) {
      if (file.endsWith(join("models", "catalog.ts"))) continue;
      for (const m of code(readFileSync(file, "utf8")).matchAll(MODEL_LITERAL)) {
        stray.push(`${relative(BACKEND, file)}: ${m[1]}`);
      }
    }
    // A model named elsewhere can't be changed under Admin → Models: add a slot.
    expect(stray).toEqual([]);
  });
});
