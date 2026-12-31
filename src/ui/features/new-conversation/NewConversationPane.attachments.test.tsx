// Attaching files in the new-conversation pane — see the describe blocks below.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, waitFor, screen, render } from "@testing-library/react";
import type React from "react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
    i18n: { language: "en", changeLanguage: () => Promise.resolve() },
  }),
}));

const mockListIdentities = vi.fn().mockResolvedValue([]);
const mockGetIdentityExistsOnHost = vi.fn().mockResolvedValue(false);
const mockOpenBirthStream = vi.fn();
const mockListRolesForHost = vi.fn();
const mockPickPoolName = vi.fn();
const mockUploadBirthAttachment = vi.fn();

vi.mock("@/api/identities-api", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    listIdentities: (...args: unknown[]) => mockListIdentities(...args),
    getIdentityExistsOnHost: (...args: unknown[]) =>
      mockGetIdentityExistsOnHost(...args),
    openBirthStream: (...args: unknown[]) => mockOpenBirthStream(...args),
    listRolesForHost: (...args: unknown[]) => mockListRolesForHost(...args),
    pickPoolName: (...args: unknown[]) => mockPickPoolName(...args),
    uploadBirthAttachment: (...args: unknown[]) => mockUploadBirthAttachment(...args),
  };
});

vi.mock("@/api/voice-api", () => ({
  SAMPLE_PHRASE: "Hi.",
  postSpeak: vi.fn().mockResolvedValue(new Blob(["a"], { type: "audio/mpeg" })),
  postSpeakStream: vi.fn(),
}));
vi.mock("@/features/terminal/session-hue", () => ({
  sessionMatchKey: () => null,
  useSessionIdentity: () => ({ identity: null, identityHue: null }),
}));
const mockRefreshOneIdentity = vi.fn().mockResolvedValue(true);
vi.mock("@/state/identities-store", () => ({
  useIdentities: () => ({ byKey: new Map() }),
  refreshOneIdentity: (...args: unknown[]) => mockRefreshOneIdentity(...args),
}));
vi.mock("@/hooks/use-is-touch-device", () => ({
  useIsTouchDevice: () => false,
}));
vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "" }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));
vi.mock("@/api/skills-api", () => ({
  listSkills: vi.fn().mockResolvedValue([]),
  createSkill: vi.fn(),
  SkillAlreadyExistsError: class SkillAlreadyExistsError extends Error {},
}));

// The roles window: its outcomes are buttons on the stub.
type StubHost = { id: string; name: string };
type StubProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  start: { view: string; host?: StubHost | null };
  newRoleHop?: {
    onBack: () => void;
    onCreated: (r: { role: string; host: StubHost; description: string }) => void;
  } | null;
};
const rolesWindow = vi.hoisted(() => ({ props: null as StubProps | null }));
vi.mock("@/features/pretty-view/roles-window/RolesWindow", () => ({
  RolesWindow: (props: StubProps) => {
    rolesWindow.props = props;
    if (!props.open) return null;
    return (
      <div data-testid="roles-window-stub">
        <button type="button" data-testid="roles-window-back" onClick={() => props.newRoleHop?.onBack()}>
          Back
        </button>
        <button type="button" data-testid="roles-window-x" onClick={() => props.onOpenChange(false)}>
          ✕
        </button>
      </div>
    );
  },
}));


async function* emptyStream() {
  // nothing
}

import { clearHostRolesCache } from "@/sidebar/host-roles-cache";
import {
  pickedRoleValues,
  chooseShell,
  typeName,
  renderPane,
  makeHost,
  startButton,
  composeText,
  typeFirstMessage,
  createMockStream,
  hangingStream,
  NO_ROLES_VALUE,
} from "./NewConversationPane.roles-test-helpers";
import { BirthAttachmentError } from "@/api/identities-api";
import { INJECTED_DELIMITER, parseInjectedUserTurn } from "@/api/pretty-view-upload-protocol";
import type { HostFolder } from "@/types/ui-types";

// ─── NewConversationPane — attaching files ──────────────────────────────────
//
// Paste, the paperclip and a drop attach files as in a conversation. On Send
// they're uploaded to the agent's machine first, one by one, and only then is
// the agent made — its first message the words plus the landed files, in a
// conversation's own form. A failure keeps everything in the pane.

const hostA = makeHost("1", "alpha");
const oneHostTree: HostFolder = { name: "root", children: [hostA] };

function png(name = "shot.png", bytes = 4): File {
  return new File([new Uint8Array(bytes)], name, { type: "image/png" });
}

function landedFor(file: File, n = 1) {
  return {
    filename: file.name,
    size: file.size,
    mimetype: file.type,
    landingPath: `/home/u/pretty-view-uploads/2026-12-10/09050${n}-${file.name}`,
    uploadTimestamp: "2026-12-10T09:05:01",
  };
}

function pasteFiles(...files: File[]) {
  fireEvent.paste(composeText(), { clipboardData: { files, types: ["Files"] } });
}

function chips(): string[] {
  return Array.from(document.querySelectorAll('[data-testid="compose-primary-wrapper"] [data-status]')).map((el) => el.getAttribute("data-status") ?? "");
}

function paperclip(): HTMLButtonElement | null {
  return screen.queryByRole("button", { name: "Attach file" }) as HTMLButtonElement | null;
}

async function ready(firstMessage = "hi") {
  const pane = renderPane({ hostTree: oneHostTree, firstMessage });
  await waitFor(() => expect(pickedRoleValues()).toEqual([NO_ROLES_VALUE]));
  typeName("alicia");
  return pane;
}

beforeEach(() => {
  clearHostRolesCache();
  vi.clearAllMocks();
  mockListRolesForHost.mockReset();
  mockPickPoolName.mockReset();
  mockOpenBirthStream.mockReset();
  mockUploadBirthAttachment.mockReset();
  mockListRolesForHost.mockResolvedValue([]);
  mockPickPoolName.mockRejectedValue(new Error("no suggestion"));
  mockOpenBirthStream.mockReturnValue(emptyStream());
  mockListIdentities.mockResolvedValue([]);
  mockGetIdentityExistsOnHost.mockResolvedValue(false);
  mockUploadBirthAttachment.mockImplementation(async (_hostId: number, file: File, onProgress: (n: number) => void) => {
    onProgress(file.size);
    return landedFor(file);
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("NewConversationPane: attaching", () => {
  it("a paste attaches the file, and the paperclip is there for an agent", async () => {
    await ready();
    expect(paperclip()).not.toBeNull();
    pasteFiles(png());
    await waitFor(() => expect(chips()).toEqual(["staged"]));
  });

  it("a file dropped on the pane attaches too", async () => {
    await ready();
    fireEvent.drop(screen.getByTestId("new-conversation-pane"), {
      dataTransfer: { types: ["Files"], items: [], files: [png("drop.png")] },
    });
    await waitFor(() => expect(chips()).toEqual(["staged"]));
  });

  it("a file can be removed before Send", async () => {
    await ready();
    pasteFiles(png());
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment shot.png" }));
    await waitFor(() => expect(chips()).toHaveLength(0));
  });

  it("a shell has no paperclip and shows no files", async () => {
    renderPane({ hostTree: oneHostTree, firstMessage: "" });
    await waitFor(() => expect(pickedRoleValues()).toEqual([NO_ROLES_VALUE]));
    expect(paperclip()).not.toBeNull();
    pasteFiles(png());
    await waitFor(() => expect(chips()).toHaveLength(1));
    chooseShell();
    await waitFor(() => expect(paperclip()).toBeNull());
    expect(chips()).toHaveLength(0);
  });
});

describe("NewConversationPane: starting with files", () => {
  it("uploads first, then makes the agent with the words and the landed files as its first message", async () => {
    mockOpenBirthStream.mockReturnValueOnce(createMockStream([{ type: "ended", ok: true, sessionName: "alicia" }]));
    const pane = await ready("Look at these");
    const a = png("a.png");
    const b = new File(["notes"], "notes.txt", { type: "text/plain" });
    pasteFiles(a, b);
    await waitFor(() => expect(chips()).toHaveLength(2));
    fireEvent.click(startButton());

    await waitFor(() => expect(pane.started).toHaveBeenCalledTimes(1));
    expect(mockUploadBirthAttachment).toHaveBeenCalledTimes(2);
    expect(mockUploadBirthAttachment.mock.calls.map((c) => [c[0], (c[1] as File).name])).toEqual([
      [1, "a.png"],
      [1, "notes.txt"],
    ]);
    // Every upload is done before the agent is made.
    expect(mockOpenBirthStream.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockUploadBirthAttachment.mock.invocationCallOrder[1],
    );
    const first = (mockOpenBirthStream.mock.calls[0][0] as { firstMessage: string }).firstMessage;
    expect(first).toContain(INJECTED_DELIMITER);
    expect(parseInjectedUserTurn(first)).toMatchObject({
      caption: "Look at these",
      files: [
        { filename: "a.png", landingPath: "/home/u/pretty-view-uploads/2026-12-10/090501-a.png" },
        { filename: "notes.txt", landingPath: "/home/u/pretty-view-uploads/2026-12-10/090501-notes.txt" },
      ],
    });
  });

  it("a picture alone is enough to start; the message is just the files", async () => {
    mockOpenBirthStream.mockReturnValueOnce(createMockStream([{ type: "ended", ok: true, sessionName: "alicia" }]));
    const pane = await ready("");
    await waitFor(() => expect(composeText().placeholder).toBe("Write a message..."));
    expect(startButton().disabled).toBe(true);
    pasteFiles(png());
    await waitFor(() => expect(startButton().disabled).toBe(false));
    fireEvent.click(startButton());
    await waitFor(() => expect(pane.started).toHaveBeenCalledTimes(1));
    const first = (mockOpenBirthStream.mock.calls[0][0] as { firstMessage: string }).firstMessage;
    expect(parseInjectedUserTurn(first)).toMatchObject({ caption: "", files: [{ filename: "shot.png" }] });
  });

  it("while it's being made: the bubble shows the words and the files, the box is empty, no paperclip", async () => {
    const birth = hangingStream();
    mockOpenBirthStream.mockReturnValueOnce(birth.stream);
    await ready("Look");
    pasteFiles(png());
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(startButton());
    await waitFor(() => expect(mockOpenBirthStream).toHaveBeenCalledTimes(1));
    const sent = screen.getByTestId("new-conversation-sent");
    expect(sent.textContent).toContain("Look");
    expect(sent.textContent).toContain("shot.png");
    expect(chips()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Remove attachment shot.png" })).toBeNull();
    expect(paperclip()).toBeNull();
    birth.release();
  });

  it("a file dropped while it's being made isn't attached, and the browser doesn't open it", async () => {
    const birth = hangingStream();
    mockOpenBirthStream.mockReturnValueOnce(birth.stream);
    await ready("Look");
    fireEvent.click(startButton());
    await waitFor(() => expect(mockOpenBirthStream).toHaveBeenCalledTimes(1));
    const notPrevented = fireEvent.drop(screen.getByTestId("new-conversation-pane"), {
      dataTransfer: { types: ["Files"], items: [], files: [png("late.png")] },
    });
    expect(notPrevented).toBe(false);
    expect(chips()).toHaveLength(0);
    birth.release();
  });

  it("the files leave the box at Send, while they're still uploading", async () => {
    let finishFirst!: () => void;
    mockUploadBirthAttachment.mockImplementationOnce(
      (_h: number, file: File) =>
        new Promise((res) => {
          finishFirst = () => res(landedFor(file));
        }),
    );
    mockOpenBirthStream.mockReturnValueOnce(createMockStream([{ type: "ended", ok: true, sessionName: "alicia" }]));
    const pane = await ready("Look");
    pasteFiles(png("a.png"), png("b.png"));
    await waitFor(() => expect(chips()).toHaveLength(2));
    fireEvent.click(startButton());
    await waitFor(() => expect(mockUploadBirthAttachment).toHaveBeenCalledTimes(1));
    expect(chips()).toHaveLength(0);
    expect(composeText().value).toBe("");
    finishFirst();
    await waitFor(() => expect(pane.started).toHaveBeenCalledTimes(1));
  });

  it("words only: no upload, and the first message is the words as before", async () => {
    await ready("just words");
    fireEvent.click(startButton());
    await waitFor(() => expect(mockOpenBirthStream).toHaveBeenCalledTimes(1));
    expect(mockUploadBirthAttachment).not.toHaveBeenCalled();
    expect((mockOpenBirthStream.mock.calls[0][0] as { firstMessage: string }).firstMessage).toBe("just words");
  });
});

describe("NewConversationPane: a failed start with files", () => {
  it("an upload failure makes no agent and keeps the words and every file; the failed one says why", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockUploadBirthAttachment
      .mockImplementationOnce(async (_h: number, file: File) => landedFor(file))
      .mockImplementationOnce(async () => {
        throw new BirthAttachmentError("network", "down");
      });
    const pane = await ready("Look at these");
    pasteFiles(png("a.png"), png("b.png"));
    await waitFor(() => expect(chips()).toHaveLength(2));
    fireEvent.click(startButton());

    await waitFor(() => expect(screen.getByTestId("new-conversation-failure").textContent).toContain("b.png"));
    expect(screen.getByTestId("new-conversation-failure").textContent).toContain("couldn't be reached");
    expect(mockOpenBirthStream).not.toHaveBeenCalled();
    expect(pane.started).not.toHaveBeenCalled();
    expect(composeText().value).toBe("Look at these");
    expect(chips()).toEqual(["staged", "error"]);
    await waitFor(() => expect(startButton().disabled).toBe(false));

    // Again: the file that already landed isn't sent twice.
    mockOpenBirthStream.mockReturnValueOnce(createMockStream([{ type: "ended", ok: true, sessionName: "alicia" }]));
    fireEvent.click(startButton());
    await waitFor(() => expect(pane.started).toHaveBeenCalledTimes(1));
    expect(mockUploadBirthAttachment.mock.calls.map((c) => (c[1] as File).name)).toEqual(["a.png", "b.png", "b.png"]);
    const first = (mockOpenBirthStream.mock.calls[0][0] as { firstMessage: string }).firstMessage;
    expect(parseInjectedUserTurn(first)?.files.map((f) => f.filename)).toEqual(["a.png", "b.png"]);
  });

  it("a failed birth after the uploads keeps the files attached", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockOpenBirthStream.mockReturnValueOnce(createMockStream([{ type: "ended", ok: false, reason: "boom" }]));
    const pane = await ready("Look");
    pasteFiles(png());
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(startButton());
    await waitFor(() => expect(screen.getByTestId("new-conversation-failure")).toBeTruthy());
    expect(pane.started).not.toHaveBeenCalled();
    expect(chips()).toEqual(["staged"]);
    expect(composeText().value).toBe("Look");
  });

  it("an oversize file is refused before anything is uploaded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await ready("Look");
    const big = png("huge.png");
    Object.defineProperty(big, "size", { value: 501 * 1024 * 1024 });
    pasteFiles(big);
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(startButton());
    await waitFor(() => expect(screen.getByTestId("new-conversation-failure").textContent).toContain("500 MB"));
    // Refused before the pane changed: no bubble, the words still in the box.
    expect(screen.queryByTestId("new-conversation-sent")).toBeNull();
    expect(composeText().value).toBe("Look");
    expect(chips()).toEqual(["error"]);
    expect(mockUploadBirthAttachment).not.toHaveBeenCalled();
    expect(mockOpenBirthStream).not.toHaveBeenCalled();
  });

  it("out of sight, the alert says the files didn't go and keeps the words", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockUploadBirthAttachment.mockImplementationOnce(async () => {
      throw new BirthAttachmentError("network", "down");
    });
    renderPane({ hostTree: oneHostTree, firstMessage: "Look", isVisible: false });
    await waitFor(() => expect(pickedRoleValues()).toEqual([NO_ROLES_VALUE]));
    typeName("alicia");
    pasteFiles(png());
    await waitFor(() => expect(chips()).toHaveLength(1));
    fireEvent.click(startButton());
    await waitFor(() => expect(screen.getByTestId("new-conversation-failed-words").textContent).toBe("Look"));
    expect(document.body.textContent).toContain("The file you attached didn't go.");
  });
});
