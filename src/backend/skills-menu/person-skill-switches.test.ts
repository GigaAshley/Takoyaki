import { describe, it, expect, vi } from "vitest";

vi.mock("../database/db/index.js", () => ({ db: {}, DatabaseSaveTrigger: { forceSave: vi.fn() } }));

import {
  applySwitch,
  parseSwitchedOff,
  SKILLS_SWITCHED_OFF_MAX,
  TooManySwitchedOffError,
} from "./person-skill-switches.js";

describe("person skill switches", () => {
  it("no record or a bad record means everything is on", () => {
    expect(parseSwitchedOff(null)).toEqual([]);
    expect(parseSwitchedOff("not json")).toEqual([]);
    expect(parseSwitchedOff('{"a":1}')).toEqual([]);
    expect(parseSwitchedOff('["cleanup", 3]')).toEqual(["cleanup"]);
  });

  it("switching off adds the skill; switching on removes it", () => {
    const off = applySwitch(null, "cleanup", false);
    expect(off).toBe('["cleanup"]');
    expect(applySwitch(off, "notify-me", false)).toBe('["cleanup","notify-me"]');
    expect(applySwitch('["cleanup","notify-me"]', "cleanup", true)).toBe('["notify-me"]');
  });

  it("returns null when nothing changes", () => {
    expect(applySwitch(null, "cleanup", true)).toBeNull();
    expect(applySwitch('["cleanup"]', "cleanup", false)).toBeNull();
  });

  it("refuses past the cap instead of switching an older one back on", () => {
    const many = JSON.stringify(Array.from({ length: SKILLS_SWITCHED_OFF_MAX }, (_, i) => `s${i}`));
    expect(() => applySwitch(many, "new", false)).toThrow(TooManySwitchedOffError);
    expect(JSON.parse(applySwitch(many, "s0", true)!)).toHaveLength(SKILLS_SWITCHED_OFF_MAX - 1);
  });
});
