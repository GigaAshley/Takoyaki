// Long-term agents: the store lookups and the sentence every archive route
// shows instead of acting.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "@/api/identities-api";

const { snapshot, toastSpy } = vi.hoisted(() => ({
  snapshot: { list: [] as Partial<Identity>[] },
  toastSpy: vi.fn(),
}));
vi.mock("@/state/identities-store", () => ({ getIdentitiesSnapshot: () => snapshot.list }));
vi.mock("sonner", () => ({ toast: toastSpy }));

import {
  isLongTermAgent,
  LONG_TERM_ARCHIVE_NOTE,
  longTermAgentsHoldingRole,
  longTermHeldSentence,
  showLongTermArchiveNote,
} from "./long-term";

const agent = (over: Partial<Identity>): Partial<Identity> => ({
  identityKey: "wren",
  displayName: "Wren",
  hostId: 3,
  role: null,
  longTerm: false,
  ...over,
});

beforeEach(() => {
  snapshot.list = [];
  toastSpy.mockClear();
});

describe("isLongTermAgent", () => {
  it("matches host and key, key case-insensitively", () => {
    snapshot.list = [agent({ identityKey: "Wren", longTerm: true })];
    expect(isLongTermAgent(3, "wren")).toBe(true);
    expect(isLongTermAgent(3, "WREN")).toBe(true);
  });

  it("another host, another key, or not long-term is false", () => {
    snapshot.list = [agent({ longTerm: true }), agent({ identityKey: "lark", longTerm: false })];
    expect(isLongTermAgent(4, "wren")).toBe(false);
    expect(isLongTermAgent(3, "crane")).toBe(false);
    expect(isLongTermAgent(3, "lark")).toBe(false);
  });

  it("an identity with no longTerm field (older servers) is not long-term", () => {
    const { longTerm: _omit, ...rest } = agent({});
    snapshot.list = [rest];
    expect(isLongTermAgent(3, "wren")).toBe(false);
  });
});

describe("showLongTermArchiveNote", () => {
  it("toasts the note", () => {
    showLongTermArchiveNote(3, "wren");
    expect(toastSpy).toHaveBeenCalledExactlyOnceWith(LONG_TERM_ARCHIVE_NOTE);
    expect(LONG_TERM_ARCHIVE_NOTE).toBe("Long-term agent: turn off Long-term first");
  });
});

describe("longTermHeldSentence", () => {
  it("one name", () => {
    expect(longTermHeldSentence(["Wren"], "take this role off it")).toBe(
      "Wren is a long-term agent. Turn Long-term off, or take this role off it first. Nothing was archived.",
    );
  });

  it("two names: 1 other", () => {
    expect(longTermHeldSentence(["Wren", "Lark"], "move it out of the project")).toBe(
      "Wren and 1 other are long-term agents. Turn Long-term off, or move it out of the project first. Nothing was archived.",
    );
  });

  it("three or more names: N others", () => {
    expect(longTermHeldSentence(["Wren", "Lark", "Crane", "Ibis"], "take this role off it")).toBe(
      "Wren and 3 others are long-term agents. Turn Long-term off, or take this role off it first. Nothing was archived.",
    );
  });

  it("nothingArchived=false drops the last sentence", () => {
    expect(longTermHeldSentence(["Wren"], "take this role off it", false)).toBe(
      "Wren is a long-term agent. Turn Long-term off, or take this role off it first.",
    );
  });
});

describe("longTermAgentsHoldingRole", () => {
  it("finds long-term agents holding the role via roles or role, on this host only", () => {
    snapshot.list = [
      agent({ identityKey: "wren", displayName: "Wren", roles: ["box-maintainer", "sky-uat"], longTerm: true }),
      agent({ identityKey: "lark", displayName: "Lark", role: "sky-uat", longTerm: true }),
      agent({ identityKey: "crane", displayName: "Crane", role: "sky-uat", longTerm: false }),
      agent({ identityKey: "ibis", displayName: "Ibis", hostId: 9, role: "sky-uat", longTerm: true }),
      agent({ identityKey: "kite", displayName: "Kite", role: "box-maintainer", longTerm: true }),
    ];
    expect(longTermAgentsHoldingRole(3, "sky-uat")).toEqual(["Wren", "Lark"]);
    expect(longTermAgentsHoldingRole(3, "box-maintainer")).toEqual(["Wren", "Kite"]);
    expect(longTermAgentsHoldingRole(9, "box-maintainer")).toEqual([]);
    expect(longTermAgentsHoldingRole(3, "nobody")).toEqual([]);
  });
});
