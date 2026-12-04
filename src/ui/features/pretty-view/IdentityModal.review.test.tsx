/**
 * The agent window's agent file, reviewed: Edit → Review on the editor's
 * switch → cuts and rewordings apply straight to the draft → Save writes a
 * clean file (front matter as it was, no review marks). Cancel and the
 * unsaved-changes question work as for any edit; Review isn't remembered.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within, act } from "@testing-library/react";
import type { Identity } from "@/api/identities-api";
import type { ProjectRow } from "@/state/conversation-store";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";

// ── WS stub: answers the agent-file and wake-ups one-shots ───────────────────

const AGENT_FILE = "---\nrole: box-maintainer\n---\n\n# Tabitha\n\n- Keeps the box healthy.\n- Checks disk daily.\n";

type WsStub = {
  readyState: number;
  send: (payload: string) => void;
  close: () => void;
  onmessage: ((e: MessageEvent<string>) => void) | null;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  addEventListener: () => void;
  removeEventListener: () => void;
};

const sent: Array<{ type: string } & Record<string, unknown>> = [];
/** The machine's answers to the agent file editor: what's there, and whether a save is refused. */
const agentFileOnMachine: { text: string; version: string; refuseNextSave: boolean } = {
  text: AGENT_FILE,
  version: "v0",
  refuseNextSave: false,
};

function makeFakeWs(): WsStub {
  const ws: WsStub = {
    readyState: 1,
    send: (payload: string) => {
      const req = JSON.parse(payload) as { type: string; contents?: string };
      sent.push(req);
      const saveReply = (): Record<string, unknown> => {
        // The agent wrote in its file since the editor opened it.
        if (agentFileOnMachine.refuseNextSave) {
          agentFileOnMachine.refuseNextSave = false;
          return { type: "identity:identity-file-updated", markdown: "", error: "it changed since you opened it", code: "changed", version: agentFileOnMachine.version };
        }
        agentFileOnMachine.text = req.contents ?? "";
        agentFileOnMachine.version = "v-saved";
        return { type: "identity:identity-file-updated", markdown: req.contents, version: "v-saved" };
      };
      const reply =
        req.type === "identity:get-identity-file"
          ? { type: "identity:identity-file", markdown: agentFileOnMachine.text, version: agentFileOnMachine.version }
          : req.type === "identity:list-wakeups"
            ? { type: "identity:wakeups", wakeups: [] }
            : req.type === "identity:update-identity-file"
              ? saveReply()
              : null;
      if (reply) queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify(reply) } as MessageEvent<string>));
    },
    close: () => {},
    onmessage: null,
    onopen: null,
    onerror: null,
    onclose: null,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  queueMicrotask(() => ws.onopen?.());
  return ws;
}

// ── Module mocks ─────────────────────────────────────────────────────────────

vi.mock("@/api/claude-session-api", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, openClaudeSessionSocket: () => makeFakeWs() };
});

vi.mock("@/api/identities-api", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, updateIdentity: vi.fn(), listIdentities: vi.fn().mockResolvedValue([]) };
});

vi.mock("@/state/identities-store", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    applyIdentityChange: vi.fn(),
    refreshIdentities: vi.fn().mockResolvedValue(undefined),
  };
});

let projects: ProjectRow[] = [];
vi.mock("@/state/conversation-store", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return { ...orig, useProjects: () => projects };
});

vi.mock("@/main-axios", () => ({
  getUserInfo: vi.fn().mockResolvedValue({ userId: "u-1" }),
  handleApiError: vi.fn(),
}));

vi.mock("@/api/voice-api", () => ({
  postSpeak: vi.fn(async () => new Blob([], { type: "audio/wav" })),
  SAMPLE_PHRASE: "Hi, this is your voice.",
  fetchVoiceCatalog: vi.fn(async () => ({
    voices: [{ id: "Matthew", name: "Matthew" }],
    defaultVoice: "Matthew",
    listError: false,
  })),
}));

vi.mock("@mdxeditor/editor", async () => (await import("./file-window.test-mocks")).mdxEditor());
vi.mock("./CodeEditorImpl", async () => (await import("./file-window.test-mocks")).codeEditor());

let gitAnswer: boolean | null = false;
vi.mock("./use-has-git-repos", () => ({
  useHasGitRepos: () => gitAnswer === true,
  useGitReposAnswer: () => gitAnswer,
}));
vi.mock("./use-desktop-running", () => ({ useDesktopRunning: () => false }));
vi.mock("./DesktopTab", () => ({ default: () => <div data-testid="desktop-tab-stub" /> }));
vi.mock("./WorkspaceTab", () => ({ default: () => <div data-testid="workspace-tab-stub" /> }));

const COMMIT = { sha: "abcdef1234567890", parents: [], author: "Alice", timeMs: 0, refs: [], subject: "Fix the thing" };
vi.mock("./AgentGit", () => ({
  useAgentGit: () => ({ target: null, hostId: 7, remote: {}, checkRemotes: () => {}, refreshKey: 0, refresh: () => {} }),
  AgentGitRoot: ({ onOpenRepo }: { onOpenRepo: (p: string) => void }) => (
    <button data-testid="git-root-stub" onClick={() => onOpenRepo("app")}>
      open repo
    </button>
  ),
  AgentGitRepo: ({
    onOpenCommit,
    onOpenBranch,
  }: {
    onOpenCommit: (p: string, c: typeof COMMIT) => void;
    onOpenBranch: (p: string, b: string) => void;
  }) => (
    <>
      <button data-testid="git-repo-stub" onClick={() => onOpenCommit("app", COMMIT)}>
        open commit
      </button>
      <button data-testid="git-repo-branch-stub" onClick={() => onOpenBranch("app", "hotfix/x")}>
        open branch
      </button>
    </>
  ),
  AgentGitBranch: ({ onOpenCommit }: { onOpenCommit: (p: string, c: typeof COMMIT) => void }) => (
    <button data-testid="git-branch-stub" onClick={() => onOpenCommit("app", COMMIT)}>
      open commit from branch
    </button>
  ),
  AgentGitCommit: () => <div data-testid="git-commit-stub" />,
  AgentGitDiff: () => <div data-testid="git-diff-stub" />,
}));


import { IdentityModal } from "./IdentityModal";

const BASE_IDENTITY: Identity = {
  identityKey: "tabitha",
  displayName: "Tabitha",
  title: null,
  colorHue: null,
  voice: null,
  role: "box-maintainer",
  task: null,
  project: null,
  avatarMime: "image/png",
  avatarUrl: "/identities/tabitha/avatar?hostId=7",
  avatarEtag: "etag-1",
  coordinator: false,
};

function renderModal() {
  render(<IdentityModal open={true} onOpenChange={vi.fn()} identity={BASE_IDENTITY} hue={220} hostId={7} onOpenRoleModal={vi.fn()} />);
}

const rowWith = (text: string): HTMLElement =>
  screen.getAllByTestId("review-item").find((r) => r.textContent?.includes(text))!;

/** A tap, as the browser sends it (the window counts a pointer-down as the user's own edit). */
function tap(el: HTMLElement): void {
  fireEvent.pointerDown(el);
  fireEvent.click(el);
}

beforeEach(() => {
  vi.clearAllMocks();
  sent.length = 0;
  Object.assign(agentFileOnMachine, { text: AGENT_FILE, version: "v0", refuseNextSave: false });
  projects = [];
  gitAnswer = false;
  window.localStorage.clear();
  __resetKitDialogsForTests();
});
afterEach(() => {
  cleanup();
  __resetKitDialogsForTests();
});
afterAll(() => {
  vi.restoreAllMocks();
});

describe("agent window — Review of the agent file", () => {
  it("Edit → Review → cut and reword → Save writes a clean file", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    renderModal();
    fireEvent.click(await screen.findByTestId("identity-modal-edit"));
    tap(await screen.findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");
    expect(screen.queryByText("role: box-maintainer")).toBeNull();

    tap(within(rowWith("Checks disk daily.")).getByTestId("review-strike"));
    tap(within(rowWith("Keeps the box")).getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "- Keeps every box healthy." } });
    tap(screen.getByTestId("review-edit-done"));

    await waitFor(() => expect((screen.getByTestId("identity-modal-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("identity-modal-save"));
    await screen.findByTestId("identity-modal-agent-file");
    const save = sent.find((r) => r.type === "identity:update-identity-file");
    expect(save?.contents).toBe("---\nrole: box-maintainer\n---\n\n# Tabitha\n\n- Keeps every box healthy.\n");
    expect(dialogs.calls).toHaveLength(0);
  });

  it("Cancel after a review asks first, and Discard leaves the file untouched", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    renderModal();
    fireEvent.click(await screen.findByTestId("identity-modal-edit"));
    tap(await screen.findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");
    tap(within(rowWith("Checks disk daily.")).getByTestId("review-strike"));
    await waitFor(() => expect((screen.getByTestId("identity-modal-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("identity-modal-cancel-edit"));
    await screen.findByTestId("identity-modal-agent-file");
    expect(dialogs.calls).toHaveLength(1);
    expect(sent.some((r) => r.type === "identity:update-identity-file")).toBe(false);
  });

  it("Edit again opens in the usual view, not Review", async () => {
    autoAnswerKitDialogs({ confirm: true });
    renderModal();
    fireEvent.click(await screen.findByTestId("identity-modal-edit"));
    tap(await screen.findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");
    fireEvent.click(screen.getByTestId("identity-modal-cancel-edit"));
    fireEvent.click(await screen.findByTestId("identity-modal-edit"));
    expect(await screen.findByTestId("mdxeditor")).toBeTruthy();
    expect(screen.queryByTestId("review-view")).toBeNull();
  });
});
