/**
 * "Branches not pushed" in the roles window's Git tab (GitTab.tsx): marker on
 * the repo row and repo page, the section, a branch's commits, and back.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import GitTab from "./GitTab";
import { getGitBranchCommits, getGitDiff, getGitRepo, listGitRepos } from "@/api/workspace-git-api";

vi.mock("@/api/workspace-git-api", () => ({
  listGitRepos: vi.fn(),
  getGitRepo: vi.fn(),
  getGitDiff: vi.fn(),
  getGitBranchCommits: vi.fn(),
  hasGitRepos: vi.fn(),
  checkGitRemote: vi.fn(),
}));

vi.mock("./file-viewers/diff/DiffView", () => ({
  DiffView: ({ content }: { content: string }) => <pre data-testid="diff-view">{content}</pre>,
}));

const target = { kind: "role" as const, roleSlug: "keeper" };
const commit = {
  sha: "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00",
  parents: [],
  author: "Keeper",
  timeMs: Date.now() - 3_600_000,
  refs: [],
  subject: "Try a new layout",
};

beforeEach(() => {
  vi.mocked(listGitRepos).mockResolvedValue({
    truncated: false,
    repos: [
      {
        path: "site",
        error: null,
        branch: "main",
        detached: false,
        upstream: "origin/main",
        ahead: 0,
        behind: 0,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        lastCommit: commit,
        otherUnpushedBranches: 1,
      },
    ],
  });
  vi.mocked(getGitRepo).mockResolvedValue({
    path: "site",
    status: { branch: "main", detached: false, oid: commit.sha, upstream: "origin/main", ahead: 0, behind: 0, files: [] },
    commits: [],
    stashes: [],
    remotes: [],
    unpushedBranches: [
      {
        name: "layout-spike",
        current: false,
        upstream: null,
        upstreamGone: false,
        aheadOfUpstream: null,
        onlyHere: 1,
        newestMs: commit.timeMs,
      },
    ],
    unpushedBranchesTotal: 1,
    otherUnpushedBranches: 1,
  });
  vi.mocked(getGitBranchCommits).mockReset().mockResolvedValue([commit]);
  vi.mocked(getGitDiff).mockReset().mockResolvedValue({ patch: "diff --git a/x b/x\n", truncated: false });
});

describe("GitTab — branches not pushed", () => {
  it("marks the repo, lists the branch, opens its commits and a commit's diff, then steps back", async () => {
    render(<GitTab target={target} hostId={5} hue={0} />);
    expect((await screen.findByTestId("git-other-branches")).textContent).toBe("1 other branch not pushed");

    fireEvent.click(screen.getByTestId("git-repo-row"));
    const section = await screen.findByTestId("git-unpushed-branches");
    expect(section.textContent).toContain("Branches not pushed (1)");
    expect(section.textContent).toContain("No remote copy · 1 commit only here");
    expect(screen.getByTestId("git-other-branches").textContent).toBe("1 other branch not pushed");

    fireEvent.click(screen.getByTestId("git-branch-row"));
    const view = await screen.findByTestId("git-branch-view");
    expect(getGitBranchCommits).toHaveBeenCalledWith(target, 5, "site", "layout-spike");
    expect(view.textContent).toContain("Try a new layout");

    fireEvent.click(await screen.findByTestId("git-commit-row"));
    await screen.findByTestId("diff-view");
    expect(getGitDiff).toHaveBeenCalledWith(target, 5, "site", { diff: "commit", sha: commit.sha });

    // Back from the diff returns to the branch, and from there to the repo.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByTestId("git-branch-view");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByTestId("git-unpushed-branches");
  });
});
