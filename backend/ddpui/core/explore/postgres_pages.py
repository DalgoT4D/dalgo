"""Stateless, bounded PostgreSQL reads when no logical seek key exists."""

import hashlib
import json

from sqlalchemy import bindparam, literal_column
from sqlalchemy.dialects import postgresql

from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.preview import preview_statement
from ddpui.core.explore.readers import PostgresReader, Result

_CHANGED = "Rows changed between pages. Refresh the table or run the query again."


def _encode(value):
    if isinstance(value, (memoryview, bytes, bytearray)):
        return value.hex()
    return str(value)


def boundary_digest(*rows: tuple) -> str:
    """Check overlapping rows without embedding their contents in a cursor."""
    encoded = json.dumps(rows, default=_encode, separators=(",", ":"))
    return hashlib.sha256(encoded.encode()).hexdigest()


def _position(tid: str) -> tuple[int, int]:
    block, item = tid[1:-1].split(",")
    return int(block), int(item)


def heap_scan(payload, columns):
    """Avoid a physical continuation when the planner could use an index filter."""
    relation = columns[0].relation
    if (
        not relation.heap
        or any(c.primary for c in columns)
        or payload.sorts
        or payload.sort
        or (payload.filters and relation.has_indexes)
    ):
        return None
    return preview_statement(payload, columns, False, {}).add_columns(literal_column("d.ctid"))


def _heap_window(reader, statement, skip, take, anchor, backwards):
    """Use a short-lived physical hint only for single heap scans.

    PostgreSQL 14+ can start a TID range scan at the previous page boundary.
    This is not a logical key. Check the order and the overlapping rows before
    accepting a continuation. Never expose the additional field to the grid.
    """
    tid = literal_column("d.ctid")
    if anchor:
        bound = bindparam("boundary", anchor["tid"])
        if backwards:
            # Bound the reverse sort to nearby blocks. Holes, wide rows or a
            # selective filter can leave too few rows. Fall back to a
            # normal scan at the same ordinal in that case.
            block, _ = _position(anchor["tid"])
            lower = max(0, block - max(32, take // 4))
            previous = (
                statement.where(tid <= bound, tid >= bindparam("lower", f"({lower},0)"))
                .order_by(tid.desc())
                .limit(take)
            )
            compiled = previous.compile(dialect=postgresql.dialect())
            raw = reader.execute(str(compiled), compiled.params)
            if len(raw.rows) == take:
                raw.rows.reverse()
                return raw
        else:
            statement = statement.where(tid >= bound)
            skip = 0
    compiled = statement.compile(dialect=postgresql.dialect())
    return reader.read_window(str(compiled), compiled.params, skip, take)


def scan_page(reader: PostgresReader, sql, params, size, start, anchor, backwards, *, heap=None):
    """Fetch one page plus one overlapping row on either side, never all rows.

    Re-run the same plan per request for views, filters and SQL. A changed
    boundary indicates a different order or a concurrent change. Refuse to
    join mismatched slices. An explicit jump starts a new window.
    """
    before = int(start > 0)
    skip, take = start - before, size + before + 1
    if heap is not None:
        raw = _heap_window(reader, heap, skip, take, anchor, backwards)
        positions = [_position(row[-1]) for row in raw.rows]
        if any(left >= right for left, right in zip(positions, positions[1:])):
            raise ExploreError(409, _CHANGED)
    else:
        raw = reader.read_window(sql, params, skip, take)
    rows = raw.rows
    end = before + size
    if anchor:
        edge = end if backwards else before
        if len(rows) <= edge or boundary_digest(rows[edge - 1], rows[edge]) != anchor["edge"]:
            raise ExploreError(409, _CHANGED)

    def boundary(i, reverse):
        hint = {"edge": boundary_digest(rows[i - 1], rows[i])}
        if heap is not None:
            hint["tid"] = rows[i if reverse else i - 1][-1]
        return hint

    previous = boundary(before, True) if before and len(rows) > before else None
    following = boundary(end, False) if len(rows) > end else None
    page = Result(raw.columns, rows[before:end])
    if heap is not None:
        page = Result(raw.columns[:-1], [row[:-1] for row in page.rows])
    return page, previous, following
