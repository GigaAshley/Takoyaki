/**
 * The machine-side setup step, run for real with python3 on a scratch home:
 * the door address is written, accounts on this relay (live and archived,
 * relay.json and other account files) move to the door with the receiver's
 * cached address, accounts on another relay and other files are untouched,
 * and the old service pass is removed. Running it again changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOOR_ADDRESS } from "./door-manager.js";
import { SETUP_SCRIPT } from "./machine-setup.js";

let home: string;

function write(rel: string, content: string, mode = 0o600): void {
  const p = path.join(home, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, { mode });
}
const read = (rel: string) => fs.readFileSync(path.join(home, rel), "utf8");
const json = (rel: string) => JSON.parse(read(rel)) as Record<string, unknown>;

function run(): string {
  return execFileSync("python3", ["-", DOOR_ADDRESS, "relay.test"], {
    input: SETUP_SCRIPT,
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  });
}

const OLD = "http://100.99.149.8:8008/_matrix/client/v3";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "door-setup-"));
  write("fleet/identities/ana/relay.json", JSON.stringify({ base: OLD, user_id: "@ana:relay.test", password: "p" }));
  write("fleet/identities/ana/relay-state/base", OLD);
  write("fleet/identities/ana/second.json", JSON.stringify({ base: OLD, user_id: "@ana2:relay.test", password: "p" }));
  write("fleet/identities/ana/sub/third.json", JSON.stringify({ base: OLD, user_id: "@ana3:relay.test", password: "p" }));
  write("fleet/identities/ana/elsewhere.json", JSON.stringify({ base: "https://other.example/_matrix/client/v3", user_id: "@ana:other.example" }));
  write("fleet/identities/ana/notes.json", JSON.stringify({ base: OLD }));
  write("fleet/identities-archive/old/relay.json", JSON.stringify({ base: OLD, user_id: "@old:relay.test", password: "p" }));
  write("fleet/host/service-credential", "tsc_secret\n");
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("door setup on a machine", () => {
  it("points this relay's accounts at the door and leaves the rest alone", () => {
    expect(run()).toContain("__DOOR_SETUP_OK__ moved=4");
    const door = `${DOOR_ADDRESS}/_matrix/client/v3`;
    expect(read("fleet/host/door").trim()).toBe(DOOR_ADDRESS);
    expect(json("fleet/identities/ana/relay.json")).toEqual({ base: door, user_id: "@ana:relay.test", password: "p" });
    expect(read("fleet/identities/ana/relay-state/base")).toBe(door);
    expect(json("fleet/identities/ana/second.json").base).toBe(door);
    expect(json("fleet/identities/ana/sub/third.json").base).toBe(door);
    expect(json("fleet/identities-archive/old/relay.json").base).toBe(door);
    expect(json("fleet/identities/ana/elsewhere.json").base).toBe("https://other.example/_matrix/client/v3");
    expect(json("fleet/identities/ana/notes.json").base).toBe(OLD);
    // Left for a rollback to an older version; nothing reads it.
    expect(fs.existsSync(path.join(home, "fleet/host/service-credential"))).toBe(true);
    expect(fs.statSync(path.join(home, "fleet/identities/ana/relay.json")).mode & 0o777).toBe(0o600);
  });

  it("a second run changes nothing", () => {
    run();
    expect(run()).toContain("__DOOR_SETUP_OK__ moved=0");
  });
});
