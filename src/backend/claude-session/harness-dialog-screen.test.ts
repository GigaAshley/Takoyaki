import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isIdleInputScreen, parseHarnessDialogScreen } from "./harness-dialog-screen";

const fixture = (name: string) =>
  readFileSync(join(__dirname, "__fixtures__", name), "utf8");

describe("parseHarnessDialogScreen", () => {
  it("reads the usage-limit menu captured live (v2.1.310) — no notice on screen", () => {
    const d = parseHarnessDialogScreen(fixture("harness-dialog-rate-limit-menu.txt"));
    expect(d).toMatchObject({ kind: "usage_limit", stopKey: "1", limit: null, resets: null });
  });

  it("reads which limit and when it resets from the notice above the menu", () => {
    const d = parseHarnessDialogScreen(fixture("harness-dialog-usage-limit-synthetic.txt"));
    expect(d).toMatchObject({
      kind: "usage_limit",
      stopKey: "1",
      limit: "weekly limit",
      resets: "3pm (America/New_York)",
    });
  });

  it("finds the stop option by its words, not its position", () => {
    const screen = [
      "▔".repeat(40),
      "   What do you want to do?",
      "   ❯ 1. Wait here, then continue automatically at 3pm",
      "     2. Stop and wait for limit to reset",
      "   Enter to confirm · Esc to cancel",
    ].join("\n");
    expect(parseHarnessDialogScreen(screen)).toMatchObject({ kind: "usage_limit", stopKey: "2" });
  });

  it("returns any other dialog's text, dedented, as unknown", () => {
    const d = parseHarnessDialogScreen(fixture("harness-dialog-model.txt"));
    expect(d?.kind).toBe("unknown");
    if (d?.kind !== "unknown") return;
    expect(d.text.startsWith("Select model")).toBe(true);
    expect(d.text).toContain("Esc to cancel");
  });

  it("is null on the idle input screen", () => {
    expect(parseHarnessDialogScreen(fixture("harness-dialog-idle.txt"))).toBeNull();
  });

  it("is null on an empty screen", () => {
    expect(parseHarnessDialogScreen("\n\n\n")).toBeNull();
  });

  it("keeps the same fingerprint while only a countdown ticks", () => {
    const at = (t: string) =>
      ["▔".repeat(40), "   Something needs you", `   closes in ${t}`, "   Esc to cancel"].join("\n");
    const a = parseHarnessDialogScreen(at("0:20"));
    const b = parseHarnessDialogScreen(at("0:19"));
    expect(a?.fingerprint).toBe(b?.fingerprint);
  });

  it("caps very long dialog text", () => {
    const screen = ["▔".repeat(40), ...Array.from({ length: 80 }, (_, i) => `   line ${i}`)].join("\n");
    const d = parseHarnessDialogScreen(screen);
    expect(d?.kind === "unknown" && d.text.split("\n").length).toBe(30);
  });

  const rule = "─".repeat(60);
  const longDraft = [rule, "❯ first line of a long draft", ...Array.from({ length: 15 }, (_, i) => `  draft line ${i}`), rule];

  it("a long draft in the input box is idle, not a dialog — even with ▔ in the transcript above", () => {
    const screen = [
      "some agent output ending in a block ▔",
      ...longDraft,
      "  ⏵⏵ auto mode on (shift+tab to cycle)",
      "  1 background task",
    ].join("\n");
    expect(isIdleInputScreen(screen)).toBe(true);
    expect(parseHarnessDialogScreen(screen)).toBeNull();
  });

  it("a ─ rule with lines under it but no dialog footer is not a dialog", () => {
    const screen = ["agent output", rule, "   some text", "   more text", "   and more"].join("\n");
    expect(parseHarnessDialogScreen(screen)).toBeNull();
  });

  it("a ─ rule with a dialog footer under it is a dialog", () => {
    const screen = ["agent output", rule, "   Pick a thing", "   ❯ 1. This", "     2. That", "   Esc to cancel"].join("\n");
    expect(parseHarnessDialogScreen(screen)?.kind).toBe("unknown");
  });

  it("a stop line without the menu's question is not the usage-limit menu", () => {
    const screen = ["▔".repeat(40), "   2. Stop and wait for limit to reset", "   Esc to cancel"].join("\n");
    expect(parseHarnessDialogScreen(screen)?.kind).toBe("unknown");
  });

  it("reads the limit notice only from just above the menu", () => {
    const menu = ["▔".repeat(40), "   What do you want to do?", "   ❯ 1. Stop and wait for limit to reset", "   Esc to cancel"];
    const far = ["You've hit your weekly limit · resets 3pm", ...Array.from({ length: 20 }, () => ""), ...menu].join("\n");
    expect(parseHarnessDialogScreen(far)).toMatchObject({ kind: "usage_limit", limit: null, resets: null });
  });

  it("the idle fixture is idle; dialog fixtures aren't", () => {
    expect(isIdleInputScreen(fixture("harness-dialog-idle.txt"))).toBe(true);
    expect(isIdleInputScreen(fixture("harness-dialog-model.txt"))).toBe(false);
    expect(isIdleInputScreen(fixture("harness-dialog-rate-limit-menu.txt"))).toBe(false);
  });

  it("fallback: an unrecognised screen still reads as a dialog, showing its bottom", () => {
    const screen = ["agent output", ...Array.from({ length: 30 }, (_, i) => `   odd line ${i}`)].join("\n");
    expect(parseHarnessDialogScreen(screen)).toBeNull();
    const d = parseHarnessDialogScreen(screen, { fallback: true });
    expect(d?.kind).toBe("unknown");
    expect(d?.kind === "unknown" && d.text.split("\n")).toHaveLength(15);
    expect(d?.kind === "unknown" && d.text.endsWith("odd line 29")).toBe(true);
  });

  it("fallback never turns the idle input box into a dialog", () => {
    expect(parseHarnessDialogScreen(fixture("harness-dialog-idle.txt"), { fallback: true })).toBeNull();
  });
});
