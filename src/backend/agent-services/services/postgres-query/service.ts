/**
 * postgres-query — run one read-only query against the instance's Postgres
 * database and hand the rows back to the agent.
 *
 * Agent side: bin/postgres-query (wrapper over fleet-service) and skill/SKILL.md,
 * both in this folder. Safety rules live in run-query.ts.
 *
 * The data may hold PHI, so nothing kept on the instance holds query text,
 * answer rows or Postgres's error text: usage records keep the outcome code
 * (the engine records only that), and the log line below keeps counts and
 * timings. The agent gets Postgres's error text for its own query, since it
 * needs it to fix the query.
 *
 * Answers: up to INLINE_MAX_ROWS rows (and INLINE_MAX_BYTES of JSON) come
 * back in the result; bigger ones come back whole as a CSV file.
 */

import { z } from "zod";
import {
  defineService,
  fail,
  ok,
  type ServiceContext,
} from "../../engine/types.js";
import {
  runQuery,
  toCsv,
  type QueryOutcome,
  type RunOptions,
} from "./run-query.js";

export const MAX_QUERY_CHARS = 100_000;
export const INLINE_MAX_ROWS = 100;
export const INLINE_MAX_BYTES = 64 * 1024;

export const postgresQueryInput = z.strictObject({
  query: z
    .string()
    .max(MAX_QUERY_CHARS, `must be at most ${MAX_QUERY_CHARS} characters`)
    .refine((s) => s.trim().length > 0, "must not be empty"),
});

/** What the agent gets: `rows` for small answers, `file` (a CSV) for big ones. */
export interface PostgresAnswer {
  columns: Array<{ name: string; type: string }>;
  row_count: number;
  truncated: boolean;
  rows?: Record<string, unknown>[];
  file?: true;
}

export interface PostgresQueryDeps {
  runQuery(opts: RunOptions): Promise<QueryOutcome>;
}

export function createPostgresQueryService(
  deps: PostgresQueryDeps = { runQuery },
) {
  return defineService({
    name: "postgres-query",
    title: "Postgres database",
    description:
      "Read-only queries against one Postgres database. Answers land on the agent's machine, so switch it on only where that data may go. Give it a login of its own: agents can see and stop other sessions using the same login.",
    input: postgresQueryInput,
    secrets: {
      POSTGRES_URL: {
        label: "Connection string",
        description:
          "postgres://user:password@host:5432/database. Use a read-only login; superusers are refused. Encrypted unless it ends ?sslmode=disable. Add ?sslmode=verify-full to also check the server's certificate (publicly trusted certificates only).",
      },
    },
    settings: {
      time_limit: {
        label: "Time limit per query",
        description: "A query still running after this is stopped.",
        options: [
          { value: "30", label: "30 seconds" },
          { value: "60", label: "1 minute" },
          { value: "120", label: "2 minutes" },
          { value: "300", label: "5 minutes" },
        ],
        default: "30",
      },
      row_cap: {
        label: "Most rows per answer",
        description: "Answers stop here and say they were cut off.",
        options: [
          { value: "1000", label: "1,000" },
          { value: "10000", label: "10,000" },
          { value: "50000", label: "50,000" },
          { value: "100000", label: "100,000" },
        ],
        default: "10000",
      },
    },
    // The database or its setup is at fault; a bad query or a slow one isn't.
    faultCodes: [
      "bad_connection_string",
      "connection_failed",
      "not_encrypted",
      "superuser_refused",
    ],
    ttlMs: 2 * 60 * 1000,
    concurrency: 4,

    async handle(input, ctx) {
      const timeLimitMs = (Number(ctx.settings.time_limit) || 30) * 1000;
      const rowCap = Number(ctx.settings.row_cap) || 10_000;
      const start = ctx.now();
      let outcome: QueryOutcome;
      try {
        outcome = await deps.runQuery({
          connectionString: ctx.secrets.POSTGRES_URL,
          query: input.query,
          timeLimitMs,
          rowCap,
        });
      } catch (err) {
        // Never let driver text reach the log through the engine's
        // "handler threw" line.
        ctx.log.warn("query failed unexpectedly", {
          errName: err instanceof Error ? err.name : "unknown",
        });
        return fail(
          "connection_failed",
          "the query couldn't be run; an admin can check the database connection in Admin → Services",
        );
      }
      const ms = ctx.now() - start;

      if (outcome.ok === false) {
        ctx.log.info("not answered", {
          code: outcome.code,
          ms,
          ...(outcome.logContext ?? {}),
        });
        return fail(outcome.code, outcome.message, outcome.details);
      }

      try {
        return answer(outcome, ms, ctx);
      } catch (err) {
        ctx.log.warn("answer couldn't be built", {
          errName: err instanceof Error ? err.name : "unknown",
          ms,
        });
        return fail(
          "query_rejected",
          "the answer was too large to send back; ask for fewer rows or columns",
        );
      }
    },
  });
}

function answer(
  outcome: Extract<QueryOutcome, { ok: true }>,
  ms: number,
  ctx: ServiceContext,
) {
  const { columns, rows, truncated } = outcome;
  const meta: PostgresAnswer = {
    columns,
    row_count: rows.length,
    truncated,
  };
  const inline =
    rows.length <= INLINE_MAX_ROWS &&
    Buffer.byteLength(JSON.stringify(rows)) <= INLINE_MAX_BYTES;
  ctx.log.info("answered", {
    rows: rows.length,
    truncated,
    ms,
    file: !inline,
  });
  if (inline) return ok<PostgresAnswer>({ ...meta, rows });
  return ok<PostgresAnswer>({ ...meta, file: true }, [
    { ext: "csv", bytes: Buffer.from(toCsv(columns, rows)) },
  ]);
}

export default createPostgresQueryService();
