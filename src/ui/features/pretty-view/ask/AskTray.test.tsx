import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, within } from "@testing-library/react";
import { mountTray as mount } from "./tray-test-harness";

describe("AskTray — each kind of question", () => {
  it("pick several: ticks in the agent's order; one tick is enough to send", () => {
    const { tray, sendable, answers } = mount("question: Which?\nkind: pick-several\noptions: [a, b, c]");
    expect(sendable()).toBe(false);
    act(() => { fireEvent.click(tray.getByRole("checkbox", { name: /c/ })); });
    act(() => { fireEvent.click(tray.getByRole("checkbox", { name: /a/ })); });
    expect(answers()[0]).toMatchObject({ kind: "options", picked: [{ label: "a" }, { label: "c" }] });
  });

  it("put in order: not an answer until something moves, then arrows reorder", () => {
    const { tray, sendable, answers } = mount("question: Order?\nkind: order\nitems: [a, b, c]");
    expect(sendable()).toBe(false);
    expect(tray.getByTestId("ask-unset").textContent).toBe("Not set — move one to answer");
    act(() => { fireEvent.click(tray.getByRole("button", { name: "Move c up" })); });
    expect(tray.queryByTestId("ask-unset")).toBeNull();
    const a = answers()[0];
    expect(a?.kind === "order" && a.ordered.map((o) => o.label)).toEqual(["a", "c", "b"]);
  });

  it("decide each: one label is enough to send, the hint counts what's decided; tapping a label again takes it back", () => {
    const { tray, answers, sendable } = mount("question: Triage?\nkind: decide\nitems: [x, y]\nchoices: [Keep, Drop]");
    const radio = (item: string, c: string) => within(tray.getByRole("radiogroup", { name: item })).getByRole("radio", { name: c });
    const hint = () => tray.getByTestId("ask-hint").textContent;
    expect(sendable()).toBe(false);
    act(() => { fireEvent.click(radio("x", "Keep")); });
    expect(sendable()).toBe(true);
    expect(hint()).toBe("1 of 2 decided · Send now and the rest go as not decided");
    const part = answers()[0];
    expect(part?.kind === "decide" && part.decided.map((d) => `${d.item.label}:${d.choice}`)).toEqual(["x:Keep"]);
    act(() => { fireEvent.click(radio("y", "Drop")); });
    expect(hint()).toBe("Answered · Send below — anything you type goes along");
    const a = answers()[0];
    expect(a?.kind === "decide" && a.decided.map((d) => `${d.item.label}:${d.choice}`)).toEqual(["x:Keep", "y:Drop"]);
    act(() => { fireEvent.click(radio("y", "Drop")); });
    act(() => { fireEvent.click(radio("x", "Keep")); });
    expect(radio("y", "Drop").getAttribute("aria-checked")).toBe("false");
    expect(answers()[0]).toBeNull();
    expect(sendable()).toBe(false);
  });

  it("short text: Enter sends, as the compose box's Send would", () => {
    const t = mount("question: Name?\nkind: text");
    act(() => { fireEvent.change(t.tray.getByLabelText("Name?"), { target: { value: "thor" } }); });
    act(() => { fireEvent.keyDown(t.tray.getByLabelText("Name?"), { key: "Enter" }); });
    expect(t.onSubmit).toHaveBeenCalledTimes(1);
    expect(t.answers()[0]).toEqual({ kind: "text", text: "thor" });
  });

  it("number respects min and max, and says why one won't count", () => {
    const n = mount("question: How many?\nkind: number\nmin: 1\nmax: 5");
    act(() => { fireEvent.change(n.tray.getByLabelText("How many?"), { target: { value: "9" } }); });
    expect(n.sendable()).toBe(false);
    expect(n.tray.getByRole("alert").textContent).toBe("Must be between 1 and 5 — this one won't count until it is");
    act(() => { fireEvent.change(n.tray.getByLabelText("How many?"), { target: { value: "x" } }); });
    expect(n.tray.getByRole("alert").textContent).toBe("That isn't a number — this one won't count until it is");
    act(() => { fireEvent.change(n.tray.getByLabelText("How many?"), { target: { value: "3" } }); });
    expect(n.tray.queryByRole("alert")).toBeNull();
    expect(n.answers()[0]).toEqual({ kind: "number", value: 3 });
  });

  it("money rounds to cents", () => {
    const m = mount("question: Budget?\nkind: money");
    act(() => { fireEvent.change(m.tray.getByLabelText("Budget?"), { target: { value: "1,200.456" } }); });
    expect(m.answers()[0]).toEqual({ kind: "number", value: 1200.46 });
  });

  it("a default counts as the answer", () => {
    const m = mount("question: Count?\nkind: number\ndefault: 4");
    expect(m.answers()[0]).toEqual({ kind: "number", value: 4 });
  });

  it("a slider's default places the handle but isn't an answer until touched", () => {
    const s = mount("question: Volume?\nkind: slider\nmin: 0\nmax: 10\ndefault: 7\nunit: dB");
    expect((s.tray.getByLabelText("Volume?") as HTMLInputElement).value).toBe("7");
    expect(s.tray.getByText("Not set — drag to answer")).toBeTruthy();
    expect(s.sendable()).toBe(false);
    // Clicking where the handle already sits answers with that value.
    act(() => { fireEvent.pointerUp(s.tray.getByLabelText("Volume?")); });
    expect(s.tray.getByText("7 dB")).toBeTruthy();
    expect(s.answers()[0]).toEqual({ kind: "number", value: 7 });
  });

  it("slider with no default isn't an answer until dragged", () => {
    const s = mount("questions:\n  - question: Volume?\n    header: Vol\n    kind: slider\n    min: 0\n    max: 10\n  - question: Name?\n    header: Name\n    kind: text");
    expect(s.tray.getByText("Not set — drag to answer")).toBeTruthy();
    expect(s.tray.getByRole("tab", { name: /Vol/ }).getAttribute("data-done")).toBeNull();
    expect(s.sendable()).toBe(false);
    act(() => { fireEvent.change(s.tray.getByLabelText("Volume?"), { target: { value: "4" } }); });
    expect(s.tray.getByText("4")).toBeTruthy();
    expect(s.tray.getByRole("tab", { name: /Vol/ }).getAttribute("data-done")).toBe("true");
    expect(s.answers()[0]).toEqual({ kind: "number", value: 4 });
  });

  it("date", () => {
    const d = mount("question: When?\nkind: date");
    act(() => { fireEvent.change(d.tray.getByLabelText("When?"), { target: { value: "2026-10-27" } }); });
    expect(d.answers()[0]).toEqual({ kind: "date", value: "2026-10-27" });
  });

  it("dropdown", () => {
    const d = mount("question: Region?\nkind: dropdown\noptions: [us-east, eu-west]");
    act(() => { fireEvent.change(d.tray.getByLabelText("Region?"), { target: { value: "eu-west" } }); });
    expect(d.answers()[0]).toMatchObject({ kind: "options", picked: [{ value: "eu-west" }] });
  });

  it("split must add up to the total", () => {
    const s = mount("question: Split?\nkind: split\ntotal: 10\nitems: [x, y]");
    act(() => { fireEvent.change(s.tray.getByLabelText("x"), { target: { value: "6" } }); });
    expect(s.tray.getByText("4 left to place of 10")).toBeTruthy();
    expect(s.sendable()).toBe(false);
    act(() => { fireEvent.change(s.tray.getByLabelText("y"), { target: { value: "4" } }); });
    expect(s.tray.getByText("Adds up to 10")).toBeTruthy();
    const a = s.answers()[0];
    expect(a?.kind === "split" && a.parts.map((p) => p.amount)).toEqual([6, 4]);
  });

  it("week of time slots: days across, times down", () => {
    const w = mount(`question: When can you talk?
kind: pick-several
options:
  - time: 2026-10-27T09:00
  - time: 2026-10-27T14:00
  - time: 2026-10-28T14:00
`);
    expect(w.tray.getByText("Tue")).toBeTruthy();
    expect(w.tray.getByText("Wed")).toBeTruthy();
    const slots = w.tray.getAllByRole("button", { pressed: false }).filter((b) => b.className.includes("week-slot"));
    expect(slots).toHaveLength(3);
    act(() => { fireEvent.click(slots[2]); });
    expect(w.answers()[0]).toMatchObject({ kind: "options", picked: [{ value: "2026-10-28T14:00" }] });
  });

  it("colour, picture and file faces", () => {
    const onOpenFile = vi.fn();
    const f = mount(
      `question: Pick a look
layout: grid
options:
  - { label: Teal, color: "#11aaaa" }
  - { label: Shot, image: /home/u/shot.png }
  - { label: Spec, file: /home/u/spec.pdf }
  - { label: Elsewhere, image: "https://evil.example/x.png" }
`,
      { onOpenFile },
    );
    expect(f.tray.getByRole("radio", { name: /Teal/ }).querySelector(".pv-ask-swatch")).not.toBeNull();
    const img = f.tray.getByRole("radio", { name: /Shot/ }).querySelector("img")!;
    expect(img.getAttribute("src")).toBe(`${window.location.origin}/file/box/home/u/shot.png`);
    // Pictures from other sites never load.
    expect(f.tray.getByRole("radio", { name: /Elsewhere/ }).querySelector("img")).toBeNull();
    act(() => { fireEvent.click(f.tray.getByRole("button", { name: "Open" })); });
    expect(onOpenFile).toHaveBeenCalledWith(`${window.location.origin}/file/box/home/u/spec.pdf`, "spec.pdf");
  });

  it("disabled while the agent restarts", () => {
    const d = mount("question: Ship?\noptions: [a, b]", { disabled: true });
    act(() => { fireEvent.click(d.tray.getByRole("radio", { name: /a/ })); });
    expect(d.sendable()).toBe(false);
  });
});

describe("AskTray — one Send, tap selects", () => {
  it("a single pick-one question: a tap selects and sends nothing; tapping another changes it", () => {
    const t = mount("question: Ship?\noptions: [Now, Tonight]");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Now/ })); });
    expect(t.onSubmit).not.toHaveBeenCalled();
    expect(t.tray.getByRole("radio", { name: /Now/ }).getAttribute("aria-checked")).toBe("true");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Tonight/ })); });
    expect(t.answers()[0]).toMatchObject({ kind: "options", picked: [{ label: "Tonight" }] });
  });

  it("tapping the chosen option again takes it back", () => {
    const t = mount("question: Ship?\noptions: [Now, Tonight]");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Now/ })); });
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Now/ })); });
    expect(t.tray.getByRole("radio", { name: /Now/ }).getAttribute("aria-checked")).toBe("false");
    expect(t.sendable()).toBe(false);
  });

  it("tap-again works on a tabbed question too, and the tab loses its tick", () => {
    const t = mount("questions:\n  - question: Plan?\n    header: Plan\n    options: [Keep, Change]\n  - question: Scale?\n    header: Scale\n    options: [Yes, No]");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Keep/ })); });
    // Picking moves on to the next unanswered question.
    expect(t.tray.getByRole("tab", { name: /Scale/ }).getAttribute("aria-selected")).toBe("true");
    act(() => { fireEvent.click(t.tray.getByRole("tab", { name: /Plan/ })); });
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Keep/ })); });
    expect(t.tray.getByRole("tab", { name: /Plan/ }).getAttribute("data-done")).toBeNull();
    expect(t.answers()).toEqual([null, null]);
  });

  it("picking moves on to a pre-filled question rather than skipping past it", () => {
    const t = mount([
      "questions:",
      "  - question: Right login?\n    header: Login\n    yes: Yes\n    no: No",
      "  - question: Name?\n    header: Name\n    kind: text\n    default: Zack Smith",
      "  - question: Size?\n    header: Size\n    options: [Small, Medium]",
    ].join("\n"));
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Yes/ })); });
    expect(t.tray.getByRole("tab", { name: /Name/ }).getAttribute("aria-selected")).toBe("true");
    // The default still goes with the Send.
    expect(t.answers()[1]).toEqual({ kind: "text", text: "Zack Smith" });
  });

  it("there is no Send in the tray; its bottom line says what Send will do", () => {
    const t = mount("questions:\n  - question: Plan?\n    header: Plan\n    options: [Keep, Change]\n  - question: Scale?\n    header: Scale\n    options: [Yes, No]");
    expect(t.tray.queryByRole("button", { name: "Send" })).toBeNull();
    const hint = () => t.tray.getByTestId("ask-hint").textContent;
    expect(hint()).toBe("Pick here, then Send below — anything you type goes along");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Keep/ })); });
    expect(hint()).toBe("1 of 2 answered · Send now and the rest go as unanswered");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Yes/ })); });
    expect(hint()).toBe("All answered · they go with your next Send, plus anything you type");
  });

  it("a single question's bottom line once picked", () => {
    const t = mount("question: Ship?\noptions: [Now, Tonight]");
    act(() => { fireEvent.click(t.tray.getByRole("radio", { name: /Now/ })); });
    expect(t.tray.getByTestId("ask-hint").textContent).toBe("Picked · tap another to change, then Send below — anything you type goes along");
  });

  it("collapsed with picks waiting, the strip says they go with the next Send", () => {
    const t = mount("question: Ship?\noptions: [Now, Tonight]");
    act(() => { fireEvent.click(t.tray.getByRole("button", { name: "Hide the question for now" })); });
    expect(t.view.getByTestId("ask-tray").textContent).toContain("Question waiting:");
    act(() => { fireEvent.click(t.view.getByRole("button", { name: "Show the question" })); });
    act(() => { fireEvent.click(within(t.view.getByTestId("ask-tray")).getByRole("radio", { name: /Now/ })); });
    act(() => { fireEvent.click(t.view.getByRole("button", { name: "Hide the question for now" })); });
    expect(t.view.getByTestId("ask-tray").textContent).toContain("Question waiting · 1 picked — goes with your next Send");
  });

  it("collapsed with a decide labelled only in part, the strip says it goes with the next Send", () => {
    const t = mount("question: Triage?\nkind: decide\nitems: [x, y]\nchoices: [Keep, Drop]");
    act(() => { fireEvent.click(within(t.tray.getByRole("radiogroup", { name: "y" })).getByRole("radio", { name: "Drop" })); });
    act(() => { fireEvent.click(t.tray.getByRole("button", { name: "Hide the question for now" })); });
    expect(t.view.getByTestId("ask-tray").textContent).toContain("Question waiting · 1 picked — goes with your next Send");
  });
});

describe("AskTray — review fixes", () => {
  it("text and date defaults start filled in", () => {
    const t = mount("question: Draft it\nkind: long-text\ndefault: Dear team,");
    expect((t.tray.getByLabelText("Draft it") as HTMLTextAreaElement).value).toBe("Dear team,");
    expect(t.sendable()).toBe(true);
  });

  it("a number default counts even on a tab never opened", () => {
    const t = mount("questions:\n  - question: Name?\n    kind: text\n  - question: Count?\n    kind: number\n    default: 3");
    expect(t.answers()[1]).toEqual({ kind: "number", value: 3 });
  });

  it("split takes decimals as typed and refuses negatives", () => {
    const s = mount("question: Split?\nkind: split\ntotal: 1\nitems: [x, y]");
    act(() => { fireEvent.change(s.tray.getByLabelText("x"), { target: { value: "0." } }); });
    expect((s.tray.getByLabelText("x") as HTMLInputElement).value).toBe("0.");
    act(() => { fireEvent.change(s.tray.getByLabelText("x"), { target: { value: "0.7" } }); });
    act(() => { fireEvent.change(s.tray.getByLabelText("y"), { target: { value: "0.3" } }); });
    expect(s.tray.getByText("Adds up to 1")).toBeTruthy();
    expect(s.sendable()).toBe(true);
    act(() => { fireEvent.change(s.tray.getByLabelText("y"), { target: { value: "-0.3" } }); });
    expect(s.sendable()).toBe(false);
  });
});
