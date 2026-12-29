/**
 * ProjectModal.test.tsx — the project modal (Project file + Files tabs).
 *
 * Behavior surface:
 *   - open=false: nothing in the DOM, nothing fetched
 *   - top: folder tile, name, lineage for a sub-project, the count line;
 *     tabs are Project file + Files; X only, no foot Close
 *   - the name renames in place: Enter / blur saves, Esc cancels, empty or
 *     unchanged keeps it, a failure keeps the edit open on the old name;
 *     a rename re-reads the file, and is held while the file is being edited
 *   - Project file reads formatted (frontmatter stripped); Edit opens the
 *     editor with Cancel / Save; Save writes and returns to reading
 *   - nothing written → empty state whose "Write it" opens the editor
 *   - unsaved edits ask before Cancel, Esc, X or a tab switch drop them
 *   - no closing mid-save
 *   - Files lists the project folder, hides project.md, "No files yet" when empty
 *
 * MarkdownEditor is stubbed with a controlled <textarea data-testid="mdxeditor">.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

// Stub the whole MarkdownEditor with a plain controlled textarea. The real
// one lazy-loads MDXEditor and swaps to a source editor when a timer decides
// the rich editor rendered empty — timing these tests have no business with.
vi.mock("@/features/pretty-view/MarkdownEditor", () => ({
  MarkdownEditor: (props: {
    content: string;
    onChange: (next: string) => void;
    disabled?: boolean;
  }) => (
    <textarea
      data-testid="mdxeditor"
      value={props.content}
      onChange={(e) => props.onChange(e.target.value)}
      readOnly={props.disabled}
    />
  ),
}));

// Mock the project-file API — spies observed per-test.
const getProjectFileSpy = vi.fn<
  (hostId: number, slug: string) => Promise<{ markdown: string; version?: string }>
>(async () => ({ markdown: "", version: "v0" }));
const updateProjectFileSpy = vi.fn<
  (hostId: number, slug: string, contents: string, version?: string) => Promise<{ markdown: string; version?: string }>
>(async () => ({ markdown: "", version: "v1" }));

const toastErrorSpy = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastErrorSpy(...a) } }));

const renameProjectSpy = vi.fn<
  (hostId: number, slug: string, displayName: string) => Promise<{ ok: true }>
>(async () => ({ ok: true }));

vi.mock("@/api/project-list-api", () => ({
  renameProject: (hostId: number, slug: string, displayName: string) =>
    renameProjectSpy(hostId, slug, displayName),
  getProjectFile: (hostId: number, slug: string) =>
    getProjectFileSpy(hostId, slug),
  updateProjectFile: (hostId: number, slug: string, contents: string, version: string) =>
    updateProjectFileSpy(hostId, slug, contents, version),
}));

vi.mock("@/api/workspace-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/workspace-api")>();
  return {
    ...actual,
    listWorkspace: vi.fn(async () => ({
      path: "",
      entries: [
        { name: "project.md", type: "file", size: 40, mtimeMs: 0, path: "project.md" },
        { name: "reference.csv", type: "file", size: 1234, mtimeMs: 0, path: "reference.csv" },
        { name: "apps", type: "directory", size: 0, mtimeMs: 0, path: "apps" },
      ],
    })),
  };
});

import { ProjectModal, type ProjectContents } from "./ProjectModal";
import { FileChangedError } from "@/api/file-changed-error";
import { __resetKitDialogsForTests, autoAnswerKitDialogs } from "@/components/kit";
import { listWorkspace } from "@/api/workspace-api";
import { setProjects } from "@/state/conversation-store";
import { publishAppSnapshot, __resetForTest as resetAppTiles } from "@/state/app-tiles-store";
import type { AppState } from "@/api/fleet-status-types";

function renderModal(overrides: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  slug?: string;
  displayName?: string;
  hostId?: number;
  contents?: ProjectContents;
} = {}) {
  const onOpenChange = overrides.onOpenChange ?? vi.fn();
  return {
    onOpenChange,
    ...render(
      <ProjectModal
        open={overrides.open ?? true}
        onOpenChange={onOpenChange}
        slug={overrides.slug ?? "alpha"}
        displayName={overrides.displayName ?? "Alpha"}
        hostId={overrides.hostId ?? 1}
        contents={overrides.contents}
      />,
    ),
  };
}

async function editor(): Promise<HTMLTextAreaElement> {
  return (await screen.findByTestId("mdxeditor", {}, { timeout: 5000 })) as HTMLTextAreaElement;
}

/** Opens the editor on a loaded file and changes it. */
async function editTo(next: string): Promise<void> {
  fireEvent.click(await screen.findByTestId("project-modal-edit", {}, { timeout: 5000 }));
  const ed = await editor();
  fireEvent.keyDown(ed, { key: "a" });
  fireEvent.change(ed, { target: { value: next } });
  await waitFor(() => expect(screen.getByTestId("project-modal-save")).not.toBeDisabled(), { timeout: 5000 });
}

const WRITTEN = "---\ndisplayName: Alpha\nmembers:\n  - copper\n---\n\n# The trip plan\n\nPack light.\n";

describe("ProjectModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProjectFileSpy.mockResolvedValue({ markdown: WRITTEN, version: "v0" });
    updateProjectFileSpy.mockResolvedValue({ markdown: WRITTEN, version: "v1" });
    setProjects([]);
  });
  afterEach(() => {
    cleanup();
    __resetKitDialogsForTests();
    vi.restoreAllMocks();
  });

  it("open=false → modal not in the DOM, nothing fetched", () => {
    renderModal({ open: false });
    expect(screen.queryByTestId("project-modal")).toBeNull();
    expect(getProjectFileSpy).not.toHaveBeenCalled();
  });

  it("top shows name and count; tabs are Project file + Files; X only, no foot Close", async () => {
    renderModal({
      hostId: 42,
      slug: "banana-project",
      displayName: "Banana Project",
      contents: { conversations: 2, subProjects: 3 },
    });

    const hero = screen.getByTestId("project-modal-hero");
    expect(hero).toHaveTextContent("Banana Project");
    expect(screen.getByTestId("project-modal-count")).toHaveTextContent("2 conversations · 3 sub-projects");
    expect(screen.queryByTestId("project-modal-lineage")).toBeNull();
    expect(screen.getByTestId("project-modal-close")).toBeInTheDocument();
    expect(screen.queryByTestId("project-modal-close-foot")).toBeNull();
    expect(screen.getByTestId("project-modal-nav-project")).toHaveTextContent("Project file");
    expect(screen.getByTestId("project-modal-nav-files")).toHaveTextContent("Files");
    expect(screen.getByTestId("project-modal-nav-project")).toHaveAttribute("aria-pressed", "true");

    await waitFor(() => expect(getProjectFileSpy).toHaveBeenCalledWith(42, "banana-project"));
    // Files content isn't fetched until its tab is opened.
    expect(listWorkspace).not.toHaveBeenCalled();
  });

  it("clicking the name edits it in place; Enter saves the rename and shows the new name", async () => {
    renderModal({ hostId: 42, slug: "banana-project", displayName: "Banana Project" });
    fireEvent.click(screen.getByTestId("project-modal-name"));
    const input = screen.getByTestId("project-modal-name-input") as HTMLInputElement;
    expect(input.value).toBe("Banana Project");
    fireEvent.change(input, { target: { value: "  Plantain   Project " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(renameProjectSpy).toHaveBeenCalledWith(42, "banana-project", "Plantain Project"));
    await waitFor(() => expect(screen.getByTestId("project-modal-name")).toHaveTextContent("Plantain Project"));
    expect(screen.queryByTestId("project-modal-name-input")).toBeNull();
  });

  it("clicking away from the name saves it", async () => {
    renderModal();
    fireEvent.click(screen.getByTestId("project-modal-name"));
    const input = screen.getByTestId("project-modal-name-input");
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.blur(input);
    await waitFor(() => expect(renameProjectSpy).toHaveBeenCalledWith(1, "alpha", "Beta"));
  });

  it("Esc cancels the name edit without saving or closing the window", async () => {
    const { onOpenChange } = renderModal();
    fireEvent.click(screen.getByTestId("project-modal-name"));
    const input = screen.getByTestId("project-modal-name-input");
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("project-modal-name-input")).toBeNull();
    expect(screen.getByTestId("project-modal-name")).toHaveTextContent("Alpha");
    expect(renameProjectSpy).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("an empty or unchanged name keeps the old one without saving", async () => {
    renderModal();
    for (const value of ["   ", "Alpha"]) {
      fireEvent.click(screen.getByTestId("project-modal-name"));
      const input = screen.getByTestId("project-modal-name-input");
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(screen.getByTestId("project-modal-name")).toHaveTextContent("Alpha"));
    }
    expect(renameProjectSpy).not.toHaveBeenCalled();
  });

  it("a failed rename keeps the editor open on the draft and the old name", async () => {
    renameProjectSpy.mockRejectedValueOnce(new Error("refused"));
    renderModal();
    fireEvent.click(screen.getByTestId("project-modal-name"));
    const input = screen.getByTestId("project-modal-name-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(toastErrorSpy).toHaveBeenCalledWith("Rename failed: refused"));
    const still = screen.getByTestId("project-modal-name-input") as HTMLInputElement;
    expect(still).toBe(input);
    await waitFor(() => expect(still).not.toBeDisabled());
    expect(still.value).toBe("Beta");
    await waitFor(() => expect(document.activeElement).toBe(still));
    expect(screen.getByTestId("project-modal")).toHaveTextContent("Alpha");
  });

  it("only spacing at the ends counts as unchanged; inner spaces are tidied on a real rename", async () => {
    renderModal({ displayName: "Foo  Bar" });
    fireEvent.click(screen.getByTestId("project-modal-name"));
    fireEvent.blur(screen.getByTestId("project-modal-name-input"));
    await waitFor(() => expect(screen.queryByTestId("project-modal-name-input")).toBeNull());
    expect(renameProjectSpy).not.toHaveBeenCalled();
  });

  it("a rename reads the project file again, so the next save is over the renamed file", async () => {
    renderModal();
    await screen.findByTestId("project-modal-file", {}, { timeout: 5000 });
    expect(getProjectFileSpy).toHaveBeenCalledTimes(1);
    getProjectFileSpy.mockResolvedValue({ markdown: WRITTEN.replace("Alpha", "Beta"), version: "v-renamed" });
    fireEvent.click(screen.getByTestId("project-modal-name"));
    const input = screen.getByTestId("project-modal-name-input");
    fireEvent.change(input, { target: { value: "Beta" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(getProjectFileSpy).toHaveBeenCalledTimes(2));
    await editTo("---\ndisplayName: Beta\n---\n\nNew text\n");
    fireEvent.click(screen.getByTestId("project-modal-save"));
    await waitFor(() =>
      expect(updateProjectFileSpy).toHaveBeenCalledWith(1, "alpha", "---\ndisplayName: Beta\n---\n\nNew text\n", "v-renamed"),
    );
  });

  it("the name can't be edited while the project file editor is open", async () => {
    renderModal();
    fireEvent.click(await screen.findByTestId("project-modal-edit", {}, { timeout: 5000 }));
    await editor();
    expect(screen.getByTestId("project-modal-name")).toBeDisabled();
    fireEvent.click(screen.getByTestId("project-modal-name"));
    expect(screen.queryByTestId("project-modal-name-input")).toBeNull();
  });

  it("count drops the sub-project part when there are none; singular wording", () => {
    renderModal({ contents: { conversations: 1, subProjects: 0 } });
    expect(screen.getByTestId("project-modal-count")).toHaveTextContent(/^1 conversation$/);
  });

  it("a sub-project shows its parents top-down, without its own name", () => {
    setProjects([
      { slug: "top", displayName: "Morpheus 2", hostId: "1", hostname: "h", archived: false },
      { slug: "mid", displayName: "M2 · Runs", hostId: "1", hostname: "h", archived: false, parent: "top" },
      { slug: "alpha", displayName: "Alpha", hostId: "1", hostname: "h", archived: false, parent: "mid" },
    ]);
    renderModal();
    expect(screen.getByTestId("project-modal-lineage")).toHaveTextContent("In Morpheus 2 › M2 · Runs");
  });

  it("reads the file formatted, without its settings block, with Edit and read aloud at the foot", async () => {
    renderModal();
    const reading = await screen.findByTestId("project-modal-file");
    expect(reading.querySelector("h1")).toHaveTextContent("The trip plan");
    expect(reading).not.toHaveTextContent("displayName");
    expect(screen.queryByTestId("mdxeditor")).toBeNull();
    expect(screen.getByTestId("project-modal-edit")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /read aloud|speak/i })).toBeInTheDocument();
  });

  it("nothing written → empty state; Write it opens the editor on the whole file", async () => {
    const bare = "---\ndisplayName: Alpha\nmembers:\n  - copper\n---\n";
    getProjectFileSpy.mockResolvedValueOnce({ markdown: bare });
    renderModal();
    const empty = await screen.findByTestId("project-modal-empty");
    expect(empty).toHaveTextContent("Nothing written yet");
    expect(screen.queryByTestId("project-modal-edit")).toBeNull();
    fireEvent.click(screen.getByTestId("project-modal-write"));
    expect((await editor()).value).toBe(bare);
    expect(screen.getByTestId("project-modal-save")).toBeDisabled();
  });

  it("Edit → Save writes (hostId, slug, draft), returns to reading and keeps the window open", async () => {
    updateProjectFileSpy.mockResolvedValueOnce({ markdown: "# New plan\n" });
    const { onOpenChange } = renderModal({ hostId: 9, slug: "alpha" });

    await editTo("# New plan\n");
    fireEvent.click(screen.getByTestId("project-modal-save"));

    // Written only over the version it was read at.
    await waitFor(() => expect(updateProjectFileSpy).toHaveBeenCalledWith(9, "alpha", "# New plan\n", "v0"));
    expect(await screen.findByTestId("project-modal-file")).toHaveTextContent("New plan");
    expect(screen.queryByTestId("mdxeditor")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("a failed save keeps the editor and the draft, with the error", async () => {
    updateProjectFileSpy.mockRejectedValueOnce(new Error("disk full"));
    renderModal();
    await editTo("changed");
    fireEvent.click(screen.getByTestId("project-modal-save"));
    expect(await screen.findByTestId("project-modal-save-error")).toHaveTextContent("disk full");
    expect((await editor()).value).toBe("changed");
  });

  it("changed since it was opened: Keep my edits keeps the draft and saving again goes over the newer version", async () => {
    updateProjectFileSpy.mockRejectedValueOnce(new FileChangedError("v9"));
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    renderModal();
    await editTo("my plan");
    fireEvent.click(screen.getByTestId("project-modal-save"));
    expect(await screen.findByTestId("project-modal-save-error")).toHaveTextContent(/Save again to overwrite it/);
    expect(dialogs.calls[0].opts).toMatchObject({ title: "This file changed on disk", cancelLabel: "Keep my edits" });
    expect((await editor()).value).toBe("my plan");
    fireEvent.click(screen.getByTestId("project-modal-save"));
    await waitFor(() => expect(updateProjectFileSpy).toHaveBeenLastCalledWith(1, "alpha", "my plan", "v9"));
  });

  it("changed since it was opened: Reload shows the newer version in the editor", async () => {
    updateProjectFileSpy.mockRejectedValueOnce(new FileChangedError("v9"));
    autoAnswerKitDialogs({ confirm: true });
    renderModal();
    await editTo("my plan");
    getProjectFileSpy.mockResolvedValueOnce({ markdown: "---\nparent: farm\n---\nTheir plan.\n", version: "v9" });
    fireEvent.click(screen.getByTestId("project-modal-save"));
    await waitFor(async () => expect((await editor()).value).toBe("---\nparent: farm\n---\nTheir plan.\n"));
    expect(updateProjectFileSpy).toHaveBeenCalledTimes(1);
  });

  it("deleted since it was opened: says so, and saving again puts it back", async () => {
    updateProjectFileSpy.mockRejectedValueOnce(new FileChangedError(null));
    renderModal();
    await editTo("my plan");
    fireEvent.click(screen.getByTestId("project-modal-save"));
    expect(await screen.findByTestId("project-modal-save-error")).toHaveTextContent(/deleted or moved/);
    fireEvent.click(screen.getByTestId("project-modal-save"));
    await waitFor(() => expect(updateProjectFileSpy).toHaveBeenLastCalledWith(1, "alpha", "my plan", "absent"));
  });

  it("Cancel with unsaved edits asks; Keep editing stays, Discard returns to reading", async () => {
    renderModal();
    await editTo("changed");
    fireEvent.click(screen.getByTestId("project-modal-cancel-edit"));
    fireEvent.click(await screen.findByTestId("kit-dialog-cancel"));
    await waitFor(() => expect(screen.queryByTestId("kit-dialog-cancel")).toBeNull());
    expect((await editor()).value).toBe("changed");

    fireEvent.click(screen.getByTestId("project-modal-cancel-edit"));
    fireEvent.click(await screen.findByTestId("kit-dialog-confirm"));
    expect(await screen.findByTestId("project-modal-file")).toBeInTheDocument();
  });

  it("Cancel without edits doesn't ask", async () => {
    renderModal();
    fireEvent.click(await screen.findByTestId("project-modal-edit"));
    await editor();
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByTestId("project-modal-cancel-edit"));
    expect(await screen.findByTestId("project-modal-file")).toBeInTheDocument();
    expect(dialogs.calls).toHaveLength(0);
  });

  it("Esc in the editor leaves the editor (asking when dirty), not the window", async () => {
    const { onOpenChange } = renderModal();
    await editTo("changed");
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await screen.findByTestId("project-modal-file")).toBeInTheDocument();
    expect(dialogs.calls).toHaveLength(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("switching tabs with unsaved edits asks first; declining stays in the editor", async () => {
    renderModal();
    await editTo("changed");
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByTestId("project-modal-nav-files"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(screen.getByTestId("project-modal-nav-project")).toHaveAttribute("aria-pressed", "true");
    expect((await editor()).value).toBe("changed");
  });

  it("closing with unsaved edits asks first; declining keeps it open", async () => {
    const { onOpenChange } = renderModal();
    await editTo("changed");
    fireEvent.click(screen.getByTestId("project-modal-close"));
    fireEvent.click(await screen.findByTestId("kit-dialog-cancel"));
    await waitFor(() => expect(screen.queryByTestId("kit-dialog-cancel")).toBeNull());
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("project-modal-close"));
    fireEvent.click(await screen.findByTestId("kit-dialog-confirm"));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("can't be closed while a save is in flight", async () => {
    let finishSave: (v: { markdown: string }) => void = () => {};
    updateProjectFileSpy.mockImplementationOnce(
      () => new Promise((resolve) => { finishSave = resolve; }),
    );
    const { onOpenChange } = renderModal();

    await editTo("new body");
    fireEvent.click(screen.getByTestId("project-modal-save"));
    await waitFor(() => expect(updateProjectFileSpy).toHaveBeenCalledTimes(1));

    const dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByTestId("project-modal-close"));
    await new Promise((r) => setTimeout(r, 50));
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(dialogs.calls).toHaveLength(0);
    __resetKitDialogsForTests();

    finishSave({ markdown: "new body" });
    expect(await screen.findByTestId("project-modal-file")).toHaveTextContent("new body");
  });

  it("a clean close doesn't ask", async () => {
    const { onOpenChange } = renderModal();
    await screen.findByTestId("project-modal-file");
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    fireEvent.click(screen.getByTestId("project-modal-close"));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(dialogs.calls).toHaveLength(0);
  });

  it("Files lists the project folder on the project's host and hides project.md and the apps folder at the root", async () => {
    renderModal({ hostId: 7, slug: "launch" });
    fireEvent.click(screen.getByTestId("project-modal-nav-files"));

    await screen.findByText("reference.csv", {}, { timeout: 5000 });
    expect(listWorkspace).toHaveBeenCalledWith({ kind: "project", projectSlug: "launch" }, 7, "");
    expect(screen.queryByText("project.md")).toBeNull();
    expect(screen.queryByText("apps")).toBeNull();
    expect(screen.queryByTestId("project-modal-edit")).toBeNull();
  });

  // project-scoped apps: an Apps tab while the project has apps of its own.
  it("Apps tab shows only while the project has apps, listing just this project's apps", async () => {
    const app = (slug: string, project: string | null, hostId = "7"): AppState => ({
      hostId,
      slug,
      title: slug.toUpperCase(),
      description: "",
      port: 9500,
      hasIcon: false,
      createdAtMs: 0,
      isHealthy: true,
      healthMessage: null,
      owner: null,
      project,
    });
    resetAppTiles();
    renderModal({ hostId: 7, slug: "launch" });
    expect(screen.queryByTestId("project-modal-nav-apps")).toBeNull();
    cleanup();
    publishAppSnapshot([app("beds", "launch"), app("other", "elsewhere"), app("far", "launch", "8"), app("side", null)]);
    renderModal({ hostId: 7, slug: "launch" });
    fireEvent.click(screen.getByTestId("project-modal-nav-apps"));
    const tab = await screen.findByTestId("project-apps-tab");
    expect(tab).toHaveTextContent("BEDS");
    expect(tab).not.toHaveTextContent("OTHER");
    expect(tab).not.toHaveTextContent("FAR");
    expect(tab).not.toHaveTextContent("SIDE");
    resetAppTiles();
  });

  it("an empty project folder says No files yet", async () => {
    vi.mocked(listWorkspace).mockResolvedValueOnce({
      path: "",
      entries: [{ name: "project.md", type: "file", size: 40, mtimeMs: 0, path: "project.md" }],
    } as Awaited<ReturnType<typeof listWorkspace>>);
    renderModal();
    fireEvent.click(screen.getByTestId("project-modal-nav-files"));
    expect(await screen.findByTestId("workspace-empty-root", {}, { timeout: 5000 })).toHaveTextContent("No files yet");
  });

  it("Esc while one of the editor's own pop-ups is open is left to the pop-up", async () => {
    const { onOpenChange } = renderModal();
    await editTo("changed");
    const pop = document.createElement("div");
    pop.className = "mdxeditor-popup-container";
    pop.innerHTML = '<div role="dialog">link</div>';
    document.body.appendChild(pop);
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    fireEvent.keyDown(window, { key: "Escape" });
    await new Promise((r) => setTimeout(r, 30));
    expect(dialogs.calls).toHaveLength(0);
    expect((await editor()).value).toBe("changed");
    expect(onOpenChange).not.toHaveBeenCalled();
    pop.remove();
  });

  it("text dropped into the editor counts as an edit", async () => {
    renderModal();
    fireEvent.click(await screen.findByTestId("project-modal-edit"));
    const ed = await editor();
    fireEvent.drop(ed);
    fireEvent.change(ed, { target: { value: "dropped in" } });
    await waitFor(() => expect(screen.getByTestId("project-modal-save")).not.toBeDisabled());
  });

  it("a failed load offers Try again, which loads again", async () => {
    getProjectFileSpy.mockRejectedValueOnce(new Error("host unreachable"));
    renderModal();
    fireEvent.click(await screen.findByTestId("project-modal-retry"));
    expect(await screen.findByTestId("project-modal-file")).toHaveTextContent("Pack light.");
    expect(getProjectFileSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps the last count if the sidebar briefly loses the project", () => {
    const { rerender } = renderModal({ contents: { conversations: 2, subProjects: 0 } });
    rerender(
      <ProjectModal open onOpenChange={vi.fn()} slug="alpha" displayName="Alpha" hostId={1} />,
    );
    expect(screen.getByTestId("project-modal-count")).toHaveTextContent("2 conversations");
  });
});
