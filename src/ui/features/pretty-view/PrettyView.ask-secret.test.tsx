/**
 * shape-tray-secrets — in-process flows for a secret question: Send writes the
 * secret onto the agent's machine first and the answer names only where it
 * landed; a failed write sends nothing and keeps the secret in the tray; a
 * typed secret is never saved with the picks; outside an agent's own
 * conversation a secret can't be given. Harness mirrors
 * PrettyView.ask-tray.test.tsx (real PrettyView, WS stub).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, waitFor, fireEvent, screen, within } from "@testing-library/react";
import { autoAnswerKitDialogs, __resetKitDialogsForTests } from "@/components/kit";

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
const wsStubs: WsStub[] = [];
function getCurrentWs(): WsStub {
  return wsStubs[wsStubs.length - 1]!;
}

vi.mock("@/api/claude-session-api", () => ({
  openClaudeSessionSocket: vi.fn(() => {
    const ws: WsStub = {
      readyState: 1, // OPEN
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
    wsStubs.push(ws);
    return ws;
  }),
}));

const askPicksApi = vi.hoisted(() => ({
  getAskPicks: vi.fn(),
  putAskPicks: vi.fn(),
  flushAskPicksKeepalive: vi.fn(),
}));
vi.mock("@/api/ask-picks-api", () => askPicksApi);

vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "", queueSlots: [] }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));

const useSessionIdentityMock = vi.fn((_name?: unknown) => ({
  identity: null as unknown,
  identityHue: null as number | null,
}));
vi.mock("@/features/terminal/session-hue", () => ({
  sessionMatchKey: vi.fn((n: string | null | undefined) => (n ? n.toLowerCase() : null)),
  useSessionIdentity: (name: string | null | undefined) =>
    useSessionIdentityMock(name as unknown as never),
}));

vi.mock("@/features/terminal/IdentityBadge", () => ({
  IdentityBadge: () => null,
}));

vi.mock("@/hooks/use-is-touch-device", () => ({
  useIsTouchDevice: vi.fn(() => false),
}));

// Phase 90 Plan 00 Wave 0 Task 3 (D-03 mechanical rewire): ComposeBox's
// reset button now dispatches through authApi.post('/agent-reset/...')
// instead of routing through the pretty-view WS funnel. Mock authApi.post
// so tests can drive success + failure paths.
vi.mock("@/main-axios", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    authApi: {
      post: vi.fn(),
      get: vi.fn(),
    },
  };
});

import { PrettyView } from "./PrettyView";
import { authApi } from "@/main-axios";


function flipToStreaming(ws: WsStub) {
  act(() => {
    ws.onopen?.();
    ws.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "session", sessionFile: "/tmp/x.jsonl" }) }));
  });
}

let line = 0;
function frame(ws: WsStub, role: "user" | "assistant", content: string, eventId = `ev-${++line}`) {
  act(() => {
    ws.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "message", role, content, eventId, ts: Date.now() + line, line: ++line }),
      }),
    );
  });
}


const SECRET = "Need the database password.\n\n```ask\nid: db-password\nquestion: What's the database password?\nkind: secret\n```\n";
const MIXED = `Two things:

\`\`\`ask
id: aws
questions:
  - question: Which account?
    header: Account
    options: [prod, staging]
  - question: Its access key?
    header: Key
    kind: secret
\`\`\`
`;
function textarea(container: HTMLElement): HTMLTextAreaElement {
  return container.querySelector('textarea[placeholder="Write a message…"]') as HTMLTextAreaElement;
}
const tray = () => screen.queryByTestId("ask-tray");


describe("Secret questions — Send writes the secret onto the machine, never into the chat", () => {
  let onSendMock: ReturnType<typeof vi.fn<(text: string, mqid?: string) => boolean>>;
  const post = () => authApi.post as unknown as ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    wsStubs.length = 0;
    useSessionIdentityMock.mockReturnValue({ identity: { displayName: "Ava" }, identityHue: 200 });
    vi.stubGlobal("ResizeObserver", vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }));
    onSendMock = vi.fn((_text: string, _mqid?: string) => true);
    askPicksApi.getAskPicks.mockResolvedValue(null);
    askPicksApi.putAskPicks.mockResolvedValue(undefined);
    post().mockImplementation(async (url: string, body: { askId: string; questionIndex: number; questionCount: number }) => {
      if (url !== "/ask-secrets") return { data: {} };
      const slug = body.questionCount > 1 ? `${body.askId}-${body.questionIndex + 1}` : body.askId;
      return { data: { path: `~/fleet/identities/ava/secrets/${slug}` } };
    });
    localStorage.clear();
    autoAnswerKitDialogs({ confirm: true });
  });

  afterEach(() => {
    __resetKitDialogsForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mount() {
    const r = render(<PrettyView hostId={1} tmuxSession="ava" isVisible={true} onSend={onSendMock} hostName="box" />);
    const ws = getCurrentWs();
    flipToStreaming(ws);
    await waitFor(() => expect(textarea(r.container)).not.toBeNull());
    return { ...r, ws };
  }
  const sent = (i = 0) => onSendMock.mock.calls[i]![0] as string;
  const sendButton = () => screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
  const secretCalls = () => post().mock.calls.filter((c) => c[0] === "/ask-secrets");
  const savedPicks = () => JSON.stringify(askPicksApi.putAskPicks.mock.calls) + JSON.stringify(askPicksApi.flushAskPicksKeepalive.mock.calls);

  it("writes the secret first, then sends an answer naming only the file", async () => {
    const { ws, container } = await mount();
    frame(ws, "assistant", SECRET);
    await waitFor(() => expect(tray()).not.toBeNull());
    act(() => { fireEvent.change(within(tray()!).getByTestId("ask-secret-input"), { target: { value: "hunter2\nline two" } }); });
    act(() => { fireEvent.change(textarea(container), { target: { value: "for the staging db" } }); });
    act(() => { fireEvent.click(sendButton()); });
    await waitFor(() => expect(onSendMock).toHaveBeenCalledOnce());
    expect(secretCalls()).toHaveLength(1);
    expect(secretCalls()[0][1]).toEqual({ hostId: 1, identityName: "ava", askId: "db-password", questionIndex: 0, questionCount: 1, value: "hunter2\nline two" });
    expect(sent()).not.toContain("hunter2");
    expect(sent()).toContain("answer: Secret provided — kept out of the chat");
    expect(sent()).toContain("file: ~/fleet/identities/ava/secrets/db-password");
    expect(sent()).toMatch(/handling: "?The secret is in this file/);
    expect(sent().endsWith("\n\nfor the staging db")).toBe(true);
    expect(savedPicks()).not.toContain("hunter2");
    await waitFor(() => expect(tray()).toBeNull());
  });

  it("Enter in the secret field sends the same way", async () => {
    const { ws } = await mount();
    frame(ws, "assistant", SECRET);
    await waitFor(() => expect(tray()).not.toBeNull());
    const input = within(tray()!).getByTestId("ask-secret-input");
    act(() => { fireEvent.change(input, { target: { value: "hunter2" } }); });
    act(() => { fireEvent.keyDown(input, { key: "Enter" }); });
    await waitFor(() => expect(onSendMock).toHaveBeenCalledOnce());
    expect(sent()).not.toContain("hunter2");
  });

  it("a failed write sends nothing, says so, and keeps the secret for another try", async () => {
    const { ws, container } = await mount();
    frame(ws, "assistant", SECRET);
    await waitFor(() => expect(tray()).not.toBeNull());
    post().mockRejectedValueOnce({ response: { status: 504, data: { error: "The agent's machine can't be reached" } } });
    act(() => { fireEvent.change(within(tray()!).getByTestId("ask-secret-input"), { target: { value: "hunter2" } }); });
    act(() => { fireEvent.change(textarea(container), { target: { value: "note" } }); });
    act(() => { fireEvent.click(sendButton()); });
    await waitFor(() => expect(screen.getByText(/Couldn't put the secret on the agent's machine \(The agent's machine can't be reached\) — nothing was sent/)).toBeTruthy());
    expect(onSendMock).not.toHaveBeenCalled();
    expect(textarea(container).value).toBe("note");
    expect((within(tray()!).getByTestId("ask-secret-input") as HTMLTextAreaElement).value).toBe("hunter2");
    // Another try goes through.
    act(() => { fireEvent.click(sendButton()); });
    await waitFor(() => expect(onSendMock).toHaveBeenCalledOnce());
    expect(sent()).toContain("file: ~/fleet/identities/ava/secrets/db-password");
    expect(sent()).not.toContain("hunter2");
  });

  it("mixed with an ordinary question: one Send carries both, the secret as a location", async () => {
    const { ws } = await mount();
    frame(ws, "assistant", MIXED);
    await waitFor(() => expect(tray()).not.toBeNull());
    const t = () => within(tray()!);
    act(() => { fireEvent.click(t().getByRole("radio", { name: /staging/ })); });
    act(() => { fireEvent.click(t().getByRole("tab", { name: /Key/ })); });
    expect(t().queryByText("Something else…")).toBeNull();
    act(() => { fireEvent.change(t().getByTestId("ask-secret-input"), { target: { value: "AKIAXXXX" } }); });
    act(() => { fireEvent.click(sendButton()); });
    await waitFor(() => expect(onSendMock).toHaveBeenCalledOnce());
    expect(sent()).toContain("answer: staging");
    expect(sent()).toContain("file: ~/fleet/identities/ava/secrets/aws-2");
    expect(sent()).not.toContain("AKIAXXXX");
    expect(savedPicks()).not.toContain("AKIAXXXX");
  });

  it("a thumbs-up or quick reply with a secret typed writes it first too", async () => {
    const { ws } = await mount();
    frame(ws, "assistant", SECRET);
    await waitFor(() => expect(tray()).not.toBeNull());
    act(() => { fireEvent.change(within(tray()!).getByTestId("ask-secret-input"), { target: { value: "hunter2" } }); });
    // With a pick waiting the round button is Send; Enter in the empty box sends just the picks.
    act(() => { fireEvent.keyDown(textarea(document.body), { key: "Enter" }); });
    await waitFor(() => expect(onSendMock).toHaveBeenCalledOnce());
    expect(secretCalls()).toHaveLength(1);
    expect(sent()).not.toContain("hunter2");
  });
});
