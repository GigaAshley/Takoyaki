import { describe, expect, it } from "vitest";
import { buildAnswerMessage, withWordsNotice } from "./answer-format";
import { parseAskBlock } from "./ask-format";
import { deriveAskOutcomes, deriveOpenAsk } from "./open-ask";

const askMsg = (id: string, q = `Question ${id}?`) =>
  `Here you go.\n\n\`\`\`ask\nid: ${id}\nquestion: ${q}\noptions: [a, b]\n\`\`\`\n`;

let n = 0;
const agent = (content: string) => ({ type: "message", role: "assistant", content, eventId: `e${++n}` });
const user = (content: string) => ({ type: "message", role: "user", content, eventId: `e${++n}` });
const relay = () => ({ type: "relay_inbound", eventId: `e${++n}` });

describe("deriveOpenAsk", () => {
  it("is the latest ask with no user message after it", () => {
    const m = agent(askMsg("one"));
    const open = deriveOpenAsk([user("hi"), m], false);
    expect(open?.ask.id).toBe("one");
    expect(open?.eventId).toBe(m.eventId);
    expect(open?.replaced).toEqual([]);
  });

  it("stays open through agent replies, other agents and events", () => {
    const open = deriveOpenAsk([agent(askMsg("one")), relay(), agent("Build finished."), agent("Still waiting on you.")], false);
    expect(open?.ask.id).toBe("one");
  });

  it("closes once the user sends anything", () => {
    expect(deriveOpenAsk([agent(askMsg("one")), user("never mind")], false)).toBeNull();
    expect(deriveOpenAsk([agent(askMsg("one")), user("```answer\nask: one\n```")], false)).toBeNull();
  });

  it("closes while a user send is in flight", () => {
    expect(deriveOpenAsk([agent(askMsg("one"))], true)).toBeNull();
  });

  it("a newer ask replaces older unanswered ones", () => {
    const open = deriveOpenAsk([user("go"), agent(askMsg("one")), agent("hm"), agent(askMsg("two")), agent(askMsg("three"))], false);
    expect(open?.ask.id).toBe("three");
    expect(open?.replaced.map((a) => a.id)).toEqual(["one", "two"]);
  });

  it("does not count asks from before the user's last message as replaced", () => {
    const open = deriveOpenAsk([agent(askMsg("old")), user("words"), agent(askMsg("new"))], false);
    expect(open?.replaced).toEqual([]);
  });

  it("ignores unreadable asks", () => {
    expect(deriveOpenAsk([agent("```ask\nquestion:\n```")], false)).toBeNull();
  });
});

describe("deriveOpenAsk — review fixes", () => {
  it("an attachment send (arriving as pictures) closes it", () => {
    expect(deriveOpenAsk([agent(askMsg("one")), { type: "image", role: "user", eventId: "img1" }], false)).toBeNull();
  });

  it("re-asking the same question is not a replacement", () => {
    const open = deriveOpenAsk([agent(askMsg("same")), agent(askMsg("other")), agent(askMsg("same"))], false);
    expect(open?.ask.id).toBe("same");
    expect(open?.replaced.map((a) => a.id)).toEqual(["other"]);
  });

  it("carries at most three replaced notices, the most recent ones", () => {
    const evs = ["a", "b", "c", "d", "e", "f"].map((id) => agent(askMsg(id)));
    expect(deriveOpenAsk(evs, false)?.replaced.map((a) => a.id)).toEqual(["c", "d", "e"]);
  });
});

describe("a skill command isn't a reply (shape-ask-tray-refinements)", () => {
  it("leaves the question open, as typed or as the transcript records it", () => {
    expect(deriveOpenAsk([agent(askMsg("one")), user("/explain the tray")], false)?.ask.id).toBe("one");
    const recorded = "<command-message>explain</command-message>\n<command-name>/explain</command-name>";
    expect(deriveOpenAsk([agent(askMsg("one")), user(recorded)], false)?.ask.id).toBe("one");
  });
});

describe("deriveAskOutcomes", () => {
  const parsed = (body: string) => {
    const r = parseAskBlock(body);
    if (!r.ok) throw new Error(r.error);
    return r.ask;
  };

  it("says what became of each question", () => {
    const picked = agent(askMsg("one"));
    const words = agent(askMsg("two"));
    const replaced = agent(askMsg("three"));
    const waiting = agent(askMsg("four"));
    const one = parsed("id: one\nquestion: Question one?\noptions: [a, b]");
    const two = parsed("id: two\nquestion: Question two?\noptions: [a, b]");
    const out = deriveAskOutcomes([
      picked,
      user(buildAnswerMessage(one, [{ kind: "options", picked: [one.questions[0].options[1]] }], "")),
      words,
      user(withWordsNotice("not now", two, [])),
      replaced,
      waiting,
    ]);
    expect(out.get(picked.eventId)).toEqual({ kind: "picked", answers: ["b"], withNote: false });
    expect(out.get(words.eventId)).toEqual({ kind: "words" });
    expect(out.get(replaced.eventId)).toEqual({ kind: "replaced" });
    expect(out.get(waiting.eventId)).toEqual({ kind: "waiting" });
  });

  it("an older question answered in the same reply as a newer one was replaced", () => {
    const older = agent(askMsg("old"));
    const newer = agent(askMsg("new"));
    const out = deriveAskOutcomes([older, newer, user("fine")]);
    expect(out.get(older.eventId)).toEqual({ kind: "replaced" });
    expect(out.get(newer.eventId)).toEqual({ kind: "words" });
  });

  it("a skill command in between doesn't settle the question", () => {
    const q = agent(askMsg("one"));
    expect(deriveAskOutcomes([q, user("/explain it")]).get(q.eventId)).toEqual({ kind: "waiting" });
  });
});
