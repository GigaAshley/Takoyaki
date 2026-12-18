// The roles window's role view: picture, name, description (edited in
// place), the facts line, colour / voice, the tabs, the ⋯ menu, and the
// view-only treatment of shared roles for non-admins.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

// Archive confirms look up the agent's wake-ups first (default: none).
vi.mock("@/shell/archive-wakeup-check", async (o) =>
  (await import("@/shell/archive-wakeup-check.test-mocks")).archiveWakeupCheck(o),
);
beforeEach(() => resetWakeupCheckMock());

vi.mock("@/api/identities-api", async (o) => (await import("./roles-window.test-mocks")).identitiesApi(o));
vi.mock("@/api/instance-wide-api", async (o) => (await import("./roles-window.test-mocks")).instanceWideApi(o));
vi.mock("@/api/roles-archive-list-api", async () => (await import("./roles-window.test-mocks")).rolesArchiveListApi());
vi.mock("@/api/role-unarchive-api", async (o) => (await import("./roles-window.test-mocks")).roleUnarchiveApi(o));
vi.mock("@/api/role-archive-api", async () => (await import("./roles-window.test-mocks")).roleArchiveApi());
vi.mock("@/api/claude-session-api", async (o) => (await import("./roles-window.test-mocks")).claudeSessionApi(o));
vi.mock("@/api/role-skills-api", async (o) => (await import("./roles-window.test-mocks")).roleSkillsApi(o));
vi.mock("@/api/scheduled-agents-api", async (o) => (await import("./roles-window.test-mocks")).scheduledAgentsApi(o));
vi.mock("@/api/workspace-api", async (o) => (await import("./roles-window.test-mocks")).workspaceApi(o));
vi.mock("@/api/workspace-git-api", async (o) => (await import("./roles-window.test-mocks")).workspaceGitApi(o));
vi.mock("@/api/voice-api", async (o) => (await import("./roles-window.test-mocks")).voiceApi(o));
vi.mock("@/state/identities-store", async (o) => (await import("./roles-window.test-mocks")).identitiesStore(o));
vi.mock("@mdxeditor/editor", async () => (await import("./roles-window.test-mocks")).mdxEditor());

import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";
import { RoleSkillAlreadyExistsError } from "@/api/role-skills-api";
import { NEW_CONVERSATION_REQUEST_EVENT, type NewConversationRequest } from "@/lib/new-conversation-request";
import { DEFAULT_ROLE_FILE, m, machineRoleFile, resetRolesWindowMocks, store } from "./roles-window.test-mocks";
import { FileChangedError } from "@/api/file-changed-error";
import { __resetHostsSavesForTests } from "../use-hosts-saves";
import {
  ALLY,
  BOX,
  HOST_ID,
  SUPPORT,
  SUPPORT_ITEM,
  agent,
  backButton,
  expectLibrary,
  openMenu,
  openRoleFromLibrary,
  pressEscape,
  renderWindow,
} from "./roles-window.test-fixtures";
import { resetWakeupCheckMock, wakeupCheckMock } from "@/shell/archive-wakeup-check.test-mocks";

/** Type in the role-file editor the way a person does (a keypress, then the text). */
function typeInEditor(el: HTMLElement, init: { target: { value: string } }): void {
  fireEvent.keyDown(el, { key: "a" });
  fireEvent.change(el, init);
}

beforeEach(() => {
  resetRolesWindowMocks();
  m.listRolesForHost.mockResolvedValue([BOX, SUPPORT, ALLY]);
  m.listInstanceWide.mockResolvedValue({ isAdmin: false, items: [SUPPORT_ITEM] });
});
afterEach(() => {
  __resetKitDialogsForTests();
  __resetHostsSavesForTests();
});

/** Open the role view straight onto a role and wait for its file. */
async function openRole(name = "box-maintainer"): Promise<{ onOpenChange: ReturnType<typeof vi.fn> }> {
  const r = renderWindow();
  await openRoleFromLibrary(name);
  await waitFor(() => expect(m.getRoleFileByName).toHaveBeenCalled());
  return r;
}

/** The role file as the machine has it after the window's one-line edits. */
function lastSavedFile(): string {
  return machineRoleFile.text ?? "";
}

/** What the last one-line edit asked the machine to change: just those lines. */
function lastEdit(): { set: Record<string, unknown>; unset: string[] } {
  const calls = m.editRoleFrontmatter.mock.calls;
  const [, , set, unset] = calls[calls.length - 1] as [string, number, Record<string, unknown>, string[]];
  return { set, unset };
}

// ─── Name ───────────────────────────────────────────────────────────────────

describe("role view — name", () => {
  it("click the name → edit → Enter saves displayName into the frontmatter; the slug stays", async () => {
    await openRole();
    // The name is plain text until the role file has loaded, then a button.
    await waitFor(() => expect(screen.getByTestId("role-view-name").tagName).toBe("BUTTON"));
    const nameBtn = screen.getByTestId("role-view-name");
    fireEvent.click(nameBtn);
    const input = (await screen.findByTestId("role-view-name-input")) as HTMLInputElement;
    expect(input.value).toBe("Box Maintainer");
    fireEvent.change(input, { target: { value: "  Box   Keeper " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    // Only the name's line is sent to the machine — never the file the window loaded.
    expect(m.editRoleFrontmatter).toHaveBeenCalledWith("box-maintainer", HOST_ID, { displayName: "Box Keeper" }, []);
    expect(m.updateRoleFileByName).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId("role-view-name").textContent).toBe("Box Keeper"));
    // The library row follows.
    fireEvent.click(backButton());
    expect((await screen.findByTestId("roles-window-row-box-maintainer")).textContent).toContain("Box Keeper");
  });

  it("changing displayName in the role file editor updates the name at the top", async () => {
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-edit"));
    const editor = (await screen.findByTestId("mdxeditor")) as HTMLTextAreaElement;
    const next = DEFAULT_ROLE_FILE.replace("displayName: Box Maintainer", "displayName: Box Keeper");
    expect(next).not.toBe(DEFAULT_ROLE_FILE);
    typeInEditor(editor, { target: { value: next } });
    fireEvent.click(screen.getByTestId("role-view-save"));
    await waitFor(() => expect(screen.getByTestId("role-view-name").textContent).toBe("Box Keeper"));
  });

  it("an empty name keeps the old one and saves nothing", async () => {
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-name"));
    const input = await screen.findByTestId("role-view-name-input");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.queryByTestId("role-view-name-input")).toBeNull());
    expect(screen.getByTestId("role-view-name").textContent).toBe("Box Maintainer");
    expect(m.editRoleFrontmatter).not.toHaveBeenCalled();
  });

  it("Esc cancels the edit without saving and without leaving the role", async () => {
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-name"));
    const input = await screen.findByTestId("role-view-name-input");
    fireEvent.change(input, { target: { value: "Never saved" } });
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("role-view-name-input")).toBeNull());
    expect(screen.getByTestId("role-view-name").textContent).toBe("Box Maintainer");
    expect(screen.getByTestId("role-view-facts")).toBeTruthy();
    expect(m.editRoleFrontmatter).not.toHaveBeenCalled();
  });
});

// ─── Description ────────────────────────────────────────────────────────────

describe("role view — description", () => {
  it("an empty description shows a faded 'No description'; click → edit → Enter saves it into the frontmatter", async () => {
    await openRole();
    const desc = await screen.findByTestId("role-view-description");
    expect(desc.textContent).toBe("No description");
    expect(desc.querySelector(".italic")).toBeTruthy();

    fireEvent.click(desc);
    const input = (await screen.findByTestId("role-view-description-input")) as HTMLTextAreaElement;
    expect(input.value).toBe("");
    fireEvent.change(input, { target: { value: "  Keeps   the box\nhealthy  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    expect(m.editRoleFrontmatter).toHaveBeenCalledWith("box-maintainer", HOST_ID, { description: "Keeps the box healthy" }, []);
    await waitFor(() => expect(screen.getByTestId("role-view-description").textContent).toBe("Keeps the box healthy"));
    expect(screen.getByTestId("role-view-description").querySelector(".italic")).toBeNull();
    // The library row follows.
    fireEvent.click(backButton());
    expect((await screen.findByTestId("roles-window-row-box-maintainer")).textContent).toContain("Keeps the box healthy");
  });

  it("clearing the description removes the key from the frontmatter", async () => {
    m.getRoleFileByName.mockResolvedValue({
      markdown: "---\ndisplayName: Box Maintainer\ndescription: Old words\nowner: robin\n---\n\nBody.\n",
    });
    await openRole();
    const desc = await screen.findByTestId("role-view-description");
    await waitFor(() => expect(desc.textContent).toBe("Old words"));
    fireEvent.click(desc);
    const input = (await screen.findByTestId("role-view-description-input")) as HTMLTextAreaElement;
    expect(input.value).toBe("Old words");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    expect(lastEdit()).toEqual({ set: {}, unset: ["description"] });
    expect(lastSavedFile()).toBe("---\ndisplayName: Box Maintainer\nowner: robin\n---\n\nBody.\n");
    await waitFor(() => expect(screen.getByTestId("role-view-description").textContent).toBe("No description"));
  });

  it("Esc cancels the edit without saving and without leaving the role", async () => {
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-description"));
    const input = await screen.findByTestId("role-view-description-input");
    fireEvent.change(input, { target: { value: "Never saved" } });
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("role-view-description-input")).toBeNull());
    expect(screen.getByTestId("role-view-description").textContent).toBe("No description");
    expect(screen.getByTestId("role-view-facts")).toBeTruthy();
    expect(m.editRoleFrontmatter).not.toHaveBeenCalled();
  });

  it("a stored description longer than the editor's limit isn't cut by clicking in and out", async () => {
    const long = "word ".repeat(80).trim();
    m.getRoleFileByName.mockResolvedValue({ markdown: `---\ndescription: "${long}"\n---\n\n# Box\n` });
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-description"));
    fireEvent.blur(await screen.findByTestId("role-view-description-input"));
    await waitFor(() => expect(screen.queryByTestId("role-view-description-input")).toBeNull());
    expect(m.editRoleFrontmatter).not.toHaveBeenCalled();
  });

  it("a multi-line description in the file shows as one line", async () => {
    m.getRoleFileByName.mockResolvedValue({
      markdown: "---\ndescription: >-\n  Keeps the box\n  healthy.\n---\n\n# Box\n",
    });
    await openRole();
    await waitFor(() => expect(screen.getByTestId("role-view-description").textContent).toBe("Keeps the box healthy."));
  });

  it("while the role file is being edited, colour, voice, picture and description are locked", async () => {
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-edit"));
    await screen.findByTestId("mdxeditor");
    expect((screen.getByTestId("role-view-color") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("role-view-voice") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("role-view-avatar-button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("role-view-description"));
    expect(screen.queryByTestId("role-view-description-input")).toBeNull();
  });

  it("an unchanged description isn't written", async () => {
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-description"));
    fireEvent.keyDown(await screen.findByTestId("role-view-description-input"), { key: "Enter" });
    await waitFor(() => expect(screen.queryByTestId("role-view-description-input")).toBeNull());
    expect(m.editRoleFrontmatter).not.toHaveBeenCalled();
  });

  it("a failed save shows the kit alert", async () => {
    const dialogs = autoAnswerKitDialogs();
    m.editRoleFrontmatter.mockRejectedValue(new Error("disk full"));
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-description"));
    const input = await screen.findByTestId("role-view-description-input");
    fireEvent.change(input, { target: { value: "x" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(dialogs.calls[0].opts.title).toBe("Couldn't save the description");
    expect(dialogs.calls[0].opts.body).toBe("disk full");
  });
});

// ─── Facts, tabs ────────────────────────────────────────────────────────────

describe("role view — facts line and tabs", () => {
  it("one agent: '1 agent holds this role' — no host named", async () => {
    store.identities = [agent("tabitha", ["box-maintainer"])];
    await openRole();
    expect(screen.getByTestId("role-view-facts").textContent).not.toContain("boreal");
    expect(screen.getByTestId("role-view-facts").textContent).toMatch(new RegExp("^" + "1 agent holds this role"));
  });

  it("several agents: plural; none: 'No agents hold this role'", async () => {
    store.identities = [agent("tabitha", ["box-maintainer"]), agent("rex", ["box-maintainer"])];
    await openRole();
    expect(screen.getByTestId("role-view-facts").textContent).toMatch(new RegExp("^" + "2 agents hold this role"));
    fireEvent.click(backButton());
    await openRoleFromLibrary("ally-role");
    expect(screen.getByTestId("role-view-facts").textContent).toMatch(new RegExp("^" + "No agents hold this role"));
  });

  it("a shared role says it's shared and, for a non-admin, counts its agents everywhere", async () => {
    store.identities = [agent("sam", ["support-bot"], 9)];
    await openRole("support-bot");
    expect(screen.getByTestId("role-view-facts").textContent).toMatch(new RegExp("^" + "1 agent holds this role · shared"));
  });

  it("an admin sees how far a shared role reaches, and its agents only on those hosts", async () => {
    m.listInstanceWide.mockResolvedValue({
      isAdmin: true,
      items: [
        {
          ...SUPPORT_ITEM,
          targets: [String(HOST_ID), "9"],
          writeBack: [],
          hosts: [
            { machineId: String(HOST_ID), hostName: "boreal", hostRowIds: [String(HOST_ID)], state: "current" },
            { machineId: "9", hostName: "nine", hostRowIds: ["9"], state: "current" },
          ],
        },
      ],
    });
    store.identities = [agent("sam", ["support-bot"], 9), agent("ola", ["support-bot"], 7)];
    await openRole("support-bot");
    await waitFor(() =>
      expect(screen.getByTestId("role-view-facts").textContent).toMatch(new RegExp("^" + "1 agent holds this role · on 2 hosts")),
    );
  });

  it("tabs are Role file / Skills / Files — no skill count; Git only when the folder has a repo", async () => {
    m.listRoleSkills.mockResolvedValue([{ name: "a" }, { name: "b" }]);
    await openRole();
    const tabs = screen.getByTestId("role-view-tabs");
    expect(Array.from(tabs.querySelectorAll("button")).map((b) => b.textContent)).toEqual([
      "Role file",
      "Skills",
      "Files",
    ]);
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    await screen.findByTestId("role-view-skill-a");
    expect(screen.getByTestId("role-view-tab-skills").textContent).toBe("Skills");
    expect(screen.queryByTestId("role-view-tab-git")).toBeNull();
  });

  it("shows a Git tab when the role's folder holds a repo", async () => {
    m.hasGitRepos.mockResolvedValue(true);
    await openRole();
    expect(await screen.findByTestId("role-view-tab-git")).toBeTruthy();
  });

  it("the role file reads formatted; Edit → Save writes it", async () => {
    await openRole();
    expect((await screen.findByTestId("role-view-role-file")).querySelector("h1")?.textContent).toBe("Box Maintainer");
    fireEvent.click(screen.getByTestId("role-view-edit"));
    const editor = (await screen.findByTestId("mdxeditor")) as HTMLTextAreaElement;
    expect(editor.value).toBe(DEFAULT_ROLE_FILE);
    expect((screen.getByTestId("role-view-save") as HTMLButtonElement).disabled).toBe(true);
    const next = DEFAULT_ROLE_FILE.replace("Keeps the box healthy.", "Keeps it humming.");
    typeInEditor(editor, { target: { value: next } });
    fireEvent.click(screen.getByTestId("role-view-save"));
    await waitFor(() => expect(m.updateRoleFileByName).toHaveBeenCalledWith("box-maintainer", HOST_ID, next, "v0"));
    await waitFor(() => expect(screen.getByTestId("role-view-role-file").textContent).toContain("Keeps it humming."));
    expect(screen.getByTestId("role-view-edit")).toBeTruthy();
  });

  it("an agent edited the role file meanwhile: Keep my edits keeps the draft; saving again goes over the newer version", async () => {
    m.updateRoleFileByName.mockRejectedValueOnce(new FileChangedError("v-agent"));
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-edit"));
    const editor = (await screen.findByTestId("mdxeditor")) as HTMLTextAreaElement;
    const next = DEFAULT_ROLE_FILE.replace("Keeps the box healthy.", "Mine.");
    typeInEditor(editor, { target: { value: next } });
    fireEvent.click(screen.getByTestId("role-view-save"));
    expect(await screen.findByText(/Save again to overwrite it with your edits/)).toBeTruthy();
    expect(dialogs.calls[0].opts).toMatchObject({ title: "This file changed on disk", cancelLabel: "Keep my edits" });
    expect((screen.getByTestId("mdxeditor") as HTMLTextAreaElement).value).toBe(next);
    fireEvent.click(screen.getByTestId("role-view-save"));
    await waitFor(() => expect(m.updateRoleFileByName).toHaveBeenLastCalledWith("box-maintainer", HOST_ID, next, "v-agent"));
  });

  it("an agent edited the role file meanwhile: Reload shows its version", async () => {
    m.updateRoleFileByName.mockRejectedValueOnce(new FileChangedError("v-agent"));
    autoAnswerKitDialogs({ confirm: true });
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-edit"));
    typeInEditor((await screen.findByTestId("mdxeditor")) as HTMLTextAreaElement, { target: { value: "mine" } });
    m.getRoleFileByName.mockResolvedValueOnce({ markdown: DEFAULT_ROLE_FILE + "\nAn agent's line.\n", version: "v-agent" });
    fireEvent.click(screen.getByTestId("role-view-save"));
    await waitFor(() => expect((screen.getByTestId("mdxeditor") as HTMLTextAreaElement).value).toContain("An agent's line."));
    expect(m.updateRoleFileByName).toHaveBeenCalledTimes(1);
  });

  it("the editor settling on its own after Edit (no typing) isn't an edit — Cancel leaves without asking", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-edit"));
    // The rich editor re-serialises the file once more, with no user input.
    fireEvent.change(await screen.findByTestId("mdxeditor"), { target: { value: DEFAULT_ROLE_FILE + "\n" } });
    expect((screen.getByTestId("role-view-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("role-view-cancel-edit"));
    await waitFor(() => expect(screen.getByTestId("role-view-edit")).toBeTruthy());
    expect(dialogs.calls).toHaveLength(0);
  });

  it("Esc while editing the role file with changes asks; 'no' keeps the draft", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    await openRole();
    fireEvent.click(await screen.findByTestId("role-view-edit"));
    typeInEditor(await screen.findByTestId("mdxeditor"), { target: { value: "changed" } });
    pressEscape();
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect((screen.getByTestId("mdxeditor") as HTMLTextAreaElement).value).toBe("changed");
  });
});

// ─── Picture, colour, voice ─────────────────────────────────────────────────

describe("role view — picture, colour and voice", () => {
  it("uploading a picture saves the file first, then merges avatar: into the role file", async () => {
    const order: string[] = [];
    m.updateRoleAvatarByName.mockImplementation(async () => {
      order.push("avatar");
      return { filename: "box-maintainer.png", avatarUrl: "/x" };
    });
    m.editRoleFrontmatter.mockImplementation(async () => {
      order.push("file");
      return { markdown: DEFAULT_ROLE_FILE, version: "v2" };
    });
    await openRole();
    await waitFor(() => expect((screen.getByTestId("role-view-avatar-button") as HTMLButtonElement).disabled).toBe(false));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array([1, 2, 3])], "me.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(order).toEqual(["avatar", "file"]));
    expect(m.updateRoleAvatarByName).toHaveBeenCalledWith(HOST_ID, "box-maintainer", file);
    expect(lastEdit()).toEqual({ set: { avatar: "box-maintainer.png" }, unset: [] });
  });

  it("Voice: pick one and apply → voice: merged into the frontmatter", async () => {
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-voice"));
    const pop = await screen.findByTestId("role-view-voice-popover");
    const select = within(pop).getByRole("combobox") as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: "Matthew" } });
    fireEvent.click(within(pop).getByTestId("voice-picker-apply"));
    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    expect(lastEdit()).toEqual({ set: { voice: "Matthew" }, unset: [] });
    expect(screen.getByTestId("role-view-voice").textContent).toContain("Matthew");
  });

  it("Colour: the window re-tints while dragging and saves colorHue: when the pop-over closes", async () => {
    await openRole();
    const win = screen.getByTestId("roles-window");
    expect(win.style.getPropertyValue("--pv-id-hue")).toBe("320");
    fireEvent.click(screen.getByTestId("role-view-color"));
    const pop = await screen.findByTestId("role-view-color-popover");
    fireEvent.change(within(pop).getByRole("slider"), { target: { value: "42" } });
    await waitFor(() => expect(win.style.getPropertyValue("--pv-id-hue")).toBe("42"));
    expect(m.editRoleFrontmatter).not.toHaveBeenCalled();
    // Click away closes it and commits.
    fireEvent.mouseDown(screen.getByTestId("role-view-facts"));
    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    expect(lastEdit()).toEqual({ set: { colorHue: 42 }, unset: [] });
    expect(screen.queryByTestId("role-view-color-popover")).toBeNull();
  });

  it("Esc closes the colour pop-over (and commits) without leaving the role", async () => {
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-color"));
    const pop = await screen.findByTestId("role-view-color-popover");
    fireEvent.change(within(pop).getByRole("slider"), { target: { value: "10" } });
    pressEscape();
    await waitFor(() => expect(screen.queryByTestId("role-view-color-popover")).toBeNull());
    await waitFor(() => expect(lastSavedFile()).toContain("colorHue: '10'"));
    expect(screen.getByTestId("role-view-facts")).toBeTruthy();
  });
});

// ─── ⋯ menu ─────────────────────────────────────────────────────────────────

describe("role view — ⋯ menu", () => {
  it("Start a conversation asks for the new-conversation dialog with this role and closes the window", async () => {
    const seen: NewConversationRequest[] = [];
    const onReq = (e: Event): void => {
      seen.push((e as CustomEvent<NewConversationRequest>).detail);
    };
    window.addEventListener(NEW_CONVERSATION_REQUEST_EVENT, onReq);
    try {
      const { onOpenChange } = await openRole();
      const menu = await openMenu("role-view-menu");
      fireEvent.click(within(menu).getByTestId("role-view-start-conversation"));
      await waitFor(() => expect(seen).toEqual([{ hostId: HOST_ID, role: "box-maintainer" }]));
      expect(onOpenChange).toHaveBeenCalledWith(false, "start-conversation");
    } finally {
      window.removeEventListener(NEW_CONVERSATION_REQUEST_EVENT, onReq);
    }
  });

  it("Start a conversation with unsaved role-file edits asks first; 'no' stays and sends nothing", async () => {
    const seen: NewConversationRequest[] = [];
    const onReq = (e: Event): void => {
      seen.push((e as CustomEvent<NewConversationRequest>).detail);
    };
    window.addEventListener(NEW_CONVERSATION_REQUEST_EVENT, onReq);
    try {
      const dialogs = autoAnswerKitDialogs({ confirm: false });
      const { onOpenChange } = await openRole();
      fireEvent.click(await screen.findByTestId("role-view-edit"));
      typeInEditor(await screen.findByTestId("mdxeditor"), { target: { value: "changed" } });
      const menu = await openMenu("role-view-menu");
      fireEvent.click(within(menu).getByTestId("role-view-start-conversation"));
      await waitFor(() => expect(dialogs.calls).toHaveLength(1));
      expect(dialogs.calls[0].opts.title).toBe("Discard your changes?");
      expect(seen).toEqual([]);
      expect(onOpenChange).not.toHaveBeenCalled();
      // Still editing. (The test editor is a stand-in the empty-pane guard can
      // swap out after 200ms on a busy run, so check the edit state, not it.)
      expect(screen.getByTestId("role-view-save")).toBeTruthy();
    } finally {
      window.removeEventListener(NEW_CONVERSATION_REQUEST_EVENT, onReq);
    }
  });

  it("a non-admin gets no sharing actions", async () => {
    await openRole();
    const menu = await openMenu("role-view-menu");
    expect(within(menu).queryByTestId("role-view-promote")).toBeNull();
    expect(within(menu).queryByTestId("role-view-delete-everywhere")).toBeNull();
    expect(within(menu).getByTestId("role-view-archive")).toBeTruthy();
  });

  it("admin: Make instance-wide… confirms, promotes, and refreshes the shared list", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [SUPPORT_ITEM] });
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole();
    const menu = await openMenu("role-view-menu");
    fireEvent.click(within(menu).getByTestId("role-view-promote"));
    await waitFor(() =>
      expect(m.promote).toHaveBeenCalledWith("role", "box-maintainer", HOST_ID, { targets: "all", writeBack: [] }),
    );
    expect(m.previewPromote).toHaveBeenCalledWith("role", "box-maintainer", HOST_ID, "all");
    // First the machine picker, then what gets copied.
    expect(dialogs.calls[0].opts.title).toBe("Make Box Maintainer instance-wide?");
    expect((dialogs.calls[0].opts as { confirmLabel?: string }).confirmLabel).toBe("Continue");
    expect((dialogs.calls[1].opts as { confirmLabel?: string }).confirmLabel).toBe("Make instance-wide");
    expect(String(dialogs.calls[1].opts.body)).toContain("copied to every host");
    await waitFor(() => expect(m.listInstanceWide.mock.calls.length).toBeGreaterThan(1));
    expect(m.listInstanceWide).toHaveBeenCalledWith("role", HOST_ID);
    await waitFor(() => expect(screen.getByTestId("role-view-facts").textContent).toContain("shared"));
  });

  it("admin: declining the promote confirm does nothing", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [] });
    autoAnswerKitDialogs({ confirm: false });
    await openRole();
    const menu = await openMenu("role-view-menu");
    fireEvent.click(within(menu).getByTestId("role-view-promote"));
    await waitFor(() => expect(m.listSharedMachines).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(m.previewPromote).not.toHaveBeenCalled();
    expect(m.promote).not.toHaveBeenCalled();
  });

  it("admin: a role too big to share gets an alert, no confirm", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [] });
    m.previewPromote.mockResolvedValue({ files: 9000, bytes: 1, tooLarge: true, clashes: [], unreachable: [] });
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole();
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-promote"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(2));
    expect(dialogs.calls[1].kind).toBe("alert");
    expect(String(dialogs.calls[1].opts.body)).toContain("9000 files");
    expect(m.promote).not.toHaveBeenCalled();
  });

  it("admin: Delete from every host… names how many hosts, removes it everywhere and goes back to the library", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [SUPPORT_ITEM] });
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole("support-bot");
    const menu = await openMenu("role-view-menu");
    expect(within(menu).queryByTestId("role-view-promote")).toBeNull();
    expect(within(menu).getByTestId("role-view-delete-everywhere").textContent).toContain("Delete from every host…");
    fireEvent.click(within(menu).getByTestId("role-view-delete-everywhere"));
    await waitFor(() => expect(m.removeInstanceWide).toHaveBeenCalledWith("role", "support-bot"));
    expect(dialogs.calls[0].opts.title).toBe("Delete Support Bot from every host?");
    expect(String(dialogs.calls[0].opts.body)).toMatch(/all 4 hosts/);
    expect((dialogs.calls[0].opts as { confirmLabel?: string }).confirmLabel).toBe("Delete everywhere");
    await expectLibrary();
  });

  it("admin: Hosts… opens the host picker on the role's lists; nothing changed saves nothing", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [{ ...SUPPORT_ITEM, targets: "all", writeBack: ["1"] }] });
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole("support-bot");
    const menu = await openMenu("role-view-menu");
    fireEvent.click(within(menu).getByTestId("role-view-machines"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(dialogs.calls[0].opts.title).toBe("Hosts for Support Bot");
    expect(m.saveMachines).not.toHaveBeenCalled();
  });

  it("admin: Hosts… reopened right after a save shows what was saved, before the slow refresh answers", async () => {
    m.listInstanceWide.mockResolvedValueOnce({
      isAdmin: true,
      items: [{ ...SUPPORT_ITEM, targets: "all", writeBack: ["1"] }],
    });
    // The refresh after the save never answers, like a slow one still out.
    m.listInstanceWide.mockReturnValue(new Promise(() => {}));
    const reopened: Array<{ alpha: boolean; boreal: boolean }> = [];
    autoAnswerKitDialogs({
      confirm: (opts) => {
        if (opts.title !== "Hosts for Support Bot") return true;
        const { container, unmount } = render(<>{opts.body}</>);
        const writes = (id: string) =>
          container.querySelector(`[data-testid="shared-machines-writeback-${id}"]`) as HTMLInputElement;
        if (m.saveMachines.mock.calls.length === 0) {
          expect(container.textContent).toContain("edits made there are replaced by the shared copy");
          fireEvent.click(writes("2"));
          unmount();
          return true;
        }
        reopened.push({ alpha: writes("1").checked, boreal: writes("2").checked });
        unmount();
        return false;
      },
    });
    await openRole("support-bot");
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-machines"));
    await waitFor(() =>
      expect(m.saveMachines).toHaveBeenCalledWith("role", "support-bot", { targets: "all", writeBack: ["1", "2"] }),
    );
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-machines"));
    await waitFor(() => expect(reopened).toEqual([{ alpha: true, boreal: true }]));
  });

  /** Answer the Hosts… picker: tick/untick host 2's write-back on the first open; record each open's ticks. */
  function answerHostsPicker(opened: Array<{ alpha: boolean; boreal: boolean }>) {
    return autoAnswerKitDialogs({
      confirm: (opts) => {
        if (opts.title !== "Hosts for Support Bot") return true;
        const { container, unmount } = render(<>{opts.body}</>);
        const writes = (id: string) =>
          container.querySelector(`[data-testid="shared-machines-writeback-${id}"]`) as HTMLInputElement;
        opened.push({ alpha: writes("1").checked, boreal: writes("2").checked });
        const first = opened.length === 1;
        if (first) fireEvent.click(writes("2"));
        unmount();
        return first;
      },
    });
  }

  async function openHosts(): Promise<void> {
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-machines"));
  }

  it("admin: while a save waits on the server, Hosts… shows what was picked and the role says it's saving", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [{ ...SUPPORT_ITEM, targets: "all", writeBack: ["1"] }] });
    let answerSave: (lists: unknown) => void = () => {};
    m.saveMachines.mockImplementation(() => new Promise((r) => (answerSave = r)));
    const opened: Array<{ alpha: boolean; boreal: boolean }> = [];
    answerHostsPicker(opened);
    await openRole("support-bot");
    await openHosts();
    await waitFor(() => expect(m.saveMachines).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("role-view-facts").textContent).toContain("saving hosts…"));
    await openHosts();
    await waitFor(() => expect(opened).toEqual([{ alpha: true, boreal: false }, { alpha: true, boreal: true }]));
    answerSave({ targets: "all", writeBack: ["1", "2"] });
    await waitFor(() => expect(screen.getByTestId("role-view-facts").textContent).not.toContain("saving hosts…"));
  });

  it("admin: the roles window closed and opened afresh during a waiting save still shows it", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [{ ...SUPPORT_ITEM, targets: "all", writeBack: ["1"] }] });
    m.saveMachines.mockImplementation(() => new Promise(() => {}));
    const opened: Array<{ alpha: boolean; boreal: boolean }> = [];
    answerHostsPicker(opened);
    await openRole("support-bot");
    await openHosts();
    await waitFor(() => expect(m.saveMachines).toHaveBeenCalled());
    // Torn down and built again (as one place that opens it does); the server still has the old lists.
    cleanup();
    await openRole("support-bot");
    await waitFor(() => expect(screen.getByTestId("role-view-facts").textContent).toContain("saving hosts…"));
    await openHosts();
    await waitFor(() => expect(opened[1]).toEqual({ alpha: true, boreal: true }));
  });

  it("admin: a save that fails puts the old ticks back and says so", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [{ ...SUPPORT_ITEM, targets: "all", writeBack: ["1"] }] });
    m.saveMachines.mockRejectedValue(new Error("Host list is busy"));
    const opened: Array<{ alpha: boolean; boreal: boolean }> = [];
    const dialogs = answerHostsPicker(opened);
    await openRole("support-bot");
    await openHosts();
    await waitFor(() => expect(dialogs.calls.some((c) => c.kind === "alert")).toBe(true));
    const alert = dialogs.calls.find((c) => c.kind === "alert")!;
    expect(alert.opts.title).toBe("Couldn't save the hosts");
    expect(String(alert.opts.body)).toContain("Host list is busy");
    expect(String(alert.opts.body)).toContain("The hosts are as they were.");
    expect(screen.getByTestId("role-view-facts").textContent).not.toContain("saving hosts…");
    await openHosts();
    await waitFor(() => expect(opened[1]).toEqual({ alpha: true, boreal: false }));
  });

  it("Archive role… is one confirm naming the agents that hold it; yes archives and returns to the library", async () => {
    store.identities = [
      agent("tabitha", ["box-maintainer"], HOST_ID, "Fix the printer"),
      agent("rex", ["box-maintainer"]),
      agent("other-host", ["box-maintainer"], 9),
    ];
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole();
    const menu = await openMenu("role-view-menu");
    fireEvent.click(within(menu).getByTestId("role-view-archive"));
    // The list is the machine's (other-host's agent isn't on it), and the archive takes exactly it.
    await waitFor(() => expect(m.archiveRole).toHaveBeenCalledWith(HOST_ID, "box-maintainer", ["tabitha", "rex"], expect.any(Function)));
    expect(m.getRoleArchivePreflight).toHaveBeenCalledWith(HOST_ID, "box-maintainer");
    expect(dialogs.calls).toHaveLength(1);
    expect(dialogs.calls[0].opts.title).toBe("Archive Box Maintainer?");
    expect(dialogs.calls[0].opts.body).toBe("This also archives the 2 agents holding it:\n• Fix the printer\n• Rex");
    await expectLibrary();
    await waitFor(() => expect(screen.queryByTestId("roles-window-row-box-maintainer")).toBeNull());
    expect(screen.getByTestId("roles-window-row-ally-role")).toBeTruthy();
    // The archived list is fetched again (the row count follows).
    expect(m.listArchivedRoles.mock.calls.length).toBeGreaterThan(1);
  });

  it("Archive role… names which holders have wake-ups that would stop", async () => {
    store.identities = [
      agent("tabitha", ["box-maintainer"], HOST_ID, "Fix the printer"),
      agent("rex", ["box-maintainer"]),
    ];
    wakeupCheckMock.impl = async (_hostId, identityKey) =>
      identityKey === "rex"
        ? { status: "checked", active: [{ slug: "s", name: "Standup", scheduleHuman: "Daily at 09:00" }] }
        : { status: "checked", active: [] };
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    await openRole();
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-archive"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(wakeupCheckMock.calls).toEqual([
      [HOST_ID, "tabitha"],
      [HOST_ID, "rex"],
    ]);
    expect(dialogs.calls[0].opts.body).toBe(
      "This also archives the 2 agents holding it:\n• Fix the printer\n• Rex\n\n" +
        "1 of these agents has scheduled wake-ups that will stop: Rex (1).\n\n" +
        "If this work should keep running, set it up as a scheduled conversation (clock icon) first.",
    );
    expect(m.archiveRole).not.toHaveBeenCalled();
  });

  it("Archive with no agents says so; 'no' archives nothing", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    await openRole();
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-archive"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(String(dialogs.calls[0].opts.body)).toMatch(/^No agents hold it\./);
    expect(m.archiveRole).not.toHaveBeenCalled();
    expect(screen.getByTestId("role-view-facts")).toBeTruthy();
  });

  it("when who holds it changed, nothing is archived and the confirm comes back with the new list", async () => {
    store.identities = [agent("tabitha", ["box-maintainer"], HOST_ID, "Fix the printer")];
    const { MachineChangeError } = await import("@/api/machine-changes-api");
    m.archiveRole.mockRejectedValueOnce(
      new MachineChangeError("changed", 409, "contents_changed", {
        role: "box-maintainer",
        agents: [
          { name: "tabitha", displayName: "Tabitha", task: "Fix the printer" },
          { name: "newbie", displayName: "Newbie", task: "" },
        ],
      }),
    );
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole();
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-archive"));
    await waitFor(() => expect(m.archiveRole).toHaveBeenCalledTimes(2));
    expect(dialogs.calls).toHaveLength(2);
    expect(dialogs.calls[1].opts.title).toBe("Who holds Box Maintainer changed — archive it?");
    expect(dialogs.calls[1].opts.body).toBe("This also archives the 2 agents holding it:\n• Fix the printer\n• Newbie");
    expect(m.archiveRole.mock.calls[1][2]).toEqual(["tabitha", "newbie"]);
  });

  it("a failed archive shows the kit alert and stays", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    m.archiveRole.mockRejectedValue(new Error("busy"));
    await openRole();
    fireEvent.click(within(await openMenu("role-view-menu")).getByTestId("role-view-archive"));
    await waitFor(() => expect(dialogs.calls.some((c) => c.kind === "alert")).toBe(true));
    expect(dialogs.calls[1].opts.title).toBe("Couldn't archive Box Maintainer");
    expect(screen.getByTestId("role-view-facts")).toBeTruthy();
  });

  it("a shared role's Archive is greyed out, pointing at its host list (admin)", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [SUPPORT_ITEM] });
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    await openRole("support-bot");
    const menu = await openMenu("role-view-menu");
    const archive = within(menu).getByTestId("role-view-archive");
    expect(archive.getAttribute("aria-disabled")).toBe("true");
    expect(archive.textContent).toContain("A shared role is taken off hosts under Hosts… instead");
    fireEvent.click(archive);
    expect(dialogs.calls).toHaveLength(0);
    expect(m.archiveRole).not.toHaveBeenCalled();
  });
});

// ─── Borrowable ─────────────────────────────────────────────────────────────

describe("role view — borrowable", () => {
  const borrowableSwitch = (): HTMLInputElement => screen.getByTestId("role-view-borrowable") as HTMLInputElement;

  it("off by default; switching it on writes borrowable: true and the library shows the tag", async () => {
    await openRole();
    await waitFor(() => expect(borrowableSwitch().disabled).toBe(false));
    expect(borrowableSwitch().checked).toBe(false);
    fireEvent.click(borrowableSwitch());
    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    expect(lastEdit()).toEqual({ set: { borrowable: true }, unset: [] });
    await waitFor(() => expect(borrowableSwitch().checked).toBe(true));
    fireEvent.click(backButton());
    expect(await screen.findByTestId("roles-window-row-box-maintainer-borrowable")).toBeTruthy();
  });

  it("a borrowable role shows it on; switching it off removes the key", async () => {
    m.getRoleFileByName.mockResolvedValue({
      markdown: "---\ndisplayName: Box Maintainer\nborrowable: true\n---\n\n# Box Maintainer\n",
    });
    await openRole();
    await waitFor(() => expect(borrowableSwitch().checked).toBe(true));
    fireEvent.click(borrowableSwitch());
    await waitFor(() => expect(m.editRoleFrontmatter).toHaveBeenCalledTimes(1));
    expect(lastEdit()).toEqual({ set: {}, unset: ["borrowable"] });
    await waitFor(() => expect(borrowableSwitch().checked).toBe(false));
  });

  it("a failed save puts the switch back and says so", async () => {
    const dialogs = autoAnswerKitDialogs();
    m.editRoleFrontmatter.mockRejectedValue(new Error("disk full"));
    await openRole();
    await waitFor(() => expect(borrowableSwitch().disabled).toBe(false));
    fireEvent.click(borrowableSwitch());
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(dialogs.calls[0].opts.title).toBe("Couldn't save the borrowable setting");
    await waitFor(() => expect(borrowableSwitch().checked).toBe(false));
  });
});

// ─── Read-only (non-admin, shared role) ─────────────────────────────────────

describe("role view — a shared role for a non-admin is view-only", () => {
  it("no Edit, no picture button, colour and voice disabled, description not editable, a plain note", async () => {
    await openRole("support-bot");
    await screen.findByTestId("role-view-role-file");
    expect(screen.queryByTestId("role-view-edit")).toBeNull();
    expect(screen.queryByTestId("role-view-avatar-button")).toBeNull();
    expect((screen.getByTestId("role-view-color") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("role-view-voice") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("role-view-borrowable") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId("role-view-readonly-note").textContent).toMatch(/only an admin can change it/i);
    const roleName = screen.getByTestId("role-view-name");
    expect(roleName.tagName).toBe("DIV");
    fireEvent.click(roleName);
    expect(screen.queryByTestId("role-view-name-input")).toBeNull();
    const desc = screen.getByTestId("role-view-description");
    expect(desc.tagName).toBe("P");
    fireEvent.click(desc);
    expect(screen.queryByTestId("role-view-description-input")).toBeNull();
    const menu = await openMenu("role-view-menu");
    expect(within(menu).getByTestId("role-view-archive").getAttribute("aria-disabled")).toBe("true");
    expect(within(menu).getByTestId("role-view-archive").textContent).toContain("Only an admin can change a shared role");
  });

  it("on a host that writes the role back, a non-admin can edit it", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: false, items: [{ ...SUPPORT_ITEM, writeBackHere: true }] });
    await openRole("support-bot");
    expect(await screen.findByTestId("role-view-edit")).toBeTruthy();
    expect(screen.queryByTestId("role-view-readonly-note")).toBeNull();
    expect(screen.getByText("Changes reach the role's other hosts.")).toBeTruthy();
    const menu = await openMenu("role-view-menu");
    // Still no sharing actions — those stay with admins.
    expect(within(menu).queryByTestId("role-view-machines")).toBeNull();
    expect(within(menu).queryByTestId("role-view-delete-everywhere")).toBeNull();
  });

  it("skills: listed but no New skill (also not on the empty state)", async () => {
    m.listRoleSkills.mockResolvedValue([{ name: "triage" }]);
    await openRole("support-bot");
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    expect(await screen.findByTestId("role-view-skill-triage")).toBeTruthy();
    expect(screen.queryByTestId("role-view-new-skill")).toBeNull();
  });

  it("skills empty state has no New skill either", async () => {
    await openRole("support-bot");
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    expect(await screen.findByText("No skills yet")).toBeTruthy();
    expect(screen.queryByTestId("role-view-new-skill")).toBeNull();
  });

  it("Files tab is read-only: no Upload, New folder or New file", async () => {
    m.listWorkspace.mockResolvedValue({
      entries: [{ name: "notes.md", type: "file", size: 10, mtimeMs: 1, path: "notes.md" }],
      path: "",
    });
    await openRole("support-bot");
    fireEvent.click(screen.getByTestId("role-view-tab-files"));
    expect(await screen.findByText("notes.md")).toBeTruthy();
    expect(m.listWorkspace).toHaveBeenCalledWith({ kind: "role", roleSlug: "support-bot" }, HOST_ID, "");
    expect(screen.queryByRole("button", { name: /^Upload$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^New file$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^New folder$/ })).toBeNull();
  });

  it("the same role is editable for its own host's files when you're an admin", async () => {
    m.listInstanceWide.mockResolvedValue({ isAdmin: true, items: [SUPPORT_ITEM] });
    m.listWorkspace.mockResolvedValue({ entries: [], path: "" });
    await openRole("support-bot");
    expect(await screen.findByTestId("role-view-edit")).toBeTruthy();
    fireEvent.click(screen.getByTestId("role-view-tab-files"));
    expect(await screen.findByRole("button", { name: /^Upload$/ })).toBeTruthy();
  });
});

// ─── Scheduled tasks shortcut ───────────────────────────────────────────────

describe("role view — scheduled tasks shortcut", () => {
  const task = (role: string, hostId: number) => ({ hostId, roles: [role] });

  it("counts the role's tasks on its host; clicking closes the window and asks for the filtered list", async () => {
    m.listScheduledAgents.mockResolvedValue([
      task("box-maintainer", HOST_ID),
      task("box-maintainer", HOST_ID),
      task("box-maintainer", HOST_ID + 100),
      task("support-bot", HOST_ID),
    ]);
    const heard: unknown[] = [];
    const listen = (e: Event) => heard.push((e as CustomEvent).detail);
    window.addEventListener("skynet:open-scheduled-tasks", listen);
    try {
      const { onOpenChange } = await openRole();
      const link = await screen.findByTestId("role-view-scheduled-tasks");
      await waitFor(() => expect(link.textContent).toBe("2 scheduled conversations"));
      fireEvent.click(link);
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false, "open-scheduled-tasks"));
      expect(heard).toEqual([{ role: "box-maintainer", hostId: HOST_ID }]);
    } finally {
      window.removeEventListener("skynet:open-scheduled-tasks", listen);
    }
  });

  it("none reads 'No scheduled conversations'; a failed count still offers the shortcut", async () => {
    await openRole();
    await waitFor(() => expect(screen.getByTestId("role-view-scheduled-tasks").textContent).toBe("No scheduled conversations"));
    cleanup();
    m.listScheduledAgents.mockRejectedValue(new Error("down"));
    await openRole();
    expect(screen.getByTestId("role-view-scheduled-tasks").textContent).toBe("Scheduled conversations");
  });
});

// ─── Skills tab ─────────────────────────────────────────────────────────────

describe("role view — skills", () => {
  it("lists the role's skills by name, each with its description; a row opens the skill under its description", async () => {
    m.listRoleSkills.mockResolvedValue([
      { name: "weekly-report", description: "Writes the Friday report." },
      { name: "avatar-flow" },
    ]);
    m.enumerateRoleSkillFiles.mockResolvedValue([{ path: "SKILL.md" }]);
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    await screen.findByTestId("role-view-skill-weekly-report");
    expect(m.listRoleSkills).toHaveBeenCalledWith(HOST_ID, "box-maintainer");
    const rows = screen.getAllByTestId(/^role-view-skill-/).map((r) => r.textContent);
    expect(rows).toEqual(["avatar-flow", "weekly-reportWrites the Friday report."]);
    expect(screen.getByTestId("role-view-new-skill")).toBeTruthy();
    fireEvent.click(screen.getByTestId("role-view-skill-weekly-report"));
    expect(await screen.findByText("weekly-report")).toBeTruthy();
    // Its header carries the description, as in the Skills window.
    expect(screen.getByText("Writes the Friday report.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("roles-window-back"));
    fireEvent.click(await screen.findByTestId("role-view-skill-avatar-flow"));
    expect(await screen.findByText("avatar-flow")).toBeTruthy();
    expect(screen.getByText("Role skill")).toBeTruthy();
    expect(m.enumerateRoleSkillFiles).toHaveBeenCalledWith(HOST_ID, "box-maintainer", "avatar-flow");
  });

  it("New skill asks for a name, then a description, creates it and opens it", async () => {
    const answers = ["Weekly report", "Writes the weekly status report every Friday."];
    const dialogs = autoAnswerKitDialogs({ prompt: () => answers.shift() ?? null });
    m.createRoleSkill.mockResolvedValue({ slug: "weekly-report", mtime: 5 });
    m.enumerateRoleSkillFiles.mockResolvedValue([{ path: "SKILL.md" }]);
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    fireEvent.click(await screen.findByTestId("role-view-new-skill"));
    await waitFor(() =>
      expect(m.createRoleSkill).toHaveBeenCalledWith(
        HOST_ID,
        "box-maintainer",
        "weekly-report",
        "Writes the weekly status report every Friday.",
      ),
    );
    expect(dialogs.calls[0].opts.title).toBe("New skill");
    expect(dialogs.calls[1].opts.title).toBe('Describe "Weekly report"');
    // The skill view opened.
    expect(await screen.findByText("weekly-report")).toBeTruthy();
    expect(m.enumerateRoleSkillFiles).toHaveBeenCalledWith(HOST_ID, "box-maintainer", "weekly-report");
  });

  it("the description is required and a name needs a letter or number — both refused in place", async () => {
    const dialogs = autoAnswerKitDialogs({ prompt: null });
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    fireEvent.click(await screen.findByTestId("role-view-new-skill"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    const nameOpts = dialogs.calls[0].opts as { validate?: (v: string) => string | null | undefined };
    expect(nameOpts.validate?.("!!!")).toBeTruthy();
    expect(nameOpts.validate?.("Weekly")).toBeFalsy();
    expect(m.createRoleSkill).not.toHaveBeenCalled();
  });

  it("an existing name shows the kit alert and stays on the skills tab", async () => {
    const answers = ["Weekly report", "x"];
    const dialogs = autoAnswerKitDialogs({ prompt: () => answers.shift() ?? null });
    m.createRoleSkill.mockRejectedValue(new RoleSkillAlreadyExistsError());
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    fireEvent.click(await screen.findByTestId("role-view-new-skill"));
    await waitFor(() => expect(dialogs.calls.some((c) => c.kind === "alert")).toBe(true));
    const alert = dialogs.calls.find((c) => c.kind === "alert")!;
    expect(alert.opts.title).toBe("Couldn't create the skill");
    expect(alert.opts.body).toBe('This role already has a skill called "weekly-report".');
    expect(screen.getByTestId("role-view-new-skill")).toBeTruthy();
  });

  it("cancelling the name prompt creates nothing", async () => {
    const dialogs = autoAnswerKitDialogs({ prompt: null });
    await openRole();
    fireEvent.click(screen.getByTestId("role-view-tab-skills"));
    fireEvent.click(await screen.findByTestId("role-view-new-skill"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    expect(m.createRoleSkill).not.toHaveBeenCalled();
  });
});
