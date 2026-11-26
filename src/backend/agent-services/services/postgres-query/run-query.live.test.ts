/**
 * Against a real Postgres. Skipped unless both are set:
 *   POSTGRES_QUERY_TEST_ADMIN_URL        superuser login to a server with SSL on
 *   POSTGRES_QUERY_TEST_PLAIN_ADMIN_URL  superuser login to a server with SSL off
 * e.g. two throwaway `postgres:17` containers, one started with
 * `-c ssl=on -c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem
 *  -c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key`.
 */

import { describe, it, expect, beforeAll } from "vitest";
import pg from "pg";
import { runQuery, type QueryOutcome } from "./run-query.js";

const ADMIN = process.env.POSTGRES_QUERY_TEST_ADMIN_URL ?? "";
const PLAIN_ADMIN = process.env.POSTGRES_QUERY_TEST_PLAIN_ADMIN_URL ?? "";
const live = Boolean(ADMIN && PLAIN_ADMIN);

const as = (base: string, user: string, password: string) => {
  const u = new URL(base);
  u.username = user;
  u.password = password;
  return u.toString();
};

async function admin(base: string, sql: string) {
  const c = new pg.Client({
    connectionString: base,
    ssl: base === ADMIN ? { rejectUnauthorized: false } : false,
  });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

const run = (
  connectionString: string,
  query: string,
  rowCap = 10_000,
  timeLimitMs = 5_000,
) => runQuery({ connectionString, query, rowCap, timeLimitMs });

const expectFail = (o: QueryOutcome, code: string) => {
  expect(o.ok).toBe(false);
  if (o.ok === false) expect(o.code).toBe(code);
  return o as Extract<QueryOutcome, { ok: false }>;
};

describe.skipIf(!live)("postgres-query against a real Postgres", () => {
  let reader = "";
  let writer = "";
  let filer = "";

  beforeAll(async () => {
    await admin(
      ADMIN,
      `DROP TABLE IF EXISTS pq_claims;
       DO $$ BEGIN
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_reader') THEN CREATE ROLE pq_reader LOGIN PASSWORD 'readerpw'; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_writer') THEN CREATE ROLE pq_writer LOGIN PASSWORD 'writerpw'; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_filer') THEN CREATE ROLE pq_filer LOGIN PASSWORD 'filerpw' IN ROLE pg_read_server_files; END IF;
       END $$;
       CREATE TABLE pq_claims(id bigint PRIMARY KEY, amount numeric(12,2), note text, seen date, meta jsonb, ok boolean, ratio float8, big bigint);
       INSERT INTO pq_claims SELECT g, g * 1.25, CASE WHEN g = 1 THEN '' WHEN g = 2 THEN NULL ELSE 'n' || g END,
         date '2026-01-01' + g, jsonb_build_object('g', g), g % 2 = 0, g / 4.0, 9007199254740993 + g
         FROM generate_series(1, 250) g;
       GRANT SELECT ON pq_claims TO pq_reader;
       GRANT ALL ON pq_claims TO pq_writer;
       GRANT SELECT ON pq_claims TO pq_filer;`,
    );
    reader = as(ADMIN, "pq_reader", "readerpw");
    writer = as(ADMIN, "pq_writer", "writerpw");
    filer = as(ADMIN, "pq_filer", "filerpw");
  });

  it("answers with typed rows that keep their exact values", async () => {
    const o = await run(
      reader,
      "SELECT id, amount, note, seen, meta, ok, ratio, big FROM pq_claims WHERE id <= 3 ORDER BY id;",
    );
    if (o.ok !== true) throw new Error(JSON.stringify(o));
    expect(o.columns).toEqual([
      { name: "id", type: "bigint" },
      { name: "amount", type: "numeric(12,2)" },
      { name: "note", type: "text" },
      { name: "seen", type: "date" },
      { name: "meta", type: "jsonb" },
      { name: "ok", type: "boolean" },
      { name: "ratio", type: "double precision" },
      { name: "big", type: "bigint" },
    ]);
    expect(o.rows[0]).toEqual({
      id: "1",
      amount: "1.25",
      note: "",
      seen: "2026-01-02",
      meta: { g: 1 },
      ok: false,
      ratio: 0.25,
      big: "9007199254740994",
    });
    expect(o.rows[1].note).toBeNull();
    expect(o.truncated).toBe(false);
  });

  it("stops at the row cap and says so", async () => {
    const o = await run(reader, "SELECT id FROM pq_claims ORDER BY id", 100);
    if (o.ok !== true) throw new Error(JSON.stringify(o));
    expect(o.rows).toHaveLength(100);
    expect(o.truncated).toBe(true);
    const all = await run(reader, "SELECT id FROM pq_claims", 250);
    expect(all.ok === true && all.truncated).toBe(false);
  });

  it("explores with the catalog and runs statements a cursor can't hold", async () => {
    const t = await run(
      reader,
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'pq_claims' ORDER BY ordinal_position",
    );
    expect(t.ok === true && t.rows.map((r) => r.column_name)).toEqual([
      "id",
      "amount",
      "note",
      "seen",
      "meta",
      "ok",
      "ratio",
      "big",
    ]);
    const show = await run(reader, "SHOW server_version");
    expect(show.ok).toBe(true);
    const explain = await run(
      reader,
      "EXPLAIN SELECT * FROM pq_claims WHERE id = 1",
    );
    expect(explain.ok === true && explain.rows.length).toBeGreaterThan(0);
  });

  it("keeps both columns when two share a name", async () => {
    const o = await run(reader, "SELECT 1 AS a, 2 AS a");
    expect(o.ok === true && o.rows[0]).toEqual({ a: 1, a_2: 2 });
  });

  it("can't change anything, even with a login that may write", async () => {
    for (const q of [
      "DELETE FROM pq_claims",
      "UPDATE pq_claims SET note = 'x'",
      "INSERT INTO pq_claims(id) VALUES (999)",
      "CREATE TABLE pq_evil(x int)",
      "SELECT 1; DELETE FROM pq_claims",
      "WITH d AS (DELETE FROM pq_claims RETURNING *) SELECT count(*) FROM d",
      "SET TRANSACTION READ WRITE",
      "DO $$ BEGIN DELETE FROM pq_claims; END $$",
      "COMMIT",
    ]) {
      const o = await run(writer, q);
      // COMMIT/SET succeed or fail harmlessly; nothing may change either way.
      if (q !== "COMMIT" && q !== "SET TRANSACTION READ WRITE")
        expectFail(o, "query_rejected");
    }
    const count = await run(reader, "SELECT count(*)::int AS n FROM pq_claims");
    expect(count.ok === true && count.rows[0].n).toBe(250);
    const evil = await run(
      reader,
      "SELECT to_regclass('pq_evil') IS NULL AS gone",
    );
    expect(evil.ok === true && evil.rows[0].gone).toBe(true);
  });

  it("gives the agent Postgres's error and position for a bad query", async () => {
    const o = expectFail(
      await run(reader, "SELECT nope FROM pq_claims"),
      "query_rejected",
    );
    expect(o.message).toContain("nope");
    expect(o.details).toMatchObject({ sqlstate: "42703", position: 8 });
  });

  it("stops a query at the time limit", async () => {
    const o = expectFail(
      await run(reader, "SELECT pg_sleep(5)", 10, 500),
      "timed_out",
    );
    expect(o.message).toContain("0.5-second");
  });

  it("refuses superusers and logins that may touch the server's files", async () => {
    expectFail(await run(ADMIN, "SELECT 1"), "superuser_refused");
    expectFail(await run(filer, "SELECT 1"), "superuser_refused");
  });

  it("insists on encryption unless told otherwise", async () => {
    const plainReader = as(
      PLAIN_ADMIN,
      "postgres",
      new URL(PLAIN_ADMIN).password,
    );
    expectFail(await run(plainReader, "SELECT 1"), "not_encrypted");
    // Told otherwise: it connects (and then refuses the superuser, as it should).
    const u = new URL(plainReader);
    u.searchParams.set("sslmode", "disable");
    expectFail(await run(u.toString(), "SELECT 1"), "superuser_refused");
  });

  it("never hands the login back in a connection failure", async () => {
    const wrong = as(ADMIN, "pq_reader", "not-the-password");
    const o = expectFail(await run(wrong, "SELECT 1"), "connection_failed");
    expect(JSON.stringify(o)).not.toContain("not-the-password");
    expect(o.message).not.toContain("pq_reader");
    const down = expectFail(
      await run("postgres://u:p@127.0.0.1:1/db", "SELECT 1"),
      "connection_failed",
    );
    expect(JSON.stringify(down)).not.toContain(":p@");
  });
});
