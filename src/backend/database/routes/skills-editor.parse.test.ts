import { describe, it, expect } from "vitest";
import { parseSkillListOutput, skillsForCaller, type ListedSkill } from "./skills-editor";

const rec = (name: string, fm: string): string => `\x1e${name}\n${fm}`;

describe("parseSkillListOutput", () => {
  it("lists name + description, ignoring stray output before the first record", () => {
    const out = "motd noise\n" + rec("build", 'name: build\ndescription: "Builds"\n');
    expect(parseSkillListOutput(out)).toEqual([{ name: "build", description: "Builds" }]);
  });

  it("flags user-invocable: false as userInvocable false (bool or string)", () => {
    const out =
      rec("campaign", "name: campaign\ndescription: Arc\nuser-invocable: false\n") +
      rec("quoted", 'name: quoted\nuser-invocable: "false"\n') +
      rec("open", "name: open\ndescription: Opens\nuser-invocable: true\n") +
      rec("plain", "name: plain\n");
    expect(parseSkillListOutput(out)).toEqual([
      { name: "campaign", description: "Arc", userInvocable: false },
      { name: "quoted", userInvocable: false },
      { name: "open", description: "Opens" },
      { name: "plain" },
    ]);
  });

  it("lists a skill with malformed frontmatter without flags", () => {
    expect(parseSkillListOutput(rec("bad", "description: [unclosed\n"))).toEqual([{ name: "bad" }]);
  });

  it("flags distributed: true in the frontmatter (CRLF too), not other values", () => {
    const out =
      rec("stt", "name: stt\ndistributed: true\n") +
      rec("crlf", "name: crlf\r\ndistributed: true\r\n") +
      rec("off", "name: off\ndistributed: false\n");
    expect(parseSkillListOutput(out)).toEqual([
      { name: "stt", distributed: true },
      { name: "crlf", distributed: true },
      { name: "off" },
    ]);
  });

  it("flags for-people and needs-phone only on distributed skills", () => {
    const out =
      rec("cleanup", "name: cleanup\ndistributed: true\nfor-people: true\n") +
      rec("call-me", "name: call-me\r\ndistributed: true\r\nfor-people: true\r\nneeds-phone: true\r\n") +
      rec("mine", "name: mine\nfor-people: true\nneeds-phone: true\n");
    expect(parseSkillListOutput(out)).toEqual([
      { name: "cleanup", distributed: true, forPeople: true },
      { name: "call-me", distributed: true, forPeople: true, needsPhone: true },
      { name: "mine" },
    ]);
  });
});

describe("skillsForCaller", () => {
  const HOST: ListedSkill[] = [
    { name: "build" },
    { name: "id", distributed: true },
    { name: "cleanup", distributed: true, forPeople: true },
    { name: "call-me", distributed: true, forPeople: true, needsPhone: true },
  ];
  const names = (l: ListedSkill[]) => l.map((s) => s.name);
  const none = new Set<string>();

  it("everyone gets their own skills and the for-people ones; machinery stays out", () => {
    expect(names(skillsForCaller(HOST, { adminFullView: false, hasPhone: true, switchedOff: none }))).toEqual([
      "build",
      "cleanup",
      "call-me",
    ]);
  });

  it("an admin asking for the full view also gets the machinery", () => {
    expect(names(skillsForCaller(HOST, { adminFullView: true, hasPhone: true, switchedOff: none }))).toEqual([
      "build",
      "id",
      "cleanup",
      "call-me",
    ]);
  });

  it("a phone-only skill is left out for someone without a number, admin or not", () => {
    for (const adminFullView of [false, true]) {
      expect(names(skillsForCaller(HOST, { adminFullView, hasPhone: false, switchedOff: none }))).not.toContain(
        "call-me",
      );
    }
  });

  it("marks the ones this person switched off, and only for-people ones", () => {
    const out = skillsForCaller(HOST, {
      adminFullView: false,
      hasPhone: true,
      switchedOff: new Set(["cleanup", "build"]),
    });
    expect(out.find((s) => s.name === "cleanup")?.offForYou).toBe(true);
    expect(out.find((s) => s.name === "build")?.offForYou).toBeUndefined();
    expect(out.find((s) => s.name === "call-me")?.offForYou).toBeUndefined();
  });
});
