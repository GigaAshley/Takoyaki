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
function publish(
  v: string,
  opts: { reports?: string; nodeBody?: string; badSum?: boolean; noSum?: boolean } = {},
): void {
  const name = `node-v${v}-linux-x64`;
  const build = path.join(root, "builds", name);
  writeExec(
    path.join(build, "bin", "node"),
    `#!/bin/bash\n${opts.nodeBody ?? `echo "${opts.reports ?? `v${v}`}"`}\n`,
  );
  writeExec(path.join(build, "bin", "npm"), `#!/bin/bash\necho "npm for ${v}"\n`);
  writeExec(path.join(build, "bin", "npx"), `#!/bin/bash\necho "npx for ${v}"\n`);
  fs.mkdirSync(path.join(build, "lib", "node_modules", "npm"), { recursive: true });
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
const builtinNpmrc = (v: string) => path.join(vdir(), v, "lib", "node_modules", "npm", "npmrc");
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
    expect(fs.readFileSync(builtinNpmrc("2.0.0"), "utf-8")).toBe(`prefix=${path.join(home, ".local")}\n`);
    expect(fs.existsSync(path.join(home, ".npmrc"))).toBe(false);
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
    const r = run(["2.0.0"]).result;
    expect(r).toMatchObject({ action: "failed", reason: "verify-failed" });
    expect(r?.detail).toContain("it printed: v2.0.1");
    expect(fs.readdirSync(vdir())).toEqual([]);
  });

  describe("missing shared library", () => {
    const loadErr = (lib: string) =>
      `node: error while loading shared libraries: ${lib}: cannot open shared object file: No such file or directory`;
    const marker = () => path.join(root, "libatomic-installed");
    const aptCalls = () => path.join(root, "apt-calls");

    /** A build whose node only runs once the fake package install has
     *  happened, an ldd that agrees, a non-root `id`, and a sudo that either
     *  passes commands through or refuses. */
    function arm64Host(opts: { sudo?: boolean; lib?: string; ldd?: boolean } = {}): void {
      const lib = opts.lib ?? "libatomic.so.1";
      publish("2.0.0", {
        nodeBody: `[ -f "${marker()}" ] && echo "v2.0.0" || { echo "${loadErr(lib)}" >&2; exit 127; }`,
      });
      if (opts.ldd !== false) {
        writeExec(
          path.join(fakeBin, "ldd"),
          `#!/bin/bash\n[ "$1" = "--version" ] && { echo "ldd (GNU libc) 2.39"; exit 0; }\n[ -f "${marker()}" ] && exit 0\necho "\t${lib} => not found"\n`,
        );
      }
      writeExec(path.join(fakeBin, "id"), `#!/bin/bash\n[ "$1" = "-u" ] && { echo 1000; exit 0; }\nexec /usr/bin/id "$@"\n`);
      writeExec(
        path.join(fakeBin, "sudo"),
        opts.sudo === false
          ? `#!/bin/bash\necho "sudo: a password is required" >&2\nexit 1\n`
          : `#!/bin/bash\n[ "$1" = "-n" ] && shift\n[ "$1" = "true" ] && exit 0\nexec "$@"\n`,
      );
    }

    /** Fake apt-get: records its args; `install` fails until `update` ran
     *  (a fresh cloud image has no package lists), or always when `broken`. */
    function fakeApt(broken = false): void {
      const updated = path.join(root, "apt-updated");
      writeExec(
        path.join(fakeBin, "apt-get"),
        `#!/bin/bash\necho "$*" >> "${aptCalls()}"\n` +
          `case "$*" in *update*) touch "${updated}"; exit 0 ;; esac\n` +
          (broken
            ? `echo "E: Unable to locate package libatomic1"; exit 100\n`
            : `[ -f "${updated}" ] || { echo "E: Unable to locate package libatomic1"; exit 100; }\ntouch "${marker()}"\n`),
      );
    }

    it("installs the library's package and finishes the install", () => {
      arm64Host();
      fakeApt();
      const r = run(["2.0.0"]).result;
      expect(r).toMatchObject({ action: "installed" });
      expect(r?.detail).toContain("installed libatomic1");
      expect(fs.readFileSync(aptCalls(), "utf-8").trim().split("\n")).toEqual([
        "install -y -q -o DPkg::Lock::Timeout=60 --no-install-recommends libatomic1",
        "update -q -o DPkg::Lock::Timeout=60",
        "install -y -q -o DPkg::Lock::Timeout=60 --no-install-recommends libatomic1",
      ]);
      expect(runNode()).toBe("v2.0.0");
    });

    it("finds the library from node's own error when ldd says nothing", () => {
      arm64Host({ ldd: false });
      fakeApt();
      expect(run(["2.0.0"]).result).toMatchObject({ action: "installed" });
    });

    it("reports the library when there's no root to install it", () => {
      arm64Host({ sudo: false });
      fakeApt();
      const r = run(["2.0.0"]).result;
      expect(r).toMatchObject({ action: "failed", reason: "missing-library" });
      expect(r?.detail).toContain("libatomic.so.1");
      expect(r?.detail).toContain("no root or passwordless sudo to install libatomic1");
      expect(fs.existsSync(aptCalls())).toBe(false);
      expect(fs.readdirSync(vdir())).toEqual([]);
    });

    it("reports a library it has no package for, without installing anything", () => {
      arm64Host({ lib: "libfoo.so.9" });
      fakeApt();
      const r = run(["2.0.0"]).result;
      expect(r).toMatchObject({ action: "failed", reason: "missing-library" });
      expect(r?.detail).toContain("no known package for libfoo.so.9");
      expect(fs.existsSync(aptCalls())).toBe(false);
    });

    it("treats a too-old library as a verify failure, not a missing one", () => {
      const err = "node: /lib/libstdc++.so.6: version 'GLIBCXX_3.4.26' not found (required by node)";
      publish("2.0.0", { nodeBody: `echo "${err}" >&2; exit 1` });
      writeExec(
        path.join(fakeBin, "ldd"),
        `#!/bin/bash\n[ "$1" = "--version" ] && { echo "ldd (GNU libc) 2.39"; exit 0; }\necho "$1: /lib/libstdc++.so.6: version 'GLIBCXX_3.4.26' not found (required by $1)"\necho "\tlibc.so.6 => /lib/libc.so.6 (0x0)"\n`,
      );
      fakeApt();
      const r = run(["2.0.0"]).result;
      expect(r).toMatchObject({ action: "failed", reason: "verify-failed" });
      expect(r?.detail).toContain("GLIBCXX_3.4.26");
      expect(fs.existsSync(aptCalls())).toBe(false);
    });

    it("doesn't start a package install too late in the run", () => {
      arm64Host();
      fakeApt();
      const r = run(["2.0.0"], { SECONDS: "800" }).result;
      expect(r).toMatchObject({ action: "failed", reason: "missing-library" });
      expect(r?.detail).toContain("not enough time left");
      expect(fs.existsSync(aptCalls())).toBe(false);
    });

    it("reports a package install that fails", () => {
      arm64Host();
      fakeApt(true);
      const r = run(["2.0.0"]).result;
      expect(r).toMatchObject({ action: "failed", reason: "missing-library" });
      expect(r?.detail).toContain("installing libatomic1 failed");
      expect(r?.detail).toContain("Unable to locate package");
      expect(fs.readdirSync(vdir())).toEqual([]);
    });
  });

  const noGlibc: [string, string] = ["getconf", `#!/bin/bash\nexit 1\n`];
  it.each<[string, Array<[string, string]>]>([
    ["not-linux", [["uname", `#!/bin/bash\n[ "$1" = "-s" ] && echo Darwin || echo arm64\n`]]],
    ["unsupported-arch", [["uname", `#!/bin/bash\n[ "$1" = "-m" ] && echo riscv64 || echo Linux\n`]]],
    ["musl", [["ldd", `#!/bin/bash\necho "musl libc (x86_64)" >&2\n`], noGlibc]],
    ["no-glibc", [noGlibc]],
    ["old-glibc", [["getconf", `#!/bin/bash\necho "glibc 2.17"\n`]]],
  ])("skips a machine the official build can't serve: %s", (reason, fakes) => {
    publish("2.0.0");
    for (const [tool, body] of fakes) writeExec(path.join(fakeBin, tool), body);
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

  it("never touches the user's ~/.npmrc", () => {
    publish("2.0.0");
    const mine = "//registry.npmjs.org/:_authToken=secret\nprefix=/opt/mine\n";
    fs.writeFileSync(path.join(home, ".npmrc"), mine);
    run(["2.0.0"]);
    expect(fs.readFileSync(path.join(home, ".npmrc"), "utf-8")).toBe(mine);
  });

  it("restores a missing npm prefix in the pinned build on a converged host", () => {
    publish("2.0.0");
    run(["2.0.0"]);
    fs.rmSync(builtinNpmrc("2.0.0"));
    expect(run(["2.0.0"]).result).toMatchObject({ action: "none", detail: "already on pin, npm prefix set" });
    expect(fs.readFileSync(builtinNpmrc("2.0.0"), "utf-8")).toBe(`prefix=${path.join(home, ".local")}\n`);
  });

  it("moves a second hand-placed node aside under a new name instead of overwriting it", () => {
    publish("2.0.0");
    writeExec(path.join(binDir(), "node.pre-pin"), "#!/bin/bash\necho first\n");
    writeExec(path.join(binDir(), "node"), "#!/bin/bash\necho second\n");
    expect(run(["2.0.0"]).result?.action).toBe("installed");
    const asides = fs.readdirSync(binDir()).filter((f) => f.startsWith("node.pre-pin")).sort();
    expect(asides).toHaveLength(2);
    const bodies = asides.map((f) => fs.readFileSync(path.join(binDir(), f), "utf-8"));
    expect(bodies.join("")).toContain("echo first");
    expect(bodies.join("")).toContain("echo second");
  });

  it("installs on a glibc machine even when a musl loader is also installed", () => {
    publish("2.0.0");
    writeExec(path.join(fakeBin, "ldd"), `#!/bin/bash\necho "musl libc (x86_64)" >&2\n`);
    writeExec(path.join(fakeBin, "getconf"), `#!/bin/bash\necho "glibc 2.39"\n`);
    expect(run(["2.0.0"]).result?.action).toBe("installed");
  });

  it("replaces a broken pinned folder that nothing is running", () => {
    publish("2.0.0");
    writeExec(path.join(vdir(), "2.0.0", "bin", "node"), "#!/bin/bash\nexit 1\n");
    expect(run(["2.0.0"]).result?.action).toBe("installed");
    expect(runNode()).toBe("v2.0.0");
  });

  it("leaves a broken pinned folder alone while something is running from it", async () => {
    publish("2.0.0");
    const node = path.join(vdir(), "2.0.0", "bin", "node");
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.copyFileSync("/bin/sleep", node); // runs, but doesn't report v2.0.0
    fs.chmodSync(node, 0o755);
    const child = spawn(node, ["30"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(run(["2.0.0"]).result).toMatchObject({ action: "failed", reason: "verify-failed" });
      expect(fs.existsSync(node)).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("clears staging left by an interrupted run", () => {
    publish("2.0.0");
    fs.mkdirSync(path.join(vdir(), ".partial-2.0.0-99999", "bin"), { recursive: true });
    run(["2.0.0"]);
    expect(fs.readdirSync(vdir())).toEqual(["2.0.0"]);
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
