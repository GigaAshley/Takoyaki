/**
 * Client-side surface to the read-only /workspace/git router
 * (src/backend/database/routes/workspace-git-routes.ts). One helper per route.
 *
 * Errors follow workspace-api.ts: when the response carries a backend error
 * class ("not_found", "git_missing", …) the helper throws an Error whose
 * .message IS that class; anything else goes through handleApiError.
 *
 * NO React, NO UI, NO stateful side effects in this file.
 */

import axios from "axios";
import { authApi, handleApiError } from "@/main-axios";
import type { WorkspaceTarget as AnyWorkspaceTarget } from "@/api/workspace-api";

/** The git view covers identity workspaces and role folders; projects and admin host views have no Git tab. */
export type WorkspaceTarget = Exclude<AnyWorkspaceTarget, { kind: "project" } | { kind: "host" }>;

// ---------------------------------------------------------------------------
// Wire types (mirror workspace-git-parse.ts)
// ---------------------------------------------------------------------------

export type GitFileChange = {
  path: string;
  origPath: string | null;
  /** Staged state letter; "." means unchanged. */
  index: string;
  /** Unstaged state letter; "." means unchanged. */
  worktree: string;
  kind: "changed" | "renamed" | "conflicted" | "untracked";
};

type GitStatus = {
  branch: string | null;
  detached: boolean;
  oid: string | null;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  files: GitFileChange[];
};

export type GitCommit = {
  sha: string;
  parents: string[];
  author: string;
  timeMs: number;
  refs: string[];
  subject: string;
};

export type GitRepoSummary = {
  /** Relative to the workspace root; "" for the root itself. */
  path: string;
  error: "git_error" | null;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
  lastCommit: GitCommit | null;
  /** Local branches other than the current one holding commits on no remote. */
  otherUnpushedBranches: number;
};

/** A local branch holding commits that aren't on any remote. */
export type GitUnpushedBranch = {
  name: string;
  /** The branch the repo is on. */
  current: boolean;
  /** Remote branch it tracks; null when it tracks none. */
  upstream: string | null;
  /** The remote branch it tracked has been deleted. */
  upstreamGone: boolean;
  /** Commits ahead of its (existing) remote branch; null without one. */
  aheadOfUpstream: number | null;
  /** Commits on this branch that aren't on any remote (counting stops just past 1000). */
  onlyHere: number;
  /** Newest of those commits. */
  newestMs: number;
};

export type GitRepoDetail = {
  path: string;
  status: GitStatus;
  commits: GitCommit[];
  stashes: { ref: string; timeMs: number; message: string }[];
  remotes: { name: string; url: string }[];
  /** Newest first, at most the first rows of unpushedBranchesTotal; empty for a repo with no remote. */
  unpushedBranches: GitUnpushedBranch[];
  /** How many local branches hold commits on no remote (may exceed the rows). */
  unpushedBranchesTotal: number;
  /** Of those, how many aren't the current branch. */
  otherUnpushedBranches: number;
};

export type GitReposResponse = { repos: GitRepoSummary[]; truncated: boolean };
export type GitDiffResponse = { patch: string; truncated: boolean };

/** Working tree vs last commit, or one commit vs its parent. */
export type GitDiffSpec = { diff: "working" } | { diff: "commit"; sha: string };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function targetToWireFields(t: WorkspaceTarget): Record<string, string> {
  if (t.kind === "role") return { kind: "role", roleSlug: t.roleSlug };
  if (t.kind === "archived-identity") return { kind: "archived-identity", identityKey: t.identityKey };
  return { identityKey: t.identityKey };
}

async function postGit<T>(route: string, body: Record<string, unknown>, label: string): Promise<T> {
  try {
    const response = await authApi.post(`/workspace/git${route}`, body);
    return response.data as T;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const backendClass = error.response?.data?.error;
      if (typeof backendClass === "string" && backendClass.length > 0) {
        const rich = new Error(backendClass);
        rich.name = "WorkspaceError";
        throw rich;
      }
    }
    handleApiError(error, label);
    throw error; // unreachable — handleApiError throws; satisfies TS return type
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Every git repo under the workspace, with a status summary each. */
export function listGitRepos(target: WorkspaceTarget, hostId: number): Promise<GitReposResponse> {
  return postGit("/repos", { ...targetToWireFields(target), hostId }, "list git repos");
}

/** Full status, recent commits, stashes and remotes for one repo. */
export function getGitRepo(
  target: WorkspaceTarget,
  hostId: number,
  repoPath: string,
): Promise<GitRepoDetail> {
  return postGit("/repo", { ...targetToWireFields(target), hostId, repoPath }, "read git repo");
}

/** One local branch's commits that aren't on any remote (newest first, up to 50). */
export async function getGitBranchCommits(
  target: WorkspaceTarget,
  hostId: number,
  repoPath: string,
  branch: string,
): Promise<GitCommit[]> {
  const res = await postGit<{ commits: GitCommit[] }>(
    "/branch-commits",
    { ...targetToWireFields(target), hostId, repoPath, branch },
    "read git branch",
  );
  return res.commits;
}

/** Unified patch text for the working tree or one commit. */
export function getGitDiff(
  target: WorkspaceTarget,
  hostId: number,
  repoPath: string,
  spec: GitDiffSpec,
): Promise<GitDiffResponse> {
  return postGit(
    "/diff",
    { ...targetToWireFields(target), hostId, repoPath, ...spec },
    "read git diff",
  );
}

/** Cheap probe: does the workspace hold any git repo at all? */
export async function hasGitRepos(target: WorkspaceTarget, hostId: number): Promise<boolean> {
  const res = await postGit<{ hasRepos: boolean }>(
    "/has-repos",
    { ...targetToWireFields(target), hostId },
    "probe git repos",
  );
  return res.hasRepos;
}

export type GitRemoteCheck = {
  ahead: number;
  behind: number;
  upstream: string;
  checkedAtMs: number;
};

/**
 * Ask the remote for a fresh ahead/behind count. Downloads the upstream
 * branch into a private ref and deletes it again — the agent's branches and
 * remote-tracking refs are left untouched.
 */
export function checkGitRemote(
  target: WorkspaceTarget,
  hostId: number,
  repoPath: string,
): Promise<GitRemoteCheck> {
  return postGit(
    "/remote-check",
    { ...targetToWireFields(target), hostId, repoPath },
    "check git remote",
  );
}
