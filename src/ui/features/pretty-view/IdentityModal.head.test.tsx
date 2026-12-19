/**
 * IdentityModal head-behavior coverage (post modal-unification 2026-09-29).
 *
 * Focused replacement for the three test files retired during the
 * IdentityModal translation (main / voice / stays-awake). Covers the
 * two remaining head interactions that live outside title-line-jump.test:
 *
 *   Test 1: task pencil renders + click → enters edit mode
 *   Test 2: task edit → Enter → updateIdentity called with { task }
 *   Test 3: task edit → Escape → reverts, no save
 *   Test 4: voice button reads "Voice: role default" when identity.voice is null
 *   Test 5: voice button reads the voice name when identity.voice is set
 *   Test 6: click voice chip → popover opens with the voice list
 *   Test 7: Use → updateIdentity called with { voice }, popover closes
 *   Test 8: the "Role default" row plays the role's voice, then the user's
 *
 * Stays-awake NOT re-authored — Boost switch retired top-to-bottom.
 * Main structural coverage (tab count, no-scope-switch, jump-to-role) lives
 * in IdentityModal.title-line-jump.test.tsx + IdentityModal.scope-switch.test.tsx.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within, act } from "@testing-library/react";
import type { Identity } from "@/api/identities-api";

// ── WS stub ──────────────────────────────────────────────────────────────────

type WsStub = {
  readyState: number;
  bufferedAmount: number;
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onmessage: ((e: MessageEvent<string>) => void) | null;
  onopen: (() => void) | null;
  onerror: (() => void) | null;
  onclose: (() => void) | null;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
};

const openedSockets: WsStub[] = [];

function makeFakeWs(): WsStub {
  const ws: WsStub = {
    readyState: 1,
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
    onmessage: null,
    onopen: null,
    onerror: null,
    onclose: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  openedSockets.push(ws);
  queueMicrotask(() => ws.onopen?.());
  return ws;
}

// ── Module mocks ─────────────────────────────────────────────────────────────

const mockUpdateIdentity = vi.fn();

vi.mock("@/api/claude-session-api", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    openClaudeSessionSocket: () => makeFakeWs(),
  };
});

vi.mock("@/api/identities-api", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    updateIdentity: (...args: unknown[]) => mockUpdateIdentity(...args),
    listIdentities: vi.fn().mockResolvedValue([]),
  };
});

vi.mock("@/state/identities-store", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    applyIdentityChange: vi.fn(),
    useIdentities: vi.fn(() => ({
      identities: [],
      byKey: new Map(),
      loaded: true,
      refresh: vi.fn(),
    })),
  };
});

vi.mock("@/main-axios", () => ({
  getUserInfo: vi.fn().mockResolvedValue({ userId: "u-1" }),
  authApi: { post: vi.fn(), get: vi.fn() },
}));

// VoicePicker's onSampleClick posts to voice-api — mock so tests don't hit the network.
vi.mock("@/api/voice-api", () => ({
  postSpeak: vi.fn(async () => new Blob([], { type: "audio/wav" })),
  SAMPLE_PHRASE: "Hi, this is your voice.",
  fetchVoiceCatalog: vi.fn(async () => ({
    voices: ["Danielle", "Joanna", "Ruth", "Salli", "Tiffany", "Matthew", "Stephen"].map((id) => ({ id, name: id })),
    defaultVoice: "Joanna",
    listError: false,
  })),
}));

import { IdentityModal } from "./IdentityModal";
import { postSpeak } from "@/api/voice-api";
import { setFileSpeakVoice } from "./file-viewers/file-speak";
import { authApi } from "@/main-axios";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";
import {
  __setSessionContextPctForTests,
  __resetSessionContextPctForTests,
} from "@/api/fleet-status-client";
import { __resetCompactRequestsForTests } from "@/state/compact-request-store";
import { __resetAgentCondenseForTests } from "./use-agent-condense";

// ── Fixture ──────────────────────────────────────────────────────────────────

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

function makeIdentity(overrides?: Partial<Identity>): Identity {
  return { ...BASE_IDENTITY, ...overrides };
}

function renderModal(
  identityOverrides?: Partial<Identity>,
  extra?: Partial<React.ComponentProps<typeof IdentityModal>>,
) {
  const identity = makeIdentity(identityOverrides);
  const onOpenChange = vi.fn();
  render(
    <IdentityModal
      open={true}
      onOpenChange={onOpenChange}
      identity={identity}
      hue={220}
      hostId={7}
      onOpenRoleModal={vi.fn()}
      {...extra}
    />,
  );
  return { identity, onOpenChange };
}

// ── beforeEach / afterEach ───────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  openedSockets.length = 0;
  // Default: updateIdentity resolves to the identity as passed with the meta patch merged.
  mockUpdateIdentity.mockImplementation(
    async (_key: string, patch: Record<string, unknown>) => ({
      ...BASE_IDENTITY,
      ...patch,
    }),
  );
});

afterEach(() => {
  cleanup();
  openedSockets.length = 0;
});

afterAll(() => {
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────
// Task pencil
// ─────────────────────────────────────────────────────────────────────────────
describe("IdentityModal head — task pencil", () => {
  it("Test 1: renders the task pencil and value span in view mode", async () => {
    renderModal({ task: "Unify modals" });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    expect(screen.getByTestId("identity-modal-task-pencil")).toBeTruthy();
    const value = screen.getByTestId("identity-modal-task-value");
    expect(value.textContent).toContain("Unify modals");
  });

  it("the task line is the title; the name is a quiet line after the roles and project", async () => {
    renderModal({ task: "Unify modals" });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    const hero = screen.getByTestId("identity-modal-hero");
    const order = Array.from(hero.querySelectorAll("[data-testid]")).map((el) => el.getAttribute("data-testid"));
    expect(order.indexOf("identity-modal-task-value")).toBeLessThan(order.indexOf("identity-modal-name"));
    expect(screen.getByTestId("identity-modal-name").textContent).toBe("Name: Tabitha");
  });

  it("with no task line, the display name stands in as the title", async () => {
    renderModal({ task: null });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    expect(screen.getByTestId("identity-modal-task-value").textContent).toBe("Tabitha");
  });

  it("Test 2: click pencil → input appears → Enter saves via updateIdentity({ task })", async () => {
    renderModal({ task: "Old task" });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-task-pencil"));
    const input = await screen.findByTestId("identity-modal-task-input") as HTMLInputElement;
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: "New task" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(mockUpdateIdentity).toHaveBeenCalledWith(
        "tabitha",
        { task: "New task" },
        null,
        7,
      );
    });
  });

  it("Test 3: click pencil → Escape → reverts to view mode WITHOUT calling updateIdentity", async () => {
    renderModal({ task: "Kept task" });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-task-pencil"));
    const input = await screen.findByTestId("identity-modal-task-input") as HTMLInputElement;

    fireEvent.change(input, { target: { value: "Never persisted" } });
    fireEvent.keyDown(input, { key: "Escape" });

    // Input should unmount, pencil reappears
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="identity-modal-task-input"]'),
      ).toBeNull();
    });
    expect(screen.getByTestId("identity-modal-task-pencil")).toBeTruthy();
    expect(mockUpdateIdentity).not.toHaveBeenCalled();
  });
});

describe("IdentityModal head — name inline edit", () => {
  it("click the name → input → Enter saves via updateIdentity({ displayName })", async () => {
    renderModal();
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-name"));
    const input = (await screen.findByTestId("identity-modal-name-input")) as HTMLInputElement;
    expect(input.value).toBe("Tabitha");
    fireEvent.change(input, { target: { value: "  Tabby   Cat " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(mockUpdateIdentity).toHaveBeenCalledWith("tabitha", { displayName: "Tabby Cat" }, null, 7);
    });
  });

  it("an empty name keeps the old one without calling updateIdentity", async () => {
    renderModal();
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-name"));
    const input = await screen.findByTestId("identity-modal-name-input");
    fireEvent.change(input, { target: { value: "  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="identity-modal-name-input"]')).toBeNull();
    });
    expect(screen.getByTestId("identity-modal-name").textContent).toBe("Name: Tabitha");
    expect(mockUpdateIdentity).not.toHaveBeenCalled();
  });

  it("Escape cancels without calling updateIdentity", async () => {
    renderModal();
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-name"));
    const input = await screen.findByTestId("identity-modal-name-input");
    fireEvent.change(input, { target: { value: "Never persisted" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => {
      expect(document.querySelector('[data-testid="identity-modal-name-input"]')).toBeNull();
    });
    expect(mockUpdateIdentity).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Voice chip + popover
// ─────────────────────────────────────────────────────────────────────────────
describe("IdentityModal head — voice chip", () => {
  it("Test 4: reads \"Voice: role default\" when identity.voice is null", async () => {
    renderModal({ voice: null });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    const chip = screen.getByTestId("identity-modal-voice-chip");
    expect(chip.textContent).toBe("Voice: role default");
    expect(chip.getAttribute("title")).toMatch(/role's voice/i);
  });

  it("Test 5: renders the voice name when identity.voice is set", async () => {
    renderModal({ voice: "Matthew" });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    const chip = screen.getByTestId("identity-modal-voice-chip");
    // The name comes from the voice catalog once it loads.
    await waitFor(() => expect(chip.textContent).toBe("Matthew"));
    expect(chip.getAttribute("title")).toBe("Voice: Matthew");
  });

  it("Test 6: click voice chip → popover renders the voice list", async () => {
    renderModal({ voice: null });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    // Popover starts closed.
    expect(
      document.querySelector('[data-testid="identity-modal-voice-popover"]'),
    ).toBeNull();
    fireEvent.click(screen.getByTestId("identity-modal-voice-chip"));
    const popover = await screen.findByTestId("identity-modal-voice-popover");
    const current = within(popover).getByTestId("voice-picker-current");
    expect(current.textContent).toContain("Role default");
    await within(popover).findByLabelText("Use Matthew");
  });

  it("Test 7: Use → updateIdentity called with { voice } and the popover closes", async () => {
    renderModal({ voice: null });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-voice-chip"));
    const popover = await screen.findByTestId("identity-modal-voice-popover");

    // Playing a voice saves nothing.
    fireEvent.click(await within(popover).findByLabelText("Play Matthew"));
    expect(mockUpdateIdentity).not.toHaveBeenCalled();

    fireEvent.click(within(popover).getByLabelText("Use Matthew"));

    await waitFor(() => {
      expect(mockUpdateIdentity).toHaveBeenCalledWith(
        "tabitha",
        { voice: "Matthew" },
        null,
        7,
      );
    });
    expect(screen.queryByTestId("identity-modal-voice-popover")).toBeNull();
  });

  it("Test 8: the Role default row plays the role's voice, then the user's own", async () => {
    setFileSpeakVoice("Salli");
    try {
      renderModal({ voice: "Matthew", roleDefaults: { voice: "Ruth" } } as Partial<Identity>);
      await waitFor(() => {
        expect(document.querySelector('[role="dialog"]')).toBeTruthy();
      });
      fireEvent.click(screen.getByTestId("identity-modal-voice-chip"));
      const popover = await screen.findByTestId("identity-modal-voice-popover");
      fireEvent.click(await within(popover).findByLabelText("Play Role default"));
      await waitFor(() =>
        expect(postSpeak).toHaveBeenCalledWith("Hi, this is your voice.", ["Ruth", "Salli"], expect.any(AbortSignal)),
      );
    } finally {
      setFileSpeakVoice(null);
    }
  });

  it("Test 9: an agent using its role's voice shows Role default as current, not the role's voice by name", async () => {
    // The merged voice is the role's (Ruth); the agent has none of its own.
    renderModal({ voice: "Ruth", ownVoice: null, roleDefaults: { voice: "Ruth" } } as Partial<Identity>);
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    const chip = screen.getByTestId("identity-modal-voice-chip");
    expect(chip.textContent).toContain("Voice: role default");
    fireEvent.click(chip);
    const popover = await screen.findByTestId("identity-modal-voice-popover");
    const current = within(popover).getByTestId("voice-picker-current");
    expect(current.getAttribute("data-voice")).toBe("");
    // Ruth is offered as a choice of its own.
    await within(popover).findByLabelText("Use Ruth");
  });

  it("Test 10: an agent that chose the same voice as its role shows that voice as current", async () => {
    renderModal({ voice: "Ruth", ownVoice: "Ruth", roleDefaults: { voice: "Ruth" } } as Partial<Identity>);
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("identity-modal-voice-chip"));
    const popover = await screen.findByTestId("identity-modal-voice-popover");
    expect(within(popover).getByTestId("voice-picker-current").getAttribute("data-voice")).toBe("Ruth");
  });

  it("Test 11: Use hands focus back to the voice button", async () => {
    renderModal({ voice: null });
    await waitFor(() => {
      expect(document.querySelector('[role="dialog"]')).toBeTruthy();
    });
    const chip = screen.getByTestId("identity-modal-voice-chip");
    fireEvent.click(chip);
    const popover = await screen.findByTestId("identity-modal-voice-popover");
    fireEvent.click(await within(popover).findByLabelText("Use Matthew"));
    expect(document.activeElement).toBe(chip);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Memory (shape-memory-off-pill)
// ─────────────────────────────────────────────────────────────────────────────
describe("IdentityModal head — memory", () => {
  afterEach(() => {
    __resetSessionContextPctForTests();
    __resetCompactRequestsForTests();
    __resetAgentCondenseForTests();
    __resetKitDialogsForTests();
  });

  it("a Memory button beside Voice shows the agent's reading, tinted by band", async () => {
    __setSessionContextPctForTests("7", "tabitha", 81);
    renderModal(undefined, { tmuxSession: "tabitha" });
    const btn = await screen.findByTestId("memory-gauge");
    expect(btn.textContent).toBe("Memory · 81%");
    expect(btn.getAttribute("data-band")).toBe("red");
    // Same row as the voice button.
    expect(btn.parentElement).toBe(screen.getByTestId("identity-modal-voice-chip").parentElement);
  });

  it("opens the pop-over, and its Compact conversation asks, then posts the request", async () => {
    autoAnswerKitDialogs({ confirm: true });
    const post = authApi.post as unknown as ReturnType<typeof vi.fn>;
    post.mockResolvedValue({ status: 200, data: { ok: true } });
    __setSessionContextPctForTests("7", "tabitha", 50);
    renderModal(undefined, { tmuxSession: "tabitha" });
    fireEvent.click(await screen.findByTestId("memory-gauge"));
    const pop = await screen.findByTestId("memory-pop");
    expect(pop.textContent).toContain("50% used");
    fireEvent.click(within(pop).getByRole("button", { name: "Compact conversation" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith("/identities/tabitha/condense", { hostId: 7 }));
  });

  it("reopening the window keeps the last reading through a frame that came without one", async () => {
    __setSessionContextPctForTests("7", "tabitha", 62);
    const identity = makeIdentity();
    const props = { onOpenChange: vi.fn(), identity, hue: 220, hostId: 7, onOpenRoleModal: vi.fn(), tmuxSession: "tabitha" };
    const { rerender } = render(<IdentityModal open={true} {...props} />);
    expect((await screen.findByTestId("memory-gauge")).textContent).toBe("Memory · 62%");
    rerender(<IdentityModal open={false} {...props} />);
    await waitFor(() => expect(screen.queryByTestId("memory-gauge")).toBeNull());
    act(() => __setSessionContextPctForTests("7", "tabitha", null));
    rerender(<IdentityModal open={true} {...props} />);
    const btn = await screen.findByTestId("memory-gauge");
    expect(btn.textContent).toBe("Memory · 62%");
    expect(btn.getAttribute("data-band")).toBe("amber");
  });

  it("an archived agent has no Memory button", async () => {
    renderModal(undefined, { tmuxSession: "tabitha", archived: { archivedRoles: [] } });
    await screen.findByTestId("identity-modal-voice-chip");
    expect(screen.queryByTestId("memory-gauge")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Long-term tag (shape-long-term-app)
// ─────────────────────────────────────────────────────────────────────────────
describe("IdentityModal head — long-term tag", () => {
  afterEach(() => {
    __resetKitDialogsForTests();
  });

  it("reads '+ Make long-term' when off and '∞ Long-term' when on", async () => {
    renderModal();
    const off = await screen.findByTestId("identity-modal-long-term");
    expect(off.textContent).toBe("+ Make long-term");
    expect(off.getAttribute("aria-pressed")).toBe("false");
    cleanup();
    renderModal({ longTerm: true });
    const on = await screen.findByTestId("identity-modal-long-term");
    expect(on.textContent).toBe("∞ Long-term");
    expect(on.getAttribute("aria-pressed")).toBe("true");
  });

  it("turning it on asks first, then saves longTerm: true", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    const { applyIdentityChange } = await import("@/state/identities-store");
    renderModal();
    fireEvent.click(await screen.findByTestId("identity-modal-long-term"));
    await waitFor(() => expect(mockUpdateIdentity).toHaveBeenCalledTimes(1));
    expect(dialogs.calls).toHaveLength(1);
    expect(dialogs.calls[0].opts.title).toBe("Make Tabitha long-term?");
    expect(mockUpdateIdentity).toHaveBeenCalledWith("tabitha", { longTerm: true }, null, 7);
    await waitFor(() => expect(applyIdentityChange).toHaveBeenCalledWith(expect.objectContaining({ longTerm: true })));
  });

  it("turning it off asks first, then saves longTerm: null", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: true });
    renderModal({ longTerm: true });
    fireEvent.click(await screen.findByTestId("identity-modal-long-term"));
    await waitFor(() => expect(mockUpdateIdentity).toHaveBeenCalledTimes(1));
    expect(dialogs.calls[0].opts.title).toBe("Turn off Long-term for Tabitha?");
    expect(mockUpdateIdentity).toHaveBeenCalledWith("tabitha", { longTerm: null }, null, 7);
  });

  it("cancelling the ask changes nothing, either way", async () => {
    const dialogs = autoAnswerKitDialogs({ confirm: false });
    renderModal();
    fireEvent.click(await screen.findByTestId("identity-modal-long-term"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(1));
    cleanup();
    renderModal({ longTerm: true });
    fireEvent.click(await screen.findByTestId("identity-modal-long-term"));
    await waitFor(() => expect(dialogs.calls).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 0));
    expect(mockUpdateIdentity).not.toHaveBeenCalled();
  });

  it("an archived agent has no long-term tag", async () => {
    renderModal({ longTerm: true }, { archived: { archivedRoles: [] } });
    await screen.findByTestId("identity-modal-voice-chip");
    expect(screen.queryByTestId("identity-modal-long-term")).toBeNull();
  });
});
