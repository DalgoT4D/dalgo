"""PostgreSQL ordered seeks, with a checked physical tie-breaker for sorted heaps."""

import re
from datetime import date

from sqlalchemy import and_, bindparam, false, literal_column, or_, true, tuple_
from sqlalchemy.dialects import postgresql

from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.postgres_pages import boundary_digest
from ddpui.core.explore.preview import column_expression, preview_order, preview_statement
from ddpui.core.explore.readers import Column, PostgresReader, Result
from ddpui.schemas.warehouse_api_schemas import ExplorePreviewRequest

# Only seek on fields we can round-trip through a signed JSON cursor. In particular,
# psycopg's decoded JSON/array values differ from the SQL text Explore sorts on.
_SEEK_TYPES = {
    "smallint",
    "integer",
    "bigint",
    "numeric",
    "decimal",
    "real",
    "double precision",
    "boolean",
    "text",
    "character",
    "character varying",
    "varchar",
    "uuid",
    "bytea",
    "date",
    "timestamp",
    "timestamp with time zone",
    "timestamp without time zone",
}

Anchor = list[str | None]
SeekHint = Anchor | dict | None
Order = list[tuple[Column, bool]]
# Only added to a validated user sort. It is never a selectable or filterable
# field, nor an identifier saved beyond the lifetime of a signed preview.
_HEAP_TIE = Column("ctid", "tid", True)


def _seek_order(payload: ExplorePreviewRequest, columns: list[Column]) -> Order:
    sorts, remaining = preview_order(payload, columns)
    if not any(field.primary for field in columns):
        if not sorts or not columns[0].relation.heap:
            return []
        remaining = [_HEAP_TIE]
    order = sorts + [(field, False) for field in remaining]
    for field, _ in order:
        # Strip precision/length, retaining timezone and array suffixes.
        if (
            field is not _HEAP_TIE
            and re.sub(r"\([\d, ]+\)", "", field.data_type.lower()) not in _SEEK_TYPES
        ):
            return []
    return order


def can_seek(payload: ExplorePreviewRequest, columns: list[Column]) -> bool:
    """Use the warehouse-managed paging strategy if any order value is lossy."""
    return bool(_seek_order(payload, columns))


def _nullable(field: Column) -> bool:
    return not (field.primary or field.not_null)


def _boundary(order: Order, anchor: Anchor, backwards: bool):
    if (
        not isinstance(anchor, list)
        or len(anchor) != len(order)
        or any(
            (not _nullable(field) if value is None else not isinstance(value, str))
            for (field, _), value in zip(order, anchor)
        )
    ):
        raise ExploreError(409, "Preview expired or changed. Reload it to start again.")

    expressions = [column_expression(field, False) for field, _ in order]
    params = [bindparam(f"seek_{i}", value) for i, value in enumerate(anchor)]
    descending = order[0][1]
    # Include a physical boundary and verify it before removing the overlap.
    # Even an UPDATE can move it, unlike a stable business key.
    inclusive = order[-1][0] is _HEAP_TIE
    if all(not _nullable(field) and desc == descending for field, desc in order):
        # A single row comparison gives PostgreSQL one B-tree range, even for
        # a composite key. Comparing the first field alone would drop ties.
        left = tuple_(*expressions) if len(order) > 1 else expressions[0]
        right = tuple_(*params) if len(order) > 1 else params[0]
        if inclusive:
            return left <= right if descending != backwards else left >= right
        return left < right if descending != backwards else left > right

    # Work from the least significant field up. Only equal values reach the
    # next sort. NULLs are last in display order and first in a reverse scan.
    after = true() if inclusive else false()
    for i in reversed(range(len(order))):
        field, desc = order[i]
        expr, param = expressions[i], params[i]
        if anchor[i] is None:
            after = and_(expr.is_(None), after)
            if backwards:
                after = or_(expr.is_not(None), after)
        else:
            later = expr < param if desc != backwards else expr > param
            if not backwards and _nullable(field):
                later = or_(later, expr.is_(None))
            after = or_(later, and_(expr == param, after))
    return after


def _anchor(row: tuple, positions: list[int]) -> Anchor | None:
    """Bind exact text representations so PostgreSQL infers each native column type."""
    values = []
    for i in positions:
        value = row[i]
        if isinstance(value, date) and value.year in (1, 9999):
            # psycopg maps PostgreSQL +/-infinity to the Python date extremes.
            return None
        if isinstance(value, (bytes, bytearray, memoryview)):
            value = "\\x" + value.hex()
        values.append(None if value is None else str(value))
    return values


def seek_page(
    reader: PostgresReader,
    payload: ExplorePreviewRequest,
    columns: list[Column],
    size: int,
    offset: int,
    anchor: SeekHint = None,
    backwards: bool = False,
) -> tuple[Result, bool, SeekHint, SeekHint]:
    """Seek from a signed boundary, or use an ordinal for jumps and oversized keys."""
    order = _seek_order(payload, columns)
    if not order:
        raise ValueError("Keyset paging requires a supported unique order.")
    statement = preview_statement(payload, columns, False, {})
    physical = order[-1][0] is _HEAP_TIE
    overlap = physical and anchor is not None
    expected = None
    if physical:
        statement = statement.add_columns(literal_column("d.ctid"))
        if overlap:
            expected, anchor = anchor["edge"], anchor.get("values")
    # If a physical sort value cannot be carried between requests, keep
    # the same overlap check but locate it by position in forward order.
    check_tail = overlap and anchor is None and backwards
    if check_tail:
        backwards = False
    elif overlap and anchor is None:
        offset -= 1
    if anchor is not None:
        statement = statement.where(_boundary(order, anchor, backwards))
    elif offset:
        statement = statement.offset(offset)
    for field, desc in order:
        expr = column_expression(field, False)
        term = expr.desc() if desc != backwards else expr.asc()
        # Keep default index null placement for guaranteed non-null fields.
        if _nullable(field):
            term = term.nulls_first() if backwards else term.nulls_last()
        statement = statement.order_by(term)
    compiled = statement.limit(size + 1 + int(overlap)).compile(dialect=postgresql.dialect())
    raw = reader.execute(str(compiled), compiled.params)
    indices = {column.name: i for i, column in enumerate(raw.columns)}
    positions = [indices[field.name] for field, _ in order]
    if overlap:
        edge = size if check_tail else 0
        if len(raw.rows) <= edge or boundary_digest(raw.rows[edge]) != expected:
            raise ExploreError(409, "Rows changed between pages. Refresh the table and try again.")
    begin = int(overlap and not check_tail)
    more = offset > 0 if check_tail else len(raw.rows) > size + begin
    rows = raw.rows[begin : size + begin]
    if backwards:
        rows.reverse()
    first = _anchor(rows[0], positions) if rows else None
    last = _anchor(rows[-1], positions) if rows else None
    if physical:
        if rows:
            first = {"values": first, "edge": boundary_digest(rows[0])}
            last = {"values": last, "edge": boundary_digest(rows[-1])}
        return Result(raw.columns[:-1], [row[:-1] for row in rows]), more, first, last
    return Result(raw.columns, rows), more, first, last
