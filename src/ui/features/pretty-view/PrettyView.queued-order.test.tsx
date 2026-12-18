/**
 * shape-mid-turn-order — a message sent to a busy agent shows where it was
 * sent until the agent picks it up, then shows at the pickup instead. Drives
 * PrettyView through the WS frames the tail sends: the queued copy (queued,
 * pairKey) and later the pickup (same pairKey, pickup on the live tail).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, waitFor, fireEvent } from "@testing-library/react";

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

vi.mock("@/api/compose-drafts-api", () => ({
  getComposeDraft: vi.fn().mockResolvedValue({ body: "", queueSlots: [] }),
  putComposeDraft: vi.fn().mockResolvedValue(undefined),
  flushComposeDraftKeepalive: vi.fn(),
}));

const useSessionIdentityMock = vi.fn(() => ({
  identity: null as unknown,
  identityHue: null as number | null,
}));
vi.mock("@/features/terminal/session-hue", () => ({
  sessionMatchKey: vi.fn(() => null),
  useSessionIdentity: () => useSessionIdentityMock(),
}));

vi.mock("@/features/terminal/IdentityBadge", () => ({
  IdentityBadge: () => null,
}));

vi.mock("@/hooks/use-is-touch-device", () => ({
  useIsTouchDevice: vi.fn(() => false),
}));

// Inert chat-surface adapter: the harness case renders from local state.
const { adapterStateRef } = vi.hoisted(() => {
  const sendMessageSpy = vi.fn(async (_b: string, _m: string) => true);
  return {
    sendMessageSpy,
    adapterStateRef: {
      value: {
        messages: [] as Array<Record<string, unknown>>,
        participants: {
          humans: [] as Array<{ mxid: string; displayName: string; userId: string }>,
          agents: [] as Array<{ mxid: string; identityKey: string }>,
        } as {
          humans: Array<{ mxid: string; displayName: string; userId: string }>;
          agents: Array<{ mxid: string; identityKey: string }>;
        } | null,
        sendMessage: sendMessageSpy as unknown as (
          b: string,
          m: string,
        ) => Promise<boolean>,
        error: null as string | null,
        isReady: false,
      },
    },
  };
});

vi.mock("./sources/use-chat-surface-adapter", () => ({
  useChatSurfaceAdapter: (..._args: unknown[]) => adapterStateRef.value,
}));

vi.mock("@/state/session-waiting-store", () => ({
  useSessionWaitingFor: vi.fn(() => null),
}));

import { PrettyView } from "./PrettyView";
import { useSessionWaitingFor } from "@/state/session-waiting-store";
import {
  publishFleetStatusSessionState,
  __resetForTest as resetWorkingStore,
} from "@/state/session-working-store";
import type { SessionState } from "@/api/fleet-status-types";

function flipToStreaming(ws: WsStub) {
  act(() => {
    ws.onopen?.();
    ws.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({ type: "session", sessionFile: "/tmp/x.jsonl" }),
      }),
    );
  });
}

function sendWsFrame(ws: WsStub, frame: unknown) {
  act(() => {
    ws.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  });
}

function bubbleIds(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-pv-bubble][data-event-id]")).map(
    (el) => el.getAttribute("data-event-id") ?? "",
  );
}

/** Bubbles under the working indicator, in order ([] when it isn't showing). */
function belowWip(container: HTMLElement): string[] {
  const wip = container.querySelector('[data-testid="pv-wip"]');
  if (!wip) return [];
  return Array.from(container.querySelectorAll("[data-pv-bubble][data-event-id]"))
    .filter((el) => wip.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
    .map((el) => el.getAttribute("data-event-id") ?? "");
}

const agent = (eventId: string, line: number, extra: Record<string, unknown> = {}) => ({
  type: "message",
  role: "assistant",
  content: `agent ${eventId}`,
  eventId,
  ts: 1000 + line,
  line,
  ...extra,
});
const user = (eventId: string, line: number, content: string, pairKey: string, extra: Record<string, unknown> = {}) => ({
  type: "message",
  role: "user",
  content,
  eventId,
  ts: 1000 + line,
  line,
  pairKey,
  ...extra,
});
const relay = (eventId: string, line: number, extra: Record<string, unknown> = {}) => ({
  type: "relay_inbound",
  room: "!r:hs",
  sender: "@peer:hs",
  matrixEventId: "$m1",
  body: "hello from a peer",
  raw: "raw",
  eventId,
  ts: 1000 + line,
  line,
  ...extra,
});

describe("PrettyView — queued messages settle where the agent read them", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSessionWaitingFor).mockReturnValue(null);
    wsStubs.length = 0;
    resetWorkingStore();
    useSessionIdentityMock.mockReturnValue({ identity: null, identityHue: null });
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function () {
        return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      }),
    );
    vi.useRealTimers();
    localStorage.clear();
  });

  afterEach(() => {
    resetWorkingStore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function publishWorking(working: boolean) {
    const state: SessionState = {
      hostId: "1",
      tmuxSession: "s1",
      sessionId: "sess-1",
      pid: 1234,
      status: working ? "busy" : "idle",
      backgroundTasks: [],
      updatedAt: Date.now(),
      activityMtime: 2000,
      stoppedMtime: working ? 1000 : 3000,
    };
    act(() => {
      publishFleetStatusSessionState("1", state);
    });
  }

  async function mountStreaming() {
    const utils = render(
      <PrettyView hostId={1} tmuxSession="s1" isVisible={true} onSend={() => true} />,
    );
    flipToStreaming(getCurrentWs());
    await waitFor(() =>
      expect(utils.container.querySelector('textarea[placeholder="Write a message…"]')).not.toBeNull(),
    );
    return utils;
  }

  it("shows a queued message where it was sent, then moves it to the pickup", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, user("u1", 1, "start", "k-start"));
    sendWsFrame(ws, agent("a1", 2));
    sendWsFrame(ws, user("q1", 3, "also do X", "k-x", { queued: true }));
    sendWsFrame(ws, agent("a2", 4));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["u1", "a1", "q1", "a2"]));
    expect(container.querySelector('[data-event-id="q1"]')!.hasAttribute("data-pv-queued")).toBe(true);

    sendWsFrame(ws, user("p1", 5, "also do X", "k-x", { pickup: true }));
    sendWsFrame(ws, agent("a3", 6));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["u1", "a1", "a2", "p1", "a3"]));
    expect(container.textContent!.match(/also do X/g)).toHaveLength(1);
  });

  it("pairs identical queued messages in the order sent", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, agent("a1", 1));
    sendWsFrame(ws, user("q1", 2, "yes", "k-yes", { queued: true }));
    sendWsFrame(ws, user("q2", 3, "yes", "k-yes", { queued: true }));
    sendWsFrame(ws, agent("a2", 4));
    sendWsFrame(ws, user("p1", 5, "yes", "k-yes", { pickup: true }));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "q2", "a2", "p1"]));
    sendWsFrame(ws, agent("a3", 6));
    sendWsFrame(ws, user("p2", 7, "yes", "k-yes", { pickup: true }));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "a2", "p1", "a3", "p2"]));
  });

  it("a queued message that is never picked up stays where it was sent", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, agent("a1", 1));
    sendWsFrame(ws, user("q1", 2, "never read", "k-n", { queued: true }));
    sendWsFrame(ws, agent("a2", 3, { turnEnd: true }));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "q1", "a2"]));
  });

  it("a message sent while idle neither moves nor waits under the indicator", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    publishWorking(true);
    sendWsFrame(ws, agent("a1", 1, { turnEnd: true }));
    sendWsFrame(ws, user("u1", 2, "hi", "k-hi"));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "u1"]));
    expect(belowWip(container)).toEqual([]);
    expect(container.textContent).not.toContain("Not read yet");
  });

  it("an unread message waits under the working indicator, then moves up on pickup", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    publishWorking(true);
    sendWsFrame(ws, user("u1", 1, "start", "k-start"));
    sendWsFrame(ws, agent("a1", 2));
    sendWsFrame(ws, user("q1", 3, "also", "k-also", { queued: true }));
    sendWsFrame(ws, user("q2", 4, "and this", "k-this", { queued: true }));
    await waitFor(() => expect(belowWip(container)).toEqual(["q1", "q2"]));
    // The agent's further output goes above the indicator, above the waiting messages.
    sendWsFrame(ws, agent("a2", 5));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["u1", "a1", "a2", "q1", "q2"]));
    expect(belowWip(container)).toEqual(["q1", "q2"]);
    expect(container.textContent).not.toContain("Not read yet");
    // The first waiting message follows the indicator row directly, which is
    // what spaces it off the indicator (.pv-wip-row + [data-pv-bubble]).
    expect(container.querySelector(".pv-wip-row + [data-pv-bubble]")?.getAttribute("data-event-id")).toBe("q1");

    // No indicator, nothing to wait under: they sit where they were sent.
    publishWorking(false);
    await waitFor(() => expect(container.querySelector('[data-testid="pv-wip"]')).toBeNull());
    expect(bubbleIds(container)).toEqual(["u1", "a1", "q1", "q2", "a2"]);

    publishWorking(true);
    await waitFor(() => expect(belowWip(container)).toEqual(["q1", "q2"]));
    sendWsFrame(ws, user("p1", 6, "also", "k-also", { pickup: true }));
    await waitFor(() => expect(belowWip(container)).toEqual(["q2"]));
    expect(bubbleIds(container)).toEqual(["u1", "a1", "a2", "p1", "q2"]);
  });

  it("a message waiting for a sleeping agent to wake sits where it was sent", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, agent("a1", 1, { turnEnd: true }));
    publishWorking(true);
    sendWsFrame(ws, user("q1", 2, "wake up", "k-w", { queued: true }));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "q1"]));
    expect(belowWip(container)).toEqual([]);
    sendWsFrame(ws, user("p1", 3, "wake up", "k-w", { pickup: true }));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "p1"]));
  });

  it("a send to a busy agent goes under the indicator at once and stays there once queued", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    publishWorking(true);
    sendWsFrame(ws, user("u1", 1, "start", "k-start"));
    sendWsFrame(ws, agent("a1", 2));
    await waitFor(() => expect(container.querySelector('[data-testid="pv-wip"]')).not.toBeNull());
    const textarea = container.querySelector('textarea[placeholder="Write a message…"]') as HTMLTextAreaElement;
    act(() => {
      fireEvent.change(textarea, { target: { value: "one more thing" } });
      fireEvent.keyDown(textarea, { key: "Enter" });
    });
    await waitFor(() => expect(belowWip(container)).toHaveLength(1));
    expect(belowWip(container)[0]).toMatch(/^pending-/);
    const node = container.querySelector('[data-event-id^="pending-"]');
    sendWsFrame(ws, user("q1", 3, "one more thing", "k-omt", { queued: true }));
    await waitFor(() => expect(belowWip(container)).toEqual(["q1"]));
    expect(container.querySelector(".pv-wip-row + [data-pv-bubble]")).toBe(node);
    // Same bubble, re-labelled — not redrawn.
    expect(container.querySelector('[data-event-id="q1"]')).toBe(node);
  });

  it("unread messages stay at the bottom while the agent asks for permission", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    publishWorking(true);
    sendWsFrame(ws, user("u1", 1, "start", "k-start"));
    sendWsFrame(ws, agent("a1", 2));
    sendWsFrame(ws, user("q1", 3, "also", "k-also", { queued: true }));
    sendWsFrame(ws, agent("a2", 4));
    await waitFor(() => expect(belowWip(container)).toEqual(["q1"]));
    vi.mocked(useSessionWaitingFor).mockReturnValue("permission-prompt");
    sendWsFrame(ws, agent("a3", 5));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["u1", "a1", "a2", "a3", "q1"]));
    vi.mocked(useSessionWaitingFor).mockReturnValue(null);
    sendWsFrame(ws, agent("a4", 6));
    await waitFor(() => expect(belowWip(container)).toEqual(["q1"]));
    expect(bubbleIds(container)).toEqual(["u1", "a1", "a2", "a3", "a4", "q1"]);
  });

  it("a send to an idle agent stays above the indicator", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, agent("a1", 1, { turnEnd: true }));
    const textarea = container.querySelector('textarea[placeholder="Write a message…"]') as HTMLTextAreaElement;
    act(() => {
      fireEvent.change(textarea, { target: { value: "hello" } });
      fireEvent.keyDown(textarea, { key: "Enter" });
    });
    await waitFor(() => expect(container.querySelector('[data-event-id^="pending-"]')).not.toBeNull());
    expect(belowWip(container)).toEqual([]);
  });

  it("a pickup does not settle a newer pending send", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, user("q1", 1, "first", "k-first", { queued: true }));
    const textarea = container.querySelector('textarea[placeholder="Write a message…"]') as HTMLTextAreaElement;
    act(() => {
      fireEvent.change(textarea, { target: { value: "second" } });
      fireEvent.keyDown(textarea, { key: "Enter" });
    });
    await waitFor(() =>
      expect(container.querySelectorAll('[data-event-id^="pending-"]').length).toBe(1),
    );
    sendWsFrame(ws, user("p1", 2, "first", "k-first", { pickup: true }));
    await waitFor(() => expect(bubbleIds(container)).toContain("p1"));
    expect(container.querySelectorAll('[data-event-id^="pending-"]').length).toBe(1);
    sendWsFrame(ws, user("q2", 3, "second", "k-second", { queued: true }));
    await waitFor(() =>
      expect(container.querySelectorAll('[data-event-id^="pending-"]').length).toBe(0),
    );
  });

  it("another agent's message shows neither while queued nor once read", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    sendWsFrame(ws, agent("a1", 1));
    sendWsFrame(ws, relay("r-q", 2, { queued: true }));
    sendWsFrame(ws, agent("a2", 3));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "a2"]));
    sendWsFrame(ws, relay("r-p", 4));
    sendWsFrame(ws, relay("r-p2", 5));
    sendWsFrame(ws, agent("a3", 6));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a1", "a2", "a3"]));
  });

  it("older history keeps the message at its pickup, never doubled", async () => {
    const { container } = await mountStreaming();
    const ws = getCurrentWs();
    // On screen: the pickup. The queued copy lies in older history.
    sendWsFrame(ws, agent("a2", 40));
    sendWsFrame(ws, user("p1", 41, "later", "k-l"));
    await waitFor(() => expect(bubbleIds(container)).toEqual(["a2", "p1"]));
    sendWsFrame(ws, {
      type: "fetch_older_range_batch",
      messages: [agent("a1", 30), user("q1", 31, "later", "k-l", { queued: true })],
      oldestLine: 30,
      hasMore: false,
    });
    await waitFor(() => expect(bubbleIds(container)).toContain("a1"));
    expect(bubbleIds(container)).toEqual(["a1", "a2", "p1"]);
  });
});
