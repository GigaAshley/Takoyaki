/**
 * WorkspaceTab → split view — in-process flows for opening a Files-tab file
 * in its own pane: "Open in split view" in the row menu (files only, desktop
 * only, only where the window offers it), and dragging a file row out — the
 * window steps aside while dragging, closes when the drop lands, and comes
 * back when it doesn't.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WorkspaceEntry } from "@/api/workspace-api";

const mobileState = { isMobile: false };
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobileState.isMobile }));
vi.mock("@/api/workspace-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/workspace-api")>();
  return { ...actual, listWorkspace: vi.fn(), searchWorkspace: vi.fn() };
});

import WorkspaceTab from "./WorkspaceTab";
import { listWorkspace } from "@/api/workspace-api";
import { FILE_CHIP_MIME, OPEN_FILE_PANE_EVENT, type OpenFilePaneDetail } from "./file-url";

const file = (path: string): WorkspaceEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  type: "file",
  size: 10,
  mtimeMs: 1_700_000_000_000,
  path,
});
const dir = (path: string): WorkspaceEntry => ({ ...file(path), type: "directory", size: null });

function rowOf(name: string): HTMLElement {
  return screen.getByText(name, { selector: "span" }).closest("[data-testid=workspace-row]") as HTMLElement;
}

async function menuLabels(row: HTMLElement): Promise<string[]> {
  await userEvent.setup().click(within(row).getByTestId("workspace-row-menu"));
  return Array.from(screen.getByRole("menu").querySelectorAll('[role="menuitem"]')).map(
    (el) => el.textContent?.trim() ?? "",
  );
}

/** The tab inside a stand-in window shaped like Modal's (overlay + content). */
function renderInWindow(props: Partial<Parameters<typeof WorkspaceTab>[0]> = {}) {
  const close = vi.fn(async () => closes);
  render(
    <div>
      <div data-slot="modal-overlay" data-testid="overlay" />
      <div data-slot="modal-content" data-testid="window">
        <WorkspaceTab
          target={{ kind: "identity", identityKey: "ada" }}
          hostId={7}
          hue={190}
          splitView={{ beside: { hostId: 7, identityKey: "ada" }, close }}
          {...props}
        />
      </div>
    </div>,
  );
  return { close };
}

function fakeDataTransfer(dropEffect = "none") {
  const store = new Map<string, string>();
  return {
    setData: (t: string, v: string) => store.set(t, v),
    getData: (t: string) => store.get(t) ?? "",
    clearData: () => store.clear(),
    effectAllowed: "none",
    dropEffect,
    store,
  };
}

let closes = true;

beforeEach(() => {
  vi.clearAllMocks();
  closes = true;
  mobileState.isMobile = false;
  vi.mocked(listWorkspace).mockResolvedValue({ path: "", entries: [dir("docs"), file("plan.md")] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.body.style.pointerEvents = "";
});

describe("WorkspaceTab — Open in split view", () => {
  it("a file's menu has it; a folder's doesn't", async () => {
    renderInWindow();
    await screen.findByText("plan.md");
    expect(await menuLabels(rowOf("plan.md"))).toContain("Open in split view");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(await menuLabels(rowOf("docs"))).not.toContain("Open in split view");
  });

  it("opens the file beside the agent's conversation and closes the window", async () => {
    const { close } = renderInWindow();
    await screen.findByText("plan.md");
    const seen: OpenFilePaneDetail[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent<OpenFilePaneDetail>).detail);
    window.addEventListener(OPEN_FILE_PANE_EVENT, listener);
    await menuLabels(rowOf("plan.md"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-row-open-split"));
    });
    window.removeEventListener(OPEN_FILE_PANE_EVENT, listener);
    expect(seen).toEqual([
      {
        file: { host: ".workspace", path: "/7/identity/ada/plan.md", filename: "plan.md", origin: null },
        beside: { hostId: 7, identityKey: "ada" },
      },
    ]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("nothing opens when the window stays open (unsaved changes kept)", async () => {
    closes = false;
    const { close } = renderInWindow();
    await screen.findByText("plan.md");
    const seen: unknown[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_FILE_PANE_EVENT, listener);
    await menuLabels(rowOf("plan.md"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-row-open-split"));
    });
    window.removeEventListener(OPEN_FILE_PANE_EVENT, listener);
    expect(close).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
  });

  it("role and project files get their own addresses and open beside the focused pane", async () => {
    const seen: OpenFilePaneDetail[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent<OpenFilePaneDetail>).detail);
    window.addEventListener(OPEN_FILE_PANE_EVENT, listener);
    renderInWindow({ target: { kind: "role", roleSlug: "gardener" }, splitView: { close: async () => true } });
    await screen.findByText("plan.md");
    await menuLabels(rowOf("plan.md"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-row-open-split"));
    });
    cleanup();
    renderInWindow({ target: { kind: "project", projectSlug: "garden" }, splitView: { close: async () => true } });
    await screen.findByText("plan.md");
    await menuLabels(rowOf("plan.md"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-row-open-split"));
    });
    window.removeEventListener(OPEN_FILE_PANE_EVENT, listener);
    expect(seen.map((d) => [d.file.path, d.beside])).toEqual([
      ["/7/role/gardener/plan.md", null],
      ["/7/project/garden/plan.md", null],
    ]);
  });

  it("not on a phone, and not where the window doesn't offer it", async () => {
    mobileState.isMobile = true;
    renderInWindow();
    await screen.findByText("plan.md");
    expect(await menuLabels(rowOf("plan.md"))).not.toContain("Open in split view");
    expect(rowOf("plan.md").getAttribute("draggable")).toBeNull();
    cleanup();
    mobileState.isMobile = false;
    renderInWindow({ splitView: undefined });
    await screen.findByText("plan.md");
    expect(await menuLabels(rowOf("plan.md"))).not.toContain("Open in split view");
    expect(rowOf("plan.md").getAttribute("draggable")).toBeNull();
  });
});

describe("WorkspaceTab — dragging a file out", () => {
  it("only files drag; the drag carries the file as a file pane's", async () => {
    renderInWindow();
    await screen.findByText("plan.md");
    expect(rowOf("docs").getAttribute("draggable")).toBeNull();
    expect(rowOf("plan.md").getAttribute("draggable")).toBe("true");
    const dt = fakeDataTransfer();
    fireEvent.dragStart(rowOf("plan.md"), { dataTransfer: dt });
    expect(JSON.parse(dt.store.get(FILE_CHIP_MIME) ?? "null")).toEqual({
      host: ".workspace",
      path: "/7/identity/ada/plan.md",
      filename: "plan.md",
      origin: null,
    });
    expect(dt.effectAllowed).toBe("copy");
  });

  it("the window steps aside while dragging and comes back when the drop doesn't land", async () => {
    const { close } = renderInWindow();
    await screen.findByText("plan.md");
    document.body.style.pointerEvents = "none";
    vi.useFakeTimers();
    fireEvent.dragStart(rowOf("plan.md"), { dataTransfer: fakeDataTransfer() });
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId("window").style.visibility).toBe("hidden");
    expect(screen.getByTestId("overlay").style.visibility).toBe("hidden");
    expect(document.body.style.pointerEvents).toBe("auto");

    fireEvent.dragEnd(rowOf("plan.md"), { dataTransfer: fakeDataTransfer("none") });
    expect(screen.getByTestId("window").style.visibility).toBe("");
    expect(screen.getByTestId("overlay").style.visibility).toBe("");
    expect(document.body.style.pointerEvents).toBe("none");
    expect(close).not.toHaveBeenCalled();
  });

  it("a drop that lands closes the window", async () => {
    const { close } = renderInWindow();
    await screen.findByText("plan.md");
    vi.useFakeTimers();
    fireEvent.dragStart(rowOf("plan.md"), { dataTransfer: fakeDataTransfer() });
    act(() => vi.advanceTimersByTime(1));
    await act(async () => {
      fireEvent.dragEnd(rowOf("plan.md"), { dataTransfer: fakeDataTransfer("copy") });
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("window").style.visibility).toBe("hidden");
  });

  it("a drop that lands but the window stays open (unsaved changes kept): it comes back", async () => {
    closes = false;
    renderInWindow();
    await screen.findByText("plan.md");
    vi.useFakeTimers();
    fireEvent.dragStart(rowOf("plan.md"), { dataTransfer: fakeDataTransfer() });
    act(() => vi.advanceTimersByTime(1));
    await act(async () => {
      fireEvent.dragEnd(rowOf("plan.md"), { dataTransfer: fakeDataTransfer("copy") });
    });
    expect(screen.getByTestId("window").style.visibility).toBe("");
  });

  it("a drag that ends at once never hides the window", async () => {
    renderInWindow();
    await screen.findByText("plan.md");
    vi.useFakeTimers();
    fireEvent.dragStart(rowOf("plan.md"), { dataTransfer: fakeDataTransfer() });
    fireEvent.dragEnd(rowOf("plan.md"), { dataTransfer: fakeDataTransfer("none") });
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId("window").style.visibility).toBe("");
  });

  it("text dragged in the rename box isn't a file drag", async () => {
    renderInWindow();
    await screen.findByText("plan.md");
    const dt = fakeDataTransfer();
    const inner = rowOf("plan.md").querySelector("span") as HTMLElement;
    fireEvent.dragStart(inner, { dataTransfer: dt });
    expect(dt.store.has(FILE_CHIP_MIME)).toBe(false);
  });
});
