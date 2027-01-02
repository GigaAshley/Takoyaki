/**
 * host-user-counter.db.test.ts — isHostMultiUser's queries against a real
 * in-memory SQLite (the sibling test mocks the query builder, so it can't
 * catch a wrong condition). It must count a machine's people the way the
 * people list does (machine-people.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../database/db/index.js", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("./logger.js", () => ({
  systemLogger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import * as schema from "../database/db/schema.js";
import { isHostMultiUser } from "./host-user-counter.js";
import { listMachinePeople } from "../distributor/machine-people.js";

let sqlite: InstanceType<typeof Database>;
let database: ReturnType<typeof drizzle<typeof schema>>;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, mxid TEXT, time_zone TEXT, display_name TEXT, is_admin INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE ssh_data (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL, ip TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL, machine_id INTEGER);
  `);
  const users = sqlite.prepare("INSERT INTO users (id, username) VALUES (?, ?)");
  for (const [id, name] of [["u-amy", "amy"], ["u-ben", "ben"], ["u-cat", "cat"]] as const) users.run(id, name);
  const host = sqlite.prepare("INSERT INTO ssh_data VALUES (?, ?, ?, ?, ?, ?)");
  host.run(1, "u-amy", "box.example", 22, "agent", 1);
  host.run(2, "u-ben", " BOX.example ", 22, "agent", 1); // same login, typed differently
  host.run(3, "u-cat", "solo.example", 22, "agent", 3);
  host.run(4, "u-cat", "box.example", 22, "other", 1); // same box, another login's home
  database = drizzle(sqlite, { schema });
  h.db = database;
});

afterEach(() => sqlite.close());

describe("isHostMultiUser (real SQLite)", () => {
  it("counts a person who typed the machine's address with other capitals", async () => {
    expect(await isHostMultiUser(1)).toBe(true);
    expect(await isHostMultiUser(2)).toBe(true);
  });

  it("agrees with the people list for every row", async () => {
    for (const id of [1, 2, 3, 4]) {
      const people = (await listMachinePeople(id, database)) ?? [];
      expect(await isHostMultiUser(id)).toBe(people.length > 1);
    }
  });

  it("is false for a machine with one person, and for an unknown row", async () => {
    expect(await isHostMultiUser(3)).toBe(false);
    expect(await isHostMultiUser(99)).toBe(false);
  });
});
