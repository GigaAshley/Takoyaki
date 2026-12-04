import { describe, expect, it } from "vitest";
import {
  cleanText,
  hasReviewMarks,
  itemsOf,
  lineShape,
  parseReview,
  reviewCounts,
  serializeReview,
  updateItem,
} from "./review-model";

const DOC = [
  "---",
  "title: Plan",
  "---",
  "",
  "# Launch plan",
  "",
  "We ship on **Friday**.",
  "- first point",
  "  - nested point",
  "1. step one",
  "> a quote",
  "",
  "```js",
  "const a = 1;",
  "",
  "const b = 2;",
  "```",
  "",
  "| a | b |",
  "|---|---|",
  "| 1 | 2 |",
  "",
  "Last line.",
  "",
].join("\n");

describe("parseReview", () => {
  it("reads lines and whole blocks as items", () => {
    const items = itemsOf(parseReview(DOC));
    expect(items.map((i) => i.kind)).toEqual([
      "frontmatter", "line", "line", "line", "line", "line", "line", "code", "table", "line",
    ]);
    expect(items[7].original).toBe("```js\nconst a = 1;\n\nconst b = 2;\n```");
  });

  it("writes an untouched file back byte for byte", () => {
    for (const text of [DOC, DOC.replace(/\n/g, "\r\n"), "no trailing newline", "", "\n\n  \n", "- \n#"]) {
      expect(serializeReview(parseReview(text))).toBe(text);
    }
  });

  it("leaves other CriticMarkup as ordinary text", () => {
    const text = "Keep {--this--} and {++that++} mid-line.\n{>>standalone comment<<}\n";
    const doc = parseReview(text);
    expect(reviewCounts(doc)).toEqual({ cut: 0, reworded: 0, notes: 0 });
    expect(hasReviewMarks(text)).toBe(false);
    expect(cleanText(doc)).toBe(text);
  });
});

describe("marks", () => {
  function reviewed() {
    let doc = parseReview(DOC);
    doc = updateItem(doc, 2, { removed: true, note: "  repeats   the intro " });
    doc = updateItem(doc, 3, { text: "- the first point, reworded" });
    doc = updateItem(doc, 4, { note: "say why" });
    doc = updateItem(doc, 5, { text: "### Step one" });
    doc = updateItem(doc, 7, { removed: true });
    doc = updateItem(doc, 8, { text: "| a | b |\n|---|---|\n| 3 | 4 |", note: "check these" });
    return doc;
  }

  it("keeps markdown marks outside and blocks on lines of their own", () => {
    const out = serializeReview(reviewed());
    expect(out).toContain("{--We ship on **Friday**.--} {>>repeats the intro<<}");
    expect(out).toContain("- {~~first point~>the first point, reworded~~}");
    expect(out).toContain("  - nested point {>>say why<<}");
    expect(out).toContain("{~~1. step one~>### Step one~~}");
    expect(out).toContain("{--\n```js\nconst a = 1;\n\nconst b = 2;\n```\n--}");
    expect(out).toContain("{~~\n| a | b |\n|---|---|\n| 1 | 2 |\n~>\n| a | b |\n|---|---|\n| 3 | 4 |\n~~}\n{>>check these<<}");
    // Untouched parts are as they were.
    expect(out.startsWith("---\ntitle: Plan\n---\n\n# Launch plan\n")).toBe(true);
    expect(out.endsWith("\nLast line.\n")).toBe(true);
  });

  it("reads its own marks back to the same items", () => {
    const doc = reviewed();
    const out = serializeReview(doc);
    const again = parseReview(out);
    const strip = (d: typeof doc) => itemsOf(d).map(({ raw: _raw, ...rest }) => rest);
    expect(strip(again)).toEqual(strip(doc));
    expect(serializeReview(again)).toBe(out);
    expect(hasReviewMarks(out)).toBe(true);
    expect(reviewCounts(again)).toEqual({ cut: 2, reworded: 3, notes: 3 });
  });

  it("gives clean text with every change applied", () => {
    expect(cleanText(reviewed())).toBe(
      [
        "---", "title: Plan", "---", "", "# Launch plan", "",
        "- the first point, reworded", "  - nested point", "### Step one", "> a quote", "",
        "| a | b |", "|---|---|", "| 3 | 4 |", "", "Last line.", "",
      ].join("\n"),
    );
  });

  it("sends a reworded-then-struck line back as a cut of the original", () => {
    let doc = parseReview("- one\n");
    doc = updateItem(doc, 0, { text: "- uno" });
    doc = updateItem(doc, 0, { removed: true });
    expect(serializeReview(doc)).toBe("- {--one--}\n");
    // Putting it back brings the rewording back.
    doc = updateItem(doc, 0, { removed: false });
    expect(serializeReview(doc)).toBe("- {~~one~>uno~~}\n");
  });

  it("refuses to empty an item and clears empty notes", () => {
    let doc = parseReview("hello {>>old<<}\n");
    doc = updateItem(doc, 0, { text: "   ", note: "  " });
    expect(serializeReview(doc)).toBe("hello\n");
  });

  it("keeps a line one line and notes safe inside their marks", () => {
    let doc = parseReview("a\n");
    doc = updateItem(doc, 0, { text: "b\nc", note: "x <<} y" });
    const out = serializeReview(doc);
    expect(out).toBe("{~~a~>b c~~} {>>x << } y<<}\n");
    expect(itemsOf(parseReview(out))[0]).toMatchObject({ original: "a", text: "b c", note: "x << } y" });
  });

  it("restoring the original wording drops the mark", () => {
    let doc = parseReview("- one\n");
    doc = updateItem(doc, 0, { text: "- two" });
    doc = updateItem(doc, 0, { text: "- one" });
    expect(serializeReview(doc)).toBe("- one\n");
  });
});

describe("lineShape", () => {
  it("names the line's kind", () => {
    expect(lineShape("## Title")).toMatchObject({ kind: "heading", level: 2, body: "Title" });
    expect(lineShape("  - [x] done")).toMatchObject({ kind: "bullet", marker: "☑", indent: 2, body: "done" });
    expect(lineShape("12) twelve")).toMatchObject({ kind: "number", marker: "12)", body: "twelve" });
    expect(lineShape("> quoted")).toMatchObject({ kind: "text", quote: true, body: "quoted" });
    expect(lineShape("plain")).toMatchObject({ kind: "text", quote: false, body: "plain" });
  });
});
