/**
 * userHasRegisteredHost — runs the real drizzle query against an in-memory
 * SQLite `ssh_data` table (only the columns the query touches).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

let drizzleInstance: ReturnType<typeof drizzle>;

vi.mock("../../../database/db/index.js", () => ({
  getDb: () => drizzleInstance,
}));

import { userHasRegisteredHost } from "./lookup.js";

beforeEach(() => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE ssh_data (
      id INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL,
      ip TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT NOT NULL,
      machine_id INTEGER,
      key_machine_id INTEGER
    );
  `);
  const insert = sqlite.prepare(
    "INSERT INTO ssh_data (id, user_id, ip, port, username, machine_id, key_machine_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  // key_machine_id: the machine each entry reached, by its SSH key (host-trust/).
  insert.run(1, "alice", "10.0.0.5", 22, "agent", 1, 1); // alice's box
  insert.run(2, "bob", "10.0.0.5", 22, "agent", 1, 1); // bob has the same box
  insert.run(3, "bob", "10.0.0.9", 22, "agent", 3, 3); // bob-only box
  insert.run(4, "carol", "10.0.0.9", 2222, "agent", 4, 4); // same ip, different port: another box
  insert.run(5, "dave", "10.0.0.9", 22, "other", 3, null); // same address, never connected
  insert.run(6, "erin", "192.168.1.9", 22, "root", 6, 3); // bob's box by another address and login
  drizzleInstance = drizzle(sqlite);
});

describe("userHasRegisteredHost", () => {
  it("allows the owner of the origin host row", async () => {
    expect(await userHasRegisteredHost("alice", 1)).toBe(true);
  });

  it("allows a user with their own entry for the same machine", async () => {
    expect(await userHasRegisteredHost("bob", 1)).toBe(true);
    expect(await userHasRegisteredHost("alice", 2)).toBe(true);
  });

  it("rejects a user who has no entry for the machine", async () => {
    expect(await userHasRegisteredHost("alice", 3)).toBe(false);
    expect(await userHasRegisteredHost("carol", 3)).toBe(false);
  });

  it("an entry that never connected counts for nothing, whatever address it names", async () => {
    expect(await userHasRegisteredHost("dave", 3)).toBe(false);
    expect(await userHasRegisteredHost("bob", 5)).toBe(false);
    expect(await userHasRegisteredHost("dave", 5)).toBe(false);
  });

  it("the machine is its key, whatever address or login the entry uses", async () => {
    expect(await userHasRegisteredHost("erin", 3)).toBe(true);
    expect(await userHasRegisteredHost("bob", 6)).toBe(true);
  });

  it("rejects when the origin host row does not exist", async () => {
    expect(await userHasRegisteredHost("alice", 999)).toBe(false);
  });
});
