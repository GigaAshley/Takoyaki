// Every download in the UI must go through the shared save step, or it can
// strand a home-screen iPhone user on iOS's file preview again. Fails on a
// hand-rolled <a download> click, or a download link without the iOS
// intercept.

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const UI_ROOT = join(__dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourceFiles(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** Source with comments blanked out, so prose about `<a download>` doesn't count. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("downloads go through the shared save step", () => {
  const files = sourceFiles(UI_ROOT).filter((f) => !f.endsWith(join("lib", "save-file.ts")));

  it("no hand-rolled <a download> clicks", () => {
    // Any `<something>.download = <value>` assignment; the PDF viewer swaps
    // its own internal save function (`… .download = (data) => …` and back),
    // which isn't a download button.
    const offenders = files.filter((f) => {
      if (f.endsWith(join("pdf", "PdfView.tsx"))) return false;
      return /\.download\s*=\s*[^=(]/.test(code(f));
    });
    expect(offenders.map((f) => relative(UI_ROOT, f))).toEqual([]);
  });

  it("every download link carries the iOS intercept", () => {
    const offenders: string[] = [];
    for (const f of files) {
      const src = code(f);
      // Each JSX <a …> opening tag that has a download attribute (an arrow
      // function's "=>" inside the tag isn't its end).
      // `download={…}`, `download="…"` and a bare `download` all count.
      for (const m of src.matchAll(/<a\b(?:=>|[^>])*?\sdownload(?=[\s=>\/])(?:=>|[^>])*>/gs)) {
        if (!m[0].includes("interceptDownloadLink")) offenders.push(relative(UI_ROOT, f));
      }
    }
    expect(offenders).toEqual([]);
  });
});
