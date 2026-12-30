import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  __resetKeptRecordingsForTests,
  forgetRecording,
  keepRecording,
  keptConversationKey,
  KEEP_FOR_MS,
  listKeptRecordings,
  loadKeptRecordings,
  markRecordingFailed,
  placeRecoveredWords,
  RELOADED_REASON,
  subscribeKeptRecordings,
  type KeptRecording,
  type KeptRecordingsBackend,
} from "./kept-recordings";

const CONV = keptConversationKey(7, "agent-1");
const MARK = "[gap]";

/** The device's storage, standing in for IndexedDB. */
function memoryBackend(): KeptRecordingsBackend & { rows: Map<string, KeptRecording> } {
  const rows = new Map<string, KeptRecording>();
  return {
    rows,
    getAll: async () => [...rows.values()],
    put: async (rec) => void rows.set(rec.id, rec),
    delete: async (id) => void rows.delete(id),
  };
}

function signIn(username: string) {
  localStorage.setItem("skynet_auth", JSON.stringify({ username }));
}

function keep(conversation = CONV, source: KeptRecording["source"] = "dictation") {
  return keepRecording({
    conversation,
    source,
    audio: new Blob(["audio"], { type: "audio/webm" }),
    durationMs: 4200,
    withHost: true,
    hostId: 7,
    tmuxSession: "agent-1",
  });
}

let device: ReturnType<typeof memoryBackend>;

beforeEach(() => {
  device = memoryBackend();
  __resetKeptRecordingsForTests(device);
  signIn("alice");
});

afterEach(() => {
  __resetKeptRecordingsForTests();
  localStorage.clear();
  vi.useRealTimers();
});

describe("kept recordings", () => {
  it("keeps a recording on the device the moment it's made, unlisted while its first try runs", async () => {
    const id = keep();
    await Promise.resolve();
    expect(device.rows.has(id)).toBe(true);
    expect(listKeptRecordings(CONV)).toEqual([]);
  });

  it("lists a failed recording with its reason, and forgets it once its words are back", async () => {
    const seen = vi.fn();
    subscribeKeptRecordings(seen);
    const id = keep();
    markRecordingFailed(id, "Couldn't reach the server");
    expect(seen).toHaveBeenCalled();
    expect(listKeptRecordings(CONV).map((r) => [r.id, r.failure])).toEqual([[id, "Couldn't reach the server"]]);

    forgetRecording(id, "recovered");
    await Promise.resolve();
    expect(listKeptRecordings(CONV)).toEqual([]);
    expect(device.rows.has(id)).toBe(false);
  });

  it("shows a recording only in the conversation it was said in, oldest first", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const a = keep();
    vi.setSystemTime(2_000_000);
    const b = keep();
    const other = keep(keptConversationKey(7, "agent-2"));
    for (const id of [b, a, other]) markRecordingFailed(id, "x");
    expect(listKeptRecordings(CONV).map((r) => r.id)).toEqual([a, b]);
    expect(listKeptRecordings(keptConversationKey(7, "agent-2")).map((r) => r.id)).toEqual([other]);
    expect(keptConversationKey(0, "", "!room:hs")).not.toBe(keptConversationKey(0, "", "!other:hs"));
  });

  it("shows a recording only to the user who said it", () => {
    const id = keep();
    markRecordingFailed(id, "x");
    signIn("bob");
    expect(listKeptRecordings(CONV)).toEqual([]);
    signIn("alice");
    expect(listKeptRecordings(CONV)).toHaveLength(1);
  });

  it("brings back, after a reload, a recording whose first try never finished", async () => {
    const id = keep();
    await Promise.resolve();
    // A fresh page over the same device storage.
    __resetKeptRecordingsForTests(device);
    expect(listKeptRecordings(CONV)).toEqual([]);
    await loadKeptRecordings();
    const listed = listKeptRecordings(CONV);
    expect(listed.map((r) => [r.id, r.failure])).toEqual([[id, RELOADED_REASON]]);
    expect(listed[0].audio).toBeInstanceOf(Blob);
  });

  it("drops recordings older than 14 days", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const id = keep();
    markRecordingFailed(id, "x");
    await Promise.resolve();
    vi.setSystemTime(10_000_000 + KEEP_FOR_MS + 1);
    expect(listKeptRecordings(CONV)).toEqual([]);
    __resetKeptRecordingsForTests(device);
    await loadKeptRecordings();
    expect(device.rows.has(id)).toBe(false);
  });

  it("works for the page's life when the device won't store anything", async () => {
    __resetKeptRecordingsForTests({ getAll: async () => null, put: async () => null, delete: async () => null });
    const id = keep();
    markRecordingFailed(id, "x");
    await loadKeptRecordings();
    expect(listKeptRecordings(CONV).map((r) => r.id)).toEqual([id]);
  });
});

describe("placeRecoveredWords", () => {
  const gap = (draft: string, draftAt: number, ordinal: number, unfilledBefore = 0) => ({ draft, draftAt, ordinal, unfilledBefore });

  it("adds dictation words at the end, after a space", () => {
    expect(placeRecoveredWords("", "hello", { id: "a" }, [], MARK)).toBe("hello");
    expect(placeRecoveredWords("typing", "hello", { id: "a" }, [], MARK)).toBe("typing hello");
    expect(placeRecoveredWords("typing ", "hello", { id: "a" }, [], MARK)).toBe("typing hello");
  });

  it("fills its own gap marker, counting the gaps still waiting before it", () => {
    const body = `one ${MARK} two ${MARK} three`;
    const first = { id: "a", gap: gap("d", 1, 0) };
    const second = { id: "b", gap: gap("d", 1, 1) };
    // The second recovered first: the first's gap is still waiting before it.
    expect(placeRecoveredWords(body, "B", second, [first, second], MARK)).toBe(`one ${MARK} two B three`);
    // In order: each takes the first marker left.
    const afterFirst = placeRecoveredWords(body, "A", first, [first, second], MARK);
    expect(afterFirst).toBe(`one A two ${MARK} three`);
    expect(placeRecoveredWords(afterFirst, "B", second, [second], MARK)).toBe("one A two B three");
  });

  it("skips gaps no recording will fill, and orders gaps across drafts", () => {
    const body = `${MARK} a ${MARK} b ${MARK}`;
    const older = { id: "o", gap: gap("old", 1, 0) };
    const mine = { id: "m", gap: gap("new", 2, 1, 1) };
    expect(placeRecoveredWords(body, "X", mine, [older, mine], MARK)).toBe(`${MARK} a ${MARK} b X`);
  });

  it("goes at the end when its marker is gone", () => {
    expect(placeRecoveredWords("edited it", "words", { id: "a", gap: gap("d", 1, 0) }, [], MARK)).toBe("edited it words");
  });
});
