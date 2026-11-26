/**
 * postgres-query/run-query.ts — run one agent query against the instance's
 * Postgres, read-only, and shape the answer.
 *
 * Safety, every query:
 *   - one statement only (the extended protocol refuses more);
 *   - inside a READ ONLY transaction whose snapshot is taken before the
 *     agent's statement runs, so it can't switch the transaction back to
 *     read-write; the transaction is always rolled back;
 *   - a login that is a superuser, or may read/write server files or run
 *     server programs, is refused before the query runs;
 *   - encrypted unless the connection string says sslmode=disable;
 *   - statement_timeout from the admin's time limit.
 *
 * Nothing here logs or returns the connection string, and nothing returns
 * Postgres's text except the agent's own query error (see QueryOutcome).
 */

import pg from "pg";

export type FailureCode =
  | "bad_connection_string"
  | "connection_failed"
  | "not_encrypted"
  | "superuser_refused"
  | "query_rejected"
  | "timed_out";

export interface Column {
  name: string;
  type: string;
}

export type QueryOutcome =
  | {
      ok: true;
      columns: Column[];
      rows: Record<string, unknown>[];
      /** More rows existed than the cap; `rows` holds the first `cap`. */
      truncated: boolean;
    }
  | {
      ok: false;
      code: FailureCode;
      /** For the agent. Postgres's own text only for query_rejected/timed_out. */
      message: string;
      /** For the agent: SQLSTATE and position, when Postgres gave them. */
      details?: Record<string, unknown>;
      /** For the backend log: never query text or Postgres's message. */
      logContext?: Record<string, unknown>;
    };

export interface RunOptions {
  connectionString: string;
  query: string;
  timeLimitMs: number;
  rowCap: number;
  /** Test hook. */
  connectTimeoutMs?: number;
}

const SSL_PARAMS = [
  "sslmode",
  "ssl",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslpassword",
  "uselibpqcompat",
];

/** The pg client config for a connection string, or null when it isn't one. */
export function connectionConfig(raw: string): pg.ClientConfig | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    return null;
  if (!url.hostname && !url.searchParams.get("host")) return null;
  const mode = (url.searchParams.get("sslmode") ?? "").toLowerCase();
  for (const p of SSL_PARAMS) url.searchParams.delete(p);
  const ssl: pg.ClientConfig["ssl"] =
    mode === "disable"
      ? false
      : mode === "verify-ca" || mode === "verify-full"
        ? { rejectUnauthorized: true }
        : // Encrypted, like libpq's "require": no fallback to plain.
          { rejectUnauthorized: false };
  return { connectionString: url.toString(), ssl };
}

// Values keep their exact form: only types JSON carries without loss
// become numbers/booleans/objects; everything else is Postgres's text.
const BOOL = 16;
const SMALL_NUMBERS = new Set([21, 23, 26, 700, 701]); // int2 int4 oid float4 float8
const JSON_TYPES = new Set([114, 3802]); // json jsonb

const types = {
  getTypeParser: (oid: number) => (value: string) => {
    if (oid === BOOL) return value === "t";
    if (SMALL_NUMBERS.has(oid)) {
      const n = Number(value);
      return Number.isFinite(n) ? n : value;
    }
    if (JSON_TYPES.has(oid)) {
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    }
    return value;
  },
} as unknown as pg.CustomTypesConfig;

function stripTrailingSemicolons(q: string): string {
  return q.replace(/[\s;]+$/, "");
}

function pgError(err: unknown): {
  code?: string;
  position?: string;
  errno?: string;
} {
  const e = err as { code?: unknown; position?: unknown; errno?: unknown };
  return {
    code: typeof e?.code === "string" ? e.code : undefined,
    position: typeof e?.position === "string" ? e.position : undefined,
    errno:
      typeof e?.errno === "string"
        ? e.errno
        : typeof e?.errno === "number"
          ? String(e.errno)
          : undefined,
  };
}

/** The agent's own query failed: give it Postgres's text to fix it. */
function queryFailure(err: unknown, timeLimitMs: number): QueryOutcome {
  const { code, position } = pgError(err);
  if (code === "57014") {
    return {
      ok: false,
      code: "timed_out",
      message: `the query ran longer than the ${timeLimitMs / 1000}-second limit and was stopped`,
      details: { sqlstate: code },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    code: "query_rejected",
    message,
    details: {
      ...(code ? { sqlstate: code } : {}),
      ...(position ? { position: Number(position) } : {}),
    },
  };
}

const CONNECT_FAILED: Extract<QueryOutcome, { ok: false }> = {
  ok: false,
  code: "connection_failed",
  message:
    "couldn't connect to the database; an admin can check its connection in Admin → Services",
};

export async function runQuery(opts: RunOptions): Promise<QueryOutcome> {
  const config = connectionConfig(opts.connectionString);
  if (!config) {
    return {
      ok: false,
      code: "bad_connection_string",
      message:
        "the database connection isn't set up correctly; an admin can fix it in Admin → Services",
    };
  }
  const encrypted = config.ssl !== false;
  const client = new pg.Client({
    ...config,
    types,
    application_name: "takoyaki-agent-service",
    connectionTimeoutMillis: opts.connectTimeoutMs ?? 15_000,
  });
  // A dropped connection mid-query must not become an unhandled error.
  client.on("error", () => {});

  try {
    await client.connect();
  } catch (err) {
    const { code, errno } = pgError(err);
    const text = err instanceof Error ? err.message : "";
    if (encrypted && /does not support SSL/i.test(text)) {
      return {
        ok: false,
        code: "not_encrypted",
        message:
          "the database doesn't offer an encrypted connection, and this service won't use a plain one; an admin can change the connection in Admin → Services",
      };
    }
    return { ...CONNECT_FAILED, logContext: { sqlstate: code, errno } };
  }

  try {
    await client.query("BEGIN READ ONLY");
    await client.query(
      `SET LOCAL statement_timeout = ${Math.max(1, Math.floor(opts.timeLimitMs))}`,
    );
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
    await client.query("SET LOCAL TimeZone = 'UTC'");
    // Also takes the transaction's snapshot, so the agent's statement can't
    // switch it to read-write.
    const who = await client.query<{
      su: boolean;
      files: boolean;
      ssl: boolean | null;
    }>(
      `SELECT current_setting('is_superuser') = 'on' AS su,
              pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER')
                OR pg_has_role(current_user, 'pg_read_server_files', 'MEMBER')
                OR pg_has_role(current_user, 'pg_write_server_files', 'MEMBER') AS files,
              (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS ssl`,
    );
    const me = who.rows[0];
    if (encrypted && me?.ssl !== true) {
      return {
        ok: false,
        code: "not_encrypted",
        message:
          "the database connection isn't encrypted, and this service won't use a plain one; an admin can change the connection in Admin → Services",
      };
    }
    if (me?.su || me?.files) {
      return {
        ok: false,
        code: "superuser_refused",
        message:
          "the database login has administrator powers, so this service won't run queries with it; an admin can set an ordinary (ideally read-only) login in Admin → Services",
      };
    }

    const text = stripTrailingSemicolons(opts.query);
    let result: pg.QueryResult;
    let truncated = false;
    await client.query("SAVEPOINT agent_query");
    let cursor = true;
    try {
      await client.query({
        text: `DECLARE agent_query NO SCROLL CURSOR FOR ${text}`,
        queryMode: "extended",
      } as pg.QueryConfig);
    } catch {
      // Not something a cursor can hold (SHOW, EXPLAIN, ...), or an error
      // the direct run will report with the right position.
      cursor = false;
      await client.query("ROLLBACK TO SAVEPOINT agent_query");
    }
    try {
      if (cursor) {
        result = await client.query({
          text: `FETCH ${opts.rowCap + 1} FROM agent_query`,
          rowMode: "array",
        });
      } else {
        result = await client.query({
          text,
          queryMode: "extended",
          rowMode: "array",
        } as pg.QueryConfig);
      }
    } catch (err) {
      return queryFailure(err, opts.timeLimitMs);
    }

    let raw = (result.rows ?? []) as unknown[][];
    if (raw.length > opts.rowCap) {
      raw = raw.slice(0, opts.rowCap);
      truncated = true;
    }
    const fields = result.fields ?? [];
    let typeNames: string[] = [];
    if (fields.length > 0) {
      try {
        const t = await client.query<{ name: string }>(
          "SELECT format_type(t.oid, NULLIF(t.mod, -1)) AS name FROM unnest($1::oid[], $2::int[]) WITH ORDINALITY AS t(oid, mod, n) ORDER BY t.n",
          [
            fields.map((f) => f.dataTypeID),
            fields.map((f) => f.dataTypeModifier),
          ],
        );
        typeNames = t.rows.map((r) => r.name);
      } catch {
        // Names are a convenience; fall back to the type number.
      }
    }
    // Repeated names (two columns both called "id") get _2, _3 so no value
    // is lost when rows pair names with values.
    const seen = new Map<string, number>();
    const columns = fields.map((f, i) => {
      const n = (seen.get(f.name) ?? 0) + 1;
      seen.set(f.name, n);
      let name = n === 1 ? f.name : `${f.name}_${n}`;
      while (n > 1 && fields.some((g) => g.name === name)) name += "_";
      return { name, type: typeNames[i] ?? `oid ${f.dataTypeID}` };
    });
    const rows = raw.map((r) =>
      Object.fromEntries(columns.map((c, i) => [c.name, r[i] ?? null])),
    );
    return { ok: true, columns, rows, truncated };
  } catch (err) {
    // Our own statements failing means the connection or server is the
    // problem, not the agent's query.
    const { code, errno } = pgError(err);
    return {
      ...CONNECT_FAILED,
      logContext: { sqlstate: code, errno, stage: "session" },
    };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

/** CSV the way Postgres writes it: empty = null, "" = empty text. */
export function toCsv(
  columns: Column[],
  rows: Record<string, unknown>[],
): string {
  const cell = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    const s =
      typeof v === "string"
        ? v
        : typeof v === "object"
          ? JSON.stringify(v)
          : String(v);
    return s === "" || /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [columns.map((c) => cell(c.name)).join(",")];
  for (const r of rows)
    lines.push(columns.map((c) => cell(r[c.name])).join(","));
  return lines.join("\n") + "\n";
}
