import { describe, it, expect, vi, afterEach } from "vitest";
import { existingFolders } from "./host-ops.js";
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";

describe("host-ops exec timeout", () => {
  it("passes its 60s race budget INTO the channel exec so a wedged command frees its slot", async () => {
    const exec = vi.fn(async () => ".claude/skills/a\n@END");
    const ch: SshChannel = { exec };
    const out = await existingFolders(ch, [".claude/skills/a", ".claude/skills/b"]);
    expect([...out]).toEqual([".claude/skills/a"]);
    expect(exec).toHaveBeenCalledTimes(1);
    expect((exec.mock.calls[0] as unknown[])[1]).toBeUndefined();
    expect((exec.mock.calls[0] as unknown[])[2]).toEqual({ timeoutMs: 60_000 });
  });
});

describe("readFiles over a machine helper that cuts output off at 8 MB", () => {
  const HELPER_CAP = 8 * 1024 * 1024;
  const homes: string[] = [];
  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  });

  async function setup() {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawn } = await import("node:child_process");
    const home = mkdtempSync(join(tmpdir(), "iw-read-"));
    homes.push(home);
    const dir = join(home, "fleet/roles/big");
    mkdirSync(join(dir, "sub"), { recursive: true });
    const outputs: number[] = [];
    const ch: SshChannel = {
      exec: (command: string) =>
        new Promise((resolve) => {
          const child = spawn("bash", ["-c", command], { env: { ...process.env, HOME: home } });
          const chunks: Buffer[] = [];
          child.stdout.on("data", (d: Buffer) => chunks.push(d));
          child.on("close", () => {
            const all = Buffer.concat(chunks);
            outputs.push(all.length);
            resolve(all.subarray(0, HELPER_CAP).toString("utf-8").trim());
          });
          child.stdin.end();
        }),
    };
    return { home, dir, ch, outputs, writeFileSync, join };
  }

  it("reads a folder holding a file bigger than the cap, byte for byte", async () => {
    const { randomBytes } = await import("node:crypto");
    const { readFiles } = await import("./host-ops.js");
    const { dir, ch, outputs, writeFileSync, join } = await setup();
    const want = new Map<string, Buffer>([
      ["huge.json", randomBytes(11 * 1024 * 1024 + 123)],
      ["sub/a.bin", randomBytes(3 * 1024 * 1024)],
      ["sub/b.bin", randomBytes(3 * 1024 * 1024)],
      ["note.md", Buffer.from("hello\n")],
      ["empty.txt", Buffer.alloc(0)],
    ]);
    for (const [p, b] of want) writeFileSync(join(dir, p), b);

    const got = await readFiles(ch, "fleet/roles/big", [...want.keys()]);
    for (const [p, b] of want) expect(got.get(p)?.equals(b), p).toBe(true);
    for (const n of outputs) expect(n).toBeLessThan(HELPER_CAP);
  }, 30_000);

  it("refuses a big file rewritten at the same length while its pieces were read", async () => {
    const { randomBytes } = await import("node:crypto");
    const { readFiles } = await import("./host-ops.js");
    const { dir, ch, writeFileSync, join } = await setup();
    const file = join(dir, "huge.json");
    writeFileSync(file, randomBytes(9 * 1024 * 1024));
    let pieceReads = 0;
    const racing: SshChannel = {
      exec: async (command, stdin, opts) => {
        const out = await ch.exec(command, stdin, opts);
        if (command.includes("tail -c +") && ++pieceReads === 1) {
          writeFileSync(file, randomBytes(9 * 1024 * 1024));
        }
        return out;
      },
    };
    await expect(readFiles(racing, "fleet/roles/big", ["huge.json"])).rejects.toThrow(/changed while/);
  }, 30_000);

  it("throws on a missing file instead of returning nothing", async () => {
    const { readFiles } = await import("./host-ops.js");
    const { dir, ch, writeFileSync, join } = await setup();
    writeFileSync(join(dir, "here.md"), "x");
    await expect(readFiles(ch, "fleet/roles/big", ["here.md", "gone.md"])).rejects.toThrow(/gone\.md/);
  });
});
