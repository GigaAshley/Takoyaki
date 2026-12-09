import { describe, it, expect } from "vitest";
import { speakerLabel } from "./ConversationSearchRow";
import type { Identity } from "@/api/identities-api";

const byKey = new Map<string, Identity>([
  ["bilbo", { identityKey: "bilbo", displayName: "Bilbo", task: "Relay fix", colorHue: 40, avatarUrl: "" } as unknown as Identity],
]);
const viewer = "@alex:harbor.example";
const FINCH = { name: "Finch", key: "finch", task: "Pantheon: setup plan" };

describe("search passage labels: the agent as \"Agent\", relay parties as the cards name them", () => {
  it("you and the agent", () => {
    expect(speakerLabel({ speaker: "user", text: "x" }, FINCH, byKey, viewer, null)).toBe("You");
    expect(speakerLabel({ speaker: "agent", text: "x" }, FINCH, byKey, viewer, null)).toBe("Agent");
  });

  it("a relay message the agent received names its sender", () => {
    expect(
      speakerLabel({ speaker: "relay", text: "x", relayFrom: "@bilbo:harbor.example", relayTo: null }, FINCH, byKey, viewer, null),
    ).toBe("Relay fix (Bilbo) → Pantheon: setup plan (Finch)");
    expect(
      speakerLabel({ speaker: "relay", text: "x", relayFrom: "@quinn:other.example", relayTo: null }, FINCH, byKey, viewer, null),
    ).toBe("Quinn → Pantheon: setup plan (Finch)");
  });

  it("a relay message the agent sent: to you reads as the agent; to another agent as a card", () => {
    expect(speakerLabel({ speaker: "relay", text: "x", relayFrom: null, relayTo: viewer }, FINCH, byKey, viewer, null)).toBe("Agent");
    expect(speakerLabel({ speaker: "relay", text: "x", relayFrom: null, relayTo: "bilbo" }, FINCH, byKey, viewer, null)).toBe(
      "Pantheon: setup plan (Finch) → Relay fix (Bilbo)",
    );
    expect(speakerLabel({ speaker: "relay", text: "x", relayFrom: null, relayTo: null }, FINCH, byKey, viewer, null)).toBe(
      "Pantheon: setup plan (Finch) sent a DM",
    );
  });

  it("with the room's members known, names them as the card does", () => {
    const members = [
      { mxid: "@finch:harbor.example", kind: "agent" as const, displayName: null },
      { mxid: viewer, kind: "you" as const, displayName: null },
    ];
    expect(
      speakerLabel({ speaker: "relay", text: "x", relayFrom: null, relayTo: null, relayRoom: "!r:x" }, FINCH, byKey, viewer, members),
    ).toBe("Agent");
    const group = [...members, { mxid: "@bilbo:harbor.example", kind: "agent" as const, displayName: null }];
    expect(
      speakerLabel({ speaker: "relay", text: "x", relayFrom: null, relayTo: null, relayRoom: "!r:x" }, FINCH, byKey, viewer, group),
    ).toBe("Pantheon: setup plan (Finch) → group with You, Relay fix (Bilbo)");
    expect(
      speakerLabel({ speaker: "relay", text: "x", relayFrom: "@bilbo:harbor.example", relayTo: null, relayRoom: "!r:x" }, FINCH, byKey, viewer, group),
    ).toBe("Relay fix (Bilbo) → group with Finch, You");
  });
});
