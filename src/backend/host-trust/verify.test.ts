import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../database/db/index.js", () => ({ getSqlite: () => sqlite }));
vi.mock("../utils/database-save-trigger.js", () => ({
  DatabaseSaveTrigger: { triggerSave: vi.fn(), forceSave: vi.fn(() => Promise.resolve()) },
}));
vi.mock("../utils/logger.js", () => ({
  sshLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import Database from "better-sqlite3";
import { applyMachineIdSchema } from "../database/db/machine-id-migration.js";
import { applyHostTrustSchema, machineOfEntry } from "./machines.js";
import {
  HostKeyRefusedError,
  KEY_CHANGED_MESSAGE,
  hostKeyVerifier,
  isHostKeyRejection,
  isKeyChangedError,
  judgeKey,
  keyFromBuffer,
  type VerifyOutcome,
} from "./verify.js";

let sqlite: Database.Database;

/** An SSH public key blob: string type, then key bytes. */
function blob(type: string, body: string): Buffer {
  const t = Buffer.from(type);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(t.length);
  return Buffer.concat([len, t, Buffer.from(body)]);
}

const KEY_A = blob("ssh-ed25519", "box-a");
const KEY_B = blob("ssh-ed25519", "box-b");

function entry(ip: string): number {
  return Number(sqlite.prepare("INSERT INTO ssh_data (user_id, ip, port) VALUES ('u', ?, 22)").run(ip).lastInsertRowid);
}

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(
    "CREATE TABLE ssh_data (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT, ip TEXT NOT NULL, port INTEGER NOT NULL, host_key_fingerprint TEXT, host_key_type TEXT)",
  );
  applyMachineIdSchema(sqlite);
  applyHostTrustSchema(sqlite);
});
afterEach(() => sqlite.close());

describe("keyFromBuffer", () => {
  it("reads the key type from the blob", () => {
    expect(keyFromBuffer(KEY_A)).toEqual({ keyType: "ssh-ed25519", keyHex: KEY_A.toString("hex") });
    expect(keyFromBuffer(Buffer.from([1, 2])).keyType).toBe("unknown");
  });
});

describe("judgeKey — every connection's check", () => {
  it("ties a new entry, then lets the same key through", () => {
    const e = entry("10.0.0.1");
    const t = { hostId: e, ip: "10.0.0.1", port: 22, purpose: "test" };
    expect(judgeKey(t, KEY_A)).toEqual({ ok: true });
    expect(machineOfEntry(sqlite, e)).toBe(String(e));
    expect(judgeKey(t, KEY_A)).toEqual({ ok: true });
  });

  it("refuses a different key with the reason", () => {
    const e = entry("10.0.0.1");
    const t = { hostId: e, ip: "10.0.0.1", port: 22, purpose: "test" };
    judgeKey(t, KEY_A);
    const v = judgeKey(t, KEY_B);
    expect(v.ok).toBe(false);
    expect(v.refused).toBeInstanceOf(HostKeyRefusedError);
    expect(v.refused?.message).toBe(KEY_CHANGED_MESSAGE);
    expect(v.refused?.reason).toBe("changed");
  });

  it("lets a connection with no entry behind it through without remembering anything", () => {
    expect(judgeKey({ hostId: null, ip: "10.0.0.9", port: 22, purpose: "quick-connect" }, KEY_A)).toEqual({ ok: true });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM host_machines").get()).toEqual({ n: 0 });
  });

  it("refuses when the check itself can't run", () => {
    sqlite.exec("DROP TABLE host_machines");
    const e = entry("10.0.0.1");
    expect(judgeKey({ hostId: e, ip: "10.0.0.1", port: 22, purpose: "test" }, KEY_A)).toEqual({ ok: false });
  });
});

describe("hostKeyVerifier — what ssh2 is handed", () => {
  it("answers through the callback and records why it refused", () => {
    const e = entry("10.0.0.1");
    const outcome: VerifyOutcome = {};
    const verify = hostKeyVerifier({ hostId: e, ip: "10.0.0.1", port: 22, purpose: "test" }, outcome);
    const answers: boolean[] = [];
    verify(KEY_A, (ok) => answers.push(ok));
    verify(KEY_B, (ok) => answers.push(ok));
    expect(answers).toEqual([true, false]);
    expect(outcome.refused?.reason).toBe("changed");
  });
});

describe("telling a key refusal apart", () => {
  it("recognises ssh2's refusal and ours, however it was passed on", () => {
    expect(isHostKeyRejection(new Error("Host denied (verification failed)"))).toBe(true);
    expect(isHostKeyRejection(new Error("All configured authentication methods failed"))).toBe(false);
    expect(isKeyChangedError(new HostKeyRefusedError("changed", 1))).toBe(true);
    expect(isKeyChangedError(new Error(`list failed: ${KEY_CHANGED_MESSAGE}`))).toBe(true);
    expect(isKeyChangedError(new Error("timeout"))).toBe(false);
  });
});
