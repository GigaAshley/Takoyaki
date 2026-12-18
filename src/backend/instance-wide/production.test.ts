import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localChannel, reservedNameCheck } from "./production.js";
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

describe("localChannel time limit", () => {
  it("stops the whole pipeline when the limit runs out, not just the shell", async () => {
    const pidFile = path.join(os.tmpdir(), `iw-local-${process.pid}-${Date.now()}`);
    const t0 = Date.now();
    const out = await localChannel().exec(`sleep 30 & echo $! > ${pidFile}; wait`, undefined, { timeoutMs: 300 });
    expect(out).toBeNull();
    expect(Date.now() - t0).toBeLessThan(5_000);
    const pid = Number(fs.readFileSync(pidFile, "utf-8").trim());
    fs.rmSync(pidFile, { force: true });
    await new Promise((r) => setTimeout(r, 200));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(pid, "SIGKILL");
    expect(alive).toBe(false);
  });

  it("returns output as before when the command finishes in time", async () => {
    expect(await localChannel().exec("echo hi", undefined, { timeoutMs: 5_000 })).toBe("hi");
  });
});
