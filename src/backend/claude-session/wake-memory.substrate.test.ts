/**
 * Puts the wake-memory substrate suite inside `npx vitest run` — the
 * full-suite gate before every deploy:
 *
 *   - agent-supervisor-wake-memory.test.sh: wake-room's two lines (a start a
 *     person asked for, and every other start), and the supervisor holding,
 *     ordering and noting late starts by it.
 */

import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = join(__dirname, "..", "..", "..");
const tests = join(repoRoot, "substrate", "scripts", "tests");

function run(script: string): { ok: boolean; output: string } {
  try {
    const output = execFileSync("bash", [join(tests, script)], { cwd: repoRoot, timeout: 60_000, encoding: "utf-8", stdio: "pipe" });
    return { ok: true, output };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message}`.slice(-4000) };
  }
}

describe("wake-memory substrate suite", () => {
  it("agent-supervisor-wake-memory.test.sh passes", () => {
    const r = run("agent-supervisor-wake-memory.test.sh");
    expect(r.output).toMatch(/ 0 failed/);
    expect(r.ok).toBe(true);
  }, 70_000);
});
