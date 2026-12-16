/**
 * Against a real Postgres. Skipped unless both are set:
 *   POSTGRES_QUERY_TEST_ADMIN_URL        superuser login to a server with SSL on
 *   POSTGRES_QUERY_TEST_PLAIN_ADMIN_URL  superuser login to a server with SSL off
 * e.g. two throwaway `postgres:17` containers, one started with
 * `-c ssl=on -c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem
 *  -c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key`.
 *
 * Also, when set:
 *   POSTGRES_QUERY_TEST_POOLER_URL  an ordinary login through a pooler (e.g.
 *     PgBouncer) that takes TLS from clients but talks plain to Postgres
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
      `DROP TABLE IF EXISTS pq_orders;
       DO $$ BEGIN
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_reader') THEN CREATE ROLE pq_reader LOGIN PASSWORD 'readerpw'; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_writer') THEN CREATE ROLE pq_writer LOGIN PASSWORD 'writerpw'; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_su') THEN CREATE ROLE pq_su SUPERUSER NOLOGIN; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_sneaky') THEN CREATE ROLE pq_sneaky LOGIN PASSWORD 'sneakypw'; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_readfile') THEN CREATE ROLE pq_readfile LOGIN PASSWORD 'readfilepw'; END IF;
         IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pq_filer') THEN CREATE ROLE pq_filer LOGIN PASSWORD 'filerpw' IN ROLE pg_read_server_files; END IF;
       END $$;
       CREATE TABLE pq_orders(id bigint PRIMARY KEY, amount numeric(12,2), note text, seen date, meta jsonb, ok boolean, ratio float8, big bigint);
       INSERT INTO pq_orders SELECT g, g * 1.25, CASE WHEN g = 1 THEN '' WHEN g = 2 THEN NULL ELSE 'n' || g END,
         date '2026-01-01' + g, jsonb_build_object('g', g), g % 2 = 0, g / 4.0, 9007199254740993 + g
         FROM generate_series(1, 250) g;
       GRANT SELECT ON pq_orders TO pq_reader;
       GRANT ALL ON pq_orders TO pq_writer;
       GRANT SELECT ON pq_orders TO pq_filer;
       GRANT pq_su TO pq_sneaky WITH INHERIT FALSE;
       GRANT EXECUTE ON FUNCTION pg_read_file(text) TO pq_readfile;`,
    );
    reader = as(ADMIN, "pq_reader", "readerpw");
    writer = as(ADMIN, "pq_writer", "writerpw");
    filer = as(ADMIN, "pq_filer", "filerpw");
  });

  it("answers with typed rows that keep their exact values", async () => {
    const o = await run(
      reader,
      "SELECT id, amount, note, seen, meta, ok, ratio, big FROM pq_orders WHERE id <= 3 ORDER BY id;",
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
    const o = await run(reader, "SELECT id FROM pq_orders ORDER BY id", 100);
    if (o.ok !== true) throw new Error(JSON.stringify(o));
    expect(o.rows).toHaveLength(100);
    expect(o.truncated).toBe(true);
    const all = await run(reader, "SELECT id FROM pq_orders", 250);
    expect(all.ok === true && all.truncated).toBe(false);
  });

  it("explores with the catalog and runs statements a cursor can't hold", async () => {
    const t = await run(
      reader,
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'pq_orders' ORDER BY ordinal_position",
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
      "EXPLAIN SELECT * FROM pq_orders WHERE id = 1",
    );
    expect(explain.ok === true && explain.rows.length).toBeGreaterThan(0);
  });

  it("keeps both columns when two share a name", async () => {
    const o = await run(reader, "SELECT 1 AS a, 2 AS a");
    expect(o.ok === true && o.rows[0]).toEqual({ a: 1, a_2: 2 });
  });

  it("can't change anything, even with a login that may write", async () => {
    for (const q of [
      "DELETE FROM pq_orders",
      "UPDATE pq_orders SET note = 'x'",
      "INSERT INTO pq_orders(id) VALUES (999)",
      "CREATE TABLE pq_evil(x int)",
      "SELECT 1; DELETE FROM pq_orders",
      "WITH d AS (DELETE FROM pq_orders RETURNING *) SELECT count(*) FROM d",
      "SET TRANSACTION READ WRITE",
      "DO $$ BEGIN DELETE FROM pq_orders; END $$",
      "COMMIT",
    ]) {
      const o = await run(writer, q);
      // COMMIT/SET succeed or fail harmlessly; nothing may change either way.
      if (q !== "COMMIT" && q !== "SET TRANSACTION READ WRITE")
        expectFail(o, "query_rejected");
    }
    const count = await run(reader, "SELECT count(*)::int AS n FROM pq_orders");
    expect(count.ok === true && count.rows[0].n).toBe(250);
    const evil = await run(
      reader,
      "SELECT to_regclass('pq_evil') IS NULL AS gone",
    );
    expect(evil.ok === true && evil.rows[0].gone).toBe(true);
  });

  it("gives the agent Postgres's error and position for a bad query", async () => {
    const o = expectFail(
      await run(reader, "SELECT nope FROM pq_orders"),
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

  it("refuses a login that can switch to a superuser role, or read server files through a granted function", async () => {
    expectFail(
      await run(as(ADMIN, "pq_sneaky", "sneakypw"), "SELECT 1"),
      "superuser_refused",
    );
    expectFail(
      await run(as(ADMIN, "pq_readfile", "readfilepw"), "SELECT 1"),
      "superuser_refused",
    );
  });

  it("a giant value is refused without hurting the backend", async () => {
    const o = expectFail(
      await run(reader, "SELECT repeat('x', 20000000) AS big"),
      "query_rejected",
    );
    expect(o.details).toMatchObject({ reason: "row_too_large" });
    expect((await run(reader, "SELECT 1 AS one")).ok).toBe(true);
  });

  it("stops a big answer at the size limit and says it was cut off", async () => {
    const o = await run(
      reader,
      "SELECT g, repeat('y', 1048576) AS mb FROM generate_series(1, 100) g",
      10_000,
      30_000,
    );
    if (o.ok !== true) throw new Error(JSON.stringify(o));
    expect(o.truncated).toBe(true);
    expect(o.rows.length).toBeGreaterThan(50);
    expect(o.rows.length).toBeLessThan(64);
  }, 60_000);

  it("refuses statements that don't return rows (COPY, CALL) instead of answering empty", async () => {
    expectFail(await run(reader, "COPY pq_orders TO STDOUT"), "query_rejected");
    expectFail(await run(reader, "CALL nothing()"), "query_rejected");
  });

  it("reads tricky values exactly", async () => {
    const o = await run(
      reader,
      `SELECT NULL::int AS n, '' AS empty, 'a,"b"\\c' AS quoted, ARRAY[1,2] AS arr, ROW(1,'x') AS rec,
              'Infinity'::float8 AS inf, '{"k":[1,2]}'::jsonb AS j -- trailing comment`,
    );
    if (o.ok !== true) throw new Error(JSON.stringify(o));
    expect(o.rows[0]).toEqual({
      n: null,
      empty: "",
      quoted: 'a,"b"\\c',
      arr: "{1,2}",
      rec: "(1,x)",
      inf: "Infinity",
      j: { k: [1, 2] },
    });
    const one = await run(reader, "SELECT NULL::text AS only");
    expect(one.ok === true && one.rows).toEqual([{ only: null }]);
    const none = await run(reader, "SELECT FROM pq_orders LIMIT 2");
    expect(none.ok === true && none.rows).toEqual([{}, {}]);
  });

  it("reports a bad query's position in the agent's own text", async () => {
    const o = expectFail(
      await run(reader, "SELECT id FROM pq_orders WHERE nope = 1"),
      "query_rejected",
    );
    expect(o.details).toMatchObject({ position: 32 });
  });
});

const POOLER = process.env.POSTGRES_QUERY_TEST_POOLER_URL ?? "";

describe.skipIf(!POOLER)("postgres-query through a pooler", () => {
  it("counts our own encrypted connection, not the pooler's plain one to Postgres", async () => {
    const o = await run(
      POOLER,
      "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()",
    );
    expect(o.ok).toBe(true);
    if (o.ok) expect(o.rows).toEqual([{ ssl: false }]);
  });
});
