/**
 * The prompt-cache timer's countdown, wording and ring (shape-cache-timer).
 */

import { describe, it, expect } from "vitest";
import { render } from "@testing-library/react";
import {
  CacheTimerRing,
  cacheTimerLine,
  cacheTimerState,
  tickOpacity,
} from "./prompt-cache-timer";

const T0 = 1_800_000_000_000;

describe("cacheTimerState", () => {
  it("hour cache: 12 ticks, warm until the last 10 minutes, amber then, cold at the hour", () => {
    const r = { lastCallAt: T0, ttlSeconds: 3600 };
    expect(cacheTimerState(r, T0)).toMatchObject({ band: "warm", ticks: 12, leftSeconds: 3600 });
    expect(cacheTimerState(r, T0 + 49 * 60_000)?.band).toBe("warm");
    expect(cacheTimerState(r, T0 + 50 * 60_000)?.band).toBe("warn");
    expect(cacheTimerState(r, T0 + 3600_000)).toMatchObject({ band: "cold", leftSeconds: 0 });
  });

  it("5-minute cache: 5 ticks, amber for the last minute", () => {
    const r = { lastCallAt: T0, ttlSeconds: 300 };
    expect(cacheTimerState(r, T0 + 239_000)).toMatchObject({ band: "warm", ticks: 5 });
    expect(cacheTimerState(r, T0 + 240_000)?.band).toBe("warn");
    expect(cacheTimerState(r, T0 + 301_000)?.band).toBe("cold");
  });

  it("an agent clock a little ahead reads as full, never more", () => {
    expect(cacheTimerState({ lastCallAt: T0 + 5_000, ttlSeconds: 300 }, T0)?.leftSeconds).toBe(300);
  });

  it("unknown or an odd lifetime → nothing", () => {
    expect(cacheTimerState(null, T0)).toBeNull();
    expect(cacheTimerState({ lastCallAt: T0, ttlSeconds: 120 }, T0)).toBeNull();
  });
});

describe("cacheTimerLine", () => {
  it("says the time left in minutes, then seconds in the last minute, and which cache", () => {
    expect(cacheTimerLine(cacheTimerState({ lastCallAt: T0, ttlSeconds: 3600 }, T0 + 18 * 60_000))).toBe(
      "Prompt cache: 42 min left (1-hour cache)",
    );
    expect(cacheTimerLine(cacheTimerState({ lastCallAt: T0, ttlSeconds: 300 }, T0 + 260_000))).toBe(
      "Prompt cache: 40 s left (5-minute cache)",
    );
  });
  it("cold says what that means; unknown says nothing", () => {
    expect(cacheTimerLine(cacheTimerState({ lastCallAt: T0, ttlSeconds: 300 }, T0 + 400_000))).toBe(
      "Prompt cache: cold — your next message re-reads the whole conversation.",
    );
    expect(cacheTimerLine(null)).toBeNull();
  });
});

describe("tickOpacity", () => {
  it("ticks go out one by one from the end, the running one fading", () => {
    // 5 ticks, 2.5 ticks' worth left: two full, the third half-faded, the rest out.
    const got = [0, 1, 2, 3, 4].map((i) => tickOpacity(i, 5, 0.5));
    [1, 1, 0.6, 0.18, 0.18].forEach((want, i) => expect(got[i]).toBeCloseTo(want));
    expect(tickOpacity(11, 12, 1)).toBe(1);
  });
});

describe("CacheTimerRing", () => {
  it("draws one segment per tick, amber band marked for the stylesheet", () => {
    const state = cacheTimerState({ lastCallAt: T0, ttlSeconds: 300 }, T0 + 250_000)!;
    const { getByTestId } = render(<CacheTimerRing state={state} size={26} color="red" />);
    const ring = getByTestId("pv-cache-ring");
    expect(ring.querySelectorAll("path")).toHaveLength(5);
    expect(ring.getAttribute("data-band")).toBe("warn");
    expect(ring.getAttribute("width")).toBe("34");
  });
});
