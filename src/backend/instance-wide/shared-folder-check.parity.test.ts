/**
 * The machine's shared-folder check (substrate/scripts/shared-folder-check.py)
 * must count a folder exactly the way the sync does, or it would tell an agent
 * "fine" about a folder the sync refuses (or the reverse). Builds one folder
 * full of edge cases and compares the check's count with the sync's own probe
 * plus its ignore rules.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, execFileSync } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import * as hostOps from "./host-ops.js";
import { isConflictCopy, isIgnoredPath } from "./model.js";
import { applyChanges } from "./limit-guard.js";
import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";

const SCRIPT = path.resolve(__dirname, "../../../substrate/scripts/shared-folder-check.py");

function bashChannel(home: string): SshChannel {
  return {
    exec(command: string, stdin?: Buffer): Promise<string | null> {
      return new Promise((resolve) => {
        const child = spawn("bash", ["-c", command], { env: { ...process.env, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString("utf-8")));
        child.on("error", () => resolve(null));
        child.stdin.on("error", () => {});
        child.on("close", (code) => resolve(code !== 0 && out === "" ? null : out.trim()));
        child.stdin.end(stdin ?? Buffer.alloc(0));
      });
    },
  };
}

let home: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "iw-parity-"));
});
afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe("shared-folder check counts like the sync", () => {
  it("agrees on every file, skipped folder, skipped name and symlink", async () => {
    const dir = path.join(home, "fleet/roles/demo");
    const files: Record<string, number> = {
      "demo.md": 10,
      "skills/a/SKILL.md": 20,
      "deep/er/still.txt": 30,
      ".hidden": 5,
      "repo/.git/objects/pack": 900,
      "node_modules/x/index.js": 900,
      "sub/__pycache__/m.pyc": 900,
      "sub/.cache/c": 900,
      "notes.md~": 900,
      ".notes.md.swp": 900,
      "old.bak": 900,
      "old.bak.2": 900,
      "patch.orig": 900,
      "mod.pyc": 900,
      ".DS_Store": 900,
      ".iw-abc123": 900,
      "x.iw-tmp": 900,
      "demo.md.conflict-beta-20261219T000000Z": 900,
      "keep.swz": 7,
      "bakery.md": 8,
      "back\\slash.md": 900,
      "new\nline.md": 900,
    };
    for (const [rel, size] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), Buffer.alloc(size));
    }
    await fs.writeFile(path.join(home, "outside"), Buffer.alloc(900));
    await fs.symlink(path.join(home, "outside"), path.join(dir, "link"));
    await fs.mkdir(path.join(home, "outdir"));
    await fs.writeFile(path.join(home, "outdir/f"), Buffer.alloc(900));
    await fs.symlink(path.join(home, "outdir"), path.join(dir, "linkdir"));

    const probe = (await hostOps.probeFolders(bashChannel(home), ["fleet/roles/demo"])).get("fleet/roles/demo")!;
    const sync: Record<string, number> = {};
    for (const [p, size] of Object.entries(probe.sizes)) {
      if (!isIgnoredPath(p) && !isConflictCopy(p)) sync[p] = size;
    }
    const check = JSON.parse(execFileSync("python3", [SCRIPT, "--count", dir], { encoding: "utf-8" }));
    expect(check).toEqual(sync);
    // The app's own measurement, once the limit check has dropped what the sync doesn't count.
    const app = applyChanges((await hostOps.folderSizes(bashChannel(home), "fleet/roles/demo"))!, []);
    expect(app).toEqual(sync);
    expect(Object.keys(check).sort()).toEqual([".hidden", "bakery.md", "deep/er/still.txt", "demo.md", "keep.swz", "skills/a/SKILL.md"]);
  });
});
