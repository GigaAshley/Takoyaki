/**
 * node-script.test.ts — Runs the REAL host-side Node reconcile script under
 * bash against a throwaway $HOME. Downloads come from a local fake release
 * folder (FLEET_NODE_DIST=file://…) holding real tar archives of a fake
 * build (bin/node prints its version) and a real SHASUMS256.txt; uname,
 * getconf, ldd and df are faked on PATH where a case needs it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import {
  NODE_MIN_FREE_KB,
  NODE_RECONCILE_SCRIPT,
  buildRemoteNodeCommand,
  parseNodeResult,
} from "./node-script.js";
import { NODE_PIN } from "./node-pin.js";
import { PIN_PATTERN } from "./pin-result.js";

let root: string;
let home: string;
let dist: string;
let fakeBin: string;

function writeExec(p: string, body: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, { mode: 0o755 });
}

const sha = (p: string) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

/** Publish fake release <v> in the dist folder: both archive formats plus the
 *  checksum list. `reports` = what its node prints (defaults to v<v>). */
function publish(v: string, opts: { reports?: string; badSum?: boolean; noSum?: boolean } = {}): void {
  const name = `node-v${v}-linux-x64`;
  const build = path.join(root, "builds", name);
  writeExec(path.join(build, "bin", "node"), `#!/bin/bash\necho "${opts.reports ?? `v${v}`}"\n`);
  writeExec(path.join(build, "bin", "npm"), `#!/bin/bash\necho "npm for ${v}"\n`);
  writeExec(path.join(build, "bin", "npx"), `#!/bin/bash\necho "npx for ${v}"\n`);
  const rel = path.join(dist, `v${v}`);
  fs.mkdirSync(rel, { recursive: true });
  const lines: string[] = [];
  for (const [ext, flag] of [["tar.xz", "J"], ["tar.gz", "z"]] as const) {
    const file = `${name}.${ext}`;
    const r = spawnSync("tar", [`-c${flag}f`, path.join(rel, file), "-C", path.dirname(build), name]);
    expect(r.status).toBe(0);
    const sum = opts.badSum ? "0".repeat(64) : sha(path.join(rel, file));
    if (!opts.noSum) lines.push(`${sum}  ${file}`);
  }
  lines.push(`${"a".repeat(64)}  node-v${v}-darwin-arm64.tar.gz`);
  fs.writeFileSync(path.join(rel, "SHASUMS256.txt"), lines.join("\n") + "\n");
}

function run(
  args: string[],
  extraEnv: Record<string, string> = {},
): { stdout: string; status: number | null; result: ReturnType<typeof parseNodeResult> } {
  const r = spawnSync("bash", ["-c", NODE_RECONCILE_SCRIPT, "fleet-node", ...args], {
    env: {
      HOME: home,
      PATH: `${fakeBin}:${process.env.PATH}`,
      FLEET_NODE_DIST: `file://${dist}`,
      ...extraEnv,
    },
    encoding: "utf-8",
  });
  return { stdout: r.stdout, status: r.status, result: parseNodeResult(r.stdout) };
}

const binDir = () => path.join(home, ".local", "bin");
const vdir = () => path.join(home, ".local", "share", "node", "versions");
const linkOf = (t: string) => fs.readlinkSync(path.join(binDir(), t));
const versionsOnDisk = () => fs.readdirSync(vdir()).sort();
const runNode = () =>
  spawnSync(path.join(binDir(), "node"), ["--version"], { encoding: "utf-8" }).stdout.trim();

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "node-script-"));
  home = path.join(root, "home");
  dist = path.join(root, "dist");
  fakeBin = path.join(root, "fakebin");
  fs.mkdirSync(home);
  fs.mkdirSync(dist);
  fs.mkdirSync(fakeBin);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("node reconcile script", () => {
  it("installs a fresh host: verified build, all three links, npm prefix", () => {
    publish("2.0.0");
    const { stdout, status, result } = run(["2.0.0"]);
    expect(status).toBe(0);
    expect(stdout.trim().split("\n")).toHaveLength(1);
    expect(result).toMatchObject({ action: "installed", wanted: "2.0.0", found: "none" });
    for (const t of ["node", "npm", "npx"]) {
      expect(linkOf(t)).toBe(path.join(vdir(), "2.0.0", "bin", t));
    }
    expect(runNode()).toBe("v2.0.0");
    expect(fs.readFileSync(path.join(home, ".npmrc"), "utf-8")).toContain(
      `prefix=${path.join(home, ".local")}\n`,
    );
    expect(versionsOnDisk()).toEqual(["2.0.0"]);
    // No download or staging leftovers.
    expect(fs.readdirSync(path.join(home, ".cache", "fleet-node")).filter((f) => /node-v|SHASUMS/.test(f))).toEqual([]);
  });

  it("does nothing on a converged host — no download", () => {
    publish("2.0.0");
    run(["2.0.0"]);
    fs.rmSync(dist, { recursive: true });
    const { result } = run(["2.0.0"]);
    expect(result).toMatchObject({ action: "none", found: "2.0.0" });
  });

  it("rolls back to the previous version with no download, and forward again", () => {
    publish("1.0.0");
    publish("2.0.0");
    run(["1.0.0"]);
    expect(run(["2.0.0"]).result).toMatchObject({ action: "installed", found: "1.0.0" });
    fs.rmSync(dist, { recursive: true });
    expect(run(["1.0.0"]).result).toMatchObject({ action: "relinked", found: "2.0.0" });
    expect(runNode()).toBe("v1.0.0");
    expect(run(["2.0.0"]).result).toMatchObject({ action: "relinked", found: "1.0.0" });
    expect(runNode()).toBe("v2.0.0");
  });

  it("prunes old versions but keeps the one it just left", () => {
    for (const v of ["1.0.0", "2.0.0", "3.0.0"]) publish(v);
    run(["1.0.0"]);
    run(["2.0.0"]);
    const { result } = run(["3.0.0"]);
    expect(result).toMatchObject({ action: "installed", pruned: ["1.0.0"] });
    expect(versionsOnDisk()).toEqual(["2.0.0", "3.0.0"]);
  });

  it("keeps a version a running process is executing", async () => {
    publish("2.0.0");
    publish("3.0.0");
    run(["2.0.0"]);
    // An old version whose node is a real, long-running executable.
    const oldNode = path.join(vdir(), "1.0.0", "bin", "node");
    fs.mkdirSync(path.dirname(oldNode), { recursive: true });
    fs.copyFileSync("/bin/sleep", oldNode);
    fs.chmodSync(oldNode, 0o755);
    const child = spawn(oldNode, ["30"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 200));
      const { result } = run(["3.0.0"]);
      expect(result?.action).toBe("installed");
      expect(result?.pruned).toBeUndefined();
      expect(versionsOnDisk()).toEqual(["1.0.0", "2.0.0", "3.0.0"]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("refuses a build whose checksum doesn't match, leaving the current Node in place", () => {
    publish("1.0.0");
    run(["1.0.0"]);
    publish("2.0.0", { badSum: true });
    const { result } = run(["2.0.0"]);
    expect(result).toMatchObject({ action: "failed", reason: "checksum-mismatch", found: "1.0.0" });
    expect(versionsOnDisk()).toEqual(["1.0.0"]);
    expect(runNode()).toBe("v1.0.0");
  });

  it("fails when the release lists no checksum for this build", () => {
    publish("2.0.0", { noSum: true });
    expect(run(["2.0.0"]).result).toMatchObject({ action: "failed", reason: "no-checksum" });
    expect(fs.existsSync(path.join(binDir(), "node"))).toBe(false);
  });

  it("fails cleanly when the download fails", () => {
    publish("1.0.0");
    run(["1.0.0"]);
    const { result } = run(["9.9.9"]);
    expect(result).toMatchObject({ action: "failed", reason: "download-failed", found: "1.0.0" });
    expect(runNode()).toBe("v1.0.0");
  });

  it("refuses to install on low disk", () => {
    publish("2.0.0");
    writeExec(
      path.join(fakeBin, "df"),
      `#!/bin/bash\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/x 100 99 ${NODE_MIN_FREE_KB - 1} 99% /"\n`,
    );
    expect(run(["2.0.0"]).result).toMatchObject({ action: "failed", reason: "low-disk" });
    expect(fs.existsSync(vdir()) ? versionsOnDisk() : []).toEqual([]);
  });

  it("rejects an unpacked build that doesn't report the pin", () => {
    publish("2.0.0", { reports: "v2.0.1" });
    expect(run(["2.0.0"]).result).toMatchObject({ action: "failed", reason: "verify-failed" });
    expect(fs.readdirSync(vdir())).toEqual([]);
  });

  it.each([
    ["not-linux", "uname", `#!/bin/bash\n[ "$1" = "-s" ] && echo Darwin || echo arm64\n`],
    ["unsupported-arch", "uname", `#!/bin/bash\n[ "$1" = "-m" ] && echo riscv64 || echo Linux\n`],
    ["musl", "ldd", `#!/bin/bash\necho "musl libc (x86_64)" >&2\n`],
    ["no-glibc", "getconf", `#!/bin/bash\nexit 1\n`],
    ["old-glibc", "getconf", `#!/bin/bash\necho "glibc 2.17"\n`],
  ])("skips a machine the official build can't serve: %s", (reason, tool, body) => {
    publish("2.0.0");
    writeExec(path.join(fakeBin, tool), body);
    const { result } = run(["2.0.0"]);
    expect(result).toMatchObject({ action: "skipped", reason });
    expect(fs.existsSync(path.join(home, ".local"))).toBe(false);
  });

  it("moves a hand-placed node aside instead of deleting it", () => {
    publish("2.0.0");
    writeExec(path.join(binDir(), "node"), "#!/bin/bash\necho mine\n");
    const { result } = run(["2.0.0"]);
    expect(result).toMatchObject({ action: "installed", found: "unmanaged" });
    expect(fs.readFileSync(path.join(binDir(), "node.pre-pin"), "utf-8")).toContain("echo mine");
    expect(runNode()).toBe("v2.0.0");
  });

  it("keeps the user's own npm prefix and the rest of ~/.npmrc", () => {
    publish("2.0.0");
    fs.writeFileSync(path.join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\nprefix=/opt/mine\n");
    run(["2.0.0"]);
    expect(fs.readFileSync(path.join(home, ".npmrc"), "utf-8")).toBe(
      "//registry.npmjs.org/:_authToken=secret\nprefix=/opt/mine\n",
    );
  });

  it("adds the prefix to an existing ~/.npmrc without touching its lines", () => {
    publish("2.0.0");
    fs.writeFileSync(path.join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=secret");
    run(["2.0.0"]);
    const rc = fs.readFileSync(path.join(home, ".npmrc"), "utf-8");
    expect(rc.startsWith("//registry.npmjs.org/:_authToken=secret\n")).toBe(true);
    expect(rc).toMatch(/^prefix=.*\/\.local$/m);
  });

  it("restores a missing npm prefix on a converged host", () => {
    publish("2.0.0");
    run(["2.0.0"]);
    fs.rmSync(path.join(home, ".npmrc"));
    expect(run(["2.0.0"]).result).toMatchObject({ action: "none", detail: "already on pin, npm prefix set" });
    expect(fs.readFileSync(path.join(home, ".npmrc"), "utf-8")).toMatch(/^prefix=/m);
  });

  it("writes the result line to the result file when given one", () => {
    publish("2.0.0");
    const rf = path.join(root, "out", "result");
    run(["2.0.0", rf]);
    expect(parseNodeResult(fs.readFileSync(rf, "utf-8"))?.action).toBe("installed");
  });

  it("rejects a malformed pin", () => {
    expect(run(["latest"]).result).toMatchObject({ action: "failed", reason: "bad-pin" });
  });
});

describe("remote command", () => {
  it("runs the script end-to-end on the far side", () => {
    publish("2.0.0");
    const r = spawnSync("bash", ["-c", buildRemoteNodeCommand("2.0.0")], {
      env: { HOME: home, PATH: process.env.PATH, FLEET_NODE_DIST: `file://${dist}` },
      encoding: "utf-8",
    });
    expect(parseNodeResult(r.stdout)?.action).toBe("installed");
    expect(r.stdout).toMatch(/NODE_EXIT:0/);
  });

  it("never accepts anything but an exact version", () => {
    expect(() => buildRemoteNodeCommand("2.0.0'; rm -rf ~; '")).toThrow();
    expect(() => buildRemoteNodeCommand("lts")).toThrow();
  });

  it("ships an exact pin", () => {
    expect(PIN_PATTERN.test(NODE_PIN)).toBe(true);
  });
});
