/**
 * Phase 118 Plan 118-01 (D-04, D-16, D-17, D-19, D-20, D-21, D-22):
 * SFTP-backed workspace CRUD router.
 *
 * Delivers 9 REST endpoints under /workspace (mounted in database.ts):
 *   POST   /list           — directory listing
 *   POST   /read-file      — stat + readFile (cap 2 MB)
 *   PUT    /write-file     — atomic write (tmp+rename)
 *   DELETE /entry          — unlink a file or link; a folder goes with everything in it
 *   POST   /rename         — sftp.rename (both paths validated)
 *   POST   /mkdir          — sftp.mkdir (exists → 409 already_exists)
 *   POST   /create-file    — createWriteStream flags "wx" (exists → 409 already_exists)
 *   POST   /upload         — multer memoryStorage, SFTP createWriteStream + rename
 *   GET    /download       — streamed with Range (cap 10 GiB); attachment, or
 *                             inline for safe types with `inline=1`
 *
 * Every endpoint enforces the 9-step chain:
 *   1. Body/query validation → 400 invalid_body
 *   2. extractTarget(body) → identity default, role when kind="role",
 *        project when kind="project", the host's home folder when kind="host"
 *        (admins only — guardHostTarget → 403 permission_denied)
 *        → 400 invalid_identity_key / invalid_role_slug / invalid_project_slug
 *   3. Static traversal check → 400 path_traversal
 *   4. resolveHostById(hostId, userId) → 404 unknown_host
 *   5. permissionManager.canAccessHost(userId, hostId, "read"|"write") → 403 permission_denied
 *   6. withConnection → openSftp → sftpRealpath(".")  (tilde expansion — SFTP is tilde-blind)
 *   7. Build workspaceRoot via buildTargetRoot(homeDir, target) + absolutePath
 *   8. Post-realpath re-check (symlink escape + FORBIDDEN_PATH_RE), and on
 *      mutating routes the reserved-file check (409 reserved_file)
 *   9. SFTP operation
 *  10. Catch → { error: classifyErrorToClass(err) } — NEVER err.message (T-40-05)
 *
 * D-04 (blind stance): imports contain zero agent-notification subsystems.
 * No agent-facing side effects on any success path.
 */

import express from "express";
import { guardInstanceWideRoleWrite } from "../../instance-wide/role-guard.js";
import { guardSharedLimit } from "../../instance-wide/limit-guard.js";
import type { Request, Response } from "express";
import multer from "multer";
import { AuthManager } from "../../utils/auth-manager.js";
import { PermissionManager } from "../../utils/permission-manager.js";
import { sshLogger } from "../../utils/logger.js";
import { withConnection, hostPoolKey } from "../../ssh/ssh-connection-pool.js";
import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { acquireHostSlot, getHostSemaphore } from "../../ssh/host-semaphore-registry.js";
import { resolveHostById } from "../../ssh/host-resolver.js";
import { IDENTITY_KEY_RE, PROJECT_SLUG_RE } from "../../claude-session/identity-artifact-reader.js";
import { liveIdentityShellTest } from "../../claude-session/archived-identity.js";
import { sendSftpFile } from "../../utils/sftp-file-response.js";
import { callerIsAdmin } from "../../instance-wide/admin.js";
import type { Readable } from "node:stream";
import { posix } from "node:path";
import type { Client as SSHClientType } from "ssh2";
import { ABSENT, fileVersion, isExpect, saveFileAtTurn, type SaveAnswer } from "../../fleet-change/file-save.js";
import { execCommand } from "../../ssh/tmux-helper.js";

/* ------------------------------------------------------------------------ */
/*  Target: identity workspace, role folder, or project folder              */
/*                                                                          */
/*  Every /workspace endpoint accepts an identityKey (default), a roleSlug  */
/*  (kind: "role") or a projectSlug (kind: "project"). They resolve to      */
/*  ~/fleet/identities/<key>/workspace, ~/fleet/roles/<slug> and            */
/*  ~/fleet/projects/<slug>. Everything else — SFTP realpath, symlink-escape */
/*  defense, RBAC, error classification — is identical.                     */
/* ------------------------------------------------------------------------ */

/** Role-slug validator — mirrors PROJECT_SLUG_RE/APP_SLUG_RE shape. Kebab-case only. */
export const ROLE_SLUG_RE = /^[a-z0-9-]{1,64}$/;

export type TargetSpec =
  | { kind: "identity"; identityKey: string }
  // An archived agent's workspace — view-only; every write endpoint refuses it.
  | { kind: "archived-identity"; identityKey: string }
  | { kind: "role"; roleSlug: string }
  | { kind: "project"; projectSlug: string }
  // The whole home folder of the account the host's login signs in as —
  // admin-only (guardHostTarget), and only on the routes that opt in.
  | { kind: "host" };

type ExtractTargetResult =
  | { ok: true; target: TargetSpec }
  | {
      ok: false;
      error: "invalid_body" | "invalid_identity_key" | "invalid_role_slug" | "invalid_project_slug";
    };

/**
 * Read identityKey (kind="identity" or absent), roleSlug (kind="role") or
 * projectSlug (kind="project") from a request body / query. Called once per
 * endpoint after the base-field shape check. Absent-kind path is
 * byte-identical to the legacy identityKey-only behavior.
 */
export function extractTarget(
  body: Record<string, unknown>,
  opts: { allowHost?: boolean } = {},
): ExtractTargetResult {
  const kind = body.kind;
  if (kind === "host") {
    return opts.allowHost ? { ok: true, target: { kind: "host" } } : { ok: false, error: "invalid_body" };
  }
  if (kind === "role") {
    if (typeof body.roleSlug !== "string") return { ok: false, error: "invalid_body" };
    if (!ROLE_SLUG_RE.test(body.roleSlug)) return { ok: false, error: "invalid_role_slug" };
    return { ok: true, target: { kind: "role", roleSlug: body.roleSlug } };
  }
  if (kind === "project") {
    if (typeof body.projectSlug !== "string") return { ok: false, error: "invalid_body" };
    // `archive` is the archived-projects folder, not a project.
    if (!PROJECT_SLUG_RE.test(body.projectSlug) || body.projectSlug === "archive") {
      return { ok: false, error: "invalid_project_slug" };
    }
    return { ok: true, target: { kind: "project", projectSlug: body.projectSlug } };
  }
  if (kind !== undefined && kind !== "identity" && kind !== "archived-identity") return { ok: false, error: "invalid_body" };
  if (typeof body.identityKey !== "string") return { ok: false, error: "invalid_body" };
  if (!IDENTITY_KEY_RE.test(body.identityKey)) return { ok: false, error: "invalid_identity_key" };
  if (kind === "archived-identity") {
    return { ok: true, target: { kind: "archived-identity", identityKey: body.identityKey } };
  }
  return { ok: true, target: { kind: "identity", identityKey: body.identityKey } };
}

function buildTargetRoot(homeDir: string, target: TargetSpec): string {
  if (target.kind === "host") {
    // A login whose home is "/" isn't a home folder; refuse rather than root
    // the explorer at the whole filesystem.
    if (posix.normalize(homeDir) === "/") throw new Error("path_forbidden");
    return homeDir;
  }
  if (target.kind === "role") return `${homeDir}/fleet/roles/${target.roleSlug}`;
  if (target.kind === "project") return `${homeDir}/fleet/projects/${target.projectSlug}`;
  // An archived agent's root is decided on the host (settleTargetRoot) —
  // never from the request alone.
  if (target.kind === "archived-identity") throw new Error("path_forbidden");
  return `${homeDir}/fleet/identities/${target.identityKey}/workspace`;
}

/**
 * A whole-host target is for admins only. Responds 403 and returns false for
 * anyone else; every other target passes straight through.
 */
export async function guardHostTarget(
  res: Response,
  userId: string,
  target: TargetSpec,
): Promise<boolean> {
  if (target.kind !== "host") return true;
  if (await callerIsAdmin(userId)) return true;
  sshLogger.warn("workspace host target refused for non-admin", {
    operation: "workspace_host_target_refused",
    userId,
  });
  res.status(403).json({ error: "permission_denied" });
  return false;
}

/**
 * The file at the top of a target folder that has its own editor tab and must
 * never be touched through the Files tab: `<slug>.md` for a role, `project.md`
 * for a project. Identity workspaces have none.
 */
export function reservedRootFileName(target: TargetSpec): string | null {
  if (target.kind === "role") return `${target.roleSlug}.md`;
  if (target.kind === "project") return "project.md";
  return null;
}

/**
 * Throws `reserved_file` when any of the given absolute paths is the target's
 * reserved root file. Callers pass every path the operation would create,
 * overwrite, move or remove — both the lexical path (parent realpath +
 * basename) and, where the entry exists, its realpath (null when it doesn't),
 * so a symlink pointing at the reserved file is caught too.
 */
function assertNotReserved(paths: (string | null)[], workspaceRoot: string, target: TargetSpec): void {
  const name = reservedRootFileName(target);
  if (!name) return;
  // Case-insensitive: on a case-insensitive host filesystem PROJECT.md is project.md.
  const reserved = `${workspaceRoot}/${name}`.toLowerCase();
  if (paths.some((p) => p !== null && posix.normalize(p).replace(/\/$/, "").toLowerCase() === reserved)) {
    throw new Error("reserved_file");
  }
}

/** Lexical path of `absolutePath` re-rooted onto its parent's realpath. */
function underResolvedParent(resolvedParent: string, absolutePath: string): string {
  const name = absolutePath.substring(absolutePath.lastIndexOf("/") + 1);
  // An empty name would make this the parent folder itself.
  if (name === "" || name === "." || name === "..") throw new Error("path_traversal");
  return `${resolvedParent}/${name}`;
}

/**
 * The entry itself (its parent's realpath + its own name) and whether it is a
 * shortcut. A shortcut is acted on as itself, wherever it leads — even nowhere.
 */
async function entryItself(
  sftp: SftpLike,
  absolutePath: string,
  workspaceRoot: string,
): Promise<{ entryPath: string; isLink: boolean }> {
  const resolvedParent = await sftpRealpath(sftp, posix.dirname(absolutePath));
  assertResolvedUnderRoot(resolvedParent, workspaceRoot);
  if (FORBIDDEN_PATH_RE.test(resolvedParent)) throw new Error("path_forbidden");
  const entryPath = underResolvedParent(resolvedParent, absolutePath);
  const st = await sftpLstat(sftp, entryPath);
  return { entryPath, isLink: st.isSymbolicLink() };
}

/** realpath of an entry that may not exist yet; null when it doesn't. */
async function realpathIfExists(sftp: SftpLike, p: string): Promise<string | null> {
  try {
    return await sftpRealpath(sftp, p);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/*  What the machine owns                                                    */
/* ------------------------------------------------------------------------ */

/** The marker files the machine uses for pending moves and archives, pins (and its change locks). */
const MACHINE_MARKERS = new Set([
  ".move-requested",
  ".move-failed",
  ".archive-requested",
  ".archiving",
  ".unarchive-requested",
  ".unarchive-refused",
  ".unarchive-reactivate",
  ".unarchive-finishing",
  ".unarchive-banner",
  ".change-lock",
  ".create-lock",
  ".compact-queued",
  ".compacting",
  ".not-carried-out",
  ".pinned",
  ".pinned-by",
]);
/** An archived app's stashed service units. */
const UNIT_STASH_RE = /^app-[^/]+\.archived$/;

/** Where apps' folders are, relative to the home folder ("*": any one name). */
const APP_FOLDER_PATTERNS: readonly (readonly string[])[] = [
  ["fleet", "apps", "*"],
  ["fleet", "apps-archive", "*"],
  ["fleet", "projects", "*", "apps", "*"],
  ["fleet", "projects", "archive", "*", "apps", "*"],
  ["fleet", "identities", "*", "apps", "*"],
  ["fleet", "identities-archive", "*", "apps", "*"],
];

function underHome(p: string, homeDir: string): string[] | null {
  const n = posix.normalize(p).replace(/\/$/, "");
  if (n === homeDir) return [];
  if (!n.startsWith(homeDir + "/")) return null;
  return n.slice(homeDir.length + 1).split("/");
}

/**
 * Refuse (`machine_file`) touching what the machine itself runs on from a Files tab:
 * creating, changing, renaming or removing a marker file or anything in the front door's
 * own folder; and, for `remove` (delete, or rename/move away), an app's folder, the
 * folder holding a project's apps, or any folder those sit in. Files inside an app can
 * still be opened and edited.
 */
export function assertNotMachineOwned(op: "remove" | "create", paths: (string | null)[], homeDir: string): void {
  for (const p of paths) {
    if (p === null) continue;
    const segs = underHome(p, homeDir);
    if (segs === null) continue;
    const name = segs[segs.length - 1] ?? "";
    if (MACHINE_MARKERS.has(name) || UNIT_STASH_RE.test(name) || (segs[0] === "fleet" && segs[1] === ".changes")) {
      throw new Error("machine_file");
    }
    if (op !== "remove") continue;
    const holdsAnApp = APP_FOLDER_PATTERNS.some(
      (pat) => segs.length <= pat.length && segs.every((seg, i) => pat[i] === "*" || pat[i] === seg),
    );
    if (holdsAnApp) throw new Error("machine_file");
  }
}

function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** A save's answer, as the Files tab's routes give it. */
function sendSaveAnswer(res: Response, saved: SaveAnswer): void {
  if (saved.ok === true) {
    res.status(200).json({ ok: true, version: saved.version });
    return;
  }
  const error =
    saved.code === "changed" ? "file_changed"
    : saved.code === "exists" ? "file_exists"
    : saved.code === "pending" ? "still_saving"
    : saved.code === "updating" ? "machine_updating"
    : saved.code === "not_found" ? "not_found"
    : saved.code === "not_a_file" ? "not_a_file"
    : saved.code === "bad_request" ? "path_forbidden"
    : saved.code === "being_archived" ? "being_archived"
    : saved.code === "machine_file" ? "machine_file"
    : saved.code === "unreadable" ? "host_unreachable"
    : "save_refused";
  if (error === "save_refused") {
    sshLogger.warn("workspace save refused by the machine", { operation: "workspace_save_refused", code: saved.code, reason: saved.error });
  }
  res.status(saved.status).json({ error, ...(saved.version !== undefined ? { version: saved.version } : {}) });
}

/** A project's own file (reached from the admin's whole-machine browser): its member list is
 *  the machine's, as in the project window. */
function isProjectFile(homePath: string): boolean {
  return /^fleet\/projects\/[a-z0-9-]{1,64}\/project\.md$/.test(homePath);
}

/** A save waits its turn at the machine's front door: longer than other Files-tab work. */
const SAVE_OP_TIMEOUT_MS = 35_000;

/* ------------------------------------------------------------------------ */
/*  Constants                                                               */
/* ------------------------------------------------------------------------ */

/** Max bytes for inline read-file response (2 MB). */
const MAX_READ_BYTES = 2_000_000;

/** Max bytes for the download endpoint. It streams (fixed ~64 KiB buffer),
 * so this is a wrong-path sanity ceiling, matching GET /file/:host/*. */
const MAX_DOWNLOAD_BYTES = 10 * 1024 ** 3; // 10 GiB

/** Max bytes for upload (50 MB via multer limits + nginx client_max_body_size). */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** SSH connect timeout for connectOneShot (ms). */
const SSH_CONNECT_TIMEOUT_MS = 5_000;

/** Whole-operation SFTP timeout (ms). */
const SFTP_OP_TIMEOUT_MS = 8_000;

/**
 * Forbidden-path regex — applied at BOTH the pre-SSH boundary AND inside
 * the SFTP callback (against sftp.realpath resolved target) to close the
 * T-78-07 symlink-escape gap.
 */
const FORBIDDEN_PATH_RE = /^\/(proc|sys|dev)(\/|$)/;

/* ------------------------------------------------------------------------ */
/*  Wire-up: auth middleware + permission manager                           */
/* ------------------------------------------------------------------------ */

const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();
const permissionManager = PermissionManager.getInstance();

/* ------------------------------------------------------------------------ */
/*  Dedicated multer instance (Pitfall 6 — NOT the .sqlite-filtered         */
/*  global upload from database.ts)                                         */
/* ------------------------------------------------------------------------ */

const workspaceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

/* ------------------------------------------------------------------------ */
/*  SFTP duck type + promise wrappers                                        */
/*  (copied from pretty-view-fetch-host-file.ts + extended for workspace)   */
/* ------------------------------------------------------------------------ */

type SftpLike = {
  end?(): void;
  realpath(p: string, cb: (err: Error | null, resolved: string) => void): void;
  stat(
    p: string,
    cb: (
      err: (Error & { code?: number }) | null,
      stats?: { size: number; mtime?: number; isFile: () => boolean; isDirectory: () => boolean },
    ) => void,
  ): void;
  readlink(p: string, cb: (err: Error | null, target: string) => void): void;
  readFile(p: string, cb: (err: Error | null, data: Buffer) => void): void;
  createReadStream(p: string, options?: { start?: number; end?: number }): Readable;
  readdir(
    p: string,
    cb: (err: Error | null, list: SftpEntry[]) => void,
  ): void;
  mkdir(p: string, cb: (err: Error | null) => void): void;
  unlink(p: string, cb: (err: Error | null) => void): void;
  rmdir(p: string, cb: (err: Error | null) => void): void;
  lstat(
    p: string,
    cb: (
      err: Error | null,
      stats?: { isDirectory: () => boolean; isSymbolicLink: () => boolean },
    ) => void,
  ): void;
  rename(from: string, to: string, cb: (err: Error | null) => void): void;
  // OpenSSH posix-rename@openssh.com extension — atomic rename that
  // OVERWRITES the destination if it exists. Standard SFTP rename fails
  // with SSH_FX_FAILURE when the target already exists, which broke
  // sftpWriteBuffer's tmp+rename flow for saves over an existing file
  // (Wave 4 UAT round 2).
  ext_openssh_rename(from: string, to: string, cb: (err: Error | null) => void): void;
  createWriteStream(
    p: string,
    opts?: { flags?: string },
  ): NodeJS.WritableStream & {
    on(event: "close", cb: () => void): NodeJS.WritableStream;
    on(event: "error", cb: (err: Error) => void): NodeJS.WritableStream;
  };
};

type SftpEntry = {
  filename: string;
  attrs: {
    size: number;
    mtime: number;
    mode: number;
    isFile: () => boolean;
    isDirectory: () => boolean;
    isSymbolicLink: () => boolean;
  };
};

function openSftp(sshConn: SSHClientType): Promise<SftpLike> {
  return new Promise((resolve, reject) => {
    (
      sshConn as unknown as {
        sftp: (cb: (err: Error | null, sftp: SftpLike) => void) => void;
      }
    ).sftp((err, sftp) => {
      if (err) return reject(err);
      resolve(sftp);
    });
  });
}

/** Open an SFTP session for `fn` and close it afterwards. Each session is a
 * channel on a pooled SSH connection; sshd caps channels per connection
 * (MaxSessions), so sessions left open make later requests on that
 * connection fail. */
async function withSftp<T>(
  sshConn: SSHClientType,
  fn: (sftp: SftpLike) => Promise<T>,
): Promise<T> {
  const sftp = await openSftp(sshConn);
  try {
    return await fn(sftp);
  } finally {
    try {
      sftp.end?.();
    } catch {
      // best-effort
    }
  }
}

function sftpRealpath(sftp: SftpLike, p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(p, (err, resolved) => {
      if (err) return reject(err);
      resolve(resolved);
    });
  });
}

function sftpStat(
  sftp: SftpLike,
  p: string,
): Promise<{ size: number; mtime?: number; isFile: () => boolean; isDirectory: () => boolean }> {
  return new Promise((resolve, reject) => {
    sftp.stat(p, (err, stats) => {
      if (err || !stats) return reject(err ?? new Error("stat failed"));
      resolve(stats);
    });
  });
}

/**
 * Shell word for an archived agent's workspace root, decided by the remote
 * shell the same way as settleTargetRoot: the live folder if it exists, else
 * the archived one. The key is IDENTITY_KEY_RE-checked (no shell-special
 * characters).
 */
export function archivedIdentityRootShellWord(identityKey: string): string {
  if (!IDENTITY_KEY_RE.test(identityKey)) throw new Error("invalid identity key");
  return (
    `"$(if ${liveIdentityShellTest(identityKey)}; then printf '%s' "$HOME/fleet/identities/${identityKey}/workspace"; ` +
    `else printf '%s' "$HOME/fleet/identities-archive/${identityKey}/workspace"; fi)"`
  );
}

/**
 * The target's root, decided on the host. For an archived agent's view-only
 * window the server checks where the agent actually is: its live folder wins
 * (an un-archive has moved it back), otherwise its archived folder. The
 * request only says "the archived view"; it never picks the folder.
 */
async function settleTargetRoot(sftp: SftpLike, homeDir: string, target: TargetSpec): Promise<string> {
  if (target.kind !== "archived-identity") return buildTargetRoot(homeDir, target);
  // Live = the live folder holds the agent's identity file (a bare folder
  // never counts).
  const live = `${homeDir}/fleet/identities/${target.identityKey}`;
  const isFile = (p: string) => sftpStat(sftp, p).then((st) => st.isFile(), () => false);
  const isLive = (await isFile(`${live}/${target.identityKey}.md`)) || (await isFile(`${live}/identity.md`));
  return isLive ? `${live}/workspace` : `${homeDir}/fleet/identities-archive/${target.identityKey}/workspace`;
}

function sftpReadFile(sftp: SftpLike, p: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.readFile(p, (err, data) => {
      if (err) return reject(err);
      resolve(data);
    });
  });
}

function sftpReaddir(sftp: SftpLike, p: string): Promise<SftpEntry[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(p, (err, list) => {
      if (err) return reject(err);
      resolve(list.filter((e) => e.filename !== "." && e.filename !== ".."));
    });
  });
}

function sftpMkdir(sftp: SftpLike, p: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(p, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function sftpUnlink(sftp: SftpLike, p: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(p, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

function sftpLstat(
  sftp: SftpLike,
  p: string,
): Promise<{ isDirectory: () => boolean; isSymbolicLink: () => boolean }> {
  return new Promise((resolve, reject) => {
    sftp.lstat(p, (err, stats) => {
      if (err || !stats) return reject(err ?? new Error("lstat failed"));
      resolve(stats);
    });
  });
}

/** DELETE /entry's whole-operation timeout — longer than other routes so a big
 * folder tree has time to go, still under nginx's 15s proxy_read_timeout on /workspace. */
const DELETE_OP_TIMEOUT_MS = 13_000;

/**
 * Remove a folder and everything in it with one `rm -rf` on the host — an
 * SFTP walk is a round trip per entry, far too slow for a big tree. rm never
 * follows symlinks inside the tree.
 */
function removeTree(client: SSHClientType, absolutePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const quoted = "'" + absolutePath.replace(/'/g, "'\\''") + "'";
    client.exec(`rm -rf -- ${quoted}`, (err, stream) => {
      if (err) return reject(err);
      let stderr = "";
      stream.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 2000) stderr += d.toString();
      });
      stream.on("data", () => {});
      stream.on("close", (code: number | null) => {
        if (code === 0) return resolve();
        // rm's stderr carries "Permission denied" etc., which the classifiers read.
        reject(new Error(`rm exited ${code ?? "without a code"}: ${stderr.trim()}`));
      });
    });
  });
}

function sftpRename(sftp: SftpLike, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(from, to, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });
}

/**
 * Create an empty file using "wx" (fail if exists → already_exists).
 */
function sftpCreateEmpty(sftp: SftpLike, absolutePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const stream = sftp.createWriteStream(absolutePath, { flags: "wx" });
    let errored = false;
    stream.on("error", (err) => {
      errored = true;
      reject(err);
    });
    stream.on("close", () => {
      if (!errored) resolve();
    });
    stream.end();
  });
}

/* ------------------------------------------------------------------------ */
/*  runWithAbort (copied from pretty-view-fetch-host-file.ts verbatim)     */
/* ------------------------------------------------------------------------ */

export function runWithAbort<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    task().then(
      (v) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/* ------------------------------------------------------------------------ */
/*  Path helpers                                                            */
/* ------------------------------------------------------------------------ */

type WorkspaceEntry = {
  name: string;
  type: "file" | "directory" | "symlink";
  size: number | null;
  mtimeMs: number;
  path: string;
  /** Shortcuts only: where it leads. */
  link?: LinkInfo;
};

/** Where a shortcut (symlink) leads, as the Files tab shows it. */
export type LinkInfo = {
  /** The path it points to on the machine, "~/…" under the home folder. */
  target: string;
  /** What is there: a folder, a file, something else, nothing, a loop of
   *  shortcuts, or something the login can't look at. */
  points: "directory" | "file" | "other" | "missing" | "loop" | "unreadable";
  /** The target's path from the area's root when it is inside the area ("" for
   *  the root itself); null otherwise. */
  inside: string | null;
  /** The target's size, for a file inside the area; null otherwise. */
  size: number | null;
};

/**
 * Static pre-SFTP traversal check. Rejects relativePath with .. segments
 * in any form before any SFTP call is made.
 */
export function validateRelativePath(p: string): void {
  if (
    p.includes("/../") ||
    p.startsWith("../") ||
    p === ".." ||
    p.endsWith("/..") ||
    p.includes("/./") ||
    p.endsWith("/.")
  ) {
    throw new Error("path_traversal");
  }
}

/**
 * Build absolutePath from workspaceRoot + relativePath. Never produces a
 * double-slash; handles empty relativePath correctly.
 */
function buildAbsolutePath(workspaceRoot: string, relativePath: string): string {
  // Empty segments ("a//b", a trailing "/") are dropped: a path ending in "/"
  // must never stand for its parent folder.
  const clean = relativePath.split("/").filter((seg) => seg !== "").join("/");
  if (!clean) return workspaceRoot;
  return `${workspaceRoot}/${clean}`;
}

/**
 * Post-realpath assertion: resolved must be workspaceRoot itself or be
 * strictly under workspaceRoot/. Closes symlink escape (T-118-04).
 */
function assertResolvedUnderRoot(resolved: string, workspaceRoot: string): void {
  if (resolved !== workspaceRoot && !resolved.startsWith(workspaceRoot + "/")) {
    throw new Error("path_traversal");
  }
}

/** SFTP status code (draft-ietf-secsh-filexfer). A loop comes back as "no such file", like a missing target. */
const SFTP_PERMISSION_DENIED = 3;

/** Shortcuts described at once: a folder of hundreds (a package tree) must not flood the SFTP session. */
const LINK_LOOKUP_CONCURRENCY = 16;

/** `fn` over `items`, at most `limit` running at once; results in input order. */
async function mapLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Most shortcut hops followed before calling it a loop (Linux gives up at 40). */
const MAX_LINK_HOPS = 40;

/**
 * A shortcut whose target can't be found: walk the chain of shortcuts one
 * hop at a time to tell a loop from a target that isn't there.
 */
async function missingOrLoop(sftp: SftpLike, linkPath: string): Promise<"missing" | "loop"> {
  const seen = new Set<string>();
  let at = linkPath;
  for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
    if (seen.has(at)) return "loop";
    seen.add(at);
    const st = await sftpLstat(sftp, at).catch(() => null);
    if (st === null || !st.isSymbolicLink()) return "missing";
    const raw = await sftpReadlink(sftp, at).catch(() => null);
    if (raw === null) return "missing";
    // Relative targets count from the folder the shortcut really sits in.
    const dir = (await realpathIfExists(sftp, posix.dirname(at))) ?? posix.dirname(at);
    at = posix.resolve(dir, raw);
  }
  return "loop";
}

function sftpReadlink(sftp: SftpLike, p: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.readlink(p, (err, target) => {
      if (err) return reject(err);
      resolve(target);
    });
  });
}

function homeRelative(p: string, homeDir: string): string {
  if (p === homeDir) return "~";
  return p.startsWith(homeDir + "/") ? `~${p.slice(homeDir.length)}` : p;
}

/**
 * Work out where the shortcut at `linkPath` leads. Never throws: a shortcut
 * that can't be followed is described, not refused. Returns the description and
 * the target's modified time (ms) when the target is inside the area, else 0.
 */
async function describeLink(
  sftp: SftpLike,
  linkPath: string,
  workspaceRoot: string,
  homeDir: string,
): Promise<{ link: LinkInfo; mtimeMs: number }> {
  const raw = await sftpReadlink(sftp, linkPath).catch(() => null);
  const lexical = raw === null ? null : posix.resolve(posix.dirname(linkPath), raw);
  let points: LinkInfo["points"];
  let mtime = 0;
  let size = 0;
  try {
    const st = await sftpStat(sftp, linkPath);
    points = st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";
    mtime = st.mtime ?? 0;
    size = st.size;
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    points = code === SFTP_PERMISSION_DENIED ? "unreadable" : await missingOrLoop(sftp, linkPath);
  }
  const resolved = points === "missing" || points === "loop" ? null : await realpathIfExists(sftp, linkPath);
  const inside =
    resolved === null || FORBIDDEN_PATH_RE.test(resolved)
      ? null
      : resolved === workspaceRoot
        ? ""
        : resolved.startsWith(workspaceRoot + "/")
          ? resolved.slice(workspaceRoot.length + 1)
          : null;
  const where = resolved ?? lexical ?? linkPath;
  return {
    link: {
      target: homeRelative(where, homeDir),
      points,
      inside,
      size: inside !== null && points === "file" ? size : null,
    },
    mtimeMs: inside !== null ? mtime * 1000 : 0,
  };
}

/** How long a search may spend describing the shortcuts it found. */
const SEARCH_LINKS_TIME_LIMIT_MS = 3_000;

/**
 * Describe shortcuts found by a search (paths from the area's root). Opens its
 * own SFTP session on `client`; any shortcut it can't describe is left out.
 */
export async function describeSearchLinks(
  client: SSHClientType,
  target: TargetSpec,
  relativePaths: string[],
): Promise<Map<string, { link: LinkInfo; mtimeMs: number }>> {
  const out = new Map<string, { link: LinkInfo; mtimeMs: number }>();
  if (relativePaths.length === 0) return out;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Bounded: the search's own results must never wait on describing its shortcuts.
    const timeUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("describe_timeout")), SEARCH_LINKS_TIME_LIMIT_MS);
    });
    const describeAll = withSftp(client, async (sftp) => {
      const homeDir = await sftpRealpath(sftp, ".");
      const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
      await mapLimited(relativePaths, LINK_LOOKUP_CONCURRENCY, async (rel) => {
        out.set(rel, await describeLink(sftp, buildAbsolutePath(workspaceRoot, rel), workspaceRoot, homeDir));
      });
    });
    describeAll.catch(() => {}); // a late failure after the time limit is already logged as a timeout
    await Promise.race([timeUp, describeAll]);
  } catch (err) {
    // The results still show; these shortcuts just go undescribed.
    sshLogger.warn("workspace search: shortcuts not described", {
      operation: "workspace_search_links",
      targetKind: target.kind,
      links: relativePaths.length,
      described: out.size,
      errorName: err instanceof Error ? err.name : "unknown",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  } finally {
    clearTimeout(timer);
  }
  // A copy: lookups still running after the time limit can't change what was answered.
  return new Map(out);
}

/* ------------------------------------------------------------------------ */
/*  Error classification helpers                                            */
/*  (extended from pretty-view-fetch-host-file.ts to add workspace classes) */
/* ------------------------------------------------------------------------ */

export function classifyErrorToStatus(err: unknown): number {
  const name = err instanceof Error ? err.name : "unknown";
  const msg = err instanceof Error ? err.message : "";
  if (name === "AbortError") return 504;
  if (name === "SshPoolBusyError") return 503;
  if (msg === "invalid_body") return 400;
  if (msg === "invalid_identity_key") return 400;
  if (msg === "path_traversal") return 400;
  if (msg === "path_forbidden") return 400;
  if (msg === "path_must_be_absolute") return 400;
  if (msg === "not_a_file") return 400;
  if (msg === "not_a_directory") return 400;
  if (msg === "unknown_host") return 404;
  if (msg === "permission_denied") return 403;
  if (msg === "too_large") return 413;
  if (msg === "already_exists") return 409;
  if (msg === "not_empty") return 409;
  if (msg === "reserved_file") return 409;
  if (msg === "machine_file") return 409;
  // SSH2 ENOTEMPTY — recognise by descriptive message text only. SSH_FX_FAILURE
  // (code 4) is a generic-failure bucket used for many unrelated errors (write
  // failures, quota, transient SFTP issues), so a bare `code === 4` match
  // mis-attributed everything under it to "not empty". Trust the msg regex.
  if (/ENOTEMPTY|Directory not empty/i.test(msg)) return 409;
  // EEXIST → already_exists
  if (/EEXIST|already exists/i.test(msg)) return 409;
  if (msg.includes("ENOENT") || msg.includes("No such file")) return 404;
  if (msg.includes("Permission") || msg.includes("EACCES")) return 403;
  return 502;
}

export function classifyErrorToClass(err: unknown): string {
  const name = err instanceof Error ? err.name : "unknown";
  const msg = err instanceof Error ? err.message : "";
  if (name === "AbortError") return "ssh_timeout";
  if (name === "SshPoolBusyError") return "host_busy";
  if (
    msg === "invalid_body" ||
    msg === "invalid_identity_key" ||
    msg === "path_traversal" ||
    msg === "path_forbidden" ||
    msg === "path_must_be_absolute" ||
    msg === "not_a_file" ||
    msg === "not_a_directory" ||
    msg === "unknown_host" ||
    msg === "permission_denied" ||
    msg === "too_large" ||
    msg === "already_exists" ||
    msg === "not_empty" ||
    msg === "reserved_file" ||
    msg === "machine_file"
  ) {
    return msg;
  }
  // SSH2 ENOTEMPTY — see classifyErrorToStatus above for why we do NOT
  // trust a bare `code === 4` here.
  if (/ENOTEMPTY|Directory not empty/i.test(msg)) return "not_empty";
  // EEXIST → already_exists
  if (/EEXIST|already exists/i.test(msg)) return "already_exists";
  if (msg.includes("ENOENT") || msg.includes("No such file")) return "not_found";
  if (msg.includes("Permission") || msg.includes("EACCES")) return "permission_denied";
  return "host_unreachable";
}

/* ------------------------------------------------------------------------ */
/*  Router                                                                  */
/* ------------------------------------------------------------------------ */

/* ------------------------------------------------------------------------ */
/*  Reading one file — shared by /read-file, /download and Files-tab file   */
/*  addresses (a file opened in its own pane from a Files tab).             */
/* ------------------------------------------------------------------------ */

type WorkspaceReadAccess =
  | { ok: true; host: NonNullable<Awaited<ReturnType<typeof resolveHostById>>> }
  | { ok: false; status: number; error: string };

/** The machine behind `hostId`, when this user may read from it. */
async function workspaceReadAccess(userId: string, hostId: number): Promise<WorkspaceReadAccess> {
  const host = await resolveHostById(hostId, userId);
  if (!host) return { ok: false, status: 404, error: "unknown_host" };
  const accessInfo = await permissionManager.canAccessHost(userId, hostId, "read");
  if (!accessInfo.hasAccess) return { ok: false, status: 403, error: "permission_denied" };
  return { ok: true, host };
}

/**
 * The real path of a file inside a target's folder, checked: it must stay
 * inside the folder (shortcuts included), be a regular file and be no larger
 * than `maxBytes`. Throws the error class otherwise.
 */
async function locateWorkspaceFile(
  sftp: SftpLike,
  target: TargetSpec,
  relativePath: string,
  maxBytes: number,
): Promise<{ resolved: string; size: number; homeDir: string }> {
  const homeDir = await sftpRealpath(sftp, ".");
  const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
  const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);

  const resolved = await sftpRealpath(sftp, absolutePath);
  assertResolvedUnderRoot(resolved, workspaceRoot);
  if (FORBIDDEN_PATH_RE.test(resolved)) throw new Error("path_forbidden");

  const stat = await sftpStat(sftp, resolved);
  if (!stat.isFile()) throw new Error("not_a_file");
  if (stat.size > maxBytes) throw new Error("too_large");
  return { resolved, size: stat.size, homeDir };
}

/**
 * Host segment of a Files-tab file address:
 * `/file/.workspace/<hostId>/<kind>/<key>/<path inside the folder>`, kind
 * being identity, archived-identity, role or project. Lets a file from a
 * Files tab open in a file pane (and come back after a reload) like a chat
 * file, read through the same checks as the Files tab itself.
 */
export const WORKSPACE_FILE_HOST = ".workspace";

const WORKSPACE_FILE_KINDS = new Set(["identity", "archived-identity", "role", "project"]);

export function parseWorkspaceFilePath(
  absolutePath: string,
): { hostId: number; target: TargetSpec; relativePath: string } | null {
  const segs = absolutePath.split("/").filter((seg) => seg !== "");
  if (segs.length < 4) return null;
  const [hostSeg, kind, key, ...rest] = segs;
  if (!/^[1-9][0-9]{0,9}$/.test(hostSeg) || !WORKSPACE_FILE_KINDS.has(kind)) return null;
  const fields: Record<string, unknown> =
    kind === "role" ? { kind, roleSlug: key } : kind === "project" ? { kind, projectSlug: key } : { kind, identityKey: key };
  const targetResult = extractTarget(fields);
  if (targetResult.ok === false) return null;
  const relativePath = rest.join("/");
  try {
    validateRelativePath(relativePath);
  } catch {
    return null;
  }
  return { hostId: Number(hostSeg), target: targetResult.target, relativePath };
}

/**
 * POST /file for a Files-tab file address: the file's bytes, as the
 * file-route's JSON reader expects them. `onError` sends a failure in the
 * caller's own shape.
 */
export async function readWorkspaceFileAt(
  userId: string,
  absolutePath: string,
  maxBytes: number,
): Promise<{ ok: true; bytes: Buffer; filename: string } | { ok: false; status: number; error: string }> {
  const addr = parseWorkspaceFilePath(absolutePath);
  if (!addr) return { ok: false, status: 404, error: "not_found" };
  const access = await workspaceReadAccess(userId, addr.hostId);
  if (access.ok === false) return access;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
  try {
    const bytes = await getHostSemaphore(addr.hostId).run(() =>
      withConnection(
        hostPoolKey(access.host),
        () => connectOneShot(access.host, SSH_CONNECT_TIMEOUT_MS),
        (client) =>
          runWithAbort(ctrl.signal, () =>
            withSftp(client, async (sftp) => {
              const { resolved } = await locateWorkspaceFile(sftp, addr.target, addr.relativePath, maxBytes);
              return sftpReadFile(sftp, resolved);
            }),
          ),
      ),
    );
    return { ok: true, bytes, filename: addr.relativePath.split("/").pop() ?? "" };
  } catch (err) {
    sshLogger.warn("workspace file address read error", {
      operation: "workspace_file_address_read",
      hostId: addr.hostId,
      kind: addr.target.kind,
      errorName: err instanceof Error ? err.name : "unknown",
      userId,
    });
    return { ok: false, status: classifyErrorToStatus(err), error: classifyErrorToClass(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET /file for a Files-tab file address: streamed in place, with Range
 * support. Failures before any bytes go out are handed to `onError` in the
 * caller's own shape.
 */
export async function streamWorkspaceFileAt(
  req: Request,
  res: Response,
  userId: string,
  absolutePath: string,
  onError: (status: number, errorClass: string) => void,
): Promise<void> {
  const addr = parseWorkspaceFilePath(absolutePath);
  if (!addr) {
    onError(404, "not_found");
    return;
  }
  const access = await workspaceReadAccess(userId, addr.hostId);
  if (access.ok === false) {
    onError(access.status, access.error);
    return;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
  let releaseSlot: () => void = () => {};
  try {
    releaseSlot = await acquireHostSlot(addr.hostId);
    await withConnection(
      hostPoolKey(access.host),
      () => connectOneShot(access.host, SSH_CONNECT_TIMEOUT_MS),
      async (client) => {
        await runWithAbort(ctrl.signal, () =>
          withSftp(client, async (sftp) => {
            const { resolved, size } = await locateWorkspaceFile(sftp, addr.target, addr.relativePath, MAX_DOWNLOAD_BYTES);
            await sendSftpFile({
              req,
              res,
              sftp,
              path: resolved,
              size,
              filename: addr.relativePath.split("/").pop() ?? "file",
              disposition: "auto",
              onStreamStart: () => {
                clearTimeout(timer);
                releaseSlot();
              },
            });
          }),
        );
      },
    );
  } catch (err) {
    if (!res.headersSent) onError(classifyErrorToStatus(err), classifyErrorToClass(err));
    else res.destroy();
    sshLogger.warn("workspace file address stream error", {
      operation: "workspace_file_address_stream",
      hostId: addr.hostId,
      kind: addr.target.kind,
      errorName: err instanceof Error ? err.name : "unknown",
      userId,
    });
  } finally {
    clearTimeout(timer);
    releaseSlot();
  }
}

export const workspaceRoutes = express.Router();

/* ---- POST /list ---- */
workspaceRoutes.post(
  "/list",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath = "" } = body as {
      hostId: number | string;
      relativePath?: string;
    };
    const userId = (req as Request & { userId: string }).userId;

    // Step 2: extract + validate target (identity default, or role when kind="role")
    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;

    // Step 3: Static traversal check
    try {
      validateRelativePath(String(relativePath));
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    // Step 4: Host resolution
    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // Step 5: RBAC — canAccessHost(userId, hostId, "read")
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "read");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
    try {
      const result = await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              // Step 6: tilde expansion — sftpRealpath(sftp, ".")
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const absolutePath = buildAbsolutePath(workspaceRoot, String(relativePath));

              // Step 8: Post-realpath re-check (symlink escape defense)
              const resolved = await sftpRealpath(sftp, absolutePath);
              assertResolvedUnderRoot(resolved, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolved)) throw new Error("path_forbidden");

              // Step 9: SFTP operation
              const raw = await sftpReaddir(sftp, resolved);
              const entries: WorkspaceEntry[] = await mapLimited(
                raw,
                LINK_LOOKUP_CONCURRENCY,
                async (e): Promise<WorkspaceEntry> => {
                  const path = relativePath ? `${relativePath}/${e.filename}` : e.filename;
                  if (e.attrs.isSymbolicLink()) {
                    const { link, mtimeMs } = await describeLink(sftp, `${resolved}/${e.filename}`, workspaceRoot, homeDir);
                    return { name: e.filename, type: "symlink", size: null, mtimeMs, path, link };
                  }
                  return {
                    name: e.filename,
                    type: e.attrs.isDirectory() ? "directory" : "file",
                    size: e.attrs.isDirectory() ? null : e.attrs.size,
                    mtimeMs: e.attrs.mtime * 1000,
                    path,
                  };
                },
              );
              return { entries, path: String(relativePath) };
            }));
          },
        ),
      );
      res.json(result);
    } catch (err) {
      // Step 10: T-40-05 — NEVER err.message in response body
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /list error", {
        operation: "workspace_list",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- POST /read-file ---- */
workspaceRoutes.post(
  "/read-file",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.relativePath !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath } = body as {
      hostId: number | string;
      relativePath: string;
    };
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const access = await workspaceReadAccess(userId, Number(hostId));
    if (access.ok === false) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const host = access.host;

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
    try {
      const result = await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const { resolved, homeDir } = await locateWorkspaceFile(sftp, target, relativePath, MAX_READ_BYTES);

              const data = await sftpReadFile(sftp, resolved);
              const filename = relativePath.split("/").pop() ?? "";
              const dotIdx = filename.lastIndexOf(".");
              const extension =
                dotIdx === -1 || dotIdx === filename.length - 1
                  ? null
                  : filename.slice(dotIdx + 1).toLowerCase();
              return {
                contentBase64: data.toString("base64"),
                sizeBytes: data.byteLength,
                filename,
                extension,
                // A save from the file window is written only over this version.
                version: fileVersion(data, isProjectFile(posix.relative(homeDir, resolved))),
              };
            }));
          },
        ),
      );
      res.json(result);
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /read-file error", {
        operation: "workspace_read_file",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- POST /version ---- */
// The version of a file a viewer streams for itself (a PDF opened for annotating): what its
// save is checked against. "absent" when there's no file there.
workspaceRoutes.post(
  "/version",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.relativePath !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath } = body as { hostId: number | string; relativePath: string };
    const userId = (req as Request & { userId: string }).userId;
    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }
    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "read");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS * 2);
    try {
      const version = await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          hostPoolKey(host),
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, async () => {
              const resolved = await withSftp(client, async (sftp) => {
                const homeDir = await sftpRealpath(sftp, ".");
                const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
                const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);
                const dirPath = absolutePath.substring(0, absolutePath.lastIndexOf("/"));
                const resolvedDir = await sftpRealpath(sftp, dirPath);
                assertResolvedUnderRoot(resolvedDir, workspaceRoot);
                if (FORBIDDEN_PATH_RE.test(resolvedDir)) throw new Error("path_forbidden");
                return underResolvedParent(resolvedDir, absolutePath);
              });
              const out = await execCommand(
                client,
                `if [ -f ${shellQuote(resolved)} ]; then sha256sum < ${shellQuote(resolved)}; else echo absent; fi`,
                { timeoutMs: SFTP_OP_TIMEOUT_MS * 2 },
              );
              const v = out.trim().split(/\s+/)[0] ?? "";
              if (!isExpect(v)) throw new Error("host_unreachable");
              return v;
            });
          },
        ),
      );
      res.json({ version });
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /version error", {
        operation: "workspace_version",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- PUT /write-file ---- */
workspaceRoutes.put(
  "/write-file",
  express.json({ limit: "10mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.relativePath !== "string" ||
      typeof body.content !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath, content } = body as {
      hostId: number | string;
      relativePath: string;
      content: string;
    };
    // The version the file was opened at ("absent": a file being made): written only over that.
    if (!isExpect(body.version)) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const expectVersion = body.version;
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    if (target.kind === "role" && !(await guardInstanceWideRoleWrite(res, userId, Number(hostId), target.roleSlug))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // An archived agent is view-only: refuse every change before touching the host.
    if (target.kind === "archived-identity") {
      res.status(403).json({ error: "read_only" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "write");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }
    if (
      target.kind === "role" &&
      !(await guardSharedLimit(res, { userId, hostId: Number(hostId), kind: "role", name: target.roleSlug, changes: [{ op: "write", path: relativePath, size: Buffer.byteLength(content, "utf-8") }] }))
    )
      return;

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SAVE_OP_TIMEOUT_MS);
    try {
      const saved = await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);

              // Realpath check on the parent directory (file may not exist yet)
              const dirPath = absolutePath.substring(0, absolutePath.lastIndexOf("/"));
              const resolvedDir = await sftpRealpath(sftp, dirPath);
              assertResolvedUnderRoot(resolvedDir, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolvedDir)) throw new Error("path_forbidden");
              const dest = underResolvedParent(resolvedDir, absolutePath);
              assertNotReserved(
                [absolutePath, dest, reservedRootFileName(target) ? await realpathIfExists(sftp, absolutePath) : null],
                workspaceRoot,
                target,
              );
              assertNotMachineOwned("create", [absolutePath, dest], homeDir);

              // Written at its turn at the machine's front door, only over the version opened.
              const homePath = posix.relative(homeDir, dest);
              return await saveFileAtTurn(client, {
                homePath,
                data: Buffer.from(content, "utf8"),
                expect: expectVersion,
                keepMembers: isProjectFile(homePath),
                hostId: Number(hostId),
                by: userId,
                ...(target.kind === "host" ? { withoutFrontDoor: "check-then-write" as const } : {}),
              });
            }));
          },
        ),
      );
      sendSaveAnswer(res, saved);
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /write-file error", {
        operation: "workspace_write_file",
        errorName: err instanceof Error ? err.name : "unknown",
        errorMessage: err instanceof Error ? err.message : "",
        errorCode: (err as { code?: number }).code,
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- DELETE /entry ---- */
workspaceRoutes.delete(
  "/entry",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.relativePath !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath } = body as {
      hostId: number | string;
      relativePath: string;
    };
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    if (target.kind === "role" && !(await guardInstanceWideRoleWrite(res, userId, Number(hostId), target.roleSlug))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // An archived agent is view-only: refuse every change before touching the host.
    if (target.kind === "archived-identity") {
      res.status(403).json({ error: "read_only" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "write");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), DELETE_OP_TIMEOUT_MS);
    try {
      const removed = await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);
              // Guard: can't delete the workspace root itself
              if (absolutePath === workspaceRoot) throw new Error("path_traversal");

              // The entry itself, not where a shortcut points: deleting one
              // removes the shortcut and leaves its target alone — wherever it
              // leads, even outside the area or nowhere.
              const { entryPath, isLink } = await entryItself(sftp, absolutePath, workspaceRoot);
              if (isLink) {
                assertNotReserved([absolutePath, entryPath], workspaceRoot, target);
                assertNotMachineOwned("remove", [entryPath], homeDir);
                await sftpUnlink(sftp, entryPath);
                return "shortcut";
              }

              const resolved = await sftpRealpath(sftp, absolutePath);
              assertResolvedUnderRoot(resolved, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolved)) throw new Error("path_forbidden");
              if (resolved === workspaceRoot) throw new Error("path_traversal");
              assertNotReserved([absolutePath, resolved], workspaceRoot, target);
              assertNotMachineOwned("remove", [entryPath], homeDir);
              const stat = await sftpLstat(sftp, entryPath);
              if (!stat.isDirectory()) {
                await sftpUnlink(sftp, entryPath);
                return "file";
              }
              await removeTree(client, entryPath);
              return "folder";
            }));
          },
        ),
      );
      sshLogger.info("workspace /entry DELETE ok", {
        operation: "workspace_delete",
        hostId: Number(hostId),
        targetKind: target.kind,
        removed,
        userId,
      });
      res.status(200).json({ ok: true });
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /entry DELETE error", {
        operation: "workspace_delete",
        hostId: Number(hostId),
        targetKind: target.kind,
        errorName: err instanceof Error ? err.name : "unknown",
        errorClass: classifyErrorToClass(err),
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- POST /rename ---- */
workspaceRoutes.post(
  "/rename",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.from !== "string" ||
      typeof body.to !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, from, to } = body as {
      hostId: number | string;
      from: string;
      to: string;
    };
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    if (target.kind === "role" && !(await guardInstanceWideRoleWrite(res, userId, Number(hostId), target.roleSlug))) return;

    // Validate both from and to
    try {
      validateRelativePath(from);
      validateRelativePath(to);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // An archived agent is view-only: refuse every change before touching the host.
    if (target.kind === "archived-identity") {
      res.status(403).json({ error: "read_only" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "write");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }
    if (
      target.kind === "role" &&
      !(await guardSharedLimit(res, { userId, hostId: Number(hostId), kind: "role", name: target.roleSlug, changes: [{ op: "rename", from, to }] }))
    )
      return;

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
    try {
      await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const fromPath = buildAbsolutePath(workspaceRoot, from);
              const toPath = buildAbsolutePath(workspaceRoot, to);

              // Guard: can't move the folder root itself (mirrors DELETE's guard)
              if (fromPath === workspaceRoot) throw new Error("path_traversal");
              // A shortcut is renamed as itself, never its target — wherever it leads.
              const fromEntry = await entryItself(sftp, fromPath, workspaceRoot);
              let resolvedFrom = fromEntry.entryPath;
              if (!fromEntry.isLink) {
                // Realpath check on 'from' (must exist)
                resolvedFrom = await sftpRealpath(sftp, fromPath);
                assertResolvedUnderRoot(resolvedFrom, workspaceRoot);
                if (FORBIDDEN_PATH_RE.test(resolvedFrom)) throw new Error("path_forbidden");
                if (resolvedFrom === workspaceRoot) throw new Error("path_traversal");
              }

              // Realpath check on 'to' parent (toPath itself may not exist yet)
              const toParent = toPath.substring(0, toPath.lastIndexOf("/"));
              const resolvedToParent = await sftpRealpath(sftp, toParent);
              assertResolvedUnderRoot(resolvedToParent, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolvedToParent)) throw new Error("path_forbidden");
              assertNotReserved(
                [fromPath, resolvedFrom, toPath, underResolvedParent(resolvedToParent, toPath), reservedRootFileName(target) ? await realpathIfExists(sftp, toPath) : null],
                workspaceRoot,
                target,
              );

              assertNotMachineOwned("remove", [resolvedFrom], homeDir);
              assertNotMachineOwned("create", [toPath, underResolvedParent(resolvedToParent, toPath)], homeDir);

              await sftpRename(sftp, resolvedFrom, toPath);
            }));
          },
        ),
      );
      res.status(200).json({ ok: true });
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /rename error", {
        operation: "workspace_rename",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- POST /mkdir ---- */
workspaceRoutes.post(
  "/mkdir",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.relativePath !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath } = body as {
      hostId: number | string;
      relativePath: string;
    };
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    if (target.kind === "role" && !(await guardInstanceWideRoleWrite(res, userId, Number(hostId), target.roleSlug))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // An archived agent is view-only: refuse every change before touching the host.
    if (target.kind === "archived-identity") {
      res.status(403).json({ error: "read_only" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "write");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
    try {
      await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);

              // Realpath check on parent
              const parentPath = absolutePath.substring(0, absolutePath.lastIndexOf("/"));
              const resolvedParent = await sftpRealpath(sftp, parentPath);
              assertResolvedUnderRoot(resolvedParent, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolvedParent)) throw new Error("path_forbidden");
              assertNotReserved([absolutePath, underResolvedParent(resolvedParent, absolutePath)], workspaceRoot, target);
              assertNotMachineOwned("create", [absolutePath, underResolvedParent(resolvedParent, absolutePath)], homeDir);

              await sftpMkdir(sftp, absolutePath);
            }));
          },
        ),
      );
      res.status(200).json({ ok: true });
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /mkdir error", {
        operation: "workspace_mkdir",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- POST /create-file ---- */
workspaceRoutes.post(
  "/create-file",
  express.json({ limit: "1mb" }),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | null;
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.relativePath !== "string" ||
      (typeof body.hostId !== "number" && typeof body.hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const { hostId, relativePath } = body as {
      hostId: number | string;
      relativePath: string;
    };
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    if (target.kind === "role" && !(await guardInstanceWideRoleWrite(res, userId, Number(hostId), target.roleSlug))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // An archived agent is view-only: refuse every change before touching the host.
    if (target.kind === "archived-identity") {
      res.status(403).json({ error: "read_only" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "write");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }
    if (
      target.kind === "role" &&
      !(await guardSharedLimit(res, { userId, hostId: Number(hostId), kind: "role", name: target.roleSlug, changes: [{ op: "write", path: relativePath, size: 0 }] }))
    )
      return;

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
    try {
      await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);

              // Realpath check on parent dir
              const parentPath = absolutePath.substring(0, absolutePath.lastIndexOf("/"));
              const resolvedParent = await sftpRealpath(sftp, parentPath);
              assertResolvedUnderRoot(resolvedParent, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolvedParent)) throw new Error("path_forbidden");
              assertNotReserved([absolutePath, underResolvedParent(resolvedParent, absolutePath)], workspaceRoot, target);
              assertNotMachineOwned("create", [absolutePath, underResolvedParent(resolvedParent, absolutePath)], homeDir);

              await sftpCreateEmpty(sftp, absolutePath);
            }));
          },
        ),
      );
      res.status(200).json({ ok: true });
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /create-file error", {
        operation: "workspace_create_file",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- POST /upload (multipart — dedicated multer instance, Pitfall 6) ---- */
workspaceRoutes.post(
  "/upload",
  workspaceUpload.single("file"),
  authenticateJWT,
  async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown>;
    const { hostId, relativePath } = body;

    if (
      typeof relativePath !== "string" ||
      (typeof hostId !== "number" && typeof hostId !== "string") ||
      !req.file
    ) {
      // Wave 4 UAT: drag-drop upload surfaced invalid_body with no
      // way to see which field the multer parse dropped. Log the shape so a
      // re-occurrence tells us the actual missing field.
      sshLogger.warn("workspace /upload invalid_body", {
        operation: "workspace_upload",
        hasFile: !!req.file,
        identityKeyType: typeof body.identityKey,
        roleSlugType: typeof body.roleSlug,
        projectSlugType: typeof body.projectSlug,
        kind: typeof body.kind === "string" ? body.kind : "(absent)",
        relativePathType: typeof relativePath,
        hostIdType: typeof hostId,
        contentType: req.headers["content-type"],
      });
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(body, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;
    if (target.kind === "role" && !(await guardInstanceWideRoleWrite(res, userId, Number(hostId), target.roleSlug))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const host = await resolveHostById(Number(hostId), userId);
    if (!host) {
      res.status(404).json({ error: "unknown_host" });
      return;
    }

    // An archived agent is view-only: refuse every change before touching the host.
    if (target.kind === "archived-identity") {
      res.status(403).json({ error: "read_only" });
      return;
    }
    const accessInfo = await permissionManager.canAccessHost(userId, Number(hostId), "write");
    if (!accessInfo.hasAccess) {
      res.status(403).json({ error: "permission_denied" });
      return;
    }
    if (
      target.kind === "role" &&
      !(await guardSharedLimit(res, { userId, hostId: Number(hostId), kind: "role", name: target.roleSlug, changes: [{ op: "write", path: relativePath, size: req.file.size }] }))
    )
      return;

    const fileBuffer = req.file.buffer;
    // No version: a new file, so one of that name already there is asked about first
    // (file_exists, with its version, which a Replace sends back).
    const expectVersion = body.version === undefined || body.version === "" ? ABSENT : body.version;
    if (!isExpect(expectVersion)) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SAVE_OP_TIMEOUT_MS);
    try {
      const saved = await getHostSemaphore(Number(hostId)).run(() =>
        withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            return await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const homeDir = await sftpRealpath(sftp, ".");
              const workspaceRoot = await settleTargetRoot(sftp, homeDir, target);
              const absolutePath = buildAbsolutePath(workspaceRoot, relativePath);

              // Realpath check on parent dir
              const parentPath = absolutePath.substring(0, absolutePath.lastIndexOf("/"));
              const resolvedParent = await sftpRealpath(sftp, parentPath);
              assertResolvedUnderRoot(resolvedParent, workspaceRoot);
              if (FORBIDDEN_PATH_RE.test(resolvedParent)) throw new Error("path_forbidden");
              const dest = underResolvedParent(resolvedParent, absolutePath);
              assertNotReserved(
                [absolutePath, dest, reservedRootFileName(target) ? await realpathIfExists(sftp, absolutePath) : null],
                workspaceRoot,
                target,
              );
              assertNotMachineOwned("create", [absolutePath, dest], homeDir);

              const homePath = posix.relative(homeDir, dest);
              return await saveFileAtTurn(client, {
                homePath,
                data: fileBuffer,
                expect: expectVersion,
                keepMembers: isProjectFile(homePath),
                hostId: Number(hostId),
                by: userId,
                ...(target.kind === "host" ? { withoutFrontDoor: "check-then-write" as const } : {}),
              });
            }));
          },
        ),
      );
      sendSaveAnswer(res, saved);
    } catch (err) {
      res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      sshLogger.warn("workspace /upload error", {
        operation: "workspace_upload",
        errorName: err instanceof Error ? err.name : "unknown",
        errorMessage: err instanceof Error ? err.message : "",
        errorCode: (err as { code?: number }).code,
        userId,
      });
    } finally {
      clearTimeout(timer);
    }
  },
);

/* ---- GET /download ---- */
workspaceRoutes.get(
  "/download",
  authenticateJWT,
  async (req: Request, res: Response) => {
    const query = req.query as Record<string, unknown>;
    const { hostId, relativePath } = query;
    const inline = query.inline === "1";

    if (
      typeof relativePath !== "string" ||
      (typeof hostId !== "number" && typeof hostId !== "string")
    ) {
      res.status(400).json({ error: "invalid_body" });
      return;
    }
    const userId = (req as Request & { userId: string }).userId;

    const targetResult = extractTarget(query, { allowHost: true });
    if (targetResult.ok === false) {
      res.status(400).json({ error: targetResult.error });
      return;
    }
    const target = targetResult.target;
    if (!(await guardHostTarget(res, userId, target))) return;

    try {
      validateRelativePath(relativePath);
    } catch {
      res.status(400).json({ error: "path_traversal" });
      return;
    }

    const access = await workspaceReadAccess(userId, Number(hostId));
    if (access.ok === false) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const host = access.host;

    const poolKey = hostPoolKey(host);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SFTP_OP_TIMEOUT_MS);
    // The host slot covers connect + SFTP setup only; it is released once
    // bytes start streaming so a slow or paused viewer can't pin it.
    let releaseSlot: () => void = () => {};
    try {
      releaseSlot = await acquireHostSlot(Number(hostId));
      await withConnection(
          poolKey,
          () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
          async (client) => {
            await runWithAbort(ctrl.signal, () => withSftp(client, async (sftp) => {
              const { resolved, size } = await locateWorkspaceFile(sftp, target, relativePath, MAX_DOWNLOAD_BYTES);

              // Streams with Range support. `inline=1` lets the browser show
              // media / PDF / text in place (viewers use it as a src); html,
              // js, svg and unknown binary stay attachments regardless.
              await sendSftpFile({
                req,
                res,
                sftp,
                path: resolved,
                size,
                filename: relativePath.split("/").pop() ?? "file",
                disposition: inline ? "auto" : "attachment",
                // The setup timeout must not cut off a long transfer.
                onStreamStart: () => {
                  clearTimeout(timer);
                  releaseSlot();
                },
              });
            }));
          },
        );
    } catch (err) {
      if (!res.headersSent) {
        res.status(classifyErrorToStatus(err)).json({ error: classifyErrorToClass(err) });
      } else {
        res.destroy();
      }
      sshLogger.warn("workspace /download error", {
        operation: "workspace_download",
        errorName: err instanceof Error ? err.name : "unknown",
        userId,
      });
    } finally {
      clearTimeout(timer);
      releaseSlot();
    }
  },
);

export default workspaceRoutes;
