"""Explore operations shared by the tabbed grid, SQL and existing table tools."""

import csv
import hashlib
import json
import math
from contextlib import closing
from decimal import Decimal
from typing import TextIO

from django.conf import settings
from django.core import signing
from sqlglot.errors import SqlglotError

from ddpui.core.ai.guards import sql_guard
from ddpui.core.explore.errors import ACCESS_DENIED, INVALID_QUERY, READ_ONLY, ExploreError
from ddpui.core.explore.paging import Page, read_page
from ddpui.core.explore.preview import compile_preview, require_column
from ddpui.core.explore.readers import BigQueryReader, PostgresReader
from ddpui.core.explore.scope import warehouse_scope
from ddpui.models.org import OrgWarehouse
from ddpui.models.org_user import OrgUser
from ddpui.schemas.warehouse_api_schemas import (
    ExploreColumn,
    ExplorePreviewRequest,
    ExploreQueryDownloadRequest,
    ExploreQueryResult,
    ExploreResult,
    ExploreSort,
)
from ddpui.utils.helpers import convert_to_standard_types

Reader = PostgresReader | BigQueryReader


def _value(value):
    """Use the app's scalar conversions, preserving exact values outside JS precision."""
    if isinstance(value, (memoryview, bytes, bytearray)):
        return bytes(value).hex()
    if isinstance(value, int) and abs(value) > (2**53 - 1):
        return str(value)
    if isinstance(value, Decimal) and (not value.is_finite() or len(value.as_tuple().digits) > 15):
        return str(value)
    if isinstance(value, (tuple, list)):
        return [_value(item) for item in value]
    if isinstance(value, dict):
        return {key: _value(item) for key, item in value.items()}
    converted = convert_to_standard_types(value)
    if isinstance(converted, float) and not math.isfinite(converted):
        return str(value)
    if converted is None or isinstance(converted, (str, int, float)):
        return converted
    return str(converted)


def _result(page: Page, result_type=ExploreResult):
    return result_type(
        columns=[ExploreColumn(name=c.name, data_type=c.data_type) for c in page.raw.columns],
        rows=[[_value(value) for value in row] for row in page.raw.rows],
        offset=page.offset,
        page_size=page.page_size,
        previous_cursor=page.previous_cursor,
        next_cursor=page.next_cursor,
        page_token=page.page_token,
        total_rows=page.total_rows,
    )


def list_tables(reader: Reader, warehouse: OrgWarehouse):
    scope = warehouse_scope(reader, warehouse)
    return [
        {
            "id": f"{schema}-{table}",
            "schema": schema,
            "name": table,
            "type": "source",
            "qualified_name": reader.qualified_name(schema, table),
            "warehouse_scope": scope,
            "warehouse_dialect": reader.dialect,
        }
        for schema, table in sorted(reader.tables())
    ]


def preview(reader: Reader, membership: OrgUser, warehouse_id: int, payload: ExplorePreviewRequest):
    size = settings.EXPLORE_PREVIEW_BATCH_SIZE
    if size <= 0:
        raise ExploreError(503, "Configure a positive preview batch size.")
    columns = reader.columns(payload.schema_name, payload.table)
    scope = [warehouse_id, payload.model_dump(exclude={"cursor", "offset", "page_token"})]
    return _result(
        read_page(reader, membership, scope, size, payload.cursor, payload=payload, columns=columns)
    )


def _guarded_sql(reader: Reader, sql: str, *, max_rows: int | None) -> str:
    if not sql.strip():
        raise ExploreError(400, INVALID_QUERY)

    allowed = reader.tables()
    try:
        return sql_guard.validate(
            sql,
            reader.dialect,
            sorted({schema for schema, _ in allowed}),
            max_rows,
            allowed_tables=allowed,
            catalog=reader.catalog,
        ).sql
    except sql_guard.ScopeError as exc:
        raise ExploreError(403, ACCESS_DENIED) from exc
    except sql_guard.ReadOnlyError as exc:
        raise ExploreError(400, READ_ONLY) from exc
    except (sql_guard.GuardError, SqlglotError, ValueError, RecursionError) as exc:
        raise ExploreError(400, INVALID_QUERY) from exc


def _export_signer(reader: Reader, membership: OrgUser, warehouse: OrgWarehouse, sql: str):
    # Bind the receipt to the original text and active reader. Neither the SQL
    # nor any account/destination identifiers are serialized into the token.
    scope = [
        membership.user_id,
        membership.pk,
        membership.org_id,
        warehouse_scope(reader, warehouse),
        sql,
    ]
    digest = hashlib.sha256(json.dumps(scope).encode()).hexdigest()
    return signing.TimestampSigner(salt=f"ddpui.explore.csv.v1.{digest}")


def query(
    reader: Reader,
    membership: OrgUser,
    warehouse: OrgWarehouse,
    sql: str,
    cursor=None,
    *,
    offset=None,
    page_token=None,
):
    size = settings.EXPLORE_SQL_MAX_ROWS
    if size <= 0:
        raise ExploreError(503, "Configure a positive SQL page size.")
    statement = _guarded_sql(reader, sql, max_rows=None)
    scope = [warehouse_scope(reader, warehouse), sql]
    page = read_page(
        reader, membership, scope, size, cursor, sql=statement, jump=offset, token=page_token
    )
    result = _result(page, ExploreQueryResult)
    # Keep the original download contract on all pages, including the tail.
    result.truncated = bool(page.previous_cursor or page.next_cursor)
    if result.truncated:
        result.export_token = _export_signer(reader, membership, warehouse, sql).sign("csv")
    return result


def _csv_value(value):
    # Protect spreadsheet readers without changing native signed numbers or
    # routing precise decimal values through a floating-point conversion.
    if isinstance(value, str):
        if value.startswith(("\t", "\r", "\n")) or value.lstrip().startswith(("=", "+", "-", "@")):
            return "'" + value
        return value
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float, Decimal)):
        return value
    if isinstance(value, (tuple, list, dict)):
        return json.dumps(_value(value), ensure_ascii=False, separators=(",", ":"))
    return _value(value)


def write_query_csv(
    reader: Reader,
    membership: OrgUser,
    warehouse: OrgWarehouse,
    payload: ExploreQueryDownloadRequest,
    output: TextIO,
):
    signer = _export_signer(reader, membership, warehouse, payload.sql)
    try:
        if signer.unsign(payload.export_token, max_age=3600) != "csv":
            raise signing.BadSignature
    except signing.BadSignature as exc:
        raise ExploreError(
            409, "Results expired or changed. Run the query again to download."
        ) from exc

    # Recheck current table grants and validate the original statement. This
    # keeps the user's LIMIT and OFFSET without the SQL grid's injected limit.
    sql = _guarded_sql(reader, payload.sql, max_rows=None)
    _write_csv(reader, sql, output)


def write_table_csv(reader: Reader, schema: str, table: str, output: TextIO):
    """One grant-checked read, independent of filters and grid page boundaries."""
    reader.columns(schema, table)
    _write_csv(reader, f"SELECT * FROM {reader.qualified_name(schema, table)}", output)


def _write_csv(reader: Reader, sql: str, output: TextIO):
    writer = csv.writer(output)
    with closing(reader.export_rows(sql)) as rows:
        for row in rows:
            writer.writerow(_csv_value(value) for value in row)


def table_rows(
    reader: Reader, schema: str, table: str, page: int, limit: int, order_by=None, order=1
):
    """Keep the shared chart and Transform table-data contract under warehouse grants."""
    if not 1 <= limit <= 30000 or page < 1:
        raise ExploreError(400, "Invalid table page size or number.")
    columns = reader.columns(schema, table)
    payload = ExplorePreviewRequest(
        schema=schema,
        table=table,
        sort=ExploreSort(column=order_by, direction="asc" if order == 1 else "desc")
        if order_by
        else None,
    )
    sql, params = compile_preview(payload, columns, reader.dialect, limit, (page - 1) * limit)
    raw = reader.execute(sql, params)
    return [{col.name: _value(value) for col, value in zip(raw.columns, row)} for row in raw.rows]


def table_count(reader: Reader, schema: str, table: str) -> int:
    reader.columns(schema, table)
    source = reader.qualified_name(schema, table)
    return reader.execute(f"SELECT COUNT(*) FROM {source}").rows[0][0]


def column_values(reader: Reader, schema: str, table: str, column: str):
    field = require_column(reader.columns(schema, table), column)
    source = reader.qualified_name(schema, table)
    quoted = (
        ('"' + field.name.replace('"', '""') + '"')
        if reader.dialect == "postgres"
        else f"`{field.name}`"
    )
    result = reader.execute(
        f"SELECT DISTINCT {quoted} FROM {source} WHERE {quoted} IS NOT NULL ORDER BY 1 LIMIT 500"
    )
    return [str(row[0]) for row in result.rows if str(row[0]).strip()]
