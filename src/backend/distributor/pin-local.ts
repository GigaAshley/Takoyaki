/**
 * pin-local.ts — Pinned-tool reconcile for the co-located host (the server's
 * own box), where SSH-to-self is off the table (see local-fleet-install.ts
 * for why). Shared by every pinned tool (harness-local.ts, node-local.ts).
 *
 * Two stages:
 *   1. Cheap in-container check through the bind-mounted host home (the
 *      tool's alreadyOnPin): report `action=none` without touching the host's
 *      service manager. This is the path every restart of a converged box
 *      takes.
 *   2. Otherwise the tool's script must run ON THE HOST as the box user, not
 *      in the container (the container's home and filesystem are not the
 *      host's). Ask the host's systemd --user manager — over the same
 *      bind-mounted session bus local-fleet-install.ts already uses for
 *      restart hooks — to start a transient oneshot unit running the script
 *      with a result-file argument. Poll that file through the bind mount
 *      until it appears.
 *
 * busctl must speak to the session bus AS the box user: dbus-daemon refuses
 * root's EXTERNAL auth on another user's bus. The backend already runs as
 * that user in production; when it doesn't (euid 0), the exec drops to the
 * owner of the bind-mounted home.
 *
 * Never throws — every failure becomes an `action=failed` result line so the
 * reconciler's backoff and alerting handle it like a remote failure.
 */
import { execFile as execFileCb } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";

const execFileP = promisify(execFileCb);

/**
 * systemd expands `$VAR`-style references and `$$` in ExecStart arguments
 * set over D-Bus (verified on systemd 255: `${X}` → value/empty, `$$` → `$`;
 * `%` specifiers are NOT expanded). Doubling every `$` makes each argument
 * reach bash byte-for-byte.
 */
export function escapeForSystemdExec(arg: string): string {
  return arg.replace(/\$/g, "$$$$");
}

export interface LocalPinDeps {
  /** Container-side path of the host home (bind mount). */
  localHomeRoot: string;
  /** Host-side path of the same home (what host processes see). */
  hostHomeRoot: string;
  /** Session-bus runtime dir; absent → host-systemd override not enabled. */
  xdgRuntimeDir: string | undefined;
  execFile(
    file: string,
    args: string[],
    opts: { env: NodeJS.ProcessEnv; uid?: number; gid?: number },
  ): Promise<unknown>;
  readFile(p: string): Promise<string>;
  unlink(p: string): Promise<void>;
  lstat(p: string): Promise<{ isSymbolicLink(): boolean; uid: number; gid: number }>;
  readlink(p: string): Promise<string>;
  access(p: string, mode: number): Promise<void>;
  geteuid(): number;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Max wait for the result file (ms). */
  resultTimeoutMs?: number;
  pollIntervalMs?: number;
}

export function defaultLocalPinDeps(): LocalPinDeps {
  return {
    localHomeRoot: process.env.HOME_HOST_DIR || os.homedir(),
    hostHomeRoot: process.env.SKYNET_HOME_MOUNT_SRC || os.homedir(),
    xdgRuntimeDir: process.env.XDG_RUNTIME_DIR,
    execFile: (file, args, opts) => execFileP(file, args, opts),
    readFile: (p) => fs.readFile(p, "utf-8"),
    unlink: (p) => fs.unlink(p),
    lstat: (p) => fs.lstat(p),
    readlink: (p) => fs.readlink(p),
    access: (p, mode) => fs.access(p, mode),
    geteuid: () => (typeof process.geteuid === "function" ? process.geteuid() : -1),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/** What makes the co-located reconcile about one particular tool. */
export interface LocalPinnedTool {
  /** Result-line prefix the tool's script prints (HARNESS_RESULT, NODE_RESULT). */
  resultPrefix: string;
  /** The tool's host script: $1 = pin, $2 = result file. */
  script: string;
  /** Host-side install ceiling (seconds). */
  installTimeoutS: number;
  /** Short name for the work dir (~/.cache/<workDir>) and unit (<workDir>-<nonce>). */
  workDir: string;
  /** Unit description shown by the host's service manager. */
  description(pin: string): string;
  /** Cheap in-container check through the bind mount: already on the pin? */
  alreadyOnPin(pin: string, d: LocalPinDeps): Promise<boolean>;
}

function failLine(prefix: string, pin: string, reason: string, detail: string): string {
  const clean = detail.replace(/[\r\n\t]+/g, " ").slice(0, 300);
  return `${prefix} action=failed wanted=${pin} found=unknown reason=${reason} detail=${clean}`;
}

/** Is `link` (container path) a symlink to exactly `hostTarget`, with the
 *  target executable through the container path `localTarget`? */
export async function linksTo(
  link: string,
  hostTarget: string,
  localTarget: string,
  d: LocalPinDeps,
): Promise<boolean> {
  try {
    const st = await d.lstat(link);
    if (!st.isSymbolicLink()) return false;
    const target = await d.readlink(link);
    if (path.normalize(target) !== path.normalize(hostTarget)) return false;
    await d.access(localTarget, 1); // X_OK
    return true;
  } catch {
    return false;
  }
}

export async function runLocalPinReconcile(
  tool: LocalPinnedTool,
  pin: string,
  d: LocalPinDeps = defaultLocalPinDeps(),
): Promise<string> {
  const prefix = tool.resultPrefix;
  try {
    if (await tool.alreadyOnPin(pin, d)) {
      return `${prefix} action=none wanted=${pin} found=${pin} detail=already on pin`;
    }
    if (!d.xdgRuntimeDir) {
      return failLine(
        prefix,
        pin,
        "no-host-systemd",
        "XDG_RUNTIME_DIR unset — host-systemd compose override not enabled",
      );
    }

    const nonce = `${d.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const rel = path.join(".cache", tool.workDir, `result-${nonce}`);
    const hostResult = path.join(d.hostHomeRoot, rel);
    const localResult = path.join(d.localHomeRoot, rel);
    const unit = `${tool.workDir}-${nonce}.service`;

    const opts: { env: NodeJS.ProcessEnv; uid?: number; gid?: number } = {
      env: { ...process.env, XDG_RUNTIME_DIR: d.xdgRuntimeDir },
    };
    if (d.geteuid() === 0) {
      const home = await d.lstat(d.localHomeRoot);
      opts.uid = home.uid;
      opts.gid = home.gid;
    }

    // StartTransientUnit(name, mode, properties a(sv), aux a(sa(sv))).
    // ExecStart is a(sasb): (path, argv, ignore-failure). `--` stops busctl
    // parsing the script's argv (`-c`) as its own options.
    await d.execFile(
      "busctl",
      [
        "--user",
        "call",
        "--",
        "org.freedesktop.systemd1",
        "/org/freedesktop/systemd1",
        "org.freedesktop.systemd1.Manager",
        "StartTransientUnit",
        "ssa(sv)a(sa(sv))",
        unit,
        "fail",
        "3",
        "Description",
        "s",
        tool.description(pin),
        // Never outlive the result poll: an orphaned run is killed by the
        // host, not left racing the next attempt.
        "RuntimeMaxUSec",
        "t",
        String((tool.installTimeoutS + 60) * 1_000_000),
        "ExecStart",
        "a(sasb)",
        "1",
        "/bin/bash",
        // argv count: /bin/bash -c <script> <$0> <$1=pin> <$2=result file>
        "6",
        "/bin/bash",
        "-c",
        escapeForSystemdExec(tool.script),
        tool.workDir,
        escapeForSystemdExec(pin),
        escapeForSystemdExec(hostResult),
        "false",
        "0",
      ],
      opts,
    );

    const timeoutMs = d.resultTimeoutMs ?? (tool.installTimeoutS + 120) * 1000;
    const pollMs = d.pollIntervalMs ?? 2000;
    const deadline = d.now() + timeoutMs;
    while (d.now() < deadline) {
      try {
        const out = await d.readFile(localResult);
        if (out.includes(`${prefix} `)) {
          await d.unlink(localResult).catch(() => {});
          return out;
        }
      } catch {
        /* not there yet */
      }
      await d.sleep(pollMs);
    }
    return failLine(prefix, pin, "local-timeout", `no result from ${unit} after ${Math.round(timeoutMs / 1000)}s`);
  } catch (err) {
    return failLine(
      prefix,
      pin,
      "local-exec-failed",
      err instanceof Error ? err.message : String(err),
    );
  }
}
