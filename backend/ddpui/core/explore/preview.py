"""Compile typed, bound filters and deterministic page ordering in the warehouse."""

import operator
from collections import defaultdict
from datetime import date, datetime, time, timezone
from decimal import Decimal, InvalidOperation

from google.cloud import bigquery
from sqlalchemy import Text, and_, bindparam, cast, column, func, literal_column, or_, table
from sqlalchemy.dialects import postgresql
from sqlalchemy.sql import quoted_name
from sqlalchemy_bigquery import BigQueryDialect

from ddpui.core.datainsights.query_builder import AggQueryBuilder
from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.readers import Column
from ddpui.schemas.warehouse_api_schemas import ExploreFilter, ExplorePreviewRequest


class _NativeBigQueryCompiler(BigQueryDialect.statement_compiler):
    """The BigQuery Jobs API uses @name rather than the SQLAlchemy DBAPI placeholders."""

    def bindparam_string(self, name, **kwargs):
        return f"@{name}"


def _typed_value(data_type: str, value: str):
    """Return a DBAPI value and the corresponding BigQuery parameter type."""
    kind = data_type.lower().split("(")[0]
    try:
        if kind in ("smallint", "integer", "bigint", "int64", "int"):
            return int(value), "INT64"
        if kind in ("float", "float64", "double precision", "real"):
            number = float(value)
            if not Decimal(str(number)).is_finite():
                raise ValueError
            return number, "FLOAT64"
        if kind in ("numeric", "decimal", "bignumeric"):
            number = Decimal(value)
            if not number.is_finite():
                raise ValueError
            return number, "BIGNUMERIC" if kind == "bignumeric" else "NUMERIC"
        if kind in ("boolean", "bool"):
            if value.lower() not in ("true", "false"):
                raise ValueError
            return value.lower() == "true", "BOOL"
        if kind == "date":
            return date.fromisoformat(value), "DATE"
        if kind == "datetime":
            return datetime.fromisoformat(value), "DATETIME"
        if kind.startswith("timestamp"):
            parsed = datetime.fromisoformat(value)
            if kind == "timestamp" and not parsed.tzinfo:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed, "TIMESTAMP"
        if kind.startswith("time"):
            return time.fromisoformat(value), "TIME"
        return value, "STRING"
    except (ValueError, InvalidOperation, OverflowError) as exc:
        raise ExploreError(
            400, "Invalid filter value. Check the column type and try again."
        ) from exc


def require_column(columns: list[Column], name: str) -> Column:
    for item in columns:
        if item.name == name:
            return item
    raise ExploreError(400, "Column not available. Sync the table list and try again.")


def column_expression(field: Column, is_bq: bool):
    expr = column(quoted_name(field.name, True))
    # Composite values have no portable comparison operators.
    if field.data_type.lower().startswith(
        ("json", "array", "record", "struct", "geography")
    ) or field.data_type.endswith("[]"):
        return func.to_json_string(expr) if is_bq else cast(expr, Text)
    return expr


def _condition(field: Column, rule: ExploreFilter, is_bq: bool, types: dict):
    expr = column_expression(field, is_bq)
    if rule.operator in ("is_null", "is_not_null"):
        raw = column(quoted_name(field.name, True))
        return raw.is_(None) if rule.operator == "is_null" else raw.is_not(None)
    name = f"filter_{len(types)}"
    if rule.operator == "contains":
        # STRPOS treats percent and underscore literally.
        types[name] = "STRING"
        return (
            func.strpos(func.lower(cast(expr, Text)), func.lower(bindparam(name, rule.value))) > 0
        )
    value, types[name] = _typed_value(field.data_type, rule.value)
    op = {
        "eq": operator.eq,
        "ne": operator.ne,
        "gt": operator.gt,
        "gte": operator.ge,
        "lt": operator.lt,
        "lte": operator.le,
    }[rule.operator]
    return op(expr, bindparam(name, value))


def _filter_expression(
    request: ExplorePreviewRequest, columns: list[Column], is_bq: bool, types: dict
):
    """Treat a field's selected values or range as a single rule in either match mode."""
    choices = defaultdict(list)
    ranges = defaultdict(list)
    conditions = []
    for rule in request.filters:
        field = require_column(columns, rule.column)
        condition = _condition(field, rule, is_bq, types)
        if rule.operator == "eq":
            choices[rule.column].append(condition)
        elif rule.operator in ("gt", "gte", "lt", "lte"):
            ranges[rule.column].append(condition)
        else:
            conditions.append(condition)

    conditions.extend(or_(*values) for values in choices.values())
    conditions.extend(and_(*bounds) for bounds in ranges.values())
    combine = and_ if request.filter_mode == "and" else or_
    return combine(*conditions)


def preview_statement(
    request: ExplorePreviewRequest, columns: list[Column], is_bq: bool, types: dict
):
    """Share the same quoted source and bound filter expression across paging strategies."""
    query = AggQueryBuilder()
    source = table(quoted_name(request.table, True), schema=quoted_name(request.schema_name, True))
    query.fetch_from_subquery(source.alias("d")).add_column(literal_column("d.*"))
    if request.filters:
        query.where_clause(_filter_expression(request, columns, is_bq, types))
    return query.build()


def preview_order(
    request: ExplorePreviewRequest, columns: list[Column], *, index_order: bool = True
) -> tuple[list[tuple[Column, bool]], list[Column]]:
    """Return validated user sorts and the remaining unique-key fields to break ties."""
    sorts = [request.sort] if request.sort else request.sorts
    explicit = [(require_column(columns, rule.column), rule.direction == "desc") for rule in sorts]
    selected = {field.name for field, _ in explicit}
    remaining = [field for field in columns if field.primary and field.name not in selected]
    if index_order:
        remaining.sort(key=lambda field: field.key_position)
    return explicit, remaining


def compile_preview(
    request: ExplorePreviewRequest,
    columns: list[Column],
    dialect: str,
    limit: int | None,
    offset: int | None,
    *,
    fast: bool = False,
):
    """Skip the whole-row tie breaker when paging a warehouse-managed result."""
    is_bq = dialect == "bigquery"
    types = {}
    statement = preview_statement(request, columns, is_bq, types)

    ordering = []
    sorts, remaining = preview_order(request, columns, index_order=fast)
    for field, descending in sorts:
        expr = column_expression(field, is_bq)
        order = expr.desc() if descending else expr.asc()
        ordering.append(order if fast and (field.primary or field.not_null) else order.nulls_last())
    ordering.extend(column_expression(field, is_bq).asc() for field in remaining)

    # Preserve deterministic ordering for legacy offset-based callers.
    if not fast and not any(field.primary for field in columns):
        ordering.append(
            literal_column("TO_JSON_STRING(d)" if is_bq else 'row_to_json(d.*)::text COLLATE "C"')
        )

    statement = statement.order_by(*ordering)
    if limit is not None:
        statement = statement.limit(limit)
    if offset:
        statement = statement.offset(offset)
    if is_bq:
        engine = BigQueryDialect()
        engine.statement_compiler = _NativeBigQueryCompiler
        compiled = statement.compile(dialect=engine)
        return str(compiled), [
            bigquery.ScalarQueryParameter(name, types.get(name, "INT64"), value)
            for name, value in compiled.params.items()
        ]
    compiled = statement.compile(dialect=postgresql.dialect())
    return str(compiled), compiled.params
