# Explore rollout and local verification

Explore uses the active membership from Dalgo authentication and the organization's existing warehouse connection. Super Admin, Admin and Analyst need `can_view_warehouse_data`. SQL execution and query CSV download also require `can_execute_explore_sql`. Members have neither permission in the seed data. The role check also excludes Members from raw warehouse endpoints if a cached permission list still includes warehouse read access. Saved charts and dashboards keep their resource-level authorization.

## Deployment and access

The standard staging and production deployments run the same post-deploy seed step. That grants `can_execute_explore_sql` to Super Admin, Admin and Analyst. An organization needs only its normal warehouse configuration. Explore has no additional credential or feature-flag setup. Warehouse grants apply according to the organization's existing connection. PostgreSQL owners and roles with `BYPASSRLS` can bypass row-level policies, so verify the effective identity before relying on native policies. Dalgo user-specific row policies are outside this feature.

The existing warehouse identity can have write grants for ingestion or dbt. Explore constrains PostgreSQL queries with transaction-level read-only mode and validates editor SQL before execution. BigQuery editor queries use the same validator, an explicit scan budget and a timeout. These controls do not remove write grants from the warehouse identity. Confirm table listing, query budgets, job cancellation and role access before production rollout. Deploy the matching API and Celery workers together. Keep `DATA_STATISTICS` enabled if the organization uses it. Polling IDs expire after ten minutes and are bound to the requesting membership.

## Limits

| Backend environment variable | Default | Meaning |
| --- | ---: | --- |
| `EXPLORE_PREVIEW_BATCH_SIZE` | 300 | Rows in a preview batch |
| `EXPLORE_SQL_MAX_ROWS` | 1000 | Rows per SQL result page |
| `EXPLORE_TIMEOUT_SECONDS` | 15 | PostgreSQL statement timeout or BigQuery request deadline |
| `EXPLORE_BIGQUERY_MAX_BYTES` | 1073741824 | Maximum bytes billed per BigQuery job |

## Preview ordering and reuse

`POST /api/warehouse/explore/preview` accepts up to 30 filters and 30 distinct, ordered `sorts`. Each sort has a column and an `asc` or `desc` direction. Older clients can send a single `sort`. Requests that supply both a single sort and a populated sort list are rejected. The first sort has highest priority.

`filter_mode` defaults to `and`. Use `or` for Match any. Repeated equality conditions on a field form one OR group, and its range bounds form one AND group. The match mode applies to these groups and the remaining conditions. The compiler checks fields against the reader's column list and binds typed values separately from SQL.

Both the table and SQL endpoints accept either a signed `cursor` or a zero-based `offset`. Responses include `offset`, `page_size`, `previous_cursor` and `next_cursor`. A null cursor marks a boundary. The UI converts a one-based row position to an offset. A jump to row 26 can return a previous page of exactly 25 rows. Filters, sort priorities and the original SQL are part of the signature, together with caller, warehouse, reader and page size. Changing the query starts over. Invalid or expired continuations return HTTP 409. An out-of-range jump returns HTTP 400.

### PostgreSQL

Every request rechecks access. Cursors expire after an hour. A tab holds no open transaction or server connection between requests. Each new page sees the current warehouse. Concurrent changes can move rows or alter an unordered result. A boundary check catches changes at the join between pages, but cannot guarantee a consistent snapshot of the entire result.

| Source | Strategy | Cost to keep in mind |
| --- | --- | --- |
| Primary key or suitable non-null unique B-tree index | Seek from the last or first sort tuple, adding missing key columns in index order. Exclude partial, expression, nullable and deferred keys and ignore included columns. | Adjacent reads can use the index. A distant jump by row number still has to skip earlier matches. |
| Heap without a key on [PostgreSQL 14+](https://www.postgresql.org/docs/14/release-14.htm) | For an unfiltered scan or a filter on an unindexed heap, start from the prior physical boundary. Recheck both overlapping rows and row-location order. Reverse reads try a bounded block range first. | A sparse range can require a scan. An explicit supported sort uses the physical location to break ties and verifies the overlapping row. |
| Views, filtered scans without a usable order, unsupported sort types, tables subject to row policies without keys, and SQL | Open a read-only, forward-only cursor per request. Move over earlier rows in the database, then fetch the page and the overlap. Keep the statement unchanged and disable synchronized and parallel scans for the transaction. | Deep pages can rescan earlier rows. Complex views, unindexed sorts and repeated SQL can still cost a full scan or sort. |

PostgreSQL’s [physical row location](https://www.postgresql.org/docs/current/ddl-system-columns.html) can change on update. Explore uses it only as a short-lived paging hint. A table replacement or storage rewrite invalidates the signed preview. For the fallback scan, [MOVE](https://www.postgresql.org/docs/current/sql-move.html) skips rows without sending them to the API. Add an explicit unique order for [predictable SQL results](https://www.postgresql.org/docs/current/queries-limit.html). PostgreSQL counts run separately from the first batch and can finish later.

### BigQuery

Open one query job, then [page within its stored result](https://cloud.google.com/bigquery/docs/reference/rest/v2/jobs/getQueryResults). A signed `page_token` accompanies absolute jumps. Use the returned `total_rows` for the matching result size. Resuming a job rechecks grants and validates the statement with a [dry run](https://cloud.google.com/bigquery/docs/running-queries#dry-run). Jobs expire in Explore after 15 minutes from creation. Refresh to see current data. Previously materialized results can outlive a change in a native row policy that still permits the query.

### Browser memory

Each result retains up to five contiguous pages, 5,000 rows or an estimated 12 MiB of serialized data, whichever comes first. A single oversized page stays available by itself with manual paging. There is no fixed tab limit. Open Data tabs share a 48 MiB estimate and evict the least recently used inactive previews. Only the active grid mounts visible rows and a small margin. Hidden tabs keep their layout and scroll position. Hidden statistics retain calculated values and expanded details. These limits apply to result data and exclude browser overhead and downloads.

While Explore is open, the browser can reuse up to five recently closed previews for five minutes from their first batch. It estimates a 16 MiB budget for their payloads and evicts the least recently used views. Counts have their own expiry and can be shared with statistics. The browser stores rows only in memory. Leaving Explore, switching organizations, changing user or permissions, or discovering an updated reader or a removed table clears the workspace. An unobserved change to database grants can leave a previously delivered preview available for the remainder of its reuse period. **Refresh** refetches the first batch and total.

## Structure and column statistics

`GET /api/warehouse/explore/structure?schema_name=…&table_name=…` uses the active organization’s Explore reader. PostgreSQL uses one catalog query, with schema and relation grants checked at both ends of a foreign key. A unique index used for pagination is distinct from a primary key. Partial and expression indexes are excluded. BigQuery reads schema metadata and checks access to referenced tables in the same project. Its declared keys are informational.

The UI and clipboard use `data_type` from the warehouse. PostgreSQL supplies its canonical spelling via `format_type`, including type modifiers. BigQuery parameters, repeated types and nested fields are preserved. `translated_type` selects the calculation internally. The clipboard serializes only schema fields and key metadata, including whether a default exists. It excludes sample rows, default expressions and profiles.

The preview and statistics share a row count. The structure can render before that count returns. For up to 100,000 rows and 40 columns on PostgreSQL, the visible statistics pane requests up to three columns at a time. Larger tables, unknown counts and BigQuery use explicit per-column requests. Leaving a pane pauses its queue and lets running jobs finish. An open tab keeps its calculations when switching views. Closing the tab releases those results.

Each Explore task aggregates only the requested column through the organization's warehouse connection. PostgreSQL reads run inside a read-only transaction. When several non-null text values are all distinct, Explore skips the separate grouping query. Otherwise it groups by full values and returns up to five labels shortened to 256 characters plus an ellipsis. Each progress list in Redis expires independently ten minutes after its last update. Signed polling access expires ten minutes after submission. The browser discards each polling cache when its job finishes.

The Celery task skips result storage because its callers use the signed progress ID. This avoids a second result record for each column.

## SQL results and CSV

`POST /api/warehouse/explore/query` pages over the original read-only query, preserving all user-specified limits and offsets. The submitted statement stays separate from the editor draft. The browser exports a complete single page directly. For a multi-page query, `truncated` remains true on every page, including the last, so the browser requests a full export. Its signed `export_token` is valid for an hour and bound to the original SQL, user, membership, organization and warehouse connection.

`POST /api/warehouse/explore/query/download` accepts the original `sql` and `export_token`. The server checks the active role, receipt, current table grants and read-only SQL rules again. It reruns the query without the preview cap and preserves explicit limits and offsets. A repeat run can see newer data. An expired or mismatched receipt returns HTTP 409. The full-table download remains independent of the SQL editor and grid filters.

Both table and query CSV exports use a single warehouse read. PostgreSQL reads batches from a server-side cursor within a read-only transaction. BigQuery uses result pages. The server prepares an anonymous temporary file before sending a successful response so a late warehouse error can fail the request cleanly. Plan for temporary disk space and browser download capacity proportional to the file size. The query timeout and BigQuery billing limit still apply. Run the API and worker releases together and verify gateway timeouts before widening the pilot.

## Rehearse locally

The regression suites cover role grants, SQL validation, bound filters, read-only transactions, result paging and CSV export. The PostgreSQL tests use disposable tables. BigQuery reader tests use a simulated SDK client. Run the following checks from `backend/` with an isolated local PostgreSQL test database.

```sh
cd backend
uv run python -m pytest -q \
  ddpui/tests/core/ai/test_sql_guard.py \
  ddpui/tests/core/test_explore*.py \
  ddpui/tests/api_tests/test_explore.py \
  ddpui/tests/core/datainsights/insights/test_boolean_insights.py
```

Use an isolated development PostgreSQL database. Run [the synthetic fixture](../../webapp/e2e/fixtures/explore.sql) once as the table owner. When the normal Dalgo warehouse login differs from the fixture owner, pass its role name as `-v warehouse_role="$WAREHOUSE_ROLE"`. This grants the normal login access to the selected synthetic tables without creating another login. The fixture leaves `training_private` ungranted. The test expects 750 wide rows and 600 narrow rows. Its policy example exposes two of three rows only when the normal warehouse role is subject to that policy. Set `E2E_BASE_URL`, `E2E_EXPLORE_ORG`, `E2E_ADMIN_EMAIL` and `E2E_ADMIN_PASSWORD` in the test environment. Keep `DATA_STATISTICS` enabled for statistics checks. Run the browser tests from `webapp/`.

```sh
psql -X -v ON_ERROR_STOP=1 -v warehouse_role="$WAREHOUSE_ROLE" -f e2e/fixtures/explore.sql
```

```sh
npx playwright test e2e/explore.spec.ts --project=chromium --workers=1
```

The browser suite checks stacked sorts across rows 300 and 301, Match all and Match any, frozen columns, hidden fields, row details, request counts on reopen, boolean statistics and a 1,500-row download from a 1,000-row preview.

For a pilot, repeat the workflow with an Admin and an Analyst, then check a Member's menu, direct URL and API requests. Compare 100 and 300 rows per fetch on narrow and wide data. Record first-row latency, whether scrolling pauses at batch boundaries, and any step requiring an external client. Test a prohibited table and a native row policy in both preview and SQL. BigQuery tests use the real SDK with simulated responses. Verify on staging BigQuery before production rollout.

## Reproduce large-table checks

Run the optional benchmark from `backend/` against an isolated PostgreSQL test database. It builds the 15-column synthetic training fixture in a rollback-only transaction and reports median timings over three reads. Results include catalog lookup, paging and conversion in the service, excluding HTTP and browser work. The old whole-row sort is measured as SQL execution and fetch only.

```sh
EXPLORE_BENCH_ROWS=5000000 uv run python -m pytest -s -q \
  ddpui/tests/core/test_explore_paging.py::test_scale_timings
```

One local run against PostgreSQL 15 with 5,000,000 synthetic rows returned the following medians in milliseconds. Each page contained 300 rows. The jump started at row 4,500,001. These figures vary with load, query plans and row width.

| Source | First page | Jump | Next page after jump | Previous page |
| --- | ---: | ---: | ---: | ---: |
| Heap without a key | 15.79 | 386.63 | 21.59 | 15.25 |
| View without a key | 14.54 | 185.31 | 177.50 | 176.04 |
| Table with a primary key | 25.57 | 315.38 | 28.94 | 20.57 |

The earlier whole-row ordering query took 8,921 ms to fetch the first page of the same view. The separate count took 211 ms. On the unindexed heap, the next filtered page near the end took 11 ms. Ordering by status and descending ID took 1,463 ms for the first page and 1,579 ms for the next. Index frequently used sort and filter fields where the warehouse permits it.

For browser tests, load [the separate scale fixture](../../webapp/e2e/fixtures/explore-scale.sql) once in a disposable local warehouse alongside the original fixture. The script creates an `explore_scale` schema with 1,000,037 rows in a keyless table, a non-null unique index example and two views. Pass the normal local warehouse role when it differs from the fixture owner. These grants are only for synthetic local fixtures. From `webapp/`, with the normal warehouse connection configured, run

```sh
psql -X -v ON_ERROR_STOP=1 -v warehouse_role="$WAREHOUSE_ROLE" -f e2e/fixtures/explore-scale.sql
E2E_EXPLORE_SCALE=1 npx playwright test e2e/explore.spec.ts --project=chromium --workers=1
```

The scale checks include jumping near the end, moving both ways through a bounded window, reopening a deep tab, preserving a SQL draft and verifying every record in both million-row CSV downloads.
