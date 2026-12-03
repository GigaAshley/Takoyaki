/**
 * Read-only git view over an identity workspace (or role folder).
 *
 * Three endpoints under /workspace/git (mounted in database.ts):
 *   POST /repos — every git repo under the workspace (find, depth ≤ 4) with
 *                 branch, ahead/behind, change counts and last commit
 *   POST /repo  — one repo: full status, last 50 commits, stashes, remotes
 *   POST /diff  — unified patch: working tree vs HEAD (incl. untracked
 *                 files), or one commit vs its first parent
 *                 (body.diff = "working" | "commit" + sha)
 *   POST /has-repos    — cheap probe (find only, no git) so the modals can
 *                        hide the Git tab when there is nothing to show
 *   POST /remote-check — fresh ahead/behind against the upstream branch
 *                        (see buildRemoteCheckScript for why this is safe)
 *   POST /branch-commits — one local branch's commits that aren't on any
 *                          remote (the "Branches not pushed" section)
 *
 * Same request chain as workspace-routes.ts (body check → extractTarget →
 * traversal check → resolveHostById → canAccessHost "read" → pooled SSH),
 * except step 9 runs a fixed git script on an exec channel instead of SFTP.
 *
 * Safety:
 *   - Nothing client-supplied is interpolated unquoted. Paths go through
 *     shellEscape; shas are hex-validated; identity/role keys are regex-checked.
 *   - The script `cd`s into the repo and checks `pwd -P` is under the
 *     workspace root's `pwd -P` (symlink escape, mirrors assertResolvedUnderRoot).
 *   - Read-only git: GIT_OPTIONAL_LOCKS=0 so `status` never takes index.lock
 *     out from under an agent mid-commit; fsmonitor off; --no-ext-diff and
 *     --no-textconv so repo config can't swap in external diff programs.
 *     Repo config is otherwise honoured — it runs as the same host user the
 *     agent already is, so it grants nothing new.
 *   - Output is capped on the host (head -c) and again here.
 *   - Remote URLs are stripped of embedded credentials before responding.
 *   - Error bodies are { error: "<class>" } only — never err.message (T-40-05).
 */

import express from "express";
import type { Request, Response } from "express";
import type { Client as SSHClientType } from "ssh2";
import { AuthManager } from "../../utils/auth-manager.js";
import { PermissionManager } from "../../utils/permission-manager.js";
import { sshLogger } from "../../utils/logger.js";
import { withConnection, hostPoolKey } from "../../ssh/ssh-connection-pool.js";
import { connectOneShot } from "../../ssh/ssh-one-shot.js";
import { resolveHostById } from "../../ssh/host-resolver.js";
import { getHostSemaphore } from "../../ssh/host-semaphore-registry.js";
import {
  classifyErrorToClass,
  classifyErrorToStatus,
  extractTarget,
  archivedIdentityRootShellWord,
  runWithAbort,
  validateRelativePath,
  type TargetSpec,
} from "./workspace-routes.js";
import {
  GitScriptError,
  parseBranchCommits,
  parseHasRepos,
  parseRemoteCheck,
  parseRepoDetail,
  parseRepoList,
} from "./workspace-git-parse.js";

/* ------------------------------------------------------------------------ */
/*  Constants                                                               */
/* ------------------------------------------------------------------------ */

const SSH_CONNECT_TIMEOUT_MS = 5_000;
/** Generous for git status on a big repo, but under nginx's 15s proxy_read_timeout on /workspace. */
const GIT_OP_TIMEOUT_MS = 14_000;
/** Most repos /repos reports; one more is fetched to detect truncation. */
const MAX_REPOS = 50;
/** Most rows in the "not pushed" list (the most recent tips; the total is still reported). */
const MAX_BRANCH_ROWS = 50;
/** Commits counted per branch; past it the count reads "1000+". */
const MAX_BRANCH_COUNT = 1000;
/** Commits listed for one branch in /branch-commits. */
const MAX_BRANCH_COMMITS = 50;
/** Cap on status/log output for /repos and /repo. */
const MAX_META_BYTES = 4_000_000;
/** Cap on a returned patch; anything past it is cut and flagged. */
const MAX_PATCH_BYTES = 2_000_000;
/** Untracked files folded into the working-tree diff. */
const MAX_UNTRACKED_IN_DIFF = 50;

const SHA_RE = /^[0-9a-f]{7,64}$/;
/** Remote fetch budget — leaves room for the counts inside GIT_OP_TIMEOUT_MS. */
const FETCH_TIMEOUT_S = 10;

const GIT_ERROR_STATUS: Record<string, number> = {
  git_missing: 501,
  not_found: 404,
  not_a_repo: 404,
  path_traversal: 400,
  git_error: 422,
  no_upstream: 409,
  fetch_failed: 502,
};

const authManager = AuthManager.getInstance();
const authenticateJWT = authManager.createAuthMiddleware();
const permissionManager = PermissionManager.getInstance();

/* ------------------------------------------------------------------------ */
/*  Script building                                                         */
/* ------------------------------------------------------------------------ */

function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Projects and admin host views have no Git tab — the git view covers identity workspaces and role folders only. */
type GitTargetSpec = Exclude<TargetSpec, { kind: "project" } | { kind: "host" }>;

/** Workspace root as a shell word, expanded by the remote shell. */
function targetRootWord(target: GitTargetSpec): string {
  // An archived agent: the host decides (live folder wins, else the archive).
  if (target.kind === "archived-identity") return archivedIdentityRootShellWord(target.identityKey);
  const rel =
    target.kind === "role"
      ? `fleet/roles/${target.roleSlug}`
      : `fleet/identities/${target.identityKey}/workspace`;
  return `"$HOME"/${shellEscape(rel)}`;
}

/**
 * Shared prelude: error helper, read-only git wrapper, cd into the root.
 * `fail <class>` prints an X record and exits 0 so the class reaches us
 * through stdout rather than an exit code.
 */
function prelude(target: GitTargetSpec): string {
  return [
    `fail() { printf '\\036X\\037%s' "$1"; exit 0; }`,
    `g() { GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git -c core.fsmonitor=false -c core.untrackedCache=false -c color.ui=false -c core.quotePath=false "$@"; }`,
    `command -v git >/dev/null 2>&1 || fail git_missing`,
    `cd ${targetRootWord(target)} 2>/dev/null || fail not_found`,
    `root=$(pwd -P)`,
  ].join("\n");
}

/** cd into a repo under the root, refusing anything that resolves outside it. */
function enterRepo(repoPath: string): string {
  const word = repoPath === "" ? "." : shellEscape(repoPath);
  return [
    `cd ${word} 2>/dev/null || fail not_found`,
    `here=$(pwd -P)`,
    `case "$here" in "$root"|"$root"/*) ;; *) fail path_traversal ;; esac`,
    `[ -e .git ] || fail not_a_repo`,
  ].join("\n");
}

/** %H US %P US %an US %ct US %D US %s — parsed by parseCommitFields. */
const COMMIT_FORMAT = "%H%x1f%P%x1f%an%x1f%ct%x1f%D%x1f%s";

/** Repo dirs under the root: prunes heavy dirs, stops descending at each .git (dir or worktree file). */
const FIND_REPOS =
  "find . -maxdepth 4 \\( -name node_modules -o -name .venv -o -name venv \\) -prune -o -name .git -prune -print 2>/dev/null";

/**
 * Shell function `ub`, behind "Branches not pushed". A local branch qualifies
 * when it holds commits no remote has — exactly when its tip is among
 * `rev-list --branches --not --remotes`, the trapped-work button's own rule
 * (repoHasTrappedWork) — so a lit button always has a row to explain it.
 * Which branches qualify is settled in one pass (two git calls, whatever the
 * branch count); repos with no remote are skipped, as the button skips them.
 *
 *   ub count — one "BC" record: qualifying branches other than the current one.
 *   ub       — one "B" record per qualifying branch, most recent tip first, at
 *              most MAX_BRANCH_ROWS: [branch, upstream (short), upstream track
 *              ("[gone]" / "[ahead 1, behind 2]"), commits only here (counted
 *              up to MAX_BRANCH_COUNT + 1), newest of them (unix s)]; then one
 *              "BN" record: [how many qualify, how many of those aren't current].
 * An upstream that isn't a remote-tracking ref (a local branch) is reported as none.
 */
const UNPUSHED_BRANCHES_FN = [
  `ubq() {`,
  `  { g rev-list --branches --not --remotes -- 2>/dev/null; echo; g for-each-ref --sort=-committerdate --format='%(objectname)%1f%(refname)%1f%(upstream)%1f%(upstream:short)%1f%(upstream:track)' refs/heads 2>/dev/null; } |`,
  `  awk -F "$us" -v cur="$cur" -v mode="$1" -v max=${MAX_BRANCH_ROWS} '`,
  `    !sep { if ($0 == "") sep = 1; else u[$0] = 1; next }`,
  `    !($1 in u) { next }`,
  `    { n++; if ($2 != cur) other++ }`,
  `    mode != "count" && n <= max { print }`,
  `    END { if (mode == "count") printf "\\036BC\\037%d", other; else print "BN" FS (n + 0) FS (other + 0) }'`,
  `}`,
  `ub() {`,
  `  [ -n "$(g remote 2>/dev/null)" ] || return 0`,
  `  us=$(printf '\\037'); cur=$(g symbolic-ref -q HEAD 2>/dev/null)`,
  `  if [ "$1" = count ]; then ubq count; return 0; fi`,
  `  ubq | while IFS="$us" read -r sha ref up upshort track; do`,
  `    [ "$sha" = BN ] && { printf '\\036BN\\037%s\\037%s' "$ref" "$up"; continue; }`,
  `    case "$up" in refs/remotes/*) ;; *) upshort=; track= ;; esac`,
  `    set -- $(g log -n ${MAX_BRANCH_COUNT + 1} --format=%ct "$ref" --not --remotes -- 2>/dev/null | awk '{ if ($1 > t) t = $1 } END { print NR + 0, t + 0 }')`,
  `    printf '\\036B\\037%s\\037%s\\037%s\\037%s\\037%s' "\${ref#refs/heads/}" "$upshort" "$track" "$1" "$2"`,
  `  done`,
  `  return 0`,
  `}`,
].join("\n");

export function buildHasReposScript(target: GitTargetSpec): string {
  // No git needed to answer "are there any repos", but without git there is
  // nothing to show either — prelude's git_missing covers that.
  return [prelude(target), `printf '\\036H\\037%s' "$(${FIND_REPOS} | head -n 1 | wc -l)"`].join("\n");
}

export function buildReposScript(target: GitTargetSpec): string {
  return [
    prelude(target),
    UNPUSHED_BRANCHES_FN,
    `${FIND_REPOS} | head -n ${MAX_REPOS + 1} | {`,
    `n=0`,
    `while IFS= read -r d; do`,
    `  n=$((n+1)); [ "$n" -gt ${MAX_REPOS} ] && { printf '\\036T\\037'; break; }`,
    `  r=\${d%/.git}`,
    `  printf '\\036R\\037%s\\037' "$r"`,
    `  ( cd "$r" || exit 0; g status --porcelain=v2 --branch -z 2>/dev/null; printf '\\037%s\\037' "$?"; g log -1 --format='${COMMIT_FORMAT}' 2>/dev/null; ub count )`,
    `done; }`,
  ].join("\n");
}

export function buildRepoScript(target: GitTargetSpec, repoPath: string): string {
  return [
    prelude(target),
    enterRepo(repoPath),
    `printf '\\036S\\037'; g status --porcelain=v2 --branch -z 2>/dev/null; printf '\\037%s' "$?"`,
    `printf '\\036L\\037'; g log -z -n 50 --format='${COMMIT_FORMAT}' 2>/dev/null`,
    `printf '\\036Z\\037'; g stash list -z --format='%gd%x1f%ct%x1f%gs' 2>/dev/null`,
    `printf '\\036M\\037'; g remote -v 2>/dev/null`,
    UNPUSHED_BRANCHES_FN,
    `ub`,
  ].join("\n");
}

/** One local branch's commits that aren't on any remote (newest first, up to 50). */
export function buildBranchCommitsScript(target: GitTargetSpec, repoPath: string, branch: string): string {
  const ref = shellEscape(`refs/heads/${branch}`);
  return [
    prelude(target),
    enterRepo(repoPath),
    `g check-ref-format ${ref} || fail not_found`,
    `g show-ref --verify -q ${ref} || fail not_found`,
    `printf '\\036L\\037'; g log -z -n ${MAX_BRANCH_COMMITS} --format='${COMMIT_FORMAT}' ${ref} --not --remotes -- 2>/dev/null; printf '\\036E\\037%s' "$?"`,
  ].join("\n");
}

const PEEK_NS = "refs/skynet-remote-check";

/**
 * Fresh ahead/behind for the current branch without changing anything the
 * agent sees. A plain `git fetch` would move origin/<branch> under the agent
 * (changing its own `git status`) and can race its fetches for that ref's
 * lock. Instead: fetch the upstream branch into a private ref, count against
 * it, delete it. `--refmap=` stops git's opportunistic update of
 * origin/<branch> that a named-remote fetch otherwise does. No branch,
 * remote-tracking ref, index or file changes; the
 * only lasting effect is the downloaded objects in .git, which the agent's
 * next fetch reuses. Leftover peek refs (a killed run) are swept first.
 *
 * Non-interactive by construction: no TTY on the exec channel, so ssh/https
 * cannot prompt, and GIT_TERMINAL_PROMPT=0; `timeout` bounds a hung remote.
 */
export function buildRemoteCheckScript(target: GitTargetSpec, repoPath: string): string {
  return [
    prelude(target),
    enterRepo(repoPath),
    `br=$(g symbolic-ref -q --short HEAD) || fail no_upstream`,
    `remote=$(g config --get "branch.$br.remote")`,
    `merge=$(g config --get "branch.$br.merge")`,
    `{ [ -n "$remote" ] && [ -n "$merge" ] && [ "$remote" != "." ]; } || fail no_upstream`,
    `g for-each-ref --format='%(refname)' ${PEEK_NS}/ | while IFS= read -r old; do g update-ref -d "$old"; done`,
    `peek=${PEEK_NS}/$$`,
    `nofh=; git fetch -h 2>&1 | grep -q -- "write-fetch-head" && nofh=--no-write-fetch-head`,
    `to=; command -v timeout >/dev/null 2>&1 && to="timeout ${FETCH_TIMEOUT_S}"`,
    `$to env GIT_TERMINAL_PROMPT=0 git -c fetch.prune=false -c gc.auto=0 -c maintenance.auto=false fetch --quiet --no-tags --no-recurse-submodules --refmap= $nofh "$remote" "+$merge:$peek" </dev/null >/dev/null 2>&1 || { g update-ref -d "$peek" 2>/dev/null; fail fetch_failed; }`,
    `behind=$(g rev-list --count "HEAD..$peek"); ahead=$(g rev-list --count "$peek..HEAD")`,
    `g update-ref -d "$peek"`,
    `printf '\\036C\\037%s\\037%s\\037%s' "$ahead" "$behind" "$remote/\${merge#refs/heads/}"`,
  ].join("\n");
}

/** `diff` (not `kind` — that field already names the workspace target). */
export type DiffRequest = { diff: "working" } | { diff: "commit"; sha: string };

export function buildDiffScript(
  target: GitTargetSpec,
  repoPath: string,
  req: DiffRequest,
): string {
  // Fixed a/ b/ prefixes: the parser matches paths on them, and a host's
  // diff.mnemonicPrefix / diff.noprefix config would otherwise change them.
  const diffFlags = "--no-color --no-ext-diff --no-textconv -M --src-prefix=a/ --dst-prefix=b/";
  const body =
    req.diff === "commit"
      ? [
          `g rev-parse -q --verify '${req.sha}^{commit}' >/dev/null 2>&1 || fail not_found`,
          `if g rev-parse -q --verify '${req.sha}^1' >/dev/null 2>&1; then base='${req.sha}^1'; else base=$(g hash-object -t tree /dev/null); fi`,
          `g diff ${diffFlags} "$base" '${req.sha}' --`,
        ]
      : [
          `base=$(g rev-parse -q --verify HEAD 2>/dev/null) || base=$(g hash-object -t tree /dev/null)`,
          `g diff ${diffFlags} "$base" --`,
          `g ls-files -z --others --exclude-standard 2>/dev/null | tr '\\0' '\\n' | head -n ${MAX_UNTRACKED_IN_DIFF} | while IFS= read -r f; do g diff ${diffFlags} --no-index -- /dev/null "$f"; done`,
        ];
  return [
    prelude(target),
    enterRepo(repoPath),
    // Cap on the host so a giant diff never crosses the wire.
    `{ ${body.join("\n")}\n} 2>/dev/null | head -c ${MAX_PATCH_BYTES + 1}`,
  ].join("\n");
}

/* ------------------------------------------------------------------------ */
/*  Exec                                                                    */
/* ------------------------------------------------------------------------ */

/**
 * Run a script on an exec channel and buffer stdout up to maxBytes (output
 * past the cap is dropped and `truncated` is set). Exit codes are ignored —
 * the scripts report failures through X records.
 */
function execScript(
  client: SSHClientType,
  script: string,
  maxBytes: number,
): Promise<{ stdout: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    client.exec(`sh -c ${shellEscape(script)}`, (err, stream) => {
      if (err) return reject(err);
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      stream.on("data", (buf: Buffer) => {
        if (size >= maxBytes) {
          truncated = true;
          return;
        }
        const room = maxBytes - size;
        if (buf.length > room) {
          truncated = true;
          buf = buf.subarray(0, room);
        }
        chunks.push(buf);
        size += buf.length;
      });
      stream.stderr.on("data", () => {
        /* drained; scripts silence stderr */
      });
      stream.on("close", () => {
        resolve({ stdout: Buffer.concat(chunks).toString("utf-8"), truncated });
      });
      stream.on("error", reject);
    });
  });
}

/* ------------------------------------------------------------------------ */
/*  Shared request chain                                                    */
/* ------------------------------------------------------------------------ */

function errorStatus(err: unknown): number {
  if (err instanceof GitScriptError) return GIT_ERROR_STATUS[err.message] ?? 502;
  return classifyErrorToStatus(err);
}

function errorClass(err: unknown): string {
  if (err instanceof GitScriptError) {
    return err.message in GIT_ERROR_STATUS ? err.message : "git_error";
  }
  return classifyErrorToClass(err);
}

/**
 * Validate the common body fields, authorise, then run `script(target)` on
 * the host and hand stdout to `respond`. Every handler goes through here.
 */
async function handleGitRequest(
  req: Request,
  res: Response,
  operation: string,
  opts: {
    /** Extra body validation; return an error class to reject with 400. */
    validate?: (body: Record<string, unknown>) => string | null;
    maxBytes: number;
    script: (target: GitTargetSpec, body: Record<string, unknown>) => string;
    respond: (out: { stdout: string; truncated: boolean }, body: Record<string, unknown>) => unknown;
  },
): Promise<void> {
  const body = req.body as Record<string, unknown> | null;
  if (
    body === null ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    (typeof body.hostId !== "number" && typeof body.hostId !== "string") ||
    (body.repoPath !== undefined && typeof body.repoPath !== "string")
  ) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }
  const extra = opts.validate?.(body);
  if (extra) {
    res.status(400).json({ error: extra });
    return;
  }
  const userId = (req as Request & { userId: string }).userId;

  const targetResult = extractTarget(body);
  if (targetResult.ok === false) {
    res.status(400).json({ error: targetResult.error });
    return;
  }
  if (targetResult.target.kind === "project" || targetResult.target.kind === "host") {
    res.status(400).json({ error: "invalid_body" });
    return;
  }
  const target = targetResult.target;

  const repoPath = typeof body.repoPath === "string" ? body.repoPath : "";
  try {
    validateRelativePath(repoPath);
    if (repoPath.startsWith("/") || repoPath.includes("\0")) throw new Error("path_traversal");
  } catch {
    res.status(400).json({ error: "path_traversal" });
    return;
  }

  const hostId = Number(body.hostId);
  const host = await resolveHostById(hostId, userId);
  if (!host) {
    res.status(404).json({ error: "unknown_host" });
    return;
  }
  const accessInfo = await permissionManager.canAccessHost(userId, hostId, "read");
  if (!accessInfo.hasAccess) {
    res.status(403).json({ error: "permission_denied" });
    return;
  }

  const poolKey = hostPoolKey(host);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GIT_OP_TIMEOUT_MS);
  try {
    const out = await getHostSemaphore(hostId).run(() =>
      withConnection(
        poolKey,
        () => connectOneShot(host, SSH_CONNECT_TIMEOUT_MS),
        (client) =>
          runWithAbort(ctrl.signal, () =>
            execScript(client, opts.script(target, body), opts.maxBytes),
          ),
      ),
    );
    res.json(opts.respond(out, body));
  } catch (err) {
    res.status(errorStatus(err)).json({ error: errorClass(err) });
    sshLogger.warn(`workspace-git ${operation} error`, {
      operation: `workspace_git_${operation}`,
      errorName: err instanceof Error ? err.name : "unknown",
      userId,
    });
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------------ */
/*  Router                                                                  */
/* ------------------------------------------------------------------------ */

const workspaceGitRoutes = express.Router();

workspaceGitRoutes.post(
  "/repos",
  express.json({ limit: "64kb" }),
  authenticateJWT,
  (req: Request, res: Response) =>
    handleGitRequest(req, res, "repos", {
      maxBytes: MAX_META_BYTES,
      script: (target) => buildReposScript(target),
      respond: ({ stdout, truncated }) => {
        const list = parseRepoList(stdout);
        return { repos: list.repos, truncated: list.truncated || truncated };
      },
    }),
);

workspaceGitRoutes.post(
  "/repo",
  express.json({ limit: "64kb" }),
  authenticateJWT,
  (req: Request, res: Response) =>
    handleGitRequest(req, res, "repo", {
      maxBytes: MAX_META_BYTES,
      script: (target, body) => buildRepoScript(target, String(body.repoPath ?? "")),
      respond: ({ stdout }, body) => parseRepoDetail(stdout, String(body.repoPath ?? "")),
    }),
);

workspaceGitRoutes.post(
  "/diff",
  express.json({ limit: "64kb" }),
  authenticateJWT,
  (req: Request, res: Response) =>
    handleGitRequest(req, res, "diff", {
      validate: (body) => {
        if (body.diff === "commit") {
          return typeof body.sha === "string" && SHA_RE.test(body.sha) ? null : "invalid_body";
        }
        return body.diff === undefined || body.diff === "working" ? null : "invalid_body";
      },
      maxBytes: MAX_PATCH_BYTES + 1,
      script: (target, body) =>
        buildDiffScript(
          target,
          String(body.repoPath ?? ""),
          body.diff === "commit" ? { diff: "commit", sha: String(body.sha) } : { diff: "working" },
        ),
      respond: ({ stdout }) => {
        // An X record can only come before any diff output.
        if (stdout.startsWith("\x1eX\x1f")) {
          throw new GitScriptError(stdout.slice(3).trim() || "git_error");
        }
        const truncated = Buffer.byteLength(stdout) > MAX_PATCH_BYTES;
        return {
          patch: truncated ? Buffer.from(stdout).subarray(0, MAX_PATCH_BYTES).toString("utf-8") : stdout,
          truncated,
        };
      },
    }),
);

workspaceGitRoutes.post(
  "/has-repos",
  express.json({ limit: "64kb" }),
  authenticateJWT,
  (req: Request, res: Response) =>
    handleGitRequest(req, res, "has_repos", {
      maxBytes: 1024,
      script: (target) => buildHasReposScript(target),
      respond: ({ stdout }) => ({ hasRepos: parseHasRepos(stdout) }),
    }),
);

workspaceGitRoutes.post(
  "/remote-check",
  express.json({ limit: "64kb" }),
  authenticateJWT,
  (req: Request, res: Response) =>
    handleGitRequest(req, res, "remote_check", {
      maxBytes: 1024,
      script: (target, body) => buildRemoteCheckScript(target, String(body.repoPath ?? "")),
      respond: ({ stdout }) => ({ ...parseRemoteCheck(stdout), checkedAtMs: Date.now() }),
    }),
);

workspaceGitRoutes.post(
  "/branch-commits",
  express.json({ limit: "64kb" }),
  authenticateJWT,
  (req: Request, res: Response) =>
    handleGitRequest(req, res, "branch_commits", {
      validate: (body) => (isPlausibleBranchName(body.branch) ? null : "invalid_body"),
      maxBytes: MAX_META_BYTES,
      script: (target, body) =>
        buildBranchCommitsScript(target, String(body.repoPath ?? ""), String(body.branch)),
      respond: ({ stdout }) => ({ commits: parseBranchCommits(stdout) }),
    }),
);

/**
 * Cheap shape check before the host's own `git check-ref-format`: a string,
 * not empty, not too long, no control characters, not starting with "-".
 */
export function isPlausibleBranchName(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= 255 &&
    !v.startsWith("-") &&
    // eslint-disable-next-line no-control-regex
    !/[\x00-\x1f\x7f]/.test(v)
  );
}

export default workspaceGitRoutes;
