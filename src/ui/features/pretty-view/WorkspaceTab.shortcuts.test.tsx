/**
 * WorkspaceTab shortcuts — in-process flows for symlinks in the Files tab:
 * they look like shortcuts (icon, no size, folder ones sort with folders),
 * say where they point (hover, menu), open a folder or file inside the area,
 * and explain — never open as a file — when they can't be followed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceEntry, WorkspaceLink } from "@/api/workspace-api";

vi.mock("@/api/workspace-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/workspace-api")>();
  return {
    ...actual,
    listWorkspace: vi.fn(),
    searchWorkspace: vi.fn(),
    readWorkspaceFile: vi.fn(async () => ({
      contentBase64: btoa("hello"),
      sizeBytes: 5,
      filename: "notes.txt",
      extension: "txt",
    })),
    deleteWorkspaceEntry: vi.fn(async () => undefined),
  };
});

import WorkspaceTab from "./WorkspaceTab";
import { __resetKitDialogsForTests, autoAnswerKitDialogs } from "@/components/kit";
import { deleteWorkspaceEntry, listWorkspace, readWorkspaceFile, searchWorkspace } from "@/api/workspace-api";

const file = (path: string, size = 10): WorkspaceEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  type: "file",
  size,
  mtimeMs: 1_700_000_000_000,
  path,
});
const dir = (path: string): WorkspaceEntry => ({ ...file(path), type: "directory", size: null });
const shortcut = (path: string, link: WorkspaceLink, mtimeMs = 0): WorkspaceEntry => ({
  ...file(path),
  type: "symlink",
  size: null,
  mtimeMs,
  link,
});

const ROOT_ENTRIES: WorkspaceEntry[] = [
  file("a-file.txt"),
  dir("real"),
  shortcut("packages", { target: "~/fleet/apps/game/packages", points: "directory", inside: null, size: null }),
  shortcut("to-real", { target: "~/fleet/identities/ada/workspace/real", points: "directory", inside: "real", size: null }, 1_700_000_000_000),
  shortcut("to-notes", { target: "~/fleet/identities/ada/workspace/real/notes.txt", points: "file", inside: "real/notes.txt", size: 5 }, 1_700_000_000_000),
  shortcut("gone", { target: "~/fleet/identities/ada/workspace/nowhere", points: "missing", inside: null, size: null }),
  shortcut("loop", { target: "~/fleet/identities/ada/workspace/loop", points: "loop", inside: null, size: null }),
  shortcut("to-hidden", { target: "~/fleet/identities/ada/workspace/secret.md", points: "file", inside: "secret.md", size: null }),
];

function renderTab(props: Partial<Parameters<typeof WorkspaceTab>[0]> = {}) {
  return render(
    <WorkspaceTab target={{ kind: "identity", identityKey: "ada" }} hostId={1} hue={190} {...props} />,
  );
}

function rowOf(name: string): HTMLElement {
  return screen.getByText(name, { selector: "span" }).closest("[data-testid=workspace-row]") as HTMLElement;
}

function rowNames(): string[] {
  return screen.getAllByTestId("workspace-row").map((r) => r.querySelector("span[title]")?.textContent ?? "");
}

async function openRowMenu(row: HTMLElement) {
  await userEvent.setup().click(within(row).getByTestId("workspace-row-menu"));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listWorkspace).mockImplementation(async (_t, _h, p) => ({
    path: p,
    entries: p === "" ? ROOT_ENTRIES : [file(`${p}/notes.txt`)],
  }));
});
afterEach(() => {
  cleanup();
  __resetKitDialogsForTests();
});

describe("WorkspaceTab shortcuts", () => {
  it("shows shortcuts with a shortcut icon and no size; folder shortcuts sort with the folders", async () => {
    renderTab();
    await screen.findByText("a-file.txt");
    // Folders and shortcuts to folders first (by name), then everything else.
    expect(rowNames()).toEqual(["packages", "real", "to-real", "a-file.txt", "gone", "loop", "to-hidden", "to-notes"]);
    const pkg = rowOf("packages");
    expect(within(pkg).getByTestId("workspace-shortcut-icon").getAttribute("aria-label")).toBe("Shortcut to a folder");
    expect(within(rowOf("to-notes")).getByTestId("workspace-shortcut-icon").getAttribute("aria-label")).toBe("Shortcut");
    expect(within(rowOf("real")).queryByTestId("workspace-shortcut-icon")).toBeNull();
    // No size; no date when the target can't be reached.
    expect(within(pkg).getAllByText("—")).toHaveLength(2);
    expect(within(rowOf("to-real")).getAllByText("—")).toHaveLength(1);
  });

  it("no date for a shortcut the tab can't open, even when its target is inside the area", async () => {
    vi.mocked(listWorkspace).mockResolvedValue({
      path: "",
      entries: [
        shortcut("to-hidden", { target: "~/w/secret.md", points: "file", inside: "secret.md", size: null }, 1_700_000_000_000),
      ],
    });
    renderTab({ hiddenNames: ["secret.md"] });
    await screen.findByText("to-hidden");
    expect(within(rowOf("to-hidden")).getAllByText("—")).toHaveLength(2);
  });

  it("hovering says where it points", async () => {
    renderTab();
    await screen.findByText("a-file.txt");
    expect(screen.getByText("packages", { selector: "span" }).getAttribute("title")).toBe("packages → ~/fleet/apps/game/packages");
  });

  it("dims shortcuts that lead nowhere or go round in a circle", async () => {
    renderTab();
    await screen.findByText("a-file.txt");
    expect(rowOf("gone").style.opacity).toBe("0.55");
    expect(rowOf("loop").style.opacity).toBe("0.55");
    expect(rowOf("packages").style.opacity).toBe("");
  });

  it("opens a folder shortcut inside the area under its own name", async () => {
    renderTab();
    await screen.findByText("a-file.txt");
    fireEvent.click(rowOf("to-real"));
    await screen.findByText("notes.txt");
    expect(vi.mocked(listWorkspace).mock.calls.at(-1)?.[2]).toBe("to-real");
  });

  it("a shortcut to the area itself goes to the top of the area", async () => {
    vi.mocked(listWorkspace).mockImplementation(async (_t, _h, p) => ({
      path: p,
      entries: p === "sub" ? [shortcut("sub/up", { target: "~/w", points: "directory", inside: "", size: null })] : [dir("sub")],
    }));
    renderTab();
    fireEvent.click(await screen.findByText("sub"));
    fireEvent.click(await screen.findByText("up"));
    await waitFor(() => expect(vi.mocked(listWorkspace).mock.calls.at(-1)?.[2]).toBe(""));
  });

  it("opens a file shortcut inside the area", async () => {
    renderTab();
    await screen.findByText("a-file.txt");
    fireEvent.click(rowOf("to-notes"));
    await waitFor(() =>
      expect(readWorkspaceFile).toHaveBeenCalledWith({ kind: "identity", identityKey: "ada" }, 1, "to-notes"),
    );
  });

  it("explains — and never opens — shortcuts it can't follow", async () => {
    const dialogs = autoAnswerKitDialogs();
    renderTab({ hiddenNames: ["secret.md"] });
    await screen.findByText("a-file.txt");
    for (const name of ["packages", "gone", "loop", "to-hidden"]) fireEvent.click(rowOf(name));
    await waitFor(() => expect(dialogs.calls).toHaveLength(4));
    expect(dialogs.calls.map((c) => [c.kind, c.opts.title, c.opts.body])).toEqual([
      [
        "alert",
        "packages is a shortcut",
        "It points to ~/fleet/apps/game/packages, which is outside this agent's workspace, so it can't be opened here.",
      ],
      ["alert", "gone is a shortcut", "This shortcut points to something that no longer exists."],
      ["alert", "loop is a shortcut", "This shortcut goes round in a circle."],
      [
        "alert",
        "to-hidden is a shortcut",
        "It points to ~/fleet/identities/ada/workspace/secret.md, which this tab doesn't show, so it can't be opened here.",
      ],
    ]);
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(listWorkspace).toHaveBeenCalledTimes(1);
  });

  it("names the area in the outside note", async () => {
    const dialogs = autoAnswerKitDialogs();
    renderTab({ target: { kind: "project", projectSlug: "p1" } });
    await screen.findByText("a-file.txt");
    fireEvent.click(rowOf("packages"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(dialogs.calls[0].opts.body).toContain("outside this project's folder");
  });

  it("menu: Points to copies the target; Rename shortcut; no Download for a folder or unreachable shortcut", async () => {
    // userEvent stands in its own clipboard; read what landed there.
    const user = userEvent.setup();
    renderTab();
    await screen.findByText("a-file.txt");
    await user.click(within(rowOf("packages")).getByTestId("workspace-row-menu"));
    const pointsTo = await screen.findByTestId("workspace-row-points-to");
    expect(pointsTo.textContent).toContain("~/fleet/apps/game/packages");
    expect(screen.getByTestId("workspace-row-rename").textContent).toContain("Rename shortcut");
    expect(screen.queryByTestId("workspace-row-download")).toBeNull();
    await user.click(pointsTo);
    expect(await navigator.clipboard.readText()).toBe("~/fleet/apps/game/packages");
  });

  it("menu: a file shortcut inside the area can be downloaded", async () => {
    renderTab();
    await screen.findByText("a-file.txt");
    await openRowMenu(rowOf("to-notes"));
    expect(await screen.findByTestId("workspace-row-download")).toBeTruthy();
  });

  it("deleting a shortcut says its target is left alone, and deletes only the shortcut", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    renderTab();
    await screen.findByText("a-file.txt");
    await openRowMenu(rowOf("packages"));
    fireEvent.click(await screen.findByTestId("workspace-row-delete"));
    await waitFor(() =>
      expect(deleteWorkspaceEntry).toHaveBeenCalledWith({ kind: "identity", identityKey: "ada" }, 1, "packages"),
    );
    expect(dialogs.calls[0].opts.title).toBe('Delete the shortcut "packages"?');
    expect(dialogs.calls[0].opts.body).toBe("What it points to is left alone.");
  });

  it("search results get the same treatment", async () => {
    const dialogs = autoAnswerKitDialogs();
    vi.mocked(searchWorkspace).mockResolvedValue({
      results: [shortcut("deep/packages", { target: "~/elsewhere", points: "directory", inside: null, size: null })],
      truncated: false,
      timedOut: false,
    });
    renderTab();
    await screen.findByText("a-file.txt");
    fireEvent.change(screen.getByTestId("workspace-search-input"), { target: { value: "pack" } });
    await screen.findByText("in deep");
    const row = screen.getByText("in deep").closest("[data-testid=workspace-row]") as HTMLElement;
    expect(within(row).getByTestId("workspace-shortcut-icon")).toBeTruthy();
    fireEvent.click(row);
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(dialogs.calls[0].opts.body).toContain("~/elsewhere");
  });
});
