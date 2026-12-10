import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isStandin, renderStandin, STANDIN_MARKER_LINE } from "./skill-standin";

// Shared with the host-side sweep (substrate/scripts/skill-standins.py): both
// renderers must produce these exact bytes, or the app and the sweep would keep
// rewriting each other's stand-ins.
const FIXTURES = join(process.cwd(), "substrate/scripts/tests/fixtures/skill-standin");

describe("renderStandin", () => {
  const outputs = readdirSync(FIXTURES).filter((f) => f.endsWith(".out.md"));

  it("has fixtures to check", () => {
    expect(outputs.length).toBeGreaterThanOrEqual(4);
  });

  for (const out of outputs) {
    const [input, name] = out.split(".");
    it(`matches the shared fixture for ${input} (${name})`, () => {
      const real = readFileSync(join(FIXTURES, `${input}.in.md`), "utf8");
      expect(renderStandin(name, real)).toBe(readFileSync(join(FIXTURES, out), "utf8"));
    });
  }

  it("keeps the real frontmatter and drops the body", () => {
    const real = "---\nname: x\ndescription: d\nuser-invocable: false\n---\nSECRET BODY\n";
    const s = renderStandin("x", real);
    expect(s).toContain("user-invocable: false");
    expect(s).toContain("~/fleet/skills/x/SKILL.md");
    expect(s).not.toContain("SECRET BODY");
  });

  it("is recognised as a stand-in, and the real skill is not", () => {
    const real = "---\nname: x\n---\nbody\n";
    expect(isStandin(real)).toBe(false);
    expect(isStandin(renderStandin("x", real))).toBe(true);
    expect(isStandin("no frontmatter at all")).toBe(false);
  });

  it("re-rendering a stand-in's own frontmatter gives the same stand-in", () => {
    const real = "---\nname: x\ndescription: d\n---\nbody\n";
    const once = renderStandin("x", real);
    expect(renderStandin("x", once)).toBe(once);
    expect(once.match(new RegExp(STANDIN_MARKER_LINE, "g"))).toHaveLength(1);
  });
});
