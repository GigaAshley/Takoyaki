import { describe, expect, it } from "vitest";
import { agentInSentence, agentTitle, shortAgentTitle } from "./agent-label";

describe("agent labels", () => {
  it("prefers the task line, then the display name, then 'A conversation'", () => {
    expect(agentTitle({ task: "Relay fix", displayName: "Aster" })).toBe("Relay fix");
    expect(agentTitle({ task: null, displayName: "Aster" })).toBe("Aster");
    expect(agentTitle({ task: "  ", displayName: "" })).toBe("A conversation");
    expect(agentTitle(null)).toBe("A conversation");
  });

  it("never shows the identity name, even when it is echoed as the display name", () => {
    expect(agentTitle({ task: null, displayName: "aster-engineer-1", identityKey: "aster-engineer-1" })).toBe(
      "A conversation",
    );
    // As the server sends it with no displayName: the identity name, capitalised.
    expect(agentInSentence({ displayName: "Aster-engineer-1", identityKey: "aster-engineer-1" }, "start")).toBe(
      "A conversation",
    );
  });

  it("keeps a one-word display name that matches the identity name", () => {
    expect(agentTitle({ displayName: "Duet", identityKey: "duet" })).toBe("Duet");
  });

  it("keeps the new-agent placeholder as a task line", () => {
    expect(agentTitle({ task: "Untitled conversation", displayName: "Aster" })).toBe("Untitled conversation");
  });

  it("quotes a task line in a sentence but not a name or the fallback", () => {
    expect(agentInSentence({ task: "Relay fix", displayName: "Aster" })).toBe('"Relay fix"');
    expect(agentInSentence({ displayName: "Aster" })).toBe("Aster");
    expect(agentInSentence({}, "start")).toBe("A conversation");
    expect(agentInSentence({})).toBe("a conversation");
  });

  it("cuts long task lines for cards", () => {
    expect(shortAgentTitle({ task: "Short" })).toBe("Short");
    const cut = shortAgentTitle({ task: "Pantheon: setup plan and the billing migration" });
    expect(cut.length).toBeLessThanOrEqual(30);
    expect(cut.endsWith("…")).toBe(true);
    const emoji = shortAgentTitle({ task: `${"a".repeat(28)}🚀🚀 and more` });
    expect(emoji).toBe(`${"a".repeat(28)}🚀…`);
  });
});
