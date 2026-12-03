/**
 * "Branches not pushed" in the agent window's Git tab: the section on the
 * repo page, the amber marker on the summary card and the repo list, and a
 * branch's own list of commits no remote has.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import {
  getGitBranchCommits,
  getGitRepo,
  listGitRepos,
  type GitCommit,
  type GitRepoDetail,
  type GitUnpushedBranch,
} from "@/api/workspace-git-api";
import { AgentGitBranch, AgentGitRoot, useAgentGit, type GitOpeners } from "./AgentGit";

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

const target = { kind: "identity" as const, identityKey: "vega" };
const DAY = 86_400_000;

const commit: GitCommit = {
  sha: "b7404397aaaabbbbccccddddeeeeffff00001111",
  parents: [],
  author: "Vega",
  timeMs: Date.now() - 2 * DAY,
  refs: [],
  subject: "Remove real member data (PHI) from the repo tip",
};

function branch(over: Partial<GitUnpushedBranch> & { name: string }): GitUnpushedBranch {
  return {
    current: false,
    upstream: null,
    upstreamGone: false,
    aheadOfUpstream: null,
    onlyHere: 1,
    newestMs: Date.now() - DAY,
    ...over,
  };
}

function detail(unpushedBranches: GitUnpushedBranch[], branchName = "master", total?: number): GitRepoDetail {
  return {
    unpushedBranchesTotal: total ?? unpushedBranches.length,
    otherUnpushedBranches: (total ?? unpushedBranches.length) - unpushedBranches.filter((b) => b.current).length,
    path: "AitherCloud",
    status: {
      branch: branchName,
      detached: false,
      oid: commit.sha,
      upstream: `origin/${branchName}`,
      ahead: 0,
      behind: 0,
      files: [],
    },
    commits: [commit],
    stashes: [],
    remotes: [{ name: "origin", url: "https://github.com/o/AitherCloud.git" }],
    unpushedBranches,
  };
}

function summary(path: string, otherUnpushedBranches: number) {
  return {
    path,
    error: null,
    branch: "master",
    detached: false,
    upstream: "origin/master",
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    lastCommit: commit,
    otherUnpushedBranches,
  };
}

function openers() {
  return {
    onOpenRepo: vi.fn<GitOpeners["onOpenRepo"]>(),
    onOpenCommit: vi.fn<GitOpeners["onOpenCommit"]>(),
    onOpenBranch: vi.fn<GitOpeners["onOpenBranch"]>(),
    onOpenDiff: vi.fn<GitOpeners["onOpenDiff"]>(),
  };
}

function Root(props: GitOpeners) {
  const git = useAgentGit(target, 3);
  return <AgentGitRoot git={git} {...props} />;
}
function Branch({ onOpenCommit }: { onOpenCommit: GitOpeners["onOpenCommit"] }) {
  const git = useAgentGit(target, 3);
  return <AgentGitBranch git={git} repoPath="AitherCloud" branch="hotfix/remove-phi-sample-data" onOpenCommit={onOpenCommit} />;
}

beforeEach(() => {
  vi.mocked(listGitRepos).mockReset().mockResolvedValue({ truncated: false, repos: [summary("AitherCloud", 1)] });
  vi.mocked(getGitRepo).mockReset();
  vi.mocked(getGitBranchCommits).mockReset();
});

describe("repo page — branches not pushed", () => {
  it("the squash-merge leftover: in sync, yet the marker and the section say why the button is lit", async () => {
    vi.mocked(getGitRepo).mockResolvedValue(
      detail([
        branch({ name: "hotfix/remove-phi-sample-data", upstream: "origin/hotfix/remove-phi-sample-data", upstreamGone: true }),
      ]),
    );
    const o = openers();
    render(<Root {...o} />);
    const repo = await screen.findByTestId("agent-git-repo");
    expect(repo.textContent).toContain("In sync");
    expect(within(repo).getByTestId("git-other-branches").textContent).toBe("1 other branch not pushed");

    const section = within(repo).getByTestId("git-unpushed-branches");
    expect(section.textContent).toContain("Branches not pushed (1)");
    expect(section.textContent).toContain("Commits on these branches exist only on this machine.");
    const row = within(section).getByTestId("git-branch-row");
    expect(row.textContent).toContain("hotfix/remove-phi-sample-data");
    expect(row.textContent).toContain("Its remote branch was deleted · 1 commit only here · 1d ago");
    expect(row.textContent).not.toMatch(/merged/i);

    fireEvent.click(row);
    expect(o.onOpenBranch).toHaveBeenCalledWith("AitherCloud", "hotfix/remove-phi-sample-data");
  });

  it("labels each remote situation; the current branch is listed and marked but not counted by the marker", async () => {
    vi.mocked(getGitRepo).mockResolvedValue(
      detail(
        [
          branch({ name: "wip", upstream: "origin/wip", aheadOfUpstream: 2, onlyHere: 2 }),
          branch({ name: "spike", onlyHere: 3 }),
          branch({ name: "new-thing", current: true }),
        ],
        "new-thing",
      ),
    );
    render(<Root {...openers()} />);
    const rows = await screen.findAllByTestId("git-branch-row");
    // "2 commits not pushed" already gives the count — no "2 commits only here" after it.
    expect(rows[0].textContent).toContain("2 commits not pushed · 1d ago");
    expect(rows[1].textContent).toContain("No remote copy · 3 commits only here");
    expect(rows[2].textContent).toContain("new-thing");
    expect(rows[2].textContent).toContain("current");
    expect(screen.getByTestId("git-other-branches").textContent).toBe("2 other branches not pushed");
  });

  it("shows the first 10, then Show all N reveals the rest", async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      branch({ name: `b${i}`, newestMs: Date.now() - (i + 1) * DAY }),
    );
    vi.mocked(getGitRepo).mockResolvedValue(detail(many));
    render(<Root {...openers()} />);
    expect(await screen.findAllByTestId("git-branch-row")).toHaveLength(10);
    fireEvent.click(screen.getByTestId("git-branches-show-all"));
    expect(screen.getAllByTestId("git-branch-row")).toHaveLength(12);
    expect(screen.queryByTestId("git-branches-show-all")).toBeNull();
  });

  it("a huge repo: heading and marker count every branch; a note says only the most recent were read", async () => {
    vi.mocked(getGitRepo).mockResolvedValue(detail([branch({ name: "big", onlyHere: 1001 })], "master", 340));
    render(<Root {...openers()} />);
    const section = await screen.findByTestId("git-unpushed-branches");
    expect(section.textContent).toContain("Branches not pushed (340)");
    expect(section.textContent).toContain("Showing the 1 with the most recent work, of 340.");
    expect(screen.getByTestId("git-branch-row").textContent).toContain("1000+ commits only here");
    expect(screen.getByTestId("git-other-branches").textContent).toBe("340 other branches not pushed");
  });

  it("tapping the marker scrolls to the section", async () => {
    vi.mocked(getGitRepo).mockResolvedValue(detail([branch({ name: "spike" })]));
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<Root {...openers()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Show branches not pushed" }));
    expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it("nothing unpushed (or no remote at all): no section and no marker", async () => {
    vi.mocked(getGitRepo).mockResolvedValue(detail([]));
    render(<Root {...openers()} />);
    await screen.findByTestId("agent-git-repo");
    expect(screen.queryByTestId("git-unpushed-branches")).toBeNull();
    expect(screen.queryByTestId("git-other-branches")).toBeNull();
  });
});

describe("repo list — marker", () => {
  it("marks each repo with other branches not pushed, and only those", async () => {
    vi.mocked(listGitRepos).mockResolvedValue({
      truncated: false,
      repos: [summary("AitherCloud", 2), summary("tools", 0)],
    });
    render(<Root {...openers()} />);
    const rows = await screen.findAllByTestId("git-repo-row");
    expect(within(rows[0]).getByTestId("git-other-branches").textContent).toBe("2 other branches not pushed");
    expect(within(rows[1]).queryByTestId("git-other-branches")).toBeNull();
  });
});

describe("AgentGitBranch", () => {
  it("lists the branch's commits that no remote has; a row opens the commit", async () => {
    vi.mocked(getGitBranchCommits).mockResolvedValue([commit]);
    const onOpenCommit = vi.fn<GitOpeners["onOpenCommit"]>();
    render(<Branch onOpenCommit={onOpenCommit} />);
    const row = await screen.findByTestId("git-commit-row");
    expect(getGitBranchCommits).toHaveBeenCalledWith(target, 3, "AitherCloud", "hotfix/remove-phi-sample-data");
    expect(screen.getByTestId("agent-git-branch").textContent).toContain("Commits not on any remote");
    fireEvent.click(row);
    expect(onOpenCommit).toHaveBeenCalledWith("AitherCloud", commit);
  });

  it("says so when everything on the branch has since reached a remote", async () => {
    vi.mocked(getGitBranchCommits).mockResolvedValue([]);
    render(<Branch onOpenCommit={vi.fn()} />);
    expect(await screen.findByText(/every commit on this branch is on a remote/)).toBeTruthy();
  });
});
