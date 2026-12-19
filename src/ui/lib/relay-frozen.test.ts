import { describe, expect, it } from "vitest";
import { clashSentence, frozenMarkLabel, frozenNotice, type Clash } from "./relay-frozen";

const end = (name: string, you = false) => ({ mxid: `@${name}:s`, name, you });
const pair = (a: string, b: string, you?: "a" | "b"): Clash => ({ a: end(a, you === "a"), b: end(b, you === "b") });

describe("frozen room wording", () => {
  it("names one pair", () => {
    expect(clashSentence([pair("ripley", "Bob")])).toBe("ripley and Bob can't reach each other.");
  });

  it("puts the viewer first as You", () => {
    expect(clashSentence([pair("ripley", "Ana", "b")])).toBe("You and ripley can't reach each other.");
  });

  it("lists a few pairs, then counts the rest", () => {
    const four = [pair("a", "b"), pair("c", "d", "a"), pair("e", "f"), pair("g", "h")];
    expect(clashSentence(four)).toBe("These members can't reach each other: a and b; you and d; e and f; and 1 more.");
  });

  it("falls back when only the relay has said the room is frozen", () => {
    expect(clashSentence([])).toBe("Some of its members can't reach each other under the current relay rules.");
  });

  it("the notice says history stays, and how it comes back", () => {
    const text = frozenNotice([pair("ripley", "Bob")]);
    expect(text).toMatch(/^This room is frozen\. ripley and Bob can't reach each other\./);
    expect(text).toContain("Its history is still here.");
    expect(text).toContain("an admin opens a connection or restores access");
    expect(text).toContain("someone leaves and that removes the clash");
  });

  it("the list mark's label", () => {
    expect(frozenMarkLabel([pair("ripley", "Bob")])).toBe("Frozen: ripley and Bob can't reach each other.");
  });
});
