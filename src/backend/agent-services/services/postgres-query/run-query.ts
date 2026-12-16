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
 *   - encrypted unless the connection string says sslmode=disable (judged
 *     by this end's own socket: behind a pooler such as PgBouncer, Postgres
 *     only sees the pooler's connection, not ours);
 *   - statement_timeout from the admin's time limit.
 *
 * Nothing here logs or returns the connection string, and nothing returns
 * Postgres's text except the agent's own query error (see QueryOutcome).
 */

import { TLSSocket } from "node:tls";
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
      : mode === "verify-full"
        ? { rejectUnauthorized: true }
        : mode === "verify-ca"
          ? { rejectUnauthorized: true, checkServerIdentity: () => undefined }
          : // Encrypted, like libpq's "require": no fallback to plain.
            { rejectUnauthorized: false };
  return { connectionString: url.toString(), ssl };
}

// Values keep their exact form: only types JSON carries without loss
// become numbers/booleans/objects; everything else is Postgres's text.
const BOOL = 16;
const SMALL_NUMBERS = new Set([21, 23, 26, 700, 701]); // int2 int4 oid float4 float8
const JSON_TYPES = new Set([114, 3802]); // json jsonb

export function convertValue(oid: number, value: string | null): unknown {
  if (value === null) return null;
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
}

/**
 * The fields of a row as Postgres writes a record: "(a,"b c",,"")".
 * Unquoted empty = null; quoted fields double their quotes and backslashes.
 */
export function parseRecord(text: string): Array<string | null> {
  if (text[0] !== "(" || text[text.length - 1] !== ")")
    throw new Error("not a record");
  const out: Array<string | null> = [];
  let i = 1;
  const end = text.length - 1;
  if (end === 1) return out; // "()": no columns
  for (;;) {
    if (text[i] === '"') {
      let v = "";
      i++;
      for (;;) {
        const c = text[i];
        if (c === undefined) throw new Error("unterminated field");
        if (c === "\\") {
          v += text[i + 1];
          i += 2;
        } else if (c === '"') {
          if (text[i + 1] === '"') {
            v += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          v += c;
          i++;
        }
      }
      out.push(v);
    } else {
      let v = "";
      while (i < end && text[i] !== ",") {
        if (text[i] === "\\") i++;
        v += text[i];
        i++;
      }
      out.push(v === "" ? null : v);
    }
    if (i >= end) return out;
    if (text[i] !== ",") throw new Error("bad separator");
    i++;
    if (i === end) {
      out.push(null); // trailing empty field
      return out;
    }
  }
}

/** One row (as Postgres's text) bigger than this ends the query. */
export const ROW_MAX_BYTES = 8 * 1024 * 1024;
/** An answer stops (cut off) once its rows add up to this. */
export const ANSWER_MAX_BYTES = 64 * 1024 * 1024;
const BATCH_ROWS = 1000;
/** Functions that reach the server's files; being allowed any is refused. */
const FILE_FUNCTIONS = [
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_stat_file",
  "lo_import",
  "lo_export",
];
const CURSOR_PREFIX = "DECLARE agent_query NO SCROLL CURSOR FOR ";

function stripTrailingSemicolons(q: string): string {
  return q.replace(/[\s;]+$/, "");
}

/** The statement's first word, past leading whitespace and comments. */
export function firstWord(q: string): string {
  let s = q;
  for (;;) {
    s = s.replace(/^\s+/, "");
    if (s.startsWith("--")) {
      const nl = s.indexOf("\n");
      s = nl < 0 ? "" : s.slice(nl + 1);
    } else if (s.startsWith("/*")) {
      const close = s.indexOf("*/");
      s = close < 0 ? "" : s.slice(close + 2);
    } else break;
  }
  return (/^[A-Za-z]+/.exec(s)?.[0] ?? "").toUpperCase();
}

function pgError(err: unknown): {
  code?: string;
  position?: string;
  errno?: string;
  detail?: string;
  hint?: string;
} {
  const e = err as {
    code?: unknown;
    position?: unknown;
    errno?: unknown;
    detail?: unknown;
    hint?: unknown;
  };
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return {
    code: str(e?.code),
    position: str(e?.position),
    errno:
      str(e?.errno) ??
      (typeof e?.errno === "number" ? String(e.errno) : undefined),
    detail: str(e?.detail),
    hint: str(e?.hint),
  };
}

const isSqlstate = (code: string | undefined) =>
  typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);

/**
 * The agent's own query failed: give it Postgres's text to fix it. A lost
 * connection or server trouble is the service's problem, not the query's.
 */
function queryFailure(
  err: unknown,
  timeLimitMs: number,
  positionOffset = 0,
): QueryOutcome {
  const { code, position, detail, hint, errno } = pgError(err);
  if (
    !isSqlstate(code) ||
    code!.startsWith("08") ||
    code!.startsWith("XX") ||
    /^57P0[1-3]$/.test(code!)
  ) {
    return {
      ...CONNECT_FAILED,
      logContext: {
        sqlstate: isSqlstate(code) ? code : undefined,
        errno,
        stage: "query",
      },
    };
  }
  if (code === "57014") {
    return {
      ok: false,
      code: "timed_out",
      message: `the query was stopped: it ran past the ${timeLimitMs / 1000}-second limit, or was cancelled on the database`,
      details: { sqlstate: code },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  const pos = position ? Number(position) - positionOffset : NaN;
  return {
    ok: false,
    code: "query_rejected",
    message,
    details: {
      sqlstate: code,
      ...(pos > 0 ? { position: pos } : {}),
      ...(detail ? { detail } : {}),
      ...(hint ? { hint } : {}),
    },
  };
}

const CONNECT_FAILED: Extract<QueryOutcome, { ok: false }> = {
  ok: false,
  code: "connection_failed",
  message:
    "couldn't connect to the database; an admin can check its connection in Admin → Services",
};

const NOT_ENCRYPTED = (what: string): QueryOutcome => ({
  ok: false,
  code: "not_encrypted",
  message: `${what}, and this service won't use a plain one; an admin can change the connection in Admin → Services`,
});

/** Whether this end's connection to the server is TLS. */
function socketEncrypted(client: pg.Client): boolean {
  const stream = (client as unknown as { connection?: { stream?: unknown } })
    .connection?.stream;
  return stream instanceof TLSSocket && stream.encrypted === true;
}

/** Kill the socket: the only way out when the network has gone silent. */
function destroy(client: pg.Client): void {
  (
    client as unknown as { connection?: { stream?: { destroy(): void } } }
  ).connection?.stream?.destroy();
}

/** Repeated names (two columns both called "id") get _2, _3 so no value is lost. */
function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const k = (seen.get(n) ?? 0) + 1;
    seen.set(n, k);
    let name = k === 1 ? n : `${n}_${k}`;
    while (k > 1 && names.includes(name)) name += "_";
    return name;
  });
}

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
  const connectTimeoutMs = opts.connectTimeoutMs ?? 15_000;
  const client = new pg.Client({
    ...config,
    application_name: "agent-service",
    connectionTimeoutMillis: connectTimeoutMs,
    keepAlive: true,
    // Client-side backstop for a server that stops answering.
    query_timeout: opts.timeLimitMs + 15_000,
  });
  // A dropped connection mid-query must not become an unhandled error.
  client.on("error", () => {});

  // Overall deadline: a silent network can outlast every timeout above.
  let deadlineHit = false;
  const deadline = setTimeout(
    () => {
      deadlineHit = true;
      destroy(client);
    },
    connectTimeoutMs + opts.timeLimitMs + 30_000,
  );
  deadline.unref?.();

  try {
    return await session(client, config.ssl !== false, opts);
  } catch (err) {
    const { code, errno } = pgError(err);
    return {
      ...CONNECT_FAILED,
      logContext: {
        sqlstate: isSqlstate(code) ? code : undefined,
        errno,
        stage: "session",
        deadlineHit,
      },
    };
  } finally {
    clearTimeout(deadline);
    if (deadlineHit) destroy(client);
    else await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

async function session(
  client: pg.Client,
  encrypted: boolean,
  opts: RunOptions,
): Promise<QueryOutcome> {
  try {
    await client.connect();
  } catch (err) {
    const { code, errno } = pgError(err);
    const text = err instanceof Error ? err.message : "";
    if (encrypted && /does not support SSL/i.test(text)) {
      return NOT_ENCRYPTED(
        "the database doesn't offer an encrypted connection",
      );
    }
    return {
      ...CONNECT_FAILED,
      logContext: {
        sqlstate: isSqlstate(code) ? code : undefined,
        errno,
        stage: "connect",
      },
    };
  }
  if (encrypted && !socketEncrypted(client))
    return NOT_ENCRYPTED("the database connection isn't encrypted");

  await client.query("BEGIN READ ONLY");
  await client.query(
    `SET LOCAL statement_timeout = ${Math.max(1, Math.floor(opts.timeLimitMs))}`,
  );
  await client.query("SET LOCAL DateStyle = 'ISO, YMD'");
  await client.query("SET LOCAL TimeZone = 'UTC'");
  // Also takes the transaction's snapshot, so the agent's statement can't
  // switch it to read-write. Superuser counts through any role the login can
  // switch to, not just the one it's using.
  const who = await client.query<{
    su: boolean;
    files: boolean;
  }>(
    `SELECT pg_catalog.current_setting('is_superuser') = 'on'
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
                          WHERE r.rolsuper AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')) AS su,
            pg_catalog.pg_has_role(current_user, 'pg_execute_server_program', 'MEMBER')
              OR pg_catalog.pg_has_role(current_user, 'pg_read_server_files', 'MEMBER')
              OR pg_catalog.pg_has_role(current_user, 'pg_write_server_files', 'MEMBER')
              OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                          WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
                            AND p.proname = ANY($1::text[])
                            AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')) AS files`,
    [FILE_FUNCTIONS],
  );
  const me = who.rows[0];
  if (me?.su || me?.files) {
    return {
      ok: false,
      code: "superuser_refused",
      message:
        "the database login has administrator powers, so this service won't run queries with it; an admin can set an ordinary (ideally read-only) login in Admin → Services",
    };
  }

  const text = stripTrailingSemicolons(opts.query);
  const word = firstWord(text);
  if (word === "SHOW" || word === "EXPLAIN") return direct(client, text, opts);

  // Validate and describe the statement as a cursor (only statements that
  // return rows can be one), without running it.
  let fields: pg.FieldDef[];
  try {
    await client.query({
      text: CURSOR_PREFIX + text,
      queryMode: "extended",
    } as pg.QueryConfig);
    fields =
      (
        await client.query({
          text: "FETCH 0 FROM agent_query",
          rowMode: "array",
        })
      ).fields ?? [];
    await client.query("CLOSE agent_query");
  } catch (err) {
    return queryFailure(err, opts.timeLimitMs, CURSOR_PREFIX.length);
  }
  const columns = await columnsFor(client, fields);

  // Each row comes back as one piece of text, and only when it's no bigger
  // than ROW_MAX_BYTES, so no single value can swamp the backend.
  try {
    await client.query({
      text: `DECLARE agent_rows NO SCROLL CURSOR FOR
               SELECT CASE WHEN pg_catalog.octet_length(ROW(agent_query_row.*)::text) <= ${ROW_MAX_BYTES}
                           THEN ROW(agent_query_row.*)::text END,
                      pg_catalog.octet_length(ROW(agent_query_row.*)::text)
                 FROM (${text}
                      ) AS agent_query_row`,
      queryMode: "extended",
    } as pg.QueryConfig);
  } catch (err) {
    return queryFailure(err, opts.timeLimitMs);
  }

  // The time limit covers the whole answer, not each batch.
  const started = Date.now();
  const rows: Record<string, unknown>[] = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    let batch: unknown[][];
    try {
      const left = opts.timeLimitMs - (Date.now() - started);
      if (left <= 0)
        throw Object.assign(new Error("time limit"), { code: "57014" });
      await client.query(
        `SET LOCAL statement_timeout = ${Math.max(1, Math.floor(left))}`,
      );
      batch = (
        await client.query({
          text: `FETCH ${BATCH_ROWS} FROM agent_rows`,
          rowMode: "array",
        })
      ).rows as unknown[][];
    } catch (err) {
      return queryFailure(err, opts.timeLimitMs);
    }
    for (const [rowText, len] of batch) {
      if (rowText === null || rowText === undefined) {
        return {
          ok: false,
          code: "query_rejected",
          message: `a row is larger than ${ROW_MAX_BYTES / 1024 / 1024} MB; select fewer or smaller columns (e.g. left(column, 1000))`,
          details: { reason: "row_too_large" },
        };
      }
      if (
        rows.length >= opts.rowCap ||
        bytes + Number(len) > ANSWER_MAX_BYTES
      ) {
        truncated = true;
        break;
      }
      let values = parseRecord(String(rowText));
      // One column holding null is written "()", like no columns at all.
      if (values.length === 0 && fields.length === 1) values = [null];
      rows.push(
        Object.fromEntries(
          columns.map((c, i) => [
            c.name,
            convertValue(fields[i].dataTypeID, values[i] ?? null),
          ]),
        ),
      );
      bytes += Number(len);
    }
    if (truncated || batch.length < BATCH_ROWS) break;
  }
  return { ok: true, columns, rows, truncated };
}

/** SHOW and EXPLAIN: small answers a cursor can't hold. */
async function direct(
  client: pg.Client,
  text: string,
  opts: RunOptions,
): Promise<QueryOutcome> {
  let result: pg.QueryResult;
  try {
    result = await client.query({
      text,
      queryMode: "extended",
      rowMode: "array",
      types: { getTypeParser: () => (v: string) => v },
    } as pg.QueryConfig);
  } catch (err) {
    return queryFailure(err, opts.timeLimitMs);
  }
  const fields = result.fields ?? [];
  const columns = await columnsFor(client, fields);
  let raw = (result.rows ?? []) as Array<Array<string | null>>;
  const truncated = raw.length > opts.rowCap;
  if (truncated) raw = raw.slice(0, opts.rowCap);
  const rows = raw.map((r) =>
    Object.fromEntries(
      columns.map((c, i) => [
        c.name,
        convertValue(fields[i].dataTypeID, r[i] ?? null),
      ]),
    ),
  );
  return { ok: true, columns, rows, truncated };
}

async function columnsFor(
  client: pg.Client,
  fields: pg.FieldDef[],
): Promise<Column[]> {
  let typeNames: string[] = [];
  if (fields.length > 0) {
    // A failed lookup must not abort the transaction the answer still needs.
    await client.query("SAVEPOINT agent_types");
    try {
      const t = await client.query<{ name: string }>(
        `SELECT pg_catalog.format_type(t.oid, NULLIF(t.mod, -1)) AS name
           FROM ROWS FROM (pg_catalog.unnest($1::pg_catalog.oid[]), pg_catalog.unnest($2::pg_catalog.int4[])) WITH ORDINALITY AS t(oid, mod, n)
          ORDER BY t.n`,
        [
          fields.map((f) => f.dataTypeID),
          fields.map((f) => f.dataTypeModifier),
        ],
      );
      typeNames = t.rows.map((r) => r.name);
      await client.query("RELEASE SAVEPOINT agent_types");
    } catch {
      // Names are a convenience; fall back to the type number.
      await client.query("ROLLBACK TO SAVEPOINT agent_types");
    }
  }
  const names = uniqueNames(fields.map((f) => f.name));
  return fields.map((f, i) => ({
    name: names[i],
    type: typeNames[i] ?? `oid ${f.dataTypeID}`,
  }));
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
