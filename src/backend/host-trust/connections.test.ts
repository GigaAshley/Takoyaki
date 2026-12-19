/**
 * End to end against a real SSH server in the test: the background
 * connection path (connectOneShot) ties an entry to the machine on first
 * sight, keeps connecting while the key stays, refuses once the box shows
 * another key, and connects again once an admin accepts it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database/db/index.js", () => ({ getSqlite: () => sqlite }));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn(() => Promise.resolve()) },
}));

import Database from "better-sqlite3";
import ssh2 from "ssh2";
import type { AddressInfo } from "node:net";
import { testHostKey } from "./test-host-key.js";
import { applyMachineIdSchema } from "../database/db/machine-id-migration.js";
import { connectOneShot } from "../ssh/ssh-one-shot.js";
import { acceptPendingKey, applyHostTrustSchema, listMachines, machineOfEntry } from "./machines.js";
import { HostKeyRefusedError, KEY_CHANGED_MESSAGE } from "./verify.js";

const { Server } = ssh2;

let sqlite: Database.Database;
let server: InstanceType<typeof Server> | null = null;

function hostKey(): string {
  return testHostKey();
}

async function startServer(key: string): Promise<number> {
  server = new Server({ hostKeys: [key] }, (client) => {
    client.on("authentication", (ctx) => (ctx.method === "password" && ctx.password === "pw" ? ctx.accept() : ctx.reject()));
    client.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function stopServer(): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
}

function entry(port: number): number {
  return Number(
    sqlite.prepare("INSERT INTO ssh_data (user_id, ip, port) VALUES ('ana', '127.0.0.1', ?)").run(port).lastInsertRowid,
  );
}

function connect(id: number, port: number) {
  return connectOneShot({ id, ip: "127.0.0.1", port, username: "ana", authType: "password", password: "pw" }, 5_000);
}

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(
    "CREATE TABLE ssh_data (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, ip TEXT NOT NULL, port INTEGER NOT NULL, host_key_fingerprint TEXT, host_key_type TEXT)",
  );
  applyMachineIdSchema(sqlite);
  applyHostTrustSchema(sqlite);
});

afterEach(async () => {
  await stopServer();
  sqlite.close();
});

describe("background connections check the machine's key", () => {
  it("ties on first sight, refuses a changed key, and connects again once it's accepted", async () => {
    const port = await startServer(hostKey());
    const e = entry(port);

    const first = await connect(e, port);
    first.end();
    expect(machineOfEntry(sqlite, e)).toBe(String(e));

    const again = await connect(e, port);
    again.end();

    // The box is reinstalled: same address, new key.
    await stopServer();
    await startServer(hostKey()).then((p) => expect(p).toBeGreaterThan(0));
    const newPort = (server!.address() as AddressInfo).port;
    sqlite.prepare("UPDATE ssh_data SET port = ? WHERE id = ?").run(newPort, e);
    // Re-pointing unties it; tie it to the old machine again to model a key change at one address.
    sqlite.prepare("UPDATE ssh_data SET key_machine_id = ? WHERE id = ?").run(e, e);

    const refused = await connect(e, newPort).then(
      () => null,
      (err: unknown) => err,
    );
    expect(refused).toBeInstanceOf(HostKeyRefusedError);
    expect((refused as Error).message).toBe(KEY_CHANGED_MESSAGE);
    expect(listMachines(sqlite)[0].pending?.entryIds).toEqual([e]);

    expect(acceptPendingKey(sqlite, e, listMachines(sqlite)[0].pending!.keyHex).accepted).toBe(true);
    const back = await connect(e, newPort);
    back.end();
  });

  it("a wrong password doesn't stop the entry being tied to the machine", async () => {
    const port = await startServer(hostKey());
    const e = entry(port);
    const err = await connectOneShot(
      { id: e, ip: "127.0.0.1", port, username: "ana", authType: "password", password: "wrong" },
      5_000,
    ).then(
      () => null,
      (x: unknown) => x,
    );
    expect(err).toBeInstanceOf(Error);
    expect(machineOfEntry(sqlite, e)).toBe(String(e));
  });
});
