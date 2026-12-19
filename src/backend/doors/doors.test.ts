/**
 * Doors end to end against a real SSH server in the test, standing in for a
 * machine: Takoyaki opens a door on its key-checked connection, the "machine"
 * connects to the door, and a relay request arrives at a fake relay with the
 * door key and the machine's number on it (and any lines the machine tried
 * to add itself stripped). Service calls through the door are that machine's.
 * A cut-off or untied machine gets no door; a changed key closes nothing open
 * but opens nothing new; a door that drops comes back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database/db/index.js", () => ({ getSqlite: () => sqlite }));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn(() => Promise.resolve()) },
}));

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import ssh2 from "ssh2";
import { applyMachineIdSchema } from "../database/db/machine-id-migration.js";
import {
  applyHostTrustSchema,
  checkEntryKey,
  cutOffMachineIds,
  machineOfEntry,
  machinesWithWaitingKey,
  setCutOff,
} from "../host-trust/machines.js";
import { testHostKey } from "../host-trust/test-host-key.js";
import { connectOneShot } from "../ssh/ssh-one-shot.js";
import { createDoorManager, DOOR_PORT, type DoorHost, type DoorManager } from "./door-manager.js";
import { doorMachineOf, relayHeaders, startDoorServer, type DoorServer } from "./door-server.js";

const { Server } = ssh2;
const KEY = "the-door-key";

let sqlite: Database.Database;
let ssh: InstanceType<typeof Server> | null = null;
let sshPort = 0;
/** The machine side of each forwarded door: lets the test "connect to the door". */
let machineSide: ssh2.Connection | null = null;
let forwardRequests: Array<{ bindAddr: string; bindPort: number }> = [];
let refuseForwards = false;
let relay: http.Server;
let relayPort = 0;
let relaySaw: http.IncomingHttpHeaders[] = [];
let server: DoorServer;
let manager: DoorManager | null = null;
let setups: string[] = [];

async function startSsh(hostKey: string): Promise<void> {
  ssh = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on("authentication", (ctx) => (ctx.method === "password" && ctx.password === "pw" ? ctx.accept() : ctx.reject()));
    client.on("ready", () => {
      client.on("request", (accept, reject, name, info) => {
        if (name !== "tcpip-forward" || refuseForwards) return reject?.();
        forwardRequests.push({ bindAddr: info.bindAddr, bindPort: info.bindPort });
        machineSide = client;
        accept?.();
      });
    });
    client.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => ssh!.listen(sshPort, "127.0.0.1", resolve));
  sshPort = (ssh.address() as AddressInfo).port;
}

async function stopSsh(): Promise<void> {
  if (!ssh) return;
  const s = ssh;
  ssh = null;
  machineSide = null;
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

/** A program on the machine sends one raw HTTP request to the door and reads the answer. */
async function throughDoor(request: string): Promise<string> {
  const side = machineSide;
  if (!side) throw new Error("no door open");
  return new Promise((resolve, reject) => {
    side.forwardOut("127.0.0.1", DOOR_PORT, "127.0.0.1", 50000, (err, stream) => {
      if (err) return reject(err);
      let out = "";
      stream.on("data", (d: Buffer) => (out += d.toString()));
      stream.on("close", () => resolve(out));
      stream.write(request);
    });
  });
}

function entry(ip = "127.0.0.1"): number {
  return Number(sqlite.prepare("INSERT INTO ssh_data (user_id, ip, port) VALUES ('ana', ?, ?)").run(ip, sshPort).lastInsertRowid);
}

function hostsNow(): DoorHost[] {
  const rows = sqlite.prepare("SELECT id, key_machine_id FROM ssh_data ORDER BY id").all() as Array<{ id: number; key_machine_id: number | null }>;
  return rows.map((r) => ({
    id: String(r.id),
    name: `host ${r.id}`,
    keyMachineId: r.key_machine_id === null ? null : String(r.key_machine_id),
    _connDetails: { id: r.id, ip: "127.0.0.1", port: sshPort, username: "ana", authType: "password", password: "pw" },
  }));
}

function makeManager(): DoorManager {
  let now = 0;
  return createDoorManager({
    listHosts: async () => hostsNow(),
    cutOff: async () => cutOffMachineIds(sqlite),
    waitingKey: async () => machinesWithWaitingKey(sqlite),
    machineOfEntry: async (id) => machineOfEntry(sqlite, id),
    connect: (d) => connectOneShot(d as Parameters<typeof connectOneShot>[0], 5_000),
    take: (stream, machineId) => server.take(stream, machineId),
    setUpMachine: async (_c, host) => {
      setups.push(host.id);
    },
    now: () => (now += 60 * 60_000), // every pass is past any back-off
  });
}

beforeEach(async () => {
  forwardRequests = [];
  refuseForwards = false;
  setups = [];
  relaySaw = [];
  sqlite = new Database(":memory:");
  sqlite.exec(
    "CREATE TABLE ssh_data (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, ip TEXT NOT NULL, port INTEGER NOT NULL, host_key_fingerprint TEXT, host_key_type TEXT)",
  );
  applyMachineIdSchema(sqlite);
  applyHostTrustSchema(sqlite);
  relay = http.createServer((req, res) => {
    relaySaw.push(req.headers);
    let body = "";
    let bytes = 0;
    req.on("data", (d: Buffer) => {
      bytes += d.length;
      if (bytes <= 1024) body += d;
    });
    req.on("end", () => {
      const answer = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ path: req.url, method: req.method, body: bytes <= 1024 ? body : `${bytes} bytes` }));
      };
      // A long wait for new messages: the relay holds the request before answering.
      if (req.url?.startsWith("/_matrix/client/v3/sync")) setTimeout(answer, 1_000);
      else answer();
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  relayPort = (relay.address() as AddressInfo).port;
  const services = express.Router();
  services.get("/v1/who", (req, res) => res.json({ machine: doorMachineOf(req) }));
  server = await startDoorServer({
    relayBase: async () => `http://127.0.0.1:${relayPort}`,
    doorKey: async () => KEY,
    doorPort: DOOR_PORT,
    servicesRouter: services,
  });
  sshPort = 0;
  await startSsh(testHostKey());
});

afterEach(async () => {
  await manager?.stop();
  manager = null;
  await stopSsh();
  await server.close();
  await new Promise<void>((resolve) => relay.close(() => resolve()));
  sqlite.close();
});

describe("doors", () => {
  it("a relay request through the door reaches the relay labelled with the machine; the machine's own labels are dropped", async () => {
    const e = entry();
    // The machine was tied to its key by an earlier connection (host trust).
    const first = await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000);
    first.end();
    expect(machineOfEntry(sqlite, e)).toBe(String(e));

    manager = makeManager();
    await manager.soon();
    expect(forwardRequests).toEqual([{ bindAddr: "127.0.0.1", bindPort: DOOR_PORT }]);
    expect(manager.status().map((d) => d.machineId)).toEqual([String(e)]);
    expect(setups).toEqual([String(e)]);

    const answer = await throughDoor(
      "POST /_matrix/client/v3/rooms/x/send HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nX-Takoyaki-Machine: 999\r\nX-Takoyaki-Door-Key: forged\r\n" +
        "Content-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"hi\":true}",
    );
    expect(answer).toContain("200 OK");
    expect(answer).toContain('"path":"/_matrix/client/v3/rooms/x/send"');
    expect(answer).toContain('"body":"{\\"hi\\":true}"');
    expect(relaySaw).toHaveLength(1);
    expect(relaySaw[0]["x-takoyaki-machine"]).toBe(String(e));
    expect(relaySaw[0]["x-takoyaki-door-key"]).toBe(KEY);
  });

  it("a service call through the door is that machine's; anything else is 404", async () => {
    const e = entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    manager = makeManager();
    await manager.soon();
    const who = await throughDoor("GET /agent-services/v1/who HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nX-Fleet-Service: 1\r\nConnection: close\r\n\r\n");
    expect(who).toContain(`{"machine":"${e}"}`);
    const other = await throughDoor("GET /users/me HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nConnection: close\r\n\r\n");
    expect(other).toContain("404");
  });

  it("web pages can't use the door: another host name, a browser's lines, or a service call without the command's line", async () => {
    entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    manager = makeManager();
    await manager.soon();
    const rebound = await throughDoor("GET /_matrix/client/v3/account/whoami HTTP/1.1\r\nHost: evil.example:38008\r\nConnection: close\r\n\r\n");
    expect(rebound).toContain("403");
    const page = await throughDoor(
      "POST /agent-services/v1/jobs/x HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nOrigin: https://evil.example\r\nX-Fleet-Service: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    expect(page).toContain("403");
    const navigation = await throughDoor(
      "GET /_matrix/client/v3/sync HTTP/1.1\r\nHost: localhost:38008\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n",
    );
    expect(navigation).toContain("403");
    const bare = await throughDoor("GET /agent-services/v1/who HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nConnection: close\r\n\r\n");
    expect(bare).toContain("403");
    expect(bare).toContain("service command");
    expect(relaySaw).toEqual([]);
  });

  it("an entry not yet tied to a machine gets no door", async () => {
    entry();
    manager = makeManager();
    await manager.soon();
    expect(forwardRequests).toEqual([]);
    expect(manager.status()).toEqual([]);
    expect(manager.doorOf("1")).toBeNull();
  });

  it("a cut-off machine gets no door, and cutting one off closes its door", async () => {
    const e = entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    setCutOff(sqlite, e, true, "ann");
    manager = makeManager();
    await manager.soon();
    expect(manager.status()).toEqual([]);
    expect(manager.doorOf(String(e))).toBeNull();
    setCutOff(sqlite, e, false, null);
    await manager.soon();
    expect(manager.status()).toHaveLength(1);
    setCutOff(sqlite, e, true, "ann");
    await manager.soon();
    expect(manager.status()).toEqual([]);
  });

  it("several entries for one machine share its one door", async () => {
    const a = entry();
    const b = entry("localhost");
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(a, b);
    manager = makeManager();
    await manager.soon();
    expect(forwardRequests).toHaveLength(1);
    expect(manager.status()).toEqual([expect.objectContaining({ machineId: String(a), entryId: String(a) })]);
  });

  it("a machine showing a changed key gets no door", async () => {
    const e = entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    await stopSsh();
    await startSsh(testHostKey());
    manager = makeManager();
    await manager.soon();
    expect(forwardRequests).toEqual([]);
    expect(manager.status()).toEqual([]);
    expect(checkEntryKey(sqlite, e, { keyType: "ssh-ed25519", keyHex: "00" }).verdict).toBe("changed");
  });

  it("an open door closes when a changed key starts waiting for an admin", async () => {
    const e = entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    manager = makeManager();
    await manager.soon();
    expect(manager.status()).toHaveLength(1);
    // Another entry for the box sees a different key.
    expect(checkEntryKey(sqlite, e, { keyType: "ssh-ed25519", keyHex: "00" }).verdict).toBe("changed");
    await manager.soon();
    expect(manager.status()).toEqual([]);
  });

  it("if one entry for a machine can't get in, the next one is tried", async () => {
    const a = entry();
    const b = entry("localhost");
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(a, b);
    const base = makeManager();
    manager = createDoorManager({
      listHosts: async () =>
        hostsNow().map((h) => (h.id === String(a) ? { ...h, _connDetails: { ...h._connDetails, password: "wrong" } } : h)),
      cutOff: async () => new Set(),
      waitingKey: async () => new Set(),
      machineOfEntry: async (id) => machineOfEntry(sqlite, id),
      connect: (d) => connectOneShot(d as Parameters<typeof connectOneShot>[0], 5_000),
      take: (stream, machineId) => server.take(stream, machineId),
      setUpMachine: async () => undefined,
      now: () => Date.now(),
    });
    await base.stop();
    await manager.soon();
    expect(manager.status()).toEqual([expect.objectContaining({ machineId: String(a), entryId: String(b) })]);
  });

  it("a refused door is tried again, and a dropped one comes back", async () => {
    const e = entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    refuseForwards = true;
    manager = makeManager();
    await manager.soon();
    expect(manager.status()).toEqual([]);
    expect(manager.doorOf(String(e))).toMatchObject({ state: "closed", trouble: expect.any(String), nextTryAt: expect.any(Number) });
    refuseForwards = false;
    await manager.soon();
    expect(manager.status()).toHaveLength(1);
    expect(manager.doorOf(String(e))).toMatchObject({ state: "open", since: expect.any(Number) });
    // The machine drops the connection.
    machineSide!.end();
    await vi.waitFor(() => expect(manager!.status()).toEqual([]));
    await manager.soon();
    expect(manager.status().map((d) => d.machineId)).toEqual([String(e)]);
  });
});

describe("doors under load", () => {
  it("one door carries 50 long waits for new messages and a 5 MB upload at once", async () => {
    const e = entry();
    (await connectOneShot(hostsNow()[0]._connDetails as Parameters<typeof connectOneShot>[0], 5_000)).end();
    manager = makeManager();
    await manager.soon();
    const big = "x".repeat(5 * 1024 * 1024);
    const t0 = Date.now();
    const answers = await Promise.all([
      ...Array.from({ length: 50 }, (_, i) =>
        throughDoor(`GET /_matrix/client/v3/sync?since=${i}&timeout=30000 HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nConnection: close\r\n\r\n`),
      ),
      throughDoor(
        `POST /_matrix/media/v3/upload HTTP/1.1\r\nHost: 127.0.0.1:38008\r\nContent-Type: application/octet-stream\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n${big}`,
      ),
    ]);
    // Held side by side, not one after another (each wait takes a second at the relay).
    expect(Date.now() - t0).toBeLessThan(15_000);
    for (let i = 0; i < 50; i++) expect(answers[i]).toContain(`since=${i}&timeout=30000`);
    expect(answers[50]).toContain(`"body":"${big.length} bytes"`);
    expect(relaySaw.every((h) => h["x-takoyaki-machine"] === String(e))).toBe(true);
  }, 60_000);
});

describe("relayHeaders", () => {
  it("drops door lines in any case and hop-by-hop headers, keeps the rest, and adds Takoyaki's", () => {
    const out = relayHeaders(
      { "x-takoyaki-machine": "9", "X-TAKOYAKI-DOOR-KEY": "forged", authorization: "Bearer t", connection: "keep-alive", host: "127.0.0.1:38008" } as never,
      KEY,
      "4",
      "matrix:8008",
    );
    expect(out).toEqual({ authorization: "Bearer t", host: "matrix:8008", "x-takoyaki-door-key": KEY, "x-takoyaki-machine": "4" });
  });
});
