---
name: postgres-query
description: Query the Postgres databases this machine has been given access to, read-only — look up records, count, explore tables. Invoke as `postgres-query --database <name> "<SQL>"`; `postgres-query --databases` lists them.
distributed: true
---

# postgres-query

Read-only SQL against the Postgres databases an admin gave this machine. The query runs on the app's server; you never see or need the login.

## Which database

Each database has a short name (e.g. `P328`) and usually a note saying what it is (e.g. "production, the live data", "vendor test copy"). List the ones this machine may use:

```
postgres-query --databases
```

→ `{"databases":[{"name":"P328","note":"production, the live data"},{"name":"T328","note":"test copy"}]}`

Name the one each query runs against with `--database <name>` (any letter case). With only one, you can leave it out. With several, a query without one is refused (`choose_database`) with the list, so pick by the notes. If the user hasn't said which and the notes don't make it clear, ask them. Don't query production when a test copy is what's wanted, or the other way round.

## Invocation

The helper is `postgres-query`, on your `PATH` (`~/.local/bin/postgres-query`):

```
postgres-query --database P328 "SELECT count(*) FROM orders WHERE created_at > now() - interval '7 days'"
postgres-query --database P328 --file /tmp/report.sql
```

- One statement per call, and it must return rows: SELECT, WITH … SELECT, VALUES, TABLE, SHOW or EXPLAIN. Several statements, COPY, CALL and the like are rejected.
- Read-only: anything that would change the database (INSERT, UPDATE, DELETE, CREATE, …) is rejected.
- `--file <path>`: read the query from a file (handy for long queries and quoting).
- `--database <name>`: which database (see above).

## Exploring the database

There are no special commands for this. Ask Postgres's own catalog:

```
postgres-query "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1,2"
postgres-query "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'orders' ORDER BY ordinal_position"
postgres-query "SELECT c.relname, obj_description(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','v')"
```

Ask for what you need in as few queries as you can (one catalog query for every column of several tables, not one per table).

## The answer

Success: exit `0`, JSON on **stdout**:

```
{"database":"P328","columns":[{"name":"id","type":"bigint"},{"name":"amount","type":"numeric(12,2)"}],
 "row_count":2, "truncated":false,
 "rows":[{"id":"1","amount":"1.25"},{"id":"2","amount":"2.50"}]}
```

- Each row pairs column names with values. A column name used twice gets `_2` on the second.
- Values keep their exact form. Booleans, small integers and floating-point numbers come back as JSON values, and json/jsonb as JSON. Everything else is Postgres's own text: bigint and numeric (no rounding), dates and timestamps (ISO, UTC), arrays, intervals and so on. Null is `null`.
- Answers over 100 rows (or very large ones) come back as a **CSV file** in `~/fleet/postgres-query-outputs/` instead of `rows`: the JSON has `"file": "<path>"`. In the CSV, an empty unquoted field is null and `""` is empty text, as Postgres writes it.
- `truncated: true` means the answer hit this instance's row limit or the 64 MB size limit; you got the first rows. Narrow the query or aggregate. A single row over 8 MB is rejected (`reason: row_too_large`): select fewer or smaller columns.

Failure: non-zero exit, `{reason, message?, sqlstate?, position?}` on **stderr**, nothing on stdout.

## Failure handling

| reason                                                    | caller action                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| query_rejected                                            | Postgres refused the query. `message` is its error; `position` (when given) is the character in your query, and `detail`/`hint` carry Postgres's extra explanation. Fix the query and retry. Writes, several statements, and statements that don't return rows also land here.                                                |
| timed_out                                                 | The query ran past this instance's time limit (which covers the whole answer), or was cancelled on the database. Make it cheaper (filter, use indexed columns, aggregate) and retry.                                                                                                                                          |
| malformed                                                 | Empty query, or over 100,000 characters.                                                                                                                                                                                                                                                                                      |
| connection_failed                                         | The app couldn't connect to the database. Retry once; if it persists, tell the user an admin should check the connection in Admin → Services.                                                                                                                                                                                 |
| not_encrypted / superuser_refused / bad_connection_string | The database connection is set up in a way this service won't use. Not retriable: tell the user an admin needs to fix it in Admin → Services.                                                                                                                                                                                 |
| choose_database                                           | Several databases and none named. `available` lists them with their notes: pick one and retry with `--database`, or ask the user which.                                                                                                                                                                                      |
| unknown_database                                          | This machine can't use a database by that name. `available` lists the ones it can. Don't guess at others: if the one needed isn't there, tell the user an admin can give this machine that database in Admin → Services.                                                                                                     |
| no_databases                                              | This machine hasn't been given any databases. Tell the user an admin ticks them for this machine in Admin → Services.                                                                                                                                                                                                         |
| not_configured                                            | No database added on this instance yet (or the one named has no connection saved). Tell the user an admin sets it up in Admin → Services.                                                                                                                                                                                    |
| not_enabled                                               | Not switched on for this machine. Tell the user an admin can switch it on in Admin → Services.                                                                                                                                                                                                                                |
| expired / queue_full                                      | Busy. Retry shortly.                                                                                                                                                                                                                                                                                                          |
| timeout                                                   | No answer within the helper's wait (9 minutes); the query may still finish. Get its answer with `fleet-service collect <id> --out-dir ~/fleet/postgres-query-outputs` (the ID is in `message`; the answer is under `result`, a CSV under `files`). Don't rerun the query. If collect times out too, escalate to the operator. |
| unreachable                                               | The app couldn't be reached from this machine (the helper kept trying until its time ran out). Retry later; if it keeps happening, escalate to the operator.                                                                                                                                                                  |
| not_set_up                                                | This machine hasn't been given its service credential yet (it arrives within a minute of the machine being set up), or an admin revoked it. Retry in a minute; if it persists, escalate to the operator.                                                                                                                      |
| revoked                                                   | An admin revoked this machine's access to services. Not retriable: tell the user an admin can issue it a new credential in Admin → Services.                                                                                                                                                                                  |
| internal                                                  | Escalate to the operator.                                                                                                                                                                                                                                                                                                     |

## Data care

The database may hold personal or health information. Answers land on this machine (in your output and in `~/fleet/postgres-query-outputs/`). Fetch only what the task needs, don't copy results to other places or people the user didn't ask for, and delete CSV files you no longer need.
