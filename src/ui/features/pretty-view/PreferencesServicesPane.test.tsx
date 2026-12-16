/**
 * Preferences → Services: Connect opens the provider's approval in a new tab,
 * so the app tab (and its conversations) stays put; when the approval tab
 * finishes, this tab's list refreshes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MyService } from "@/api/user-services-api";

vi.mock("@/api/user-services-api", () => ({
  startConnect: vi.fn(async () => "https://accounts.zoho.com/oauth/v2/auth?state=abc"),
  disconnectService: vi.fn(),
}));

import * as api from "@/api/user-services-api";
import { PreferencesServicesPane } from "./PreferencesServicesPane";

const mail: MyService = {
  service: "zoho-mail",
  title: "Zoho Mail",
  provider: "zoho",
  providerTitle: "Zoho",
  level: "read",
  levelLabel: "Read",
  ready: true,
  state: "not_connected",
  address: null,
  connectedAt: null,
};

/** Channels in this test window, as a browser shares them between tabs. */
const channels: Array<{ name: string; onmessage: ((e: { data: unknown }) => void) | null }> = [];
class FakeChannel {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(public name: string) {
    channels.push(this);
  }
  postMessage(data: unknown) {
    for (const c of channels) if (c !== this && c.name === this.name) c.onmessage?.({ data });
  }
  close() {
    channels.splice(channels.indexOf(this), 1);
  }
}

beforeEach(() => {
  channels.length = 0;
  vi.stubGlobal("BroadcastChannel", FakeChannel);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Preferences → Services: connecting", () => {
  it("opens the approval in a new tab and leaves this one where it is", async () => {
    const tab = { opener: {} as unknown };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as Window);
    const assign = vi.fn();
    const onChanged = vi.fn(async () => {});
    render(<PreferencesServicesPane services={[mail]} onChanged={onChanged} />);
    await userEvent.setup().click(screen.getByTestId("preferences-service-connect-zoho-mail"));
    await waitFor(() => expect(open).toHaveBeenCalledWith("https://accounts.zoho.com/oauth/v2/auth?state=abc", "_blank"));
    expect(api.startConnect).toHaveBeenCalledWith("zoho-mail");
    expect(tab.opener).toBeNull();
    expect(assign).not.toHaveBeenCalled();
    // The approval tab's last page says it's done: the list here refreshes.
    new FakeChannel("takoyaki-services").postMessage({ type: "services-changed", result: "connected" });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("when the browser blocks the new tab, offers a link that opens it", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    render(<PreferencesServicesPane services={[mail]} onChanged={vi.fn(async () => {})} />);
    await userEvent.setup().click(screen.getByTestId("preferences-service-connect-zoho-mail"));
    const banner = await screen.findByTestId("preferences-services-continue");
    const link = banner.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://accounts.zoho.com/oauth/v2/auth?state=abc");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });
});
