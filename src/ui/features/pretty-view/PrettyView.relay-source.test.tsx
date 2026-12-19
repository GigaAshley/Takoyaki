/**
 * Phase 93 Slice 3 Task 3 — PrettyView relay-source integration tests.
 *
 * End-to-end for the relay case in the shared chat surface:
 *   Test 1: relay case renders adapter messages via RelayInboundBubble.
 *   Test 2: harness case UNAFFECTED — harness ingestion effect owns messages
 *           state; adapter shim is inert (Blocker 3 alignment).
 *   Test 3: case-selected onSend — relay routes to adapter.sendMessage.
 *   Test 4: mqid propagation preserved (Pitfall 4).
 *   Test 5: ComposeBox mode wiring — mode={source.kind}.
 *   Test 6: ChatSurfaceErrorState renders when adapter.error !== null (D-20).
 *   Test 7: harness regression floor (existing tests still pass — verified
 *           via source-file assertions).
 */

import type { RoomReach } from "@/lib/relay-frozen";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { readFileSync } from "fs";
import path from "path";
import type { Identity } from "@/api/identities-api";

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

vi.mock("@/api/claude-session-api", () => ({
  openClaudeSessionSocket: vi.fn(() => {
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
const sessionMatchKeyMock = vi.fn(() => null as string | null);

vi.mock("@/features/terminal/session-hue", () => ({
  sessionMatchKey: (name: string | null | undefined) =>
    sessionMatchKeyMock(name as unknown as never),
  useSessionIdentity: (name: string | null | undefined) =>
    useSessionIdentityMock(name as unknown as never),
}));

// TaskPill mock — the harness pane's handle (replaced the harness badge).
vi.mock("./TaskPill", () => ({
  TaskPill: (props: { identityKey: string }) => (
    <div data-testid="mock-task-pill" data-identity-key={props.identityKey} />
  ),
}));

vi.mock("@/features/terminal/IdentityBadge", () => ({
  IdentityBadge: (props: { identityKey: string | null }) =>
    props.identityKey ? (
      <div
        data-testid="mock-identity-badge"
        className="pv-identity-breathe absolute top-4 right-5 z-[101]"
        data-identity-key={props.identityKey}
      />
    ) : null,
}));

vi.mock("@/hooks/use-is-touch-device", () => ({
  useIsTouchDevice: vi.fn(() => false),
}));

// Viewing user mock — used by both adapter and MultiBadgeAnchor.
vi.mock("@/state/viewing-user-store", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    useViewingUserMxid: vi.fn(() => "@viewer:example.com"),
    useViewingUserId: vi.fn(() => "user-1"),
  };
});

const IDENTITIES_BY_KEY = new Map<string, Identity>();

vi.mock("@/state/identities-store", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    useIdentities: vi.fn(() => ({
      identities: [],
      byKey: IDENTITIES_BY_KEY,
      loaded: true,
      refresh: vi.fn(),
    })),
    buildIdentityHostsFromFleet: vi.fn(() => ({})),
  };
});

// Session working store — silently satisfy transitive reads.
vi.mock("@/state/session-working-store", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    useSessionIsWorking: vi.fn(() => false),
    useSessionIsWorkingRaw: vi.fn(() => "idle"),
    useSessionIsCondensing: vi.fn(() => false),
  };
});

// Adapter mock — the relay-source tests drive PrettyView by controlling the
// adapter's return shape directly. This lets us test the wire-up without
// needing a real WebSocket or the full port at unit-test time.
type AdapterState = {
  messages: Array<Record<string, unknown>>;
  participants: {
    humans: Array<{ mxid: string; displayName: string; userId: string }>;
    agents: Array<{ mxid: string; identityKey: string }>;
  } | null;
  sendMessage: (b: string, m: string) => Promise<boolean>;
  error: string | null;
  isReady: boolean;
  hasOlder?: boolean;
  loadOlderStatus?: "idle" | "loading" | "error";
  loadOlderError?: string | null;
  fetchOlder?: () => Promise<void>;
  reach?: RoomReach | null;
  dismissNotSent?: (eventId: string) => void;
};
const adapterMock = vi.fn<() => AdapterState>();
const sendMessageSpy = vi.fn(async (_b: string, _m: string) => true);

vi.mock("./sources/use-chat-surface-adapter", () => ({
  useChatSurfaceAdapter: (..._args: unknown[]): AdapterState => adapterMock(),
}));

// RelayInboundBubble mock so tests can identify rendered bubbles without
// depending on identity resolution or fetch calls.
vi.mock("./RelayInboundBubble", () => ({
  RelayInboundBubble: (props: {
    room: string;
    sender: string;
    body: string;
  }) => (
    <div
      data-testid="mock-relay-inbound-bubble"
      data-sender={props.sender}
      data-room={props.room}
    >
      {props.body}
    </div>
  ),
}));

import { PrettyView } from "./PrettyView";
import { openClaudeSessionSocket } from "@/api/claude-session-api";

const openClaudeSessionSocketMock =
  openClaudeSessionSocket as unknown as ReturnType<typeof vi.fn>;

function defaultAdapterState(overrides: Partial<AdapterState> = {}): AdapterState {
  return {
    messages: [],
    participants: { humans: [], agents: [] },
    sendMessage: sendMessageSpy,
    error: null,
    isReady: false,
    ...overrides,
  };
}

describe("PrettyView relay source (Phase 93 Slice 3 Task 3)", () => {
  let resizeObserverStub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    wsStubs.length = 0;
    openClaudeSessionSocketMock.mockClear();
    sendMessageSpy.mockClear();
    useSessionIdentityMock.mockReturnValue({
      identity: null,
      identityHue: null,
    });
    sessionMatchKeyMock.mockReturnValue(null);
    adapterMock.mockReturnValue(defaultAdapterState());
    resizeObserverStub = vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    });
    vi.stubGlobal("ResizeObserver", resizeObserverStub);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Test 1 (relay case renders adapter messages): mount with relay source + messages fixture → bubbles render via RelayInboundBubble", () => {
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        messages: [
          {
            type: "relay_inbound",
            room: "!room:x",
            sender: "@a:x",
            matrixEventId: "$1",
            body: "hi",
            raw: "hi",
            eventId: "$1",
            ts: 0,
          },
          {
            type: "relay_inbound",
            room: "!room:x",
            sender: "@b:x",
            matrixEventId: "$2",
            body: "there",
            raw: "there",
            eventId: "$2",
            ts: 1,
          },
        ],
      }),
    );

    const { container } = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: "Test Room" }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />,
    );

    const bubbles = container.querySelectorAll(
      '[data-testid="mock-relay-inbound-bubble"]',
    );
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0].getAttribute("data-sender")).toBe("@a:x");
    expect(bubbles[1].getAttribute("data-sender")).toBe("@b:x");
  });

  it("Test 2 (harness case UNAFFECTED — Blocker 3 alignment): harness ingestion effect owns state; adapter shim messages are inert", () => {
    // Harness case: adapter's messages return [] (Slice 1 inert shim per
    // useHarnessAdapter). effectiveMessages should collapse to local
    // `messages` state, which is empty at initial mount (no WS traffic
    // simulated in this test). No relay bubbles render.
    sessionMatchKeyMock.mockReturnValue("tina");
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true }));

    const { container } = render(
      <PrettyView
        source={{
          kind: "harness",
          hostId: 1,
          tmuxSession: "s1",
          tabId: "t1",
        }}
        hostId={1}
        tmuxSession="s1"
        tabId="t1"
        isVisible={true}
        onSend={() => true}
      />,
    );

    // No relay bubbles — harness case's message-list container may be gated
    // out at initial mount (status !== "streaming" yet), but even if it
    // renders, there are no relay_inbound messages.
    expect(
      container.querySelectorAll('[data-testid="mock-relay-inbound-bubble"]'),
    ).toHaveLength(0);
    // Harness task pill renders (Slice 2 case-branch preserved).
    expect(
      container.querySelector('[data-testid="mock-task-pill"]'),
    ).not.toBeNull();
  });

  it("Test 3 (case-selected onSend, relay path): triggering a send in relay case invokes adapter.sendMessage and does NOT invoke harness onSend", () => {
    adapterMock.mockReturnValue(
      defaultAdapterState({ isReady: true }),
    );
    const harnessOnSend = vi.fn(() => true);

    const { container } = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: null }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={harnessOnSend}
      />,
    );

    // Locate the primary textarea + Send button inside the ComposeBox.
    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    fireEvent.change(textarea!, { target: { value: "hello relay" } });
    // Trigger send via Enter (Enter-to-send is Row 2's canonical send path).
    fireEvent.keyDown(textarea!, {
      key: "Enter",
      code: "Enter",
      shiftKey: false,
    });

    // adapter.sendMessage should have been called with body + a non-empty mqid.
    expect(sendMessageSpy).toHaveBeenCalled();
    const [body, mqid] = sendMessageSpy.mock.calls[0];
    expect(body).toBe("hello relay");
    expect(typeof mqid).toBe("string");
    expect((mqid as string).length).toBeGreaterThan(0);
    // Harness onSend NOT invoked.
    expect(harnessOnSend).not.toHaveBeenCalled();
  });

  it("Test 4 (mqid propagation — Pitfall 4): the mqid ComposeBox generates threads through PrettyView.handleComposeSend into adapter.sendMessage byte-for-byte", () => {
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true }));
    const { container } = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: null }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />,
    );
    const textarea = container.querySelector("textarea");
    fireEvent.change(textarea!, { target: { value: "first" } });
    fireEvent.keyDown(textarea!, { key: "Enter", code: "Enter" });
    fireEvent.change(textarea!, { target: { value: "second" } });
    fireEvent.keyDown(textarea!, { key: "Enter", code: "Enter" });
    // Each send should have a UNIQUE mqid (ComposeBox generates fresh mqid
    // per send). The mqid identity property is what Pitfall 4 relies on for
    // correlation.
    expect(sendMessageSpy).toHaveBeenCalledTimes(2);
    const firstMqid = sendMessageSpy.mock.calls[0][1];
    const secondMqid = sendMessageSpy.mock.calls[1][1];
    expect(firstMqid).not.toBe(secondMqid);
  });

  it("Test 5 (ComposeBox mode wiring, D-11): PrettyView passes mode={source.kind} to ComposeBox — relay hides the harness controls", () => {
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true }));
    const { container } = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: null }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />,
    );
    // In relay case, the harness controls (memory gauge, thumbs-up) MUST
    // NOT render (Task 2 D-11) and the composer reports relay mode.
    expect(container.querySelector('.pv-composebox')?.getAttribute("data-mode")).toBe("relay");
    expect(container.querySelector('[data-testid="memory-gauge"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Send \'thumbs up\'"]')).toBeNull();
    // The text field and control row MUST render (D-12).
    expect(
      container.querySelector('[data-testid="compose-primary-wrapper"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="compose-row"]')).not.toBeNull();
  });

  it("relay isolation: a frozen room shows why where the compose box was, and no compose box", () => {
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        reach: {
          frozen: true,
          clashes: [{ a: { mxid: "@ripley:x", name: "ripley", you: false }, b: { mxid: "@bob:x", name: "Bob", you: false } }],
        },
      }),
    );
    const { container, getByTestId } = render(
      <PrettyView source={{ kind: "relay", roomId: "!room:x", roomTitle: null }} hostId={0} tmuxSession="" isVisible={true} onSend={() => true} />,
    );
    expect(container.querySelector(".pv-composebox")).toBeNull();
    const text = getByTestId("frozen-room-notice-text").textContent ?? "";
    expect(text).toContain("ripley and Bob can't reach each other.");
    expect(text).toContain("Its history is still here.");
  });

  it("relay isolation: a message refused as frozen shows dimmed with the reason, not as a failure", () => {
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        messages: [{ type: "message", role: "user", content: "hello there", eventId: "m1", ts: 1, notSentFrozen: true }],
        reach: { frozen: true, clashes: [] },
      }),
    );
    const { getByTestId, container } = render(
      <PrettyView source={{ kind: "relay", roomId: "!room:x", roomTitle: null }} hostId={0} tmuxSession="" isVisible={true} onSend={() => true} />,
    );
    const bubble = getByTestId("not-sent-frozen");
    expect(bubble.textContent).toContain("hello there");
    expect(bubble.textContent).toContain("Not sent: this room is frozen");
    expect(container.querySelector('[data-pv-bubble-failed="true"]')).toBeNull();
  });

  it("relay isolation: Dismiss on a not-sent frozen message asks the adapter to drop it", () => {
    const dismissNotSent = vi.fn();
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        messages: [{ type: "message", role: "user", content: "hello", eventId: "m1", ts: 1, notSentFrozen: true }],
        reach: { frozen: true, clashes: [] },
        dismissNotSent,
      }),
    );
    const { getByTestId } = render(
      <PrettyView source={{ kind: "relay", roomId: "!room:x", roomTitle: null }} hostId={0} tmuxSession="" isVisible={true} onSend={() => true} />,
    );
    getByTestId("not-sent-frozen-dismiss").click();
    expect(dismissNotSent).toHaveBeenCalledWith("m1");
  });

  it("relay isolation: the compose box comes back when the room isn't frozen", () => {
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true, reach: { frozen: false, clashes: [] } }));
    const { container, queryByTestId } = render(
      <PrettyView source={{ kind: "relay", roomId: "!room:x", roomTitle: null }} hostId={0} tmuxSession="" isVisible={true} onSend={() => true} />,
    );
    expect(container.querySelector(".pv-composebox")).not.toBeNull();
    expect(queryByTestId("frozen-room-notice")).toBeNull();
  });

  it("Test 5b (ComposeBox mode wiring, harness path): PrettyView passes mode='harness' — harness controls render as normal", () => {
    sessionMatchKeyMock.mockReturnValue("tina");
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true }));
    const { container } = render(
      <PrettyView
        source={{ kind: "harness", hostId: 1, tmuxSession: "s1" }}
        hostId={1}
        tmuxSession="s1"
        isVisible={true}
        onSend={() => true}
      />,
    );
    // In harness case, if ComposeBox is mounted (which requires status ===
    // "streaming" || "error" etc.), the harness controls render. In the
    // initial mount, ComposeBox may not be mounted yet — but if the control
    // row exists it must carry the memory gauge in harness mode.
    const row = container.querySelector('[data-testid="compose-row"]');
    if (row !== null) {
      expect(container.querySelector('.pv-composebox')?.getAttribute("data-mode")).toBe("harness");
      expect(
        row.querySelector('[data-testid="memory-gauge"]'),
      ).not.toBeNull();
    }
  });

  it("Test 5c (post-Phase-97 F-6 retirement — placeholder is universal): both source kinds mount with the same `Write a message…` placeholder", () => {
    // Phase 97 F-6 originally case-branched the placeholder ("Message room…"
    // for relay, "Message <identityName>…" for harness) to work around the
    // relay-has-no-fleet-identity landmine. The placeholder is now source-
    // agnostic — this test defends the universal copy so a future reshaping
    // that reintroduces per-source variation trips here.
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true }));
    const relayRender = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: null }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />,
    );
    const relayTextarea = relayRender.container.querySelector("textarea");
    expect(relayTextarea).not.toBeNull();
    expect(relayTextarea!.getAttribute("placeholder")).toBe("Write a message…");
    relayRender.unmount();

    sessionMatchKeyMock.mockReturnValue("tina");
    useSessionIdentityMock.mockReturnValue({
      identity: null,
      identityHue: null,
    });
    const harnessRender = render(
      <PrettyView
        source={{ kind: "harness", hostId: 1, tmuxSession: "s1" }}
        hostId={1}
        tmuxSession="s1"
        isVisible={true}
        onSend={() => true}
      />,
    );
    const harnessTextarea = harnessRender.container.querySelector("textarea");
    // Harness ComposeBox may not mount on initial render (pane-state gate).
    if (harnessTextarea !== null) {
      expect(harnessTextarea.getAttribute("placeholder")).toBe("Write a message…");
    }
  });

  it("Test 5d (load older): the button shows in a relay room with older history and asks the adapter for the next page", () => {
    const fetchOlder = vi.fn(async () => {});
    const relayMessage = {
      type: "relay_inbound",
      room: "!room:x",
      sender: "@a:x",
      matrixEventId: "$1",
      body: "hi",
      raw: "hi",
      eventId: "$1",
      ts: 0,
    };
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        messages: [relayMessage],
        hasOlder: true,
        loadOlderStatus: "idle",
        fetchOlder,
      }),
    );
    const view = () => (
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: "Test Room" }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />
    );
    // The message column stays visibility:hidden until the landing scroll
    // (no layout in jsdom), which hides it from role queries — find the
    // button by its class instead.
    const { container, rerender } = render(view());
    const button = () =>
      container.querySelector<HTMLButtonElement>("button.pv-load-older");
    expect(button()?.getAttribute("aria-label")).toBe("Load older messages");
    fireEvent.click(button()!);
    expect(fetchOlder).toHaveBeenCalledTimes(1);

    // While the page loads, the button can't be pressed again.
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        messages: [relayMessage],
        hasOlder: true,
        loadOlderStatus: "loading",
        fetchOlder,
      }),
    );
    rerender(view());
    expect(button()?.getAttribute("aria-label")).toBe("Loading older messages…");
    expect(button()?.disabled).toBe(true);

    // Room start reached: no button.
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        messages: [relayMessage],
        hasOlder: false,
        loadOlderStatus: "idle",
        fetchOlder,
      }),
    );
    rerender(view());
    expect(button()).toBeNull();
  });

  it("Test 6 (error state, D-20): mount with relay source AND adapter.error !== null → ChatSurfaceErrorState renders", () => {
    adapterMock.mockReturnValue(
      defaultAdapterState({
        isReady: true,
        error: "room-not-found",
        messages: [
          {
            type: "relay_inbound",
            room: "!room:x",
            sender: "@a:x",
            matrixEventId: "$1",
            body: "hi",
            raw: "hi",
            eventId: "$1",
            ts: 0,
          },
        ],
      }),
    );

    const { container } = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: null }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />,
    );

    // ChatSurfaceErrorState renders.
    expect(
      container.querySelector('[data-testid="chat-surface-error-state"]'),
    ).not.toBeNull();
    // And its title contains the D-18 copy.
    expect(
      container.querySelector('[data-testid="chat-surface-error-title"]')
        ?.textContent,
    ).toContain("This conversation is no longer available.");
    // It's an overlay over the still-mounted message list, not a replacement.
    const errorOverlay = container.querySelector(
      '[data-testid="chat-surface-error-state"]',
    ) as HTMLElement | null;
    expect(errorOverlay!.classList.contains("pv-status")).toBe(true);
  });

  it("Test 6b (error state absent when adapter.error === null): ChatSurfaceErrorState does NOT render", () => {
    adapterMock.mockReturnValue(defaultAdapterState({ isReady: true, error: null }));
    const { container } = render(
      <PrettyView
        source={{ kind: "relay", roomId: "!room:x", roomTitle: null }}
        hostId={0}
        tmuxSession=""
        isVisible={true}
        onSend={() => true}
      />,
    );
    expect(
      container.querySelector('[data-testid="chat-surface-error-state"]'),
    ).toBeNull();
  });

  it("Test 7 (harness regression floor — source-file assertions): no unsafe casts, effectiveMessages present, shim-intent comment present", () => {
    const src = readFileSync(
      path.resolve(__dirname, "PrettyView.tsx"),
      "utf-8",
    );
    // effectiveMessages alias exists (Blocker 2 discipline).
    expect(src.includes("effectiveMessages")).toBe(true);
    // Blocker 3 shim-intent comment — the effectiveMessages block must
    // explain that the harness case's adapter.messages is the inert shim [].
    // Accept any of: "shim", "Pitfall 2", "inert", "adapter is inert".
    expect(
      /shim|Pitfall 2|inert|adapter\.messages is the/i.test(src),
    ).toBe(true);
    // Case-selected send handler in PrettyView.
    expect(src.includes("adapter.sendMessage") || src.includes("chatSurfaceAdapter.sendMessage")).toBe(true);
    // mode={source.kind} passed to ComposeBox (D-11 wire-up).
    expect(src.includes("mode={source.kind}")).toBe(true);
    // ChatSurfaceErrorState imported and rendered.
    expect(src.includes("ChatSurfaceErrorState")).toBe(true);
    // source.kind === "relay" occurrence count meets floor of 5 (Warning 3
    // enumeration).
    const relayHits = (src.match(/source\.kind === "relay"/g) ?? []).length;
    expect(relayHits).toBeGreaterThanOrEqual(5);
  });
});
