/**
 * node-local.test.ts — Co-located-host Node reconcile: the cheap bind-mount
 * check (all three links + the build's npm prefix), and the shared transient-unit launch
 * carrying the Node script, its own work dir and result prefix.
 */
import { describe, it, expect, vi } from "vitest";
import { runLocalNodeReconcile } from "./node-local.js";
import { NODE_RECONCILE_SCRIPT, parseNodeResult } from "./node-script.js";
import { escapeForSystemdExec, type LocalPinDeps } from "./pin-local.js";

const PIN = "26.14.0";
const LOCAL = "/host-home";
const HOST = "/home/ubuntu";
const VERSIONS = ".local/share/node/versions";

function makeDeps(opts: { links?: Record<string, string>; npmrc?: string } = {}) {
  let clock = 0;
  const files = new Map<string, string>();
  if (opts.npmrc !== undefined) {
    files.set(`${LOCAL}/${VERSIONS}/${PIN}/lib/node_modules/npm/npmrc`, opts.npmrc);
  }
  const links = opts.links ?? {};
  const deps: LocalPinDeps = {
    localHomeRoot: LOCAL,
    hostHomeRoot: HOST,
    xdgRuntimeDir: "/run/user/1000",
    execFile: vi.fn(async () => ({})),
    readFile: vi.fn(async (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return v;
    }),
    unlink: vi.fn(async (p: string) => {
      files.delete(p);
    }),
    lstat: vi.fn(async (p: string) => {
      if (p in links) return { isSymbolicLink: () => true, uid: 1000, gid: 1000 };
      throw new Error("ENOENT");
    }),
    readlink: vi.fn(async (p: string) => {
      if (p in links) return links[p];
      throw new Error("EINVAL");
    }),
    access: vi.fn(async () => undefined),
    geteuid: () => 1000,
    now: () => clock,
    sleep: vi.fn(async (ms: number) => {
      clock += ms;
    }),
    resultTimeoutMs: 10_000,
    pollIntervalMs: 1000,
  };
  return { deps, files };
}

const pinnedLinks = (pin: string) =>
  Object.fromEntries(
    ["node", "npm", "npx"].map((t) => [`${LOCAL}/.local/bin/${t}`, `${HOST}/${VERSIONS}/${pin}/bin/${t}`]),
  );

describe("runLocalNodeReconcile", () => {
  it("reports none from the bind mount when all three links and the npm prefix are in place", async () => {
    const { deps } = makeDeps({ links: pinnedLinks(PIN), npmrc: `prefix=${HOST}/.local\n` });
    const out = await runLocalNodeReconcile(PIN, deps);
    expect(parseNodeResult(out)).toMatchObject({ action: "none", found: PIN });
    expect(deps.execFile).not.toHaveBeenCalled();
    expect(deps.access).toHaveBeenCalledWith(`${LOCAL}/${VERSIONS}/${PIN}/bin/npx`, 1);
  });

  it.each([
    ["npx links elsewhere", { ...pinnedLinks(PIN), [`${LOCAL}/.local/bin/npx`]: "/usr/bin/npx" }, `prefix=${HOST}/.local\n`],
    ["another version", pinnedLinks("24.23.0"), `prefix=${HOST}/.local\n`],
    ["the build's npm prefix points elsewhere", pinnedLinks(PIN), "prefix=/somewhere/else\n"],
    ["the build has no npm config", pinnedLinks(PIN), undefined],
  ])("runs the script on the host when %s", async (_why, links, npmrc) => {
    const { deps, files } = makeDeps({ links, npmrc });
    vi.mocked(deps.execFile).mockImplementation(async (_f, args) => {
      const argv = args.slice(args.indexOf("a(sasb)") + 4);
      files.set(argv[5].replace(HOST, LOCAL), `NODE_RESULT action=relinked wanted=${PIN} found=24.23.0 detail=ok\n`);
      return {};
    });
    const out = await runLocalNodeReconcile(PIN, deps);
    expect(parseNodeResult(out)).toMatchObject({ action: "relinked" });

    const args = vi.mocked(deps.execFile).mock.calls[0][1];
    const argv = args.slice(args.indexOf("a(sasb)") + 4);
    expect(argv[2]).toBe(escapeForSystemdExec(NODE_RECONCILE_SCRIPT));
    expect(argv[3]).toBe("fleet-node");
    expect(argv[4]).toBe(PIN);
    expect(argv[5]).toMatch(new RegExp(`^${HOST}/\\.cache/fleet-node/result-`));
    expect(args.find((a) => a.startsWith("fleet-node-"))).toMatch(/\.service$/);
    expect(args).toContain(`Fleet Node pin reconcile (${PIN})`);
  });

  it("fails with a NODE_RESULT line when the host service manager isn't reachable", async () => {
    const { deps } = makeDeps();
    deps.xdgRuntimeDir = undefined;
    expect(parseNodeResult(await runLocalNodeReconcile(PIN, deps))).toMatchObject({
      action: "failed",
      reason: "no-host-systemd",
    });
  });

  it("times out into a NODE_RESULT failure when no result appears", async () => {
    const { deps } = makeDeps();
    expect(parseNodeResult(await runLocalNodeReconcile(PIN, deps))).toMatchObject({
      action: "failed",
      reason: "local-timeout",
    });
  });
});
