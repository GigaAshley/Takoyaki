/** Reading who has an agent pinned (`.pinned` for everyone, `.pinned-by` per person). */
import { describe, it, expect } from "vitest";
import { parsePinStateOutput } from "./identity-artifact-reader.js";

describe("parsePinStateOutput", () => {
  it("reads the everyone marker and each person once, any one-line username", () => {
    expect(parsePinStateOutput("\u0001everyone\nzoe b\n[everyone]\n\n ashley \nzoe b\n")).toEqual({
      everyone: true,
      people: ["zoe b", "[everyone]", "ashley"],
    });
  });

  it("nothing there → not pinned", () => {
    expect(parsePinStateOutput("")).toEqual({ everyone: false, people: [] });
  });

  it("skips lines holding control characters", () => {
    expect(parsePinStateOutput("a\u0002b\nzoe\n")).toEqual({ everyone: false, people: ["zoe"] });
  });
});
