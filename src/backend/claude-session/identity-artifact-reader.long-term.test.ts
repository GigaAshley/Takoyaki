/**
 * identity-artifact-reader.long-term.test.ts — the long-term setting as the
 * app reads it. It must agree line for line with the agent's own machine (the
 * load hook, the watcher, fleet-change and the sweep): the first line is
 * `---`, the block ends at the next `---` line, which must be there, and the
 * line is `longTerm:` with a YAML boolean true and an optional comment.
 */
import { describe, it, expect } from "vitest";
import { extractCosmeticsFromFrontmatter, isLongTermFrontmatter } from "./identity-artifact-reader.js";

describe("isLongTermFrontmatter", () => {
  it.each([
    ["plain", "---\nroles: []\nlongTerm: true\n---\nbody\n"],
    ["capitalised, with a comment", "---\nlongTerm: True  # on\n---\n"],
    ["upper case", "---\nlongTerm: TRUE\n---\n"],
    ["Windows line ends and a byte-order mark", "﻿---\r\nlongTerm: true\r\n---\r\n"],
  ])("long-term: %s", (_what, text) => {
    expect(isLongTermFrontmatter(text)).toBe(true);
  });

  it.each([
    ["false", "---\nlongTerm: false\n---\n"],
    ["a string", "---\nlongTerm: 'true'\n---\n"],
    ["commented out", "---\n# longTerm: true\n---\n"],
    ["in the body", "---\nroles: []\n---\nlongTerm: true\n"],
    ["no closing line", "---\nlongTerm: true\n"],
    ["not at the top", "\n---\nlongTerm: true\n---\n"],
    ["indented", "---\n  longTerm: true\n---\n"],
    ["an unusual space (the sleep sweep reads only spaces and tabs)", "---\nlongTerm:\u00a0true\n---\n"],
    ["empty", ""],
  ])("not long-term: %s", (_what, text) => {
    expect(isLongTermFrontmatter(text)).toBe(false);
  });
});

describe("extractCosmeticsFromFrontmatter — longTerm", () => {
  it("present only when on", () => {
    expect(extractCosmeticsFromFrontmatter("---\nroles: []\nlongTerm: true\n---\n").longTerm).toBe(true);
    expect("longTerm" in extractCosmeticsFromFrontmatter("---\nroles: []\nlongTerm: false\n---\n")).toBe(false);
    expect("longTerm" in extractCosmeticsFromFrontmatter("---\nroles: []\n---\n")).toBe(false);
  });
});
