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
    expect(out).toContain("{~~\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n~>\n\n| a | b |\n|---|---|\n| 3 | 4 |\n\n~~}\n{>>check these<<}");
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

describe("review findings", () => {
  it("a code block indented under a list item is one item, cut whole", () => {
    const text = "1. Step one\n\n    ```bash\n    rm -rf x\n    ```\n2. Step two\n";
    let doc = parseReview(text);
    expect(itemsOf(doc).map((i) => i.kind)).toEqual(["line", "code", "line"]);
    doc = updateItem(doc, 1, { removed: true });
    const out = serializeReview(doc);
    expect(out).toBe("1. Step one\n\n{--\n    ```bash\n    rm -rf x\n    ```\n--}\n2. Step two\n");
    expect(itemsOf(parseReview(out))[1]).toMatchObject({ kind: "code", removed: true });
  });

  it("a table without outer pipes is a table, and marks around one sit past blank lines", () => {
    const table = "a | b\n--|--\n1 | 2";
    let doc = parseReview(`${table}\nafter\n`);
    expect(itemsOf(doc).map((i) => i.kind)).toEqual(["table", "line"]);
    doc = updateItem(doc, 0, { removed: true, note: "why" });
    const out = serializeReview(doc);
    expect(out).toBe(`{--\n\n${table}\n\n--}\n{>>why<<}\nafter\n`);
    expect(itemsOf(parseReview(out))[0]).toMatchObject({ kind: "table", removed: true, note: "why", original: table });

    let kept = parseReview(`${table}\n`);
    kept = updateItem(kept, 0, { note: "check" });
    const noted = serializeReview(kept);
    expect(noted).toBe(`${table}\n\n{>>check<<}\n`);
    expect(itemsOf(parseReview(noted))[0]).toMatchObject({ kind: "table", note: "check" });

    let sub = parseReview(`${table}\n`);
    sub = updateItem(sub, 0, { text: "a | b\n--|--\n3 | 4" });
    const subbed = serializeReview(sub);
    expect(itemsOf(parseReview(subbed))[0]).toMatchObject({ kind: "table", original: table, text: "a | b\n--|--\n3 | 4" });
  });

  it("old wording holding ~> reads back intact", () => {
    let doc = parseReview("- x ~> y\n");
    doc = updateItem(doc, 0, { text: "- z" });
    const out = serializeReview(doc);
    expect(out).toBe("- {--x ~> y--} {++z++}\n");
    expect(itemsOf(parseReview(out))[0]).toMatchObject({ original: "- x ~> y", text: "- z", removed: false });
  });

  it("a block holding a line that looks like a closing mark reads back intact", () => {
    for (const inner of ["--}", "~>", "~~}"]) {
      const block = "```\n" + inner + "\n```";
      let doc = parseReview(block + "\n");
      doc = updateItem(doc, 0, { removed: true });
      expect(itemsOf(parseReview(serializeReview(doc)))[0]).toMatchObject({ original: block, removed: true });
      let sub = parseReview(block + "\n");
      sub = updateItem(sub, 0, { text: "```\nnew\n```" });
      expect(itemsOf(parseReview(serializeReview(sub)))[0]).toMatchObject({ original: block, text: "```\nnew\n```" });
    }
  });

  it("mixed line endings: only the changed line is rewritten", () => {
    let doc = parseReview("a\r\nb\nc\n");
    doc = updateItem(doc, 0, { note: "x" });
    expect(serializeReview(doc)).toBe("a {>>x<<}\r\nb\nc\n");
    expect(cleanText(doc)).toBe("a\r\nb\nc\n");
  });

  it("a rule at the top with another further down is not front matter", () => {
    const items = itemsOf(parseReview("---\n\n# Title\n\n---\n"));
    expect(items.map((i) => i.kind)).toEqual(["line", "line", "line"]);
  });

  it("clean text of an unchanged file is the file, blank lines and all", () => {
    const text = "\n# A\n\n\n- b\n";
    expect(cleanText(parseReview(text))).toBe(text);
  });

  it("rewording keeps a trailing hard break", () => {
    let doc = parseReview("one\n");
    doc = updateItem(doc, 0, { text: "two  " });
    expect(itemsOf(doc)[0].text).toBe("two  ");
  });
});

describe("review read literally (changes apply straight to the text)", () => {
  it("reads every mark as ordinary text", () => {
    const text = "{--\n```\nx\n```\n--}\n{--gone--}\nkeep {>>note<<}\n{~~a~>b~~}\n";
    const doc = parseReview(text, { literal: true });
    const items = itemsOf(doc);
    expect(items.every((i) => !i.removed && i.note === null && i.text === i.original)).toBe(true);
    expect(items.map((i) => i.text)).toContain("{--gone--}");
    expect(items.map((i) => i.text)).toContain("keep {>>note<<}");
    expect(cleanText(doc)).toBe(text);
  });

  it("a note line after a block stays its own line", () => {
    const items = itemsOf(parseReview("```\nx\n```\n{>>n<<}\n", { literal: true }));
    expect(items.map((i) => i.kind)).toEqual(["code", "line"]);
  });

  it("clean text keeps untouched lines byte for byte, mixed line endings too", () => {
    const text = "---\r\nname: a\n---\n\n# T\r\n\nb\nc\r\n";
    let doc = parseReview(text, { literal: true });
    expect(cleanText(doc)).toBe(text);
    doc = updateItem(doc, 3, { removed: true });
    expect(cleanText(doc)).toBe("---\r\nname: a\n---\n\n# T\r\n\nb\n");
  });
});
