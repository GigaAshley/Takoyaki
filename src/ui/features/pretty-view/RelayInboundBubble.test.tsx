/**
 * RelayInboundBubble — a message from someone else in a relay room the user
 * opened: a plain chat bubble. (An agent's own conversation doesn't draw the
 * relay messages it received — PrettyView.plain-dom.test.tsx.) Long messages
 * fetch their full text via /relay-pointer and never show the pointer line.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import type { Identity } from "@/api/identities-api";
import { detectFilePointer } from "./relay-pointer-detect";

vi.mock("@/state/identities-store", () => ({
  useIdentities: vi.fn(),
}));

import { useIdentities } from "@/state/identities-store";
import { RelayInboundBubble } from "./RelayInboundBubble";

const mockedUseIdentities = vi.mocked(useIdentities);

function makeIdentity(identityKey: string, displayName: string, colorHue: number): Identity {
  return {
    identityKey,
    displayName,
    title: null,
    colorHue,
    voice: null,
    role: null,
    avatarMime: "image/png",
    avatarUrl: "/avatar.png",
    avatarEtag: "abc",
    coordinator: false,
    task: null,
    project: null,
  };
}

function seedIdentities(list: Identity[]) {
  const byKey = new Map(list.map((i) => [i.identityKey.toLowerCase(), i]));
  mockedUseIdentities.mockReturnValue({
    identities: list,
    byKey,
    byHostKey: new Map(),
    loaded: true,
    refresh: vi.fn(),
  });
}

const tina = makeIdentity("tina", "Tina", 200);

const POINTER_PATH =
  "/home/ubuntu/fleet/identities/molly/relay-state/messages/_j14UxhqP0NpJXLReeXBR0qPGh04JwNXDGneCrEyarWw.txt";
const POINTER_BODY = `[long message, 641 chars — full text at ${POINTER_PATH} — Read it] «Hi Aster — Vesper here. Heads up about the speak button…»`;

beforeEach(() => {
  vi.restoreAllMocks();
  seedIdentities([tina]);
});

function renderBubble(props: Partial<React.ComponentProps<typeof RelayInboundBubble>> = {}) {
  return render(
    <RelayInboundBubble
      room="!abc:harbor.example"
      sender="@tina:harbor.example"
      body="Yep, it went out this morning."
      hostId={42}
      {...props}
    />,
  );
}

describe("RelayInboundBubble — relay room chat bubble", () => {
  it("renders open with sender name + body + speak button, no DM chrome", () => {
    renderBubble({ body: "Morning! The backup finished." });
    expect(screen.getByTestId("relay-inbound-header").textContent).toBe("Tina");
    expect(screen.getByTestId("relay-inbound-body").textContent).toBe("Morning! The backup finished.");
    expect(screen.getByRole("button", { name: "Speak message" })).toBeTruthy();
    expect(screen.queryByText("DM")).toBeNull();
  });

  it("header is not a toggle", () => {
    renderBubble();
    expect(screen.getByTestId("relay-inbound-header").getAttribute("role")).toBeNull();
  });

  it("shows no technical text: no room id, no raw mxid, no transport names, no time", () => {
    renderBubble({ ts: Date.UTC(2026, 9, 14, 14, 16) });
    const text = screen.getByTestId("relay-inbound-bubble").textContent ?? "";
    expect(text).not.toMatch(/!abc|@tina|harbor\.example|recv\.sh|curl|relay send/);
    expect(text).not.toMatch(/\d{1,2}:\d{2}/);
    // Exact time is still available on hover.
    expect(screen.getByTestId("relay-inbound-bubble").getAttribute("title")).toBeTruthy();
  });

  it("is tinted with the sender's hue; unresolved sender falls back to 210", () => {
    const { unmount } = renderBubble();
    expect(screen.getByTestId("relay-inbound-bubble").getAttribute("data-bubble-hue")).toBe("200");
    unmount();
    renderBubble({ sender: "@stranger:elsewhere.example" });
    expect(screen.getByTestId("relay-inbound-bubble").getAttribute("data-bubble-hue")).toBe("210");
  });
});

describe("RelayInboundBubble — long messages", () => {
  it("fetches the full text via /relay-pointer and shows it", async () => {
    const fetchedBody = "This is the full relay message body from file.";
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => fetchedBody,
    } as unknown as Response);

    renderBubble({ body: POINTER_BODY });

    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    const [url, opts] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/relay-pointer?");
    expect(url).toContain("hostId=42");
    expect(url).toContain(encodeURIComponent(POINTER_PATH));
    expect(opts?.credentials).toBe("include");

    await waitFor(() => expect(screen.getByText(fetchedBody)).toBeTruthy());
    expect(screen.getByTestId("relay-inbound-body").textContent).not.toContain("/home/");
  });

  it("fetch failure → preview text + plain-language note, no status codes", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 404,
      text: async () => "not found",
    } as unknown as Response);

    renderBubble({ body: POINTER_BODY });

    await waitFor(() =>
      expect(screen.getByText(/Couldn't load the rest of this message/)).toBeTruthy(),
    );
    const body = screen.getByTestId("relay-inbound-body").textContent ?? "";
    expect(body).toContain("Heads up about the speak button");
    expect(body).not.toMatch(/404|fetch failed|\/home\//);
  });

  it("detectFilePointer matches recv.sh preview line format with em-dash boundaries", () => {
    const result = detectFilePointer(POINTER_BODY);
    expect(result).not.toBeNull();
    expect(result!.pointerPath).toBe(POINTER_PATH);
  });
});

describe("RelayInboundBubble — web addresses become links", () => {
  it("a bare address in someone else's message is a new-tab link", () => {
    renderBubble({ body: "look https://www.example.com/share/r/1A?x=y, nice" });
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", "https://www.example.com/share/r/1A?x=y");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByTestId("relay-inbound-body").textContent).toBe(
      "look https://www.example.com/share/r/1A?x=y, nice",
    );
  });
});
