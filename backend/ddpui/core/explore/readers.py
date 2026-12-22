"""Bounded warehouse transports. The active org supplies the destination and reader."""

import json
from contextlib import contextmanager
from dataclasses import dataclass
from time import monotonic
from typing import NamedTuple
from uuid import uuid4

import psycopg2
from django.conf import settings
from django.utils.crypto import salted_hmac
from google.api_core import exceptions as google_errors
from google.cloud import bigquery
from sqlalchemy.exc import SQLAlchemyError

from ddpui.utils.secretsmanager import retrieve_warehouse_credentials
from ddpui.core.explore.errors import (
    ACCESS_DENIED,
    INVALID_QUERY,
    QUERY_TIMEOUT,
    WAREHOUSE_UNAVAILABLE,
    ExploreError,
)
from ddpui.models.org import OrgWarehouse
from ddpui.utils.warehouse.client.postgres import PostgresClient
from ddpui.utils.warehouse.client.warehouse_interface import WarehouseType

_EXPORT_BATCH_SIZE = 500


def _config_version(creds: dict) -> str:
    """Invalidate cached scopes after a reader change without exposing connection details."""
    return salted_hmac(
        "ddpui.explore.reader.v1", json.dumps(creds, sort_keys=True), algorithm="sha256"
    ).hexdigest()


class Relation(NamedTuple):
    # Invalidate signed continuations after a dbt swap or storage rewrite.
    version: str = ""
    heap: bool = False
    has_indexes: bool = True


class Column(NamedTuple):
    name: str
    data_type: str
    # Primary or otherwise proven unique and NOT NULL, in index order.
    primary: bool = False
    key_position: int = 0
    not_null: bool = False
    relation: Relation = Relation()


@dataclass
class Result:
    columns: list[Column]
    rows: list[tuple]


def timeout_seconds() -> int:
    if settings.EXPLORE_TIMEOUT_SECONDS <= 0:
        raise ExploreError(503, "Configure a positive Explore timeout.")
    return settings.EXPLORE_TIMEOUT_SECONDS


# Keep discovery and column lookup subject to the same grants, including schema USAGE.
PG_RELATIONS = """
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace = n.oid
    WHERE c.relkind IN ('r', 'p', 'v', 'm')
      AND left(n.nspname, 3) <> 'pg_'
      AND n.nspname NOT IN ('information_schema', 'airbyte_internal')
      AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
"""


class PostgresReader:
    dialect = "postgres"

    def __init__(self, creds: dict):
        self.catalog = creds["database"]
        self.config_version = _config_version(creds)
        self.engine = PostgresClient(creds).engine

    @contextmanager
    def _read_only_cursor(self):
        # Roll back all transaction-local settings before returning to the pool.
        try:
            with self.engine.connect() as connection:
                transaction = connection.begin()
                try:
                    with connection.connection.cursor() as cursor:
                        cursor.execute("SET TRANSACTION READ ONLY")
                        cursor.execute(
                            "SET LOCAL statement_timeout = %s", (timeout_seconds() * 1000,)
                        )
                        cursor.execute("SET LOCAL search_path = pg_catalog")
                        yield cursor
                finally:
                    transaction.rollback()
        except psycopg2.errors.QueryCanceled as exc:
            raise ExploreError(408, QUERY_TIMEOUT) from exc
        except (psycopg2.errors.InsufficientPrivilege, psycopg2.errors.UndefinedTable) as exc:
            raise ExploreError(403, ACCESS_DENIED) from exc
        except (psycopg2.DataError, psycopg2.ProgrammingError) as exc:
            raise ExploreError(400, INVALID_QUERY) from exc
        except (psycopg2.Error, SQLAlchemyError) as exc:
            raise ExploreError(
                503, "Warehouse request failed. Check the connection and retry."
            ) from exc

    def _run(self, sql: str, params: dict | None = None, *, metadata=False):
        with self._read_only_cursor() as cursor:
            cursor.execute(sql, params)
            fields = cursor.description
            rows = cursor.fetchall()
            if metadata:
                return rows
            return self._result(cursor, fields, rows)

    @staticmethod
    def _result(cursor, fields, rows):
        cursor.execute(
            "SELECT oid, format_type(oid, NULL) FROM pg_type WHERE oid = ANY(%s)",
            ([col.type_code for col in fields],),
        )
        types = dict(cursor.fetchall())
        return Result(
            [Column(col.name, types.get(col.type_code, "unknown")) for col in fields], rows
        )

    def read_window(self, sql: str, params, skip: int, take: int) -> Result:
        """Visit a slice without changing the plan or transferring skipped rows.

        Never hold a transaction or a server cursor between HTTP requests.
        The same DECLARE statement is used at every depth. In particular, do
        not inject varying LIMITs into a view or into a user query.
        """
        deadline = monotonic() + timeout_seconds()
        with self._read_only_cursor() as control:
            # Coordinated scans can start midway through a large relation.
            # Workers can interleave unordered tuples differently on each read.
            control.execute("SET LOCAL synchronize_seqscans = off")
            control.execute("SET LOCAL max_parallel_workers_per_gather = 0")
            name = f"explore_{uuid4().hex}"
            with control.connection.cursor(name=name, scrollable=False) as cursor:
                cursor.execute(sql, params)
                # MOVE accepts a signed 32-bit count, while absolute row
                # positions can be larger. Stop immediately at end of data.
                while skip:
                    if skip > 2**31 - 1:
                        control.execute(f'MOVE FORWARD 2147483647 FROM "{name}"')
                        skip = skip - (2**31 - 1) if control.rowcount == 2**31 - 1 else 0
                    else:
                        cursor.scroll(skip, mode="relative")
                        skip = 0
                    remaining = deadline - monotonic()
                    if remaining <= 0:
                        raise ExploreError(408, QUERY_TIMEOUT)
                    control.execute(
                        "SET LOCAL statement_timeout = %s", (max(1, int(remaining * 1000)),)
                    )
                rows = cursor.fetchmany(take)
                return self._result(control, cursor.description, rows)

    def export_rows(self, sql: str):
        """Yield positional column names, then rows from one server-side cursor."""
        deadline = monotonic() + timeout_seconds()
        with self._read_only_cursor() as control:
            with control.connection.cursor(name=f"explore_{uuid4().hex}") as cursor:
                cursor.execute(sql)
                first = True
                while True:
                    # PostgreSQL resets statement_timeout for each FETCH. Keep one
                    # overall deadline, including the time spent formatting batches.
                    remaining = deadline - monotonic()
                    if remaining <= 0:
                        raise ExploreError(408, QUERY_TIMEOUT)
                    control.execute(
                        "SET LOCAL statement_timeout = %s", (max(1, int(remaining * 1000)),)
                    )
                    rows = cursor.fetchmany(_EXPORT_BATCH_SIZE)
                    if first:
                        # A named cursor only has a description after its first FETCH.
                        yield tuple(field.name for field in cursor.description)
                        first = False
                    if not rows:
                        break
                    yield from rows

    def tables(self) -> set[tuple[str, str]]:
        return set(self._run("SELECT n.nspname, c.relname " + PG_RELATIONS, metadata=True))

    def columns(self, schema: str, table: str) -> list[Column]:
        # Pick one complete key. INCLUDE attributes are not keys, partial and
        # expression indexes do not prove uniqueness of the visible columns,
        # and an ordinary inheritance parent's index omits its children.
        rows = self._run(
            f"""WITH permitted AS (
                    SELECT c.oid, c.relkind, c.relhassubclass, c.relfilenode, c.relhasindex,
                           current_setting('server_version_num')::int >= 140000
                           AND c.relkind IN ('r', 'm') AND NOT c.relhassubclass
                           AND NOT c.relrowsecurity
                           AND c.relam = (SELECT oid FROM pg_am WHERE amname = 'heap') AS heap
                    {PG_RELATIONS} AND n.nspname=%(schema)s AND c.relname=%(table)s
                ), candidate AS (
                    SELECT i.indkey, i.indnkeyatts
                    FROM permitted p
                    JOIN pg_index i ON i.indrelid = p.oid
                    JOIN pg_class idx ON idx.oid = i.indexrelid
                    JOIN pg_am am ON am.oid = idx.relam AND am.amname = 'btree'
                    WHERE i.indisunique AND i.indisvalid AND i.indisready AND i.indimmediate
                      AND i.indpred IS NULL AND i.indexprs IS NULL
                      AND (p.relkind <> 'r' OR NOT p.relhassubclass)
                      AND NOT EXISTS (
                          SELECT 1 FROM unnest(i.indkey) WITH ORDINALITY k(num, pos)
                          JOIN pg_attribute a ON a.attrelid=p.oid AND a.attnum=k.num
                          JOIN pg_opclass op ON op.oid=i.indclass[k.pos::int-1]
                          WHERE k.pos <= i.indnkeyatts
                            AND (NOT a.attnotnull OR NOT op.opcdefault
                                 OR i.indcollation[k.pos::int-1] <> a.attcollation)
                      )
                    ORDER BY i.indisprimary DESC, i.indnkeyatts, i.indexrelid
                    LIMIT 1
                ), selected_key AS (
                    SELECT k.num, k.pos FROM candidate,
                         unnest(indkey) WITH ORDINALITY k(num, pos)
                    WHERE k.pos <= indnkeyatts
                )
                SELECT a.attname, format_type(a.atttypid, a.atttypmod),
                       k.pos IS NOT NULL, COALESCE(k.pos, 0), a.attnotnull,
                       p.oid::text || '.' || p.relfilenode::text, p.heap, p.relhasindex
                FROM pg_attribute a JOIN permitted p ON p.oid=a.attrelid
                LEFT JOIN selected_key k ON k.num=a.attnum
                WHERE a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum""",
            {"schema": schema, "table": table},
            metadata=True,
        )
        if not rows:
            raise ExploreError(403, ACCESS_DENIED)
        relation = Relation(*rows[0][5:])
        return [Column(*row[:5], relation=relation) for row in rows]

    def execute(self, sql: str, params=None) -> Result:
        return self._run(sql, params)

    @staticmethod
    def qualified_name(schema: str, table: str) -> str:
        return ".".join('"' + part.replace('"', '""') + '"' for part in (schema, table))


class BigQueryReader:
    dialect = "bigquery"
    _read = "bigquery.tables.getData"

    def __init__(self, creds: dict, location: str | None):
        self.catalog = creds["project_id"]
        self.config_version = _config_version(creds)
        self.location = location
        self.client = bigquery.Client.from_service_account_info(creds, project=self.catalog)
        self.deadline = monotonic() + timeout_seconds()

    def remaining(self):
        seconds = self.deadline - monotonic()
        if seconds <= 0:
            raise ExploreError(408, QUERY_TIMEOUT)
        return seconds

    def verify_identity(self):
        # A positive scan budget is required. The SQL guard validates user
        # statements before they reach this client.
        if settings.EXPLORE_BIGQUERY_MAX_BYTES <= 0:
            raise ExploreError(503, "Configure a positive BigQuery scan budget.")

    def _permitted(self, ref) -> bool:
        response = self.client.test_iam_permissions(
            ref, [self._read], retry=None, timeout=self.remaining()
        )
        granted = response.get("permissions", [])
        return self._read in granted

    def tables(self) -> set[tuple[str, str]]:
        permitted = set()
        for dataset in self.client.list_datasets(retry=None, timeout=self.remaining()):
            if dataset.dataset_id == "airbyte_internal":
                continue
            for item in self.client.list_tables(dataset, retry=None, timeout=self.remaining()):
                if self._permitted(item):
                    permitted.add((dataset.dataset_id, item.table_id))
        return permitted

    def readable_table(self, schema: str, table: str) -> bigquery.Table:
        # Construct the resource path from parts; never accept an alternate project.
        if schema == "airbyte_internal" or any(c in schema + table for c in "./\\`$@*"):
            raise ExploreError(403, ACCESS_DENIED)
        ref = bigquery.DatasetReference(self.catalog, schema).table(table)
        if not self._permitted(ref):
            raise ExploreError(403, ACCESS_DENIED)
        return self.client.get_table(ref, retry=None, timeout=self.remaining())

    def columns(self, schema: str, table: str) -> list[Column]:
        return self._columns(self.readable_table(schema, table).schema)

    @staticmethod
    def _columns(fields):
        return [
            Column(
                field.name,
                f"ARRAY<{field.field_type}>" if field.mode == "REPEATED" else field.field_type,
            )
            for field in fields
        ]

    def qualified_name(self, schema: str, table: str) -> str:
        return f"`{self.catalog}.{schema}.{table}`"

    def execute(self, sql: str, params=None) -> Result:
        with self._query_result(sql, params) as (schema, result):
            return Result(self._columns(schema), [tuple(row.values()) for row in result])

    def export_rows(self, sql: str):
        """Yield positional column names, then one BigQuery result page at a time."""
        with self._query_result(sql, page_size=_EXPORT_BATCH_SIZE) as (schema, result):
            yield tuple(field.name for field in schema)
            for page in result.pages:
                self.remaining()
                for row in page:
                    yield tuple(row.values())
                self.remaining()

    @contextmanager
    def _query_result(self, sql: str, params=None, *, page_size=None, start_index=None):
        self.verify_identity()
        config = bigquery.QueryJobConfig(
            use_legacy_sql=False,
            maximum_bytes_billed=settings.EXPLORE_BIGQUERY_MAX_BYTES,
            job_timeout_ms=max(1, int(self.remaining() * 1000)),
            query_parameters=params or [],
        )
        job_id = f"dalgo_explore_{uuid4().hex}"
        job = None
        try:
            job = self.client.query(
                sql,
                location=self.location,
                job_id=job_id,
                job_config=config,
                timeout=self.remaining(),
                retry=None,
                job_retry=None,
            )
            result = job.result(
                page_size=page_size,
                start_index=start_index,
                timeout=self.remaining(),
                retry=None,
                job_retry=None,
            )
            yield job.schema or result.schema, result
        except (TimeoutError, google_errors.DeadlineExceeded, ExploreError) as exc:
            try:
                if job is not None:
                    job.cancel(timeout=2, retry=None)
                else:
                    self.client.cancel_job(job_id, location=self.location, timeout=2, retry=None)
            except google_errors.GoogleAPIError:
                pass  # The server-side job deadline still applies.
            raise ExploreError(408, QUERY_TIMEOUT) from exc
        except google_errors.BadRequest as exc:
            if "bytes billed" in str(exc).lower():
                raise ExploreError(
                    400, "Scan budget exceeded. Filter partitions or select fewer columns."
                ) from exc
            if "timeout" in str(exc).lower() or "deadline" in str(exc).lower():
                raise ExploreError(408, QUERY_TIMEOUT) from exc
            raise ExploreError(400, INVALID_QUERY) from exc


def get_reader(
    warehouse: OrgWarehouse, creds: dict | None = None
) -> PostgresReader | BigQueryReader:
    creds = retrieve_warehouse_credentials(warehouse) if creds is None else creds
    if not creds:
        raise ExploreError(503, WAREHOUSE_UNAVAILABLE)
    try:
        if warehouse.wtype == WarehouseType.POSTGRES:
            return PostgresReader(creds)
        if warehouse.wtype == WarehouseType.BIGQUERY:
            return BigQueryReader(creds, warehouse.bq_location)
    except (SQLAlchemyError, ValueError, KeyError) as exc:
        raise ExploreError(503, WAREHOUSE_UNAVAILABLE) from exc
    raise ExploreError(400, "This warehouse type is not supported by Explore.")
