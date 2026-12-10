import { describe, it, expect } from "vitest";
import { reservedNameCheck } from "./production.js";
import { FLEET_SUBSTRATE_CATALOG } from "../distributor/catalog.js";
import { RETIRED_SUBSTRATE_DIRS } from "../distributor/run-bootstrap.js";

describe("reservedNameCheck", () => {
  const isReserved = reservedNameCheck(
    FLEET_SUBSTRATE_CATALOG.map((row) => row.installPath),
    RETIRED_SUBSTRATE_DIRS,
  );

  it("reserves the skills the app ships, read from their fleet-folder install paths", () => {
    for (const name of ["id", "agent-relay", "app-development", "notify-me", "desktop"]) {
      expect(isReserved("skill", name), name).toBe(true);
    }
  });

  it("reserves retired skill folders, in either skills folder", () => {
    expect(isReserved("skill", "role")).toBe(true);
    expect(reservedNameCheck([], ["fleet/skills/old"])("skill", "old")).toBe(true);
  });

  it("leaves other names, and roles, free", () => {
    expect(isReserved("skill", "my-own-skill")).toBe(false);
    expect(isReserved("role", "id")).toBe(false);
    expect(reservedNameCheck(["~/fleet/skills/x/SKILL.md"], [])("skill", "x")).toBe(true);
    expect(reservedNameCheck(["~/.local/bin/x"], [])("skill", "x")).toBe(false);
  });
});
