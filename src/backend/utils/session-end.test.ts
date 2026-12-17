import { describe, it, expect, vi, beforeEach } from "vitest";

const zone = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("./person-time-zone.js", () => ({
  getPersonTimeZone: async () =>
    zone.value ? { status: "set", timeZone: zone.value, pinned: false } : { status: "not_set" },
}));

import {
  nextLocalHourAtOrAfter,
  realSessionEnd,
  realSessionEndFor,
  signInLifetimeMs,
  OVERNIGHT_MAX_EXTENSION_MS,
} from "./session-end.js";

const H = 60 * 60 * 1000;
const iso = (s: string) => new Date(s).toISOString();

function signIn(start: string, hours: number) {
  const t = new Date(start).getTime();
  return { createdAt: iso(start), expiresAt: new Date(t + hours * H).toISOString() };
}

describe("when a sign-in really ends", () => {
  it("a 30-day sign-in that would end mid-afternoon runs on to 3 AM the next night, in the person's zone", () => {
    // Signed in 2:00 PM Eastern on Dec 1 → normal end 2:00 PM Eastern Dec 31.
    const s = signIn("2026-12-01T19:00:00Z", 720);
    expect(iso(new Date(realSessionEnd(s, "America/New_York")).toISOString())).toBe(
      iso("2027-01-01T08:00:00Z"), // 3:00 AM Eastern Jan 1
    );
  });

  it("is never earlier than the normal end and at most about a day later", () => {
    for (const z of ["America/New_York", "Asia/Kolkata", "Pacific/Auckland", "Europe/London", "America/St_Johns"]) {
      for (let h = 0; h < 48; h++) {
        const s = signIn(new Date(Date.UTC(2026, 2, 1) + h * 37 * 60 * 1000).toISOString(), 720);
        const normal = new Date(s.expiresAt).getTime();
        const real = realSessionEnd(s, z);
        expect(real).toBeGreaterThanOrEqual(normal);
        expect(real - normal).toBeLessThanOrEqual(25 * H);
        const local = new Intl.DateTimeFormat("en-US", { timeZone: z, hourCycle: "h23", hour: "numeric", minute: "numeric" }).format(new Date(real));
        expect(local).toBe("03:00");
      }
    }
  });

  it("uses each person's own zone", () => {
    const s = signIn("2026-06-01T12:00:00Z", 720); // normal end 2026-07-01 12:00Z
    expect(realSessionEnd(s, "Asia/Tokyo")).toBe(new Date("2026-07-01T18:00:00Z").getTime()); // 3 AM Jul 2 JST
    expect(realSessionEnd(s, "America/Los_Angeles")).toBe(new Date("2026-07-02T10:00:00Z").getTime()); // 3 AM Jul 2 PDT
  });

  it("a sign-in already ending exactly at 3 AM stays put", () => {
    const s = { createdAt: iso("2026-11-01T08:00:00Z"), expiresAt: iso("2026-12-01T08:00:00Z") };
    expect(realSessionEnd(s, "America/New_York")).toBe(new Date("2026-12-01T08:00:00Z").getTime());
  });

  it("crosses daylight-saving changes and still lands on 3 AM local", () => {
    // Normal end 11 PM Eastern Sat Mar 7 2026; clocks spring forward early Sun Mar 8.
    const springFwd = { createdAt: iso("2026-02-06T04:00:00Z"), expiresAt: iso("2026-03-08T04:00:00Z") };
    expect(realSessionEnd(springFwd, "America/New_York")).toBe(new Date("2026-03-08T07:00:00Z").getTime()); // 3 AM EDT
    // Normal end 11 PM Eastern Sat Oct 31 2026; clocks fall back early Sun Nov 1.
    const fallBack = { createdAt: iso("2026-10-02T03:00:00Z"), expiresAt: iso("2026-11-01T03:00:00Z") };
    expect(realSessionEnd(fallBack, "America/New_York")).toBe(new Date("2026-11-01T08:00:00Z").getTime()); // 3 AM EST
  });

  it("a sign-in of exactly a day counts as long", () => {
    const s = signIn("2026-12-10T19:00:00Z", 24);
    expect(realSessionEnd(s, "America/New_York")).toBe(new Date("2026-12-12T08:00:00Z").getTime());
  });

  it("a sign-in shorter than a day ends exactly on time", () => {
    const s = signIn("2026-12-10T19:00:00Z", 23);
    expect(realSessionEnd(s, "America/New_York")).toBe(new Date(s.expiresAt).getTime());
    const eight = signIn("2026-12-10T19:00:00Z", 8);
    expect(realSessionEnd(eight, "America/New_York")).toBe(new Date(eight.expiresAt).getTime());
  });

  it("with no known zone, ends exactly on time", () => {
    const s = signIn("2026-12-01T19:00:00Z", 720);
    expect(realSessionEnd(s, null)).toBe(new Date(s.expiresAt).getTime());
  });

  it("a zone the server can't read falls back to the normal end", () => {
    const s = signIn("2026-12-01T19:00:00Z", 720);
    expect(realSessionEnd(s, "Not/AZone")).toBe(new Date(s.expiresAt).getTime());
  });
});

describe("looking up the person's zone", () => {
  beforeEach(() => {
    zone.value = null;
  });

  it("follows the zone as it is now, so travel moves the 3 AM", async () => {
    const s = { userId: "u1", ...signIn("2026-12-01T19:00:00Z", 720) };
    zone.value = "America/New_York";
    const east = await realSessionEndFor(s);
    zone.value = "America/Los_Angeles";
    const west = await realSessionEndFor(s);
    expect(west - east).toBe(3 * H);
  });

  it("not knowing the zone means the normal end", async () => {
    const s = { userId: "u1", ...signIn("2026-12-01T19:00:00Z", 720) };
    expect(await realSessionEndFor(s)).toBe(new Date(s.expiresAt).getTime());
  });
});

describe("room given to a fresh sign-in's cookie", () => {
  it("long sign-ins get room to reach their 3 AM; short ones don't", () => {
    expect(signInLifetimeMs(720)).toBe(720 * H + OVERNIGHT_MAX_EXTENSION_MS);
    expect(signInLifetimeMs(24)).toBe(24 * H + OVERNIGHT_MAX_EXTENSION_MS);
    expect(signInLifetimeMs(8)).toBe(8 * H);
  });

  it("the room always covers the furthest a real end can be", () => {
    expect(OVERNIGHT_MAX_EXTENSION_MS).toBeGreaterThanOrEqual(25 * H);
  });
});

describe("nextLocalHourAtOrAfter", () => {
  it("later the same night when before 3 AM", () => {
    expect(nextLocalHourAtOrAfter(new Date("2026-12-17T06:30:00Z").getTime(), "America/New_York")).toBe(
      new Date("2026-12-17T08:00:00Z").getTime(),
    );
  });
});
