import { describe, expect, it } from "vitest";
import { buildHeardNote, quoteReply, QUOTE_MAX_WORDS, type HeardReply, type RunEntry } from "./heard-note";

const r = (eventId: string, text: string): HeardReply => ({ eventId, text });

describe("quoteReply", () => {
  it("quotes the opening dozen words with an ellipsis when there is more", () => {
    const a = r("a", "one two three four five six seven eight nine ten eleven twelve thirteen fourteen");
    expect(quoteReply(a, [a])).toBe('"one two three four five six seven eight nine ten eleven twelve…"');
  });

  it("quotes a short reply whole, with whitespace collapsed", () => {
    const a = r("a", "Done.\n\n  All green.");
    expect(quoteReply(a, [a])).toBe('"Done. All green."');
  });

  it("runs on until it differs from another reply that starts the same way", () => {
    const head = "On the compaction work, I have traced the copy label to the";
    const a = r("a", `${head} button in the header bar and fixed it.`);
    const b = r("b", `${head} footer and it is still open.`);
    expect(quoteReply(a, [a, b])).toBe(`"${head} button in the header bar and…"`);
    expect(quoteReply(b, [a, b])).toBe(`"${head} footer and it is still open."`);
  });

  it("tells word-for-word identical replies apart by counting back from the latest", () => {
    const a = r("a", "Still working on it.");
    const b = r("b", "Still working on it.");
    expect(quoteReply(a, [a, b])).toBe('"Still working on it." (the second latest of your replies that start that way, as of when they spoke)');
    expect(quoteReply(b, [a, b])).toBe('"Still working on it." (the latest of your replies that start that way, as of when they spoke)');
  });

  it("stops extending at the cap", () => {
    const long = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
    const a = r("a", `${long} alpha`);
    const b = r("b", `${long} beta`);
    const q = quoteReply(a, [a, b]);
    expect(q.split(" (")[0].split(" ")).toHaveLength(QUOTE_MAX_WORDS);
    expect(q).toContain("(the second latest of your replies that start that way, as of when they spoke)");
  });

  it("keeps quotes and brackets from breaking the label", () => {
    const a = r("a", 'She said "ship [it]" today');
    expect(quoteReply(a, [a])).toBe(`"She said 'ship (it)' today"`);
  });
});

describe("quoteReply without event ids", () => {
  it("matches a reply to its own copy by text instead of inventing a clash", () => {
    const a = { text: "Deploy finished cleanly." };
    expect(quoteReply(a, [{ text: "Deploy finished cleanly." }, { text: "Other." }])).toBe('"Deploy finished cleanly."');
  });

  it("gives no position for a reply that isn't in the list", () => {
    const a = r("x", "Still working on it.");
    expect(quoteReply(a, [r("b", "Still working on it.")])).toBe('"Still working on it."');
  });
});

describe("buildHeardNote", () => {
  const a = r("a", "First reply here.");
  const b = r("b", "Second reply here.");
  const c = r("c", "Third reply here.");
  const heard = (reply: HeardReply, complete = true): RunEntry => ({ kind: "heard", reply, complete });
  const said = (text: string): RunEntry => ({ kind: "said", text });

  it("the incident: a bare Okay. is placed by the run around it", () => {
    const costs = r("g", "I've started a new finance thread to check the role's avatar. If it isn't a dollar sign…");
    const okay = r("o1", "Okay.");
    const avatar = r("av", "For the finance avatar, you were right: it's currently a white wallet on purple.");
    const earlierOkay = r("o0", "Okay.");
    const note = buildHeardNote(
      {
        run: [heard(costs), said("Okay, then put together some steps for me to check what the usage has been and see"), heard(okay)],
        queued: [avatar],
        missed: [],
      },
      [earlierOkay, costs, okay, avatar],
    );
    expect(note).toBe(
      "What the user had heard when they spoke, with their own messages in between, oldest first: " +
        'your reply "I\'ve started a new finance thread to check the role\'s avatar. If it isn\'t a dollar sign…"; ' +
        'then they said "Okay, then put together some steps for me to check what the…"; ' +
        'then your reply "Okay." (the latest of your replies that start that way, as of when they spoke). ' +
        "They heard each of those replies all the way to its end. " +
        'Nothing you sent after your reply "Okay." (the latest of your replies that start that way, as of when they spoke) had been heard yet, ' +
        "including anything you send before you read this. " +
        "Not heard yet doesn't mean missed: voice mode reads your replies aloud to them in order, " +
        "so ones they haven't heard yet will still reach them. Don't repeat them. " +
        'Your reply starting "For the finance avatar, you were right: it\'s currently a white wallet…" hasn\'t been read to them yet; it\'s queued and will be read aloud to them next. ' +
        "Their words answer what they had heard, which may not be your latest message.",
    );
  });

  it("the Finch incident: a long reply whose opening dozen words end a sentence is quoted start and end", () => {
    const prev = r("p", "I agree on both, and the same thing is wrong with each of them.");
    const scout = r(
      "s",
      "Watchtower Scout is gone, and the stance sheet is updated without it.\n\n" +
        "On to **arrival**: what can happen when a creature comes into play. Six cards follow. What do you think?",
    );
    const note = buildHeardNote({ run: [heard(prev), said("I think we just ditch Watchtower Scout"), heard(scout)], queued: [], missed: [] }, [prev, scout]);
    const named =
      'your reply that starts "Watchtower Scout is gone, and the stance sheet is updated without it.…" ' +
      'and ends "…play. Six cards follow. What do you think?"';
    expect(note).toContain(`then ${named}. They heard each of those replies all the way to its end. `);
    expect(note).toContain(`Nothing you sent after ${named} had been heard yet`);
  });

  it("quotes a reply only a few words past its opening whole", () => {
    const a14 = r("x", "one two three four five six seven eight nine ten eleven twelve thirteen fourteen");
    const note = buildHeardNote({ run: [heard(a14)], queued: [], missed: [] }, [a14]);
    expect(note).toContain(': your reply "one two three four five six seven eight nine ten eleven twelve thirteen fourteen". They heard that reply all the way to its end.');
  });

  it("shows only the last three heard replies, with the user's messages after the first of them", () => {
    const d = r("d", "Fourth reply here.");
    const note = buildHeardNote(
      { run: [heard(a), said("too early"), heard(b), said("about b"), heard(c), heard(d), said("after d")], queued: [], missed: [] },
      [a, b, c, d],
    );
    expect(note).toContain(
      'in between, oldest first: your reply "Second reply here."; then they said "about b"; then your reply "Third reply here."; ' +
        'then your reply "Fourth reply here."; then they said "after d". ',
    );
    expect(note).not.toContain("First reply");
    expect(note).not.toContain("too early");
    expect(note).toContain('Nothing you sent after your reply "Fourth reply here." had been heard yet');
  });

  it("draws the line after the newest reply heard, even when an older one was replayed last", () => {
    const note = buildHeardNote({ run: [heard(a), heard(b), said("say the first again"), heard(a)], queued: [], missed: [] }, [a, b]);
    expect(note).toContain('then they said "say the first again"; then your reply "First reply here."');
    expect(note).toContain('Nothing you sent after your reply "Second reply here." had been heard yet');
  });

  it("keeps only the latest few of the user's own messages", () => {
    const run: RunEntry[] = [heard(a), ...Array.from({ length: 7 }, (_, i) => said(`message ${i}`))];
    const note = buildHeardNote({ run, queued: [], missed: [] }, [a]);
    expect(note).not.toContain('"message 2"');
    expect(note).toContain('then they said "message 3"; then they said "message 4"; then they said "message 5"; then they said "message 6".');
  });

  it("marks a reply cut off partway in place", () => {
    const note = buildHeardNote({ run: [heard(a, false), heard(b)], queued: [], missed: [] }, [a, b]);
    expect(note).toContain('your reply "First reply here." (cut off partway, so they may not have heard all of it); then your reply "Second reply here."');
    expect(note).toContain("They heard each of those replies all the way to its end, except where it says cut off.");
  });

  it("doesn't say a reply was heard to the end when every one listed was cut off", () => {
    const note = buildHeardNote({ run: [heard(a, false)], queued: [], missed: [] }, [a]);
    expect(note).toContain("(cut off partway, so they may not have heard all of it).");
    expect(note).not.toContain("all the way to its end");
  });

  it("says when nothing has been heard, still drawing the line, and leaves the user's messages out", () => {
    const note = buildHeardNote({ run: [said("hello")], queued: [], missed: [a] }, [a]);
    expect(note).toBe(
      "None of your replies had been read aloud to the user yet in this voice session. " +
        "That includes anything you send before you read this. " +
        "Not heard yet doesn't mean missed: voice mode reads your replies aloud to them in order, " +
        "so ones they haven't heard yet will still reach them. Don't repeat them. " +
        'Your reply starting "First reply here." was skipped or couldn\'t be played, so it won\'t be read aloud to them. ' +
        "Their words answer what they had heard, which may not be your latest message.",
    );
  });

  it("lists several missed replies once each, and never calls a heard one missed", () => {
    const note = buildHeardNote({ run: [heard(a)], queued: [], missed: [a, b, c, b] }, [a, b, c]);
    expect(note).toContain(
      'Your replies starting "Second reply here." and "Third reply here." were skipped or couldn\'t be played, so they won\'t be read aloud to them.',
    );
    expect(note).not.toContain("First reply here.\" was skipped");
  });

  it("lists several queued replies as still to come, in order", () => {
    const note = buildHeardNote({ run: [heard(a)], queued: [b, c], missed: [] }, [a, b, c]);
    expect(note).toContain(
      'Your replies starting "Second reply here." and "Third reply here." haven\'t been read to them yet; they\'re queued and will be read aloud to them next, in order.',
    );
    expect(note).not.toContain("skipped");
  });

  it("keeps queued and missed apart, and never calls a queued reply missed", () => {
    const note = buildHeardNote({ run: [heard(a)], queued: [c], missed: [b, c] }, [a, b, c]);
    expect(note).toContain('Your reply starting "Third reply here." hasn\'t been read to them yet; it\'s queued');
    expect(note).toContain('Your reply starting "Second reply here." was skipped or couldn\'t be played');
    expect(note).not.toContain('"Third reply here." was skipped');
  });

  it("always says not heard yet isn't missed", () => {
    const note = buildHeardNote({ run: [heard(a)], queued: [], missed: [] }, [a]);
    expect(note).toContain("Not heard yet doesn't mean missed");
    expect(note).toContain("Don't repeat them.");
  });

  it("names a few queued replies and counts the rest", () => {
    const many = Array.from({ length: 6 }, (_, i) => r(`m${i}`, `Feed item number ${i}.`));
    const note = buildHeardNote({ run: [], queued: many, missed: [] }, many);
    expect(note).toContain('"Feed item number 0.", "Feed item number 1.", "Feed item number 2." and 3 more');
  });

  it("keeps the user's quotes and brackets from breaking the label", () => {
    const note = buildHeardNote({ run: [heard(a), said('ship "it" [now]')], queued: [], missed: [] }, [a]);
    expect(note).toContain(`then they said "ship 'it' (now)".`);
  });
});
