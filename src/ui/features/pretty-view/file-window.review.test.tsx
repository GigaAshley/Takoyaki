/**
 * Review in the file window (shape-markdown-review 2026-12-04) — in-process
 * user flows. A markdown file can be switched to Review: one row per line or
 * block, cut / reword / note, Save writes the changes as CriticMarkup. In a
 * chat Save attaches the marked copy; in a Files tab it writes the file. A
 * file that already holds marks opens in Review with them restored. Review is
 * never remembered as the markdown preference. A file pane shows a reviewed
 * file's marks, view-only.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, cleanup, act, configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 10_000 });

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/api/editable-file-api", () => ({
  fetchTailnetUrl: vi.fn(),
  fetchHostFileUrl: vi.fn(),
}));
vi.mock("@/api/workspace-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/workspace-api")>();
  return {
    ...actual,
    listWorkspace: vi.fn(),
    readWorkspaceFile: vi.fn(),
    writeWorkspaceFile: vi.fn(async () => ({ version: "b".repeat(64) })),
    uploadWorkspaceFile: vi.fn(async () => ({ version: "b".repeat(64) })),
  };
});
vi.mock("@mdxeditor/editor", async () => (await import("./file-window.test-mocks")).mdxEditor());
vi.mock("./CodeEditorImpl", async () => (await import("./file-window.test-mocks")).codeEditor());
const saveFileMock = vi.fn();
vi.mock("@/lib/save-file", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/save-file")>()),
  saveFile: (req: unknown) => saveFileMock(req),
}));

import EditableFileModal from "./EditableFileModal";
import WorkspaceTab from "./WorkspaceTab";
import { fetchHostFileUrl } from "@/api/editable-file-api";
import { listWorkspace, readWorkspaceFile, writeWorkspaceFile, type WorkspaceEntry } from "@/api/workspace-api";
import { __resetKitDialogsForTests, autoAnswerKitDialogs } from "@/components/kit";
import { MARKDOWN_MODE_STORAGE_KEY } from "./markdown-editor-mode-preference";

const mockedFetch = vi.mocked(fetchHostFileUrl);
const mockedList = vi.mocked(listWorkspace);
const mockedRead = vi.mocked(readWorkspaceFile);
const mockedWrite = vi.mocked(writeWorkspaceFile);
const OPENED = "a".repeat(64);

const DRAFT = ["# Pitch", "", "We ship on Friday.", "- one point", "- two point", ""].join("\n");
const REVIEWED = ["# Pitch", "", "{--We ship on Friday.--} {>>too soon<<}", "- {~~one point~>first point~~}", "- two point", ""].join("\n");

const CONTENT: Record<string, string> = {
  "draft.md": DRAFT,
  "reviewed.md": REVIEWED,
};

const b64 = (text: string): string => btoa(unescape(encodeURIComponent(text)));
const chatUrl = (name: string): string => `${window.location.origin}/file/harbor/home/ubuntu/work/${name}`;

let onStageEditedFile: ReturnType<typeof vi.fn<(filename: string, content: string | Uint8Array) => void>>;
let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;

async function openChat(filename: string, { canSend = true } = {}): Promise<HTMLElement> {
  render(
    <EditableFileModal
      open
      onOpenChange={onOpenChange}
      messageEventId="e1"
      url={chatUrl(filename)}
      filename={filename}
      agentIdentityName="tanya"
      onStageEditedFile={canSend ? onStageEditedFile : undefined}
    />,
  );
  return screen.findByTestId("editable-file-modal");
}

async function openFilesTab(filename: string): Promise<HTMLElement> {
  render(<WorkspaceTab target={{ kind: "identity", identityKey: "ada" }} hostId={1} hue={190} />);
  fireEvent.click(await screen.findByText("docs"));
  fireEvent.click(await screen.findByText(filename));
  return screen.findByTestId("workspace-file-modal");
}

const entry = (path: string, type: "file" | "directory" = "file"): WorkspaceEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  type,
  size: type === "file" ? 100 : null,
  mtimeMs: 0,
  path,
});

const head = (win: HTMLElement): HTMLElement => win.querySelector<HTMLElement>('[data-slot="modal-head"]')!;
const items = (): HTMLElement[] => screen.getAllByTestId("review-item");
const saveButton = (): HTMLButtonElement => screen.getByTestId("file-window-save") as HTMLButtonElement;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  onStageEditedFile = vi.fn();
  onOpenChange = vi.fn();
  mockedFetch.mockImplementation(async (url: string) => {
    const name = url.slice(url.lastIndexOf("/") + 1);
    return {
      contentBase64: b64(CONTENT[name] ?? ""),
      sizeBytes: (CONTENT[name] ?? "").length,
      contentType: null,
      extension: "md",
      filename: name,
      isTextByExt: true,
    } as Awaited<ReturnType<typeof fetchHostFileUrl>>;
  });
  mockedList.mockImplementation(async (_t, _h, path) => ({
    path,
    entries: path === "" ? [entry("docs", "directory")] : Object.keys(CONTENT).map((n) => entry(`docs/${n}`)),
  }));
  mockedRead.mockImplementation(async (_t, _h, rel) => {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    return {
      contentBase64: b64(CONTENT[name] ?? ""),
      sizeBytes: (CONTENT[name] ?? "").length,
      filename: name,
      extension: "md",
      version: OPENED,
    };
  });
  mockedWrite.mockImplementation(async () => ({ version: "b".repeat(64) }));
});

afterEach(() => {
  cleanup();
  __resetKitDialogsForTests();
});

describe.each([
  ["chat file window", openChat],
  ["Files-tab file window", openFilesTab],
] as const)("%s", (_name, open) => {
  it("offers Review beside Formatted and Plain text; picking it goes straight to marking up", async () => {
    const win = await open("draft.md");
    await screen.findByTestId("mdxeditor");
    const review = await within(head(win)).findByTestId("markdown-mode-review");
    expect(within(head(win)).getByTestId("markdown-mode-formatted")).toBeTruthy();
    expect(screen.queryByTestId("review-view")).toBeNull();

    fireEvent.click(review);
    expect(await screen.findByTestId("review-view")).toBeTruthy();
    expect(review.getAttribute("aria-pressed")).toBe("true");
    // No Edit step: the rows can be changed at once, and Save is there (dimmed).
    expect(screen.queryByTestId("file-window-edit")).toBeNull();
    expect(saveButton().disabled).toBe(true);
    expect(items()).toHaveLength(4);
    expect(screen.getAllByTestId("review-strike")).toHaveLength(4);
    expect(screen.getAllByTestId("review-note-mic")).toHaveLength(4);
    expect(screen.getByTestId("review-counts").textContent).toBe("0 cut · 0 reworded · 0 notes");
    // Review is never remembered as the markdown preference.
    expect(window.localStorage.getItem(MARKDOWN_MODE_STORAGE_KEY)).toBeNull();
  });

  it("Cancel drops the marks (after asking) and goes back to reading the file as usual", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const win = await open("draft.md");
    await screen.findByTestId("mdxeditor");
    fireEvent.click(await within(head(win)).findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");
    fireEvent.click(within(items()[1]).getByTestId("review-strike"));
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    fireEvent.click(screen.getByTestId("file-window-cancel"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(await screen.findByTestId("mdxeditor")).toBeTruthy();
    expect(screen.queryByTestId("review-view")).toBeNull();
    expect(screen.getByTestId("file-window-edit")).toBeTruthy();
  });

  it("a file that holds marks opens in Review with them restored, read first, Formatted off", async () => {
    const win = await open("reviewed.md");
    expect(await screen.findByTestId("review-view")).toBeTruthy();
    expect(within(head(win)).getByTestId("markdown-mode-review").getAttribute("aria-pressed")).toBe("true");
    expect((within(head(win)).getByTestId("markdown-mode-formatted") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("review-counts").textContent).toBe("1 cut · 1 reworded · 1 note");
    expect(items()[1].getAttribute("data-removed")).toBe("true");
    expect(within(items()[1]).getByTestId("review-note").textContent).toContain("too soon");
    expect(items()[2].textContent).toContain("first point");
    expect(items()[2].textContent).toContain("reworded");
    // Reading: no controls until Edit.
    expect(screen.queryByTestId("review-strike")).toBeNull();
    fireEvent.click(screen.getByTestId("file-window-edit"));
    expect(await screen.findAllByTestId("review-strike")).toHaveLength(4);

    // Plain text shows the raw marks.
    fireEvent.click(within(head(win)).getByTestId("markdown-mode-plain"));
    const plain = (await screen.findByTestId("code-editor")) as HTMLTextAreaElement;
    expect(plain.value).toBe(REVIEWED);
  });
});

describe("chat file window", () => {
  it("Save sends the marked copy back: cut, reworded and noted lines", async () => {
    const win = await openChat("draft.md");
    await screen.findByTestId("mdxeditor");
    fireEvent.click(await within(head(win)).findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");

    // Cut the paragraph.
    fireEvent.click(within(items()[1]).getByTestId("review-strike"));
    // Reword the first point and leave a note on it.
    fireEvent.click(within(items()[2]).getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-text"), { target: { value: "- first point" } });
    fireEvent.change(screen.getByTestId("review-edit-note"), { target: { value: "clearer" } });
    fireEvent.click(screen.getByTestId("review-edit-done"));
    // A note alone on the last line.
    fireEvent.click(within(items()[3]).getByTestId("review-item-text"));
    fireEvent.change(screen.getByTestId("review-edit-note"), { target: { value: "keep this" } });
    fireEvent.keyDown(screen.getByTestId("review-edit-note"), { key: "Enter" });

    expect(screen.getByTestId("review-counts").textContent).toBe("1 cut · 1 reworded · 2 notes");
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    await act(async () => {
      fireEvent.click(saveButton());
    });
    expect(onStageEditedFile).toHaveBeenCalledWith(
      "draft.md",
      ["# Pitch", "", "{--We ship on Friday.--}", "- {~~one point~>first point~~} {>>clearer<<}", "- two point {>>keep this<<}", ""].join("\n"),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("Copy and Download give the clean text, changes applied and notes left out", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await openChat("reviewed.md");
    await screen.findByTestId("review-view");
    fireEvent.click(screen.getByTestId("review-copy"));
    const clean = "# Pitch\n\n- first point\n- two point\n";
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(clean));
    fireEvent.click(screen.getByTestId("review-download"));
    expect(saveFileMock).toHaveBeenCalledTimes(1);
    const req = saveFileMock.mock.calls[0][0] as { filename: string; source: { blob: Blob } };
    expect(req.filename).toBe("reviewed.md");
    expect(await req.source.blob.text()).toBe(clean);
  });

  it("view-only (no conversation to send to): a reviewed file shows its marks with nothing to change", async () => {
    await openChat("reviewed.md", { canSend: false });
    expect(await screen.findByTestId("review-view")).toBeTruthy();
    expect(screen.queryByTestId("review-strike")).toBeNull();
    expect(screen.queryByTestId("review-note-mic")).toBeNull();
    expect(screen.queryByTestId("file-window-edit")).toBeNull();
  });
});

describe("Files-tab file window", () => {
  it("Save writes the marks into the file, and it stays in Review", async () => {
    const win = await openFilesTab("draft.md");
    await screen.findByTestId("mdxeditor");
    fireEvent.click(await within(head(win)).findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");
    fireEvent.click(within(items()[3]).getByTestId("review-strike"));
    await waitFor(() => expect(saveButton().disabled).toBe(false));
    fireEvent.click(saveButton());
    await waitFor(() =>
      expect(mockedWrite).toHaveBeenCalledWith(
        expect.anything(),
        1,
        "docs/draft.md",
        "# Pitch\n\nWe ship on Friday.\n- one point\n- {--two point--}\n",
        OPENED,
      ),
    );
    // Back to reading, still in Review with the cut showing.
    expect(await screen.findByTestId("file-window-edit")).toBeTruthy();
    expect(screen.getByTestId("review-view")).toBeTruthy();
    expect(items()[3].getAttribute("data-removed")).toBe("true");
  });

  it("leaving Review for Plain text keeps the marks made so far", async () => {
    const win = await openFilesTab("draft.md");
    await screen.findByTestId("mdxeditor");
    fireEvent.click(await within(head(win)).findByTestId("markdown-mode-review"));
    await screen.findByTestId("review-view");
    fireEvent.click(within(items()[1]).getByTestId("review-strike"));
    await waitFor(() => expect((within(head(win)).getByTestId("markdown-mode-formatted") as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(within(head(win)).getByTestId("markdown-mode-plain"));
    const plain = (await screen.findByTestId("code-editor")) as HTMLTextAreaElement;
    expect(plain.value).toContain("{--We ship on Friday.--}");
    expect(saveButton().disabled).toBe(false);
  });
});
