// @vitest-environment node
/**
 * "Branches not pushed": runs the real /workspace/git scripts against real
 * repos in a temp $HOME and checks the branch records match the
 * trapped-work button's rule (commits on a local branch that no remote has).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildBranchCommitsScript,
  buildRepoScript,
  buildReposScript,
  isPlausibleBranchName,
} from "./workspace-git-routes.js";
import { GitScriptError, parseBranchCommits, parseRepoDetail, parseRepoList } from "./workspace-git-parse.js";
import type { TargetSpec } from "./workspace-routes.js";

const target: TargetSpec = { kind: "identity", identityKey: "bob" };
let home: string;
let ws: string;
let clock = 1_700_000_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      HOME: home,
      GIT_AUTHOR_NAME: "Bob",
      GIT_AUTHOR_EMAIL: "b@example.com",
      GIT_COMMITTER_NAME: "Bob",
      GIT_COMMITTER_EMAIL: "b@example.com",
      GIT_AUTHOR_DATE: `${clock} +0000`,
      GIT_COMMITTER_DATE: `${clock} +0000`,
    },
  });
}

/** One commit, an hour after the last (so "newest" ordering is deterministic). */
function commit(dir: string, msg: string): void {
  clock += 3600;
  fs.writeFileSync(path.join(dir, `${msg.replace(/\W/g, "_")}.txt`), msg);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", msg);
}

function run(script: string): string {
  return spawnSync("sh", ["-c", script], { encoding: "utf-8", env: { PATH: process.env.PATH ?? "", HOME: home } })
    .stdout;
}

function repoWithRemote(name: string): string {
  const bare = path.join(home, `${name}.git`);
  fs.mkdirSync(bare);
  git(bare, "init", "-q", "--bare", "-b", "main");
  const dir = path.join(ws, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", bare);
  return dir;
}

const refsOf = (dir: string) => git(dir, "for-each-ref", "--format=%(refname) %(objectname)");

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-git-br-")));
  ws = path.join(home, "fleet/identities/bob/workspace");

  // svc: main in sync; three other branches in each remote situation.
  const svc = repoWithRemote("svc");
  commit(svc, "base");
  git(svc, "push", "-q", "-u", "origin", "main");
  // hotfix: pushed, then its remote branch deleted (a squash-merge leftover).
  git(svc, "checkout", "-q", "-b", "hotfix");
  commit(svc, "hotfix work");
  git(svc, "push", "-q", "-u", "origin", "hotfix");
  git(svc, "push", "-q", "origin", "--delete", "hotfix");
  // feature: never pushed, two commits.
  git(svc, "checkout", "-q", "-b", "feature", "main");
  commit(svc, "feature one");
  commit(svc, "feature two");
  // wip: pushed, then one more commit (newest of all).
  git(svc, "checkout", "-q", "-b", "wip", "main");
  commit(svc, "wip pushed");
  git(svc, "push", "-q", "-u", "origin", "wip");
  commit(svc, "wip local");
  git(svc, "checkout", "-q", "main");

  // fresh: has a remote; the current branch has never been pushed.
  const fresh = repoWithRemote("fresh");
  git(fresh, "checkout", "-q", "-b", "new-thing");
  commit(fresh, "first");

  // scratch: no remote at all — never reported, like the button.
  const scratch = path.join(ws, "scratch");
  fs.mkdirSync(scratch, { recursive: true });
  git(scratch, "init", "-q", "-b", "main");
  commit(scratch, "scratch one");
  git(scratch, "checkout", "-q", "-b", "side");
  commit(scratch, "scratch two");

  // tidy: has a remote, nothing unpushed.
  const tidy = repoWithRemote("tidy");
  commit(tidy, "tidy");
  git(tidy, "push", "-q", "-u", "origin", "main");

  // big: 300 pushed branches that sort first by name, then 205 unpushed ones (more than the 50 rows read).
  const big = repoWithRemote("big");
  commit(big, "big base");
  git(big, "push", "-q", "-u", "origin", "main");
  for (let i = 0; i < 300; i++) git(big, "branch", `aaa-archived-${String(i).padStart(3, "0")}`);
  git(big, "checkout", "-q", "-b", "zz-work-000");
  commit(big, "unpushed work");
  for (let i = 1; i < 205; i++) git(big, "branch", `zz-work-${String(i).padStart(3, "0")}`);
  git(big, "checkout", "-q", "main");
  // Over two hundred git runs: on a busy machine they take longer than the default 10 s.
}, 60_000);

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("repo script — branches not pushed", () => {
  it("lists every branch with commits on no remote, newest first, with its remote situation", () => {
    const before = refsOf(path.join(ws, "svc"));
    const d = parseRepoDetail(run(buildRepoScript(target, "svc")), "svc");
    expect(d.unpushedBranches).toEqual([
      {
        name: "wip",
        current: false,
        upstream: "origin/wip",
        upstreamGone: false,
        aheadOfUpstream: 1,
        onlyHere: 1,
        newestMs: expect.any(Number),
      },
      {
        name: "feature",
        current: false,
        upstream: null,
        upstreamGone: false,
        aheadOfUpstream: null,
        onlyHere: 2,
        newestMs: expect.any(Number),
      },
      {
        name: "hotfix",
        current: false,
        upstream: "origin/hotfix",
        upstreamGone: true,
        aheadOfUpstream: null,
        onlyHere: 1,
        newestMs: expect.any(Number),
      },
    ]);
    expect(d.unpushedBranches[0].newestMs).toBeGreaterThan(d.unpushedBranches[1].newestMs);
    expect(d.unpushedBranchesTotal).toBe(3);
    expect(d.otherUnpushedBranches).toBe(3);
    // Looking changes nothing.
    expect(refsOf(path.join(ws, "svc"))).toBe(before);
  });

  it("includes the current branch, marked, when it qualifies", () => {
    const d = parseRepoDetail(run(buildRepoScript(target, "fresh")), "fresh");
    expect(d.unpushedBranches).toMatchObject([{ name: "new-thing", current: true, upstream: null, onlyHere: 1 }]);
    expect(d.unpushedBranchesTotal).toBe(1);
    expect(d.otherUnpushedBranches).toBe(0);
  });

  it("reports nothing for a repo with no remote, or with nothing unpushed", () => {
    expect(parseRepoDetail(run(buildRepoScript(target, "scratch")), "scratch").unpushedBranches).toEqual([]);
    expect(parseRepoDetail(run(buildRepoScript(target, "tidy")), "tidy").unpushedBranches).toEqual([]);
  });

  it("still parses remotes alongside the branch records", () => {
    const d = parseRepoDetail(run(buildRepoScript(target, "svc")), "svc");
    expect(d.remotes.map((r) => r.name)).toEqual(["origin"]);
  });
});

describe("repos script — other branches not pushed", () => {
  it("counts branches other than the current one, per repo", () => {
    const { repos } = parseRepoList(run(buildReposScript(target)));
    const count = Object.fromEntries(repos.map((r) => [r.path, r.otherUnpushedBranches]));
    expect(count).toEqual({ big: 205, fresh: 0, scratch: 0, svc: 3, tidy: 0 });
    // The rest of the summary is unaffected by the extra records.
    const svc = repos.find((r) => r.path === "svc");
    expect(svc).toMatchObject({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, error: null });
    expect(svc?.lastCommit?.subject).toBe("base");
  });
});

describe("repos with many branches", () => {
  it("filters before capping: pushed branches sorting first never hide unpushed ones; rows stop at 50, the total doesn't", () => {
    const d = parseRepoDetail(run(buildRepoScript(target, "big")), "big");
    expect(d.unpushedBranchesTotal).toBe(205);
    expect(d.otherUnpushedBranches).toBe(205);
    expect(d.unpushedBranches).toHaveLength(50);
    expect(d.unpushedBranches.every((b) => b.name.startsWith("zz-work-"))).toBe(true);
  });
});

describe("branch-commits script", () => {
  it("lists only the branch's commits that no remote has, newest first", () => {
    const commits = parseBranchCommits(run(buildBranchCommitsScript(target, "svc", "feature")));
    expect(commits.map((c) => c.subject)).toEqual(["feature two", "feature one"]);
    const wip = parseBranchCommits(run(buildBranchCommitsScript(target, "svc", "wip")));
    expect(wip.map((c) => c.subject)).toEqual(["wip local"]);
  });

  it("a git failure is an error, never an empty list", () => {
    expect(() => parseBranchCommits("\x1eL\x1f\x1eE\x1f128")).toThrow(new GitScriptError("git_error"));
    expect(parseBranchCommits("\x1eL\x1f\x1eE\x1f0")).toEqual([]);
  });

  it("a file named like the branch's ref doesn't confuse it", () => {
    const svc = path.join(ws, "svc");
    fs.mkdirSync(path.join(svc, "refs/heads"), { recursive: true });
    fs.writeFileSync(path.join(svc, "refs/heads/feature"), "x");
    try {
      const commits = parseBranchCommits(run(buildBranchCommitsScript(target, "svc", "feature")));
      expect(commits.map((c) => c.subject)).toEqual(["feature two", "feature one"]);
      expect(parseRepoDetail(run(buildRepoScript(target, "svc")), "svc").unpushedBranchesTotal).toBe(3);
    } finally {
      fs.rmSync(path.join(svc, "refs"), { recursive: true, force: true });
    }
  });

  it("reports not_found for a branch that doesn't exist", () => {
    expect(() => parseBranchCommits(run(buildBranchCommitsScript(target, "svc", "nope")))).toThrow(
      new GitScriptError("not_found"),
    );
  });

  it("does not run shell metacharacters in the branch name", () => {
    const marker = path.join(home, "pwned");
    expect(() =>
      parseBranchCommits(run(buildBranchCommitsScript(target, "svc", `x'; touch ${marker}; '`))),
    ).toThrow(new GitScriptError("not_found"));
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("isPlausibleBranchName", () => {
  it("accepts ordinary names and rejects empty, option-like and control-character names", () => {
    expect(isPlausibleBranchName("hotfix/remove-phi-sample-data")).toBe(true);
    expect(isPlausibleBranchName("")).toBe(false);
    expect(isPlausibleBranchName("--output=/tmp/x")).toBe(false);
    expect(isPlausibleBranchName("a\nb")).toBe(false);
    expect(isPlausibleBranchName(42)).toBe(false);
  });
});
