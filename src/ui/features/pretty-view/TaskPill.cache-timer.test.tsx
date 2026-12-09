/**
 * TaskPill — the prompt-cache timer (shape-cache-timer). Off (the default):
 * the pill is exactly as before. On: the ring around the picture is the
 * timer while warm, the plain ring once cold, and the tooltip ends with how
 * long is left.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import type { Identity } from "@/api/identities-api";

const FIXTURE: Identity = {
  identityKey: "willow",
  hostId: 1,
  displayName: "Willow",
  title: null,
  colorHue: 200,
  voice: null,
  role: "skynet-maintainer",
  roles: ["skynet-maintainer"],
  avatarMime: "image/png",
  avatarUrl: "/identities/willow/avatar?hostId=1",
  avatarEtag: "etag-1",
  coordinator: false,
  task: "build the pool endpoint",
  project: null,
};

vi.mock("@/state/identities-store", () => ({
  useIdentities: vi.fn(() => ({
    identities: [FIXTURE],
    byKey: new Map([[FIXTURE.identityKey, FIXTURE]]),
    byHostKey: new Map([[`1::${FIXTURE.identityKey}`, FIXTURE]]),
    loaded: true,
    refresh: vi.fn(),
  })),
}));
vi.mock("@/state/trapped-work-store", () => ({ useTrappedWork: vi.fn(() => undefined) }));
vi.mock("@/state/conversation-store", () => ({ useProjects: vi.fn(() => []) }));

import { TaskPill } from "./TaskPill";
import { setPromptCacheTimerEnabled } from "./prompt-cache-timer";
import { __setSessionPromptCacheForTests } from "@/api/fleet-status-client";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

function renderPill(extra: Partial<React.ComponentProps<typeof TaskPill>> = {}) {
  return render(
    <TaskPill identityKey="willow" hostId={1} tmuxSession="willow" menuItems={[]} onOpen={vi.fn()} {...extra} />,
  );
}
const pill = () => screen.getByTestId("pv-task-pill");
const picture = () => screen.getByTestId("pv-task-pill-open").firstElementChild as HTMLElement;

describe("TaskPill prompt-cache timer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    setPromptCacheTimerEnabled(false);
    __setSessionPromptCacheForTests(1, "willow", null);
  });
  afterEach(() => {
    setPromptCacheTimerEnabled(false);
    vi.useRealTimers();
  });

  it("off (the default): no ring, the plain ring on the picture, no tooltip line — even with a reading", () => {
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW - 60_000, ttlSeconds: 3600 });
    renderPill();
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
    expect(screen.queryByTestId("pv-cache-pic")).toBeNull();
    expect(picture().style.boxShadow).toContain("1.5px");
    expect(pill().getAttribute("title")).not.toContain("Prompt cache");
  });

  it("on and warm: 12 ticks for the hour cache in place of the plain ring, and the tooltip line", () => {
    setPromptCacheTimerEnabled(true);
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW - 18 * 60_000, ttlSeconds: 3600 });
    renderPill();
    const ring = screen.getByTestId("pv-cache-ring");
    expect(ring.getAttribute("data-ticks")).toBe("12");
    expect(ring.getAttribute("data-band")).toBe("warm");
    expect((screen.getByTestId("pv-cache-pic").firstElementChild as HTMLElement).style.boxShadow).toBe("none");
    expect(pill().getAttribute("title")?.split("\n").pop()).toBe("Prompt cache: 42 min left (1-hour cache)");
  });

  it("counts down live: amber in the last minute of a 5-minute cache, then the plain ring once cold", () => {
    setPromptCacheTimerEnabled(true);
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW - 230_000, ttlSeconds: 300 });
    renderPill();
    expect(screen.getByTestId("pv-cache-ring").getAttribute("data-ticks")).toBe("5");
    expect(screen.getByTestId("pv-cache-ring").getAttribute("data-band")).toBe("warm");
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(screen.getByTestId("pv-cache-ring").getAttribute("data-band")).toBe("warn");
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
    expect(picture().style.boxShadow).toContain("1.5px");
    expect(pill().getAttribute("title")?.split("\n").pop()).toBe(
      "Prompt cache: cold — your next message re-reads the whole conversation.",
    );
  });

  it("stops ticking once cold — and a new call starts it again", () => {
    setPromptCacheTimerEnabled(true);
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW - 299_000, ttlSeconds: 300 });
    renderPill();
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      __setSessionPromptCacheForTests(1, "willow", { lastCallAt: Date.now(), ttlSeconds: 300 });
    });
    expect(screen.getByTestId("pv-cache-ring")).toBeTruthy();
    expect(vi.getTimerCount()).toBe(1);
  });

  it("a new model call fills the ring again", () => {
    setPromptCacheTimerEnabled(true);
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW - 400_000, ttlSeconds: 300 });
    renderPill();
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
    act(() => {
      __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW, ttlSeconds: 300 });
    });
    expect(screen.getByTestId("pv-cache-ring").getAttribute("data-band")).toBe("warm");
  });

  it("on but nothing known yet: the plain ring and no tooltip line", () => {
    setPromptCacheTimerEnabled(true);
    renderPill();
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
    expect(pill().getAttribute("title")).not.toContain("Prompt cache");
  });

  it("switching it on and off while open takes effect at once", () => {
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW, ttlSeconds: 3600 });
    renderPill();
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
    act(() => setPromptCacheTimerEnabled(true));
    expect(screen.getByTestId("pv-cache-ring")).toBeTruthy();
    act(() => setPromptCacheTimerEnabled(false));
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
  });

  it("archived agents show no timer", () => {
    setPromptCacheTimerEnabled(true);
    __setSessionPromptCacheForTests(1, "willow", { lastCallAt: NOW, ttlSeconds: 3600 });
    renderPill({ identity: FIXTURE });
    expect(screen.queryByTestId("pv-cache-ring")).toBeNull();
  });
});
