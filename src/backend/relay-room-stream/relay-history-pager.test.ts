/**
 * relay-history-pager.test.ts — load-older paging over a fake Matrix
 * timeline that behaves like Synapse's `/messages?dir=b`: `start` is the
 * cursor asked from (or "now"), `end` is returned on every non-empty page
 * and dropped on the empty page past the room's start.
 */

import { describe, it, expect, vi } from "vitest";

import {
  RelayHistoryPager,
  type FetchHistoryPage,
  type HistoryPage,
} from "./relay-history-pager.js";

type Ev = { event_id: string; type: string };

/** Timeline oldest → newest. Tokens are "t<index>" (exclusive upper bound). */
function fakeRoom(timeline: Ev[]): FetchHistoryPage {
  return async (_roomId, from, limit): Promise<HistoryPage> => {
    const upper = from === undefined ? timeline.length : Number(from.slice(1));
    const lower = Math.max(0, upper - limit);
    const chunk = timeline.slice(lower, upper).reverse();
    const page: HistoryPage = {
      ok: true,
      events: chunk.filter((e) => e.type === "m.room.message"),
      rawCount: chunk.length,
      start: `t${upper}`,
    };
    if (chunk.length > 0) page.end = `t${lower}`;
    return page;
  };
}

const msg = (n: number): Ev => ({ event_id: `$m${n}`, type: "m.room.message" });
const state = (n: number): Ev => ({ event_id: `$s${n}`, type: "m.room.member" });
const ids = (events: unknown[]) => events.map((e) => (e as Ev).event_id);

/** A room as created: setup state events, then `n` messages. */
function roomWithMessages(n: number): Ev[] {
  const setup = [0, 1, 2, 3, 4, 5].map(state);
  return [...setup, ...Array.from({ length: n }, (_, i) => msg(i + 1))];
}

describe("RelayHistoryPager", () => {
  it("walks back through every message, newest first, then stops", async () => {
    const pager = new RelayHistoryPager("!r", fakeRoom(roomWithMessages(45)), {
      pageLimit: 10,
    });
    const first = await pager.readOlder(20);
    expect(first.ok && ids(first.events)).toEqual(
      Array.from({ length: 20 }, (_, i) => `$m${45 - i}`),
    );
    expect(first.ok && first.hasMore).toBe(true);

    const second = await pager.readOlder(20);
    expect(second.ok && ids(second.events)).toEqual(
      Array.from({ length: 20 }, (_, i) => `$m${25 - i}`),
    );
    expect(second.ok && second.hasMore).toBe(true);

    const third = await pager.readOlder(20);
    expect(third.ok && ids(third.events)).toEqual(["$m5", "$m4", "$m3", "$m2", "$m1"]);
    // Only the room's setup events are left — nothing older to show.
    expect(third.ok && third.hasMore).toBe(false);
  });

  it("says nothing older when the messages run out exactly at a page", async () => {
    const pager = new RelayHistoryPager("!r", fakeRoom(roomWithMessages(20)), {
      pageLimit: 50,
    });
    const first = await pager.readOlder(20);
    expect(first.ok && first.events.length).toBe(20);
    expect(first.ok && first.hasMore).toBe(false);
  });

  it("says something older when exactly one more message exists", async () => {
    const pager = new RelayHistoryPager("!r", fakeRoom(roomWithMessages(21)), {
      pageLimit: 7,
    });
    const first = await pager.readOlder(20);
    expect(first.ok && first.hasMore).toBe(true);
    const second = await pager.readOlder(20);
    expect(second.ok && ids(second.events)).toEqual(["$m1"]);
    expect(second.ok && second.hasMore).toBe(false);
  });

  it("reads past runs of state events between messages", async () => {
    const timeline = [
      ...roomWithMessages(3),
      ...Array.from({ length: 30 }, (_, i) => state(100 + i)),
      msg(4),
    ];
    const pager = new RelayHistoryPager("!r", fakeRoom(timeline), { pageLimit: 10 });
    const first = await pager.readOlder(20);
    expect(first.ok && ids(first.events)).toEqual(["$m4", "$m3", "$m2", "$m1"]);
    expect(first.ok && first.hasMore).toBe(false);
  });

  it("an empty room loads nothing and has nothing older", async () => {
    const pager = new RelayHistoryPager("!r", fakeRoom(roomWithMessages(0)));
    const first = await pager.readOlder(20);
    expect(first).toEqual({ ok: true, events: [], hasMore: false });
  });

  it("records the first page's start as the live cursor", async () => {
    const pager = new RelayHistoryPager("!r", fakeRoom(roomWithMessages(30)), {
      pageLimit: 10,
    });
    expect(pager.liveToken).toBeNull();
    await pager.readOlder(20);
    expect(pager.liveToken).toBe("t36");
    await pager.readOlder(20);
    expect(pager.liveToken).toBe("t36");
  });

  it("stops after maxPages reads and reports more while the cursor is live", async () => {
    const timeline = [
      msg(1),
      ...Array.from({ length: 100 }, (_, i) => state(i)),
    ];
    const fetchPage = vi.fn(fakeRoom(timeline));
    const pager = new RelayHistoryPager("!r", fetchPage, { pageLimit: 10, maxPages: 3 });
    const first = await pager.readOlder(20);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(first).toEqual({ ok: true, events: [], hasMore: true });
  });

  it("a failed read returns the error and the next read resumes", async () => {
    const room = fakeRoom(roomWithMessages(30));
    let fail = false;
    const fetchPage: FetchHistoryPage = async (...args) =>
      fail ? { ok: false, status: 502, error: "admin_api_non_2xx" } : room(...args);
    const pager = new RelayHistoryPager("!r", fetchPage, { pageLimit: 10 });
    await pager.readOlder(20);
    fail = true;
    const failed = await pager.readOlder(20);
    expect(failed).toEqual({ ok: false, status: 502, error: "admin_api_non_2xx" });
    fail = false;
    const retried = await pager.readOlder(20);
    expect(retried.ok && ids(retried.events)).toEqual(
      Array.from({ length: 10 }, (_, i) => `$m${10 - i}`),
    );
  });

  it("two overlapping reads never return the same messages", async () => {
    const pager = new RelayHistoryPager("!r", fakeRoom(roomWithMessages(50)), {
      pageLimit: 10,
    });
    const [a, b] = await Promise.all([pager.readOlder(20), pager.readOlder(20)]);
    const all = [...(a.ok ? ids(a.events) : []), ...(b.ok ? ids(b.events) : [])];
    expect(new Set(all).size).toBe(40);
    expect(all[0]).toBe("$m50");
    expect(all[39]).toBe("$m11");
  });
});
