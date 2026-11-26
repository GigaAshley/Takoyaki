import { describe, it, expect, vi } from "vitest";

vi.mock("../../../utils/logger.js", () => {
  const stub = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    success: vi.fn(),
  };
  return { systemLogger: stub, sshLogger: stub, databaseLogger: stub };
});

import {
  createPostgresQueryService,
  INLINE_MAX_ROWS,
  postgresQueryInput,
} from "./service.js";
import {
  connectionConfig,
  toCsv,
  type QueryOutcome,
  type RunOptions,
} from "./run-query.js";
import type { ServiceContext } from "../../engine/types.js";

const URL_KEY = "postgres://reader:s3cret-pw@db.example:5432/app";

const ctx = (
  settings: Record<string, string> = { time_limit: "30", row_cap: "10000" },
) => {
  const log = { info: vi.fn(), warn: vi.fn() };
  const c: ServiceContext = {
    requestId: "0b5c2f9e-1a2b-4c3d-8e9f-001122334455",
    host: { id: "1", idNum: 1 },
    attachments: {},
    secrets: { POSTGRES_URL: URL_KEY },
    settings,
    userSecrets: {},
    log,
    now: () => 0,
  };
  return { c, log };
};

const serviceWith = (outcome: QueryOutcome | Error) => {
  const calls: RunOptions[] = [];
  const svc = createPostgresQueryService({
    runQuery: async (o) => {
      calls.push(o);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  return { svc, calls };
};

const cols = [
  { name: "id", type: "bigint" },
  { name: "note", type: "text" },
];
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: String(i + 1),
    note: `n${i + 1}`,
  }));

/** Everything the instance keeps from a request: the log lines' text and context. */
const kept = (log: {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
}) => JSON.stringify([...log.info.mock.calls, ...log.warn.mock.calls]);

describe("postgres-query input", () => {
  it("takes one non-empty query", () => {
    expect(postgresQueryInput.safeParse({ query: "select 1" }).success).toBe(
      true,
    );
    expect(postgresQueryInput.safeParse({ query: "  " }).success).toBe(false);
    expect(
      postgresQueryInput.safeParse({ query: "select 1", limit: 5 }).success,
    ).toBe(false);
    expect(
      postgresQueryInput.safeParse({ query: "x".repeat(100_001) }).success,
    ).toBe(false);
  });
});

describe("postgres-query answers", () => {
  it("passes the admin's limits and the stored connection to the query", async () => {
    const { svc, calls } = serviceWith({
      ok: true,
      columns: cols,
      rows: rows(1),
      truncated: false,
    });
    await svc.handle(
      { query: "select 1" },
      ctx({ time_limit: "120", row_cap: "50000" }).c,
    );
    expect(calls[0]).toMatchObject({
      connectionString: URL_KEY,
      query: "select 1",
      timeLimitMs: 120_000,
      rowCap: 50_000,
    });
  });

  it("small answers come back as rows", async () => {
    const { svc } = serviceWith({
      ok: true,
      columns: cols,
      rows: rows(INLINE_MAX_ROWS),
      truncated: false,
    });
    const r = await svc.handle({ query: "select" }, ctx().c);
    expect(r).toEqual({
      ok: true,
      result: {
        columns: cols,
        row_count: INLINE_MAX_ROWS,
        truncated: false,
        rows: rows(INLINE_MAX_ROWS),
      },
    });
  });

  it("big answers come back whole as a CSV file, saying whether they were cut off", async () => {
    const { svc } = serviceWith({
      ok: true,
      columns: cols,
      rows: rows(INLINE_MAX_ROWS + 1),
      truncated: true,
    });
    const r = await svc.handle({ query: "select" }, ctx().c);
    if (r.ok !== true) throw new Error("expected success");
    expect(r.result).toEqual({
      columns: cols,
      row_count: INLINE_MAX_ROWS + 1,
      truncated: true,
      file: true,
    });
    expect(r.files).toHaveLength(1);
    const csv = r.files![0].bytes.toString();
    expect(r.files![0].ext).toBe("csv");
    expect(csv.split("\n")).toHaveLength(INLINE_MAX_ROWS + 3); // header + rows + trailing newline
  });

  it("a few very wide rows still go to a file", async () => {
    const wide = [{ id: "1", note: "x".repeat(70 * 1024) }];
    const { svc } = serviceWith({
      ok: true,
      columns: cols,
      rows: wide,
      truncated: false,
    });
    const r = await svc.handle({ query: "select" }, ctx().c);
    expect(r.ok === true && r.files?.length).toBe(1);
  });

  it("the agent gets Postgres's error for its query; the log keeps only the category", async () => {
    const pgText = 'invalid input syntax for type integer: "Jane Doe"';
    const { svc } = serviceWith({
      ok: false,
      code: "query_rejected",
      message: pgText,
      details: { sqlstate: "22P02", position: 31 },
    });
    const { c, log } = ctx();
    const r = await svc.handle(
      { query: "select * from claims where id = 'Jane Doe'" },
      c,
    );
    expect(r).toEqual({
      ok: false,
      code: "query_rejected",
      message: pgText,
      details: { sqlstate: "22P02", position: 31 },
    });
    expect(kept(log)).not.toContain("Jane");
    expect(kept(log)).toContain("query_rejected");
  });

  it("nothing kept holds the query, the rows or the login", async () => {
    const { svc } = serviceWith({
      ok: true,
      columns: cols,
      rows: [{ id: "1", note: "Jane Doe, DOB 1970-01-01" }],
      truncated: false,
    });
    const { c, log } = ctx();
    await svc.handle(
      { query: "select * from claims where name = 'Jane Doe'" },
      c,
    );
    expect(kept(log)).not.toMatch(/Jane|claims|s3cret|reader/);
    expect(log.info).toHaveBeenCalledWith(
      "answered",
      expect.objectContaining({ rows: 1, truncated: false }),
    );
  });

  it("a driver crash never reaches the log or the agent with its text", async () => {
    const { svc } = serviceWith(
      new Error(
        "password authentication failed: postgres://reader:s3cret-pw@db",
      ),
    );
    const { c, log } = ctx();
    const r = await svc.handle({ query: "select 1" }, c);
    expect(r).toMatchObject({ ok: false, code: "connection_failed" });
    expect(JSON.stringify(r)).not.toContain("s3cret");
    expect(kept(log)).not.toContain("s3cret");
  });

  it("setup problems count against the service; bad queries and slow ones don't", () => {
    const { svc } = serviceWith({
      ok: true,
      columns: [],
      rows: [],
      truncated: false,
    });
    expect(svc.faultCodes).toEqual(
      expect.arrayContaining([
        "bad_connection_string",
        "connection_failed",
        "not_encrypted",
        "superuser_refused",
      ]),
    );
    expect(svc.faultCodes).not.toContain("query_rejected");
    expect(svc.faultCodes).not.toContain("timed_out");
  });
});

describe("connection string", () => {
  it("is encrypted unless it says sslmode=disable", () => {
    expect(connectionConfig("postgres://u:p@h/db")?.ssl).toEqual({
      rejectUnauthorized: false,
    });
    expect(connectionConfig("postgres://u:p@h/db?sslmode=prefer")?.ssl).toEqual(
      { rejectUnauthorized: false },
    );
    expect(connectionConfig("postgresql://u:p@h/db?sslmode=disable")?.ssl).toBe(
      false,
    );
    expect(
      connectionConfig("postgres://u:p@h/db?sslmode=verify-full")?.ssl,
    ).toEqual({ rejectUnauthorized: true });
  });

  it("drops its own encryption settings so they can't override the rule", () => {
    expect(
      connectionConfig("postgres://u:p@h/db?sslmode=disable&application_name=x")
        ?.connectionString,
    ).toBe("postgres://u:p@h/db?application_name=x");
  });

  it("must be a postgres address", () => {
    expect(connectionConfig("mysql://u:p@h/db")).toBeNull();
    expect(connectionConfig("host=h dbname=db")).toBeNull();
    expect(connectionConfig("")).toBeNull();
  });
});

describe("CSV", () => {
  it('writes null as empty and empty text as "", the way Postgres does', () => {
    const csv = toCsv(
      [
        { name: "a", type: "text" },
        { name: "b", type: "jsonb" },
        { name: "c", type: "boolean" },
      ],
      [
        { a: null, b: { x: 1 }, c: true },
        { a: "", b: null, c: false },
        { a: 'say "hi", ok\nbye', b: [1, 2], c: null },
      ],
    );
    expect(csv).toBe(
      'a,b,c\n,"{""x"":1}",true\n"",,false\n"say ""hi"", ok\nbye","[1,2]",\n',
    );
  });
});
