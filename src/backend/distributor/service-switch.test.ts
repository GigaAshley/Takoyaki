/**
 * An agent service's skill and helper reach only the machines it is
 * switched on for: catalogForMachine withdraws the rest, and both sweeps
 * (over SSH and the local one) remove a withdrawn file.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

vi.mock("./log-tags.js", () => ({
  logSweepResult: vi.fn(),
  logItemChanged: vi.fn(),
  logItemFailed: vi.fn(),
  logSweepHookError: vi.fn(),
}));
vi.mock("./run-bootstrap.js", () => ({
  runBootstrapForHost: vi.fn(async () => ({ rolesKeyMigrationOk: true, roleSkillsMigrationOk: true })),
}));
vi.mock("../utils/logger.js", () => {
  const stub = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), debug: vi.fn() };
  return { sshLogger: stub, systemLogger: stub, databaseLogger: stub };
});

import type { SshChannel } from "../fleet-status/ssh-poll-orchestrator.js";
import type { BundledCatalogEntry, CatalogEntry } from "./catalog.js";
import { FLEET_SUBSTRATE_CATALOG } from "./catalog.js";
import { FULL_SUBSTRATE_CATALOG, catalogForMachine } from "./full-catalog.js";
import { runSweepForHost } from "./run-sweep.js";
import { installFleetSubstrateLocally } from "./local-fleet-install.js";
import { renderStandin } from "../utils/skill-standin.js";

const serviceRows = () =>
  FULL_SUBSTRATE_CATALOG.filter((r): r is BundledCatalogEntry => r.sourceKind === "bundled" && !!r.service);

describe("catalogForMachine", () => {
  it("withdraws the rows of every service not switched on, and leaves the rest alone", () => {
    const catalog = catalogForMachine(new Set(["image-gen"]));
    expect(catalog).toHaveLength(FULL_SUBSTRATE_CATALOG.length);
    const byPath = new Map(catalog.map((r) => [r.installPath, r]));
    for (const row of serviceRows()) {
      const got = byPath.get(row.installPath) as BundledCatalogEntry;
      expect(got.withdrawn ?? false).toBe(row.service !== "image-gen");
    }
    for (const row of FLEET_SUBSTRATE_CATALOG) {
      expect((byPath.get(row.installPath) as BundledCatalogEntry).withdrawn).toBeUndefined();
    }
  });

  it("with nothing switched on, every service's skill and helper are withdrawn", () => {
    const withdrawn = catalogForMachine(new Set()).filter(
      (r) => r.sourceKind === "bundled" && r.withdrawn,
    );
    expect(withdrawn.map((r) => r.installPath)).toEqual(serviceRows().map((r) => r.installPath));
    expect(withdrawn.map((r) => r.installPath)).toEqual(
      expect.arrayContaining([
        "~/fleet/skills/image-gen/SKILL.md",
        "~/.claude/skills/image-gen/SKILL.md",
        "~/.local/bin/agent-phone",
      ]),
    );
  });
});

const withdrawnRow: CatalogEntry = {
  slug: "image-gen-helper",
  sourceKind: "bundled",
  bundledPath: "/nonexistent/image-gen",
  installPath: "~/.local/bin/image-gen",
  restartHook: null,
  service: "image-gen",
  withdrawn: true,
};

const OURS = Buffer.from("#!/bin/sh\nours\n");
const ourBytes = async () => ({ bytes: OURS, mode: 0o755 });

// A switched-off service's skill stand-in: removed when it is the stand-in of
// our SKILL.md, byte for byte.
const SKILL_MD = "---\nname: image-gen\ndescription: Make images\n---\nbody\n";
const withdrawnStandin: CatalogEntry = {
  slug: "image-gen-skill-standin",
  sourceKind: "bundled",
  bundledPath: "/nonexistent/image-gen/SKILL.md",
  installPath: "~/.claude/skills/image-gen/SKILL.md",
  standin: "image-gen",
  restartHook: null,
  service: "image-gen",
  withdrawn: true,
};
const ourSkillMd = async () => ({ bytes: Buffer.from(SKILL_MD), mode: 0o644 });

/** A host whose file at the install path holds `content` (null: no file). */
function hostWith(content: string | Buffer | null) {
  const commands: string[] = [];
  const channel = {
    exec: vi.fn(async (cmd: string) => {
      commands.push(cmd);
      if (cmd.startsWith("base64")) return content === null ? "__READ_ENOENT__\n" : `${Buffer.from(content).toString("base64")}\n__READ_OK__\n`;
      return "__REMOVE_DID__\n";
    }),
  } as unknown as SshChannel;
  return { channel, commands };
}

describe("the SSH sweep", () => {
  it("removes a withdrawn file that is ours, from the user's home, without sudo", async () => {
    const h = hostWith(OURS);
    const result = await runSweepForHost(h.channel, { id: "2", name: "thenasty", username: "ubuntu" }, [withdrawnRow], { readBundledBytes: ourBytes });
    expect(result).toMatchObject({ itemsChecked: 1, itemsChanged: 1, itemsFailed: 0 });
    const rm = h.commands.filter((c) => !c.startsWith("base64"));
    expect(rm).toHaveLength(1);
    expect(rm[0]).toContain("~/'.local/bin/image-gen'");
    expect(rm[0]).not.toContain("sudo");
  });

  it("never removes a file of the same name that someone else put there", async () => {
    const h = hostWith("the user's own skill\n");
    const result = await runSweepForHost(h.channel, { id: "2", name: "workstation", username: "ubuntu" }, [withdrawnRow], { readBundledBytes: ourBytes });
    expect(result).toMatchObject({ itemsChanged: 0, itemsFailed: 0 });
    expect(h.commands.every((c) => c.startsWith("base64"))).toBe(true);
  });

  it("is quiet when the file was never there", async () => {
    const h = hostWith(null);
    const result = await runSweepForHost(h.channel, { id: "2", name: "thenasty", username: "ubuntu" }, [withdrawnRow], { readBundledBytes: ourBytes });
    expect(result).toMatchObject({ itemsChanged: 0, itemsFailed: 0 });
    expect(h.commands.every((c) => c.startsWith("base64"))).toBe(true);
  });
});

describe("a withdrawn skill's stand-in", () => {
  it("is removed over SSH when it is the stand-in of our SKILL.md", async () => {
    const h = hostWith(renderStandin("image-gen", SKILL_MD));
    const result = await runSweepForHost(h.channel, { id: "2", name: "thenasty", username: "ubuntu" }, [withdrawnStandin], { readBundledBytes: ourSkillMd });
    expect(result).toMatchObject({ itemsChanged: 1, itemsFailed: 0 });
    expect(h.commands.filter((c) => !c.startsWith("base64"))[0]).toContain("~/'.claude/skills/image-gen/SKILL.md'");
  });

  it("is kept over SSH when it is anything else (the user's own skill of that name)", async () => {
    const h = hostWith(SKILL_MD);
    const result = await runSweepForHost(h.channel, { id: "2", name: "thenasty", username: "ubuntu" }, [withdrawnStandin], { readBundledBytes: ourSkillMd });
    expect(result).toMatchObject({ itemsChanged: 0, itemsFailed: 0 });
    expect(h.commands.every((c) => c.startsWith("base64"))).toBe(true);
  });
});

describe("the local sweep", () => {
  let home: string | null = null;
  const saved = process.env.HOME_HOST_DIR;
  afterEach(() => {
    if (home) fs.rmSync(home, { recursive: true, force: true });
    home = null;
    if (saved === undefined) delete process.env.HOME_HOST_DIR;
    else process.env.HOME_HOST_DIR = saved;
  });

  it("removes a withdrawn file from this machine's home", async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "service-switch-"));
    process.env.HOME_HOST_DIR = home;
    const installed = path.join(home, ".local/bin/image-gen");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, OURS);
    const result = await installFleetSubstrateLocally({ id: "1", name: "t1000" }, [withdrawnRow], { readBundledBytes: ourBytes });
    expect(result).toMatchObject({ itemsChanged: 1, itemsFailed: 0 });
    expect(fs.existsSync(installed)).toBe(false);
  });

  it("removes a withdrawn skill's stand-in from this machine's home", async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "service-switch-"));
    process.env.HOME_HOST_DIR = home;
    const installed = path.join(home, ".claude/skills/image-gen/SKILL.md");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, renderStandin("image-gen", SKILL_MD));
    const result = await installFleetSubstrateLocally({ id: "1", name: "t1000" }, [withdrawnStandin], { readBundledBytes: ourSkillMd });
    expect(result).toMatchObject({ itemsChanged: 1, itemsFailed: 0 });
    expect(fs.existsSync(installed)).toBe(false);
  });

  it("keeps a file of the same name that isn't ours", async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "service-switch-"));
    process.env.HOME_HOST_DIR = home;
    const installed = path.join(home, ".local/bin/image-gen");
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(installed, "someone else's\n");
    const result = await installFleetSubstrateLocally({ id: "1", name: "t1000" }, [withdrawnRow], { readBundledBytes: ourBytes });
    expect(result).toMatchObject({ itemsChanged: 0, itemsFailed: 0 });
    expect(fs.readFileSync(installed, "utf8")).toBe("someone else's\n");
  });
});
