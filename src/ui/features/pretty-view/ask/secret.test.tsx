// shape-tray-secrets: the secret question kind — parsing, the masked field,
// and that a typed secret is never carried, saved or put into an answer.
import { describe, expect, it } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import { parse as parseYaml } from "yaml";
import { mountTray as mount } from "./tray-test-harness";
import { parseAskBlock, type Ask } from "./ask-format";
import { buildAnswerMessage, parseAnswerMessage, SECRET_ANSWER, SECRET_HANDLING } from "./answer-format";
import { answersToSend, isAnswered, pendingSecrets, picksForSaving, SECRET_DOTS_MAX, secretMask, type Draft } from "./tray-helpers";

function ask(body: string): Ask {
  const r = parseAskBlock(body);
  if (!r.ok) throw new Error(r.error);
  return r.ask;
}

describe("secret questions — parsing", () => {
  it("reads kind: secret and its aliases", () => {
    for (const k of ["secret", "password", "token", "api-key", "credential"]) {
      expect(ask(`question: Key?\nkind: ${k}`).questions[0].kind).toBe("secret");
    }
  });

  it("refuses options or a default — a secret is typed, never picked or pre-filled", () => {
    expect(parseAskBlock("question: Key?\nkind: secret\noptions: [a, b]").ok).toBe(false);
    expect(parseAskBlock("question: Key?\nkind: secret\ndefault: hunter2").ok).toBe(false);
  });

  it("can sit among ordinary questions", () => {
    const a = ask("questions:\n  - question: Which account?\n    header: Account\n    options: [prod, staging]\n  - question: Its key?\n    header: Key\n    kind: secret");
    expect(a.questions.map((q) => q.kind)).toEqual(["pick-one", "secret"]);
  });
});

describe("secret questions — the field", () => {
  it("is masked, shows only how much is there, and the eye shows it", () => {
    const t = mount("question: Deploy key?\nkind: secret");
    const input = t.tray.getByTestId("ask-secret-input");
    act(() => { fireEvent.change(input, { target: { value: "line one\nline two\nline three" } }); });
    expect(t.tray.getByTestId("ask-secret-summary").textContent).toBe("3 lines · 28 characters hidden");
    expect(t.tray.getByRole("button", { name: "Show the secret" }).getAttribute("aria-pressed")).toBe("false");
    act(() => { fireEvent.click(t.tray.getByRole("button", { name: "Show the secret" })); });
    expect(t.tray.queryByTestId("ask-secret-summary")).toBeNull();
    expect(t.tray.getByRole("button", { name: "Hide the secret" })).toBeTruthy();
  });

  it("shows a short password as dots", () => {
    const t = mount("question: Password?\nkind: secret");
    act(() => { fireEvent.change(t.tray.getByTestId("ask-secret-input"), { target: { value: "hunter2" } }); });
    expect(t.tray.getByTestId("ask-secret-summary").textContent).toBe("•••••••");
  });

  it("keeps the text exactly — line breaks and spaces — and says it's kept out of the chat", () => {
    const t = mount("question: Key?\nkind: secret");
    const pasted = "-----BEGIN KEY-----\n  abc \n-----END KEY-----\n";
    act(() => { fireEvent.change(t.tray.getByTestId("ask-secret-input"), { target: { value: pasted } }); });
    expect(t.drafts()[0]).toEqual({ kind: "secret", text: pasted });
    expect(t.tray.getByText("Kept out of the chat — the agent gets a file, not the text.")).toBeTruthy();
  });

  it("has no dictation, no spellcheck, and no Something else", () => {
    const t = mount("questions:\n  - question: Account?\n    options: [a, b]\n  - question: Key?\n    kind: secret");
    act(() => { fireEvent.click(t.tray.getAllByRole("tab")[1]); });
    expect(t.tray.queryByText("Something else…")).toBeNull();
    expect(t.tray.queryByRole("button", { name: /dictat|mic|speak/i })).toBeNull();
    expect(t.tray.getByTestId("ask-secret-input").getAttribute("spellcheck")).toBe("false");
  });

  it("Enter sends; Shift+Enter is a new line", () => {
    const t = mount("question: Key?\nkind: secret");
    const input = t.tray.getByTestId("ask-secret-input");
    act(() => { fireEvent.change(input, { target: { value: "abc" } }); });
    act(() => { fireEvent.keyDown(input, { key: "Enter", shiftKey: true }); });
    expect(t.onSubmit).not.toHaveBeenCalled();
    act(() => { fireEvent.keyDown(input, { key: "Enter" }); });
    expect(t.onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe("secret questions — never carried, saved or written into an answer", () => {
  const a = ask("questions:\n  - question: Account?\n    options: [prod, staging]\n  - question: Key?\n    kind: secret");
  const typed: Draft[] = [{ kind: "options", picked: [a.questions[0].options[0]] }, { kind: "secret", text: "hunter2" }];

  it("a typed secret counts as answered but is pending, and is never in what a send carries", () => {
    expect(isAnswered(a.questions[1], typed[1])).toBe(true);
    expect(pendingSecrets(a.questions, typed)).toEqual([1]);
    expect(answersToSend(a.questions, typed)[1]).toBeNull();
    expect(JSON.stringify(answersToSend(a.questions, typed))).not.toContain("hunter2");
  });

  it("is dropped from the picks saved on the server", () => {
    expect(picksForSaving(typed)).toEqual([typed[0], null]);
  });

  it("refuses to build an answer from a typed secret", () => {
    expect(() => buildAnswerMessage(a, typed, "")).toThrow(/delivered/);
  });

  it("a delivered secret answers with its location and the handling reminder, never the value", () => {
    const delivered: Draft[] = [typed[0], { kind: "secret-delivered", path: "~/fleet/identities/ava/secrets/q-1-2" }];
    expect(pendingSecrets(a.questions, delivered)).toEqual([]);
    expect(picksForSaving(delivered)).toEqual(delivered);
    const msg = buildAnswerMessage(a, answersToSend(a.questions, delivered), "thanks");
    expect(msg).not.toContain("hunter2");
    const doc = parseYaml(msg.slice("```answer\n".length, msg.indexOf("\n```", 10))) as { answers: Array<Record<string, unknown>> };
    expect(doc.answers[1]).toEqual({
      question: "Key?",
      answer: SECRET_ANSWER,
      file: "~/fleet/identities/ava/secrets/q-1-2",
      handling: SECRET_HANDLING,
    });
    // The user's bubble shows the plain label.
    expect(parseAnswerMessage(msg)?.answers[1].chips).toEqual([SECRET_ANSWER]);
  });
});

describe("secretMask", () => {
  it("draws a short one-line secret as a dot per character", () => {
    expect(secretMask("hunter2")).toEqual({ kind: "dots", text: "•••••••" });
    expect(secretMask("pässwörd🔑")).toEqual({ kind: "dots", text: "•".repeat(9) });
    expect(secretMask("ca\u0301fe👍🏽")).toEqual({ kind: "dots", text: "•".repeat(5) });
    expect(secretMask("hunter2\n")).toEqual({ kind: "dots", text: "•".repeat(7) });
    expect(secretMask("x".repeat(SECRET_DOTS_MAX)).kind).toBe("dots");
  });

  it("summarises a long or multi-line secret in characters", () => {
    expect(secretMask("x".repeat(SECRET_DOTS_MAX + 1))).toEqual({ kind: "summary", text: "65 characters hidden" });
    expect(secretMask("a\nb")).toEqual({ kind: "summary", text: "2 lines · 3 characters hidden" });
    expect(secretMask("x".repeat(1800)).text).toBe("1,800 characters hidden");
  });
});
