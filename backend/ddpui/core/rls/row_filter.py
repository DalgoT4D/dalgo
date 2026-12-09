"""Turns a person's row scope into a WHERE condition for one table."""

from datetime import date
from decimal import Decimal
from typing import Optional

from sqlalchemy import and_, column, false, or_
from sqlalchemy.sql.elements import ColumnElement

from ddpui.core.rls import schema_cache
from ddpui.core.rls.constants import EVERY_VALUE
from ddpui.core.rls.row_scope import RowScope
from ddpui.utils.custom_logger import CustomLogger

logger = CustomLogger("ddpui.core.rls.row_filter")


def _parse_bool(value: str) -> bool:
    cleaned = value.strip().lower()
    if cleaned in ("true", "yes", "1"):
        return True
    if cleaned in ("false", "no", "0"):
        return False
    raise ValueError(value)


# keyed by the column's Python type name from the warehouse inspector
CONVERTERS = {
    "str": str,
    "int": int,
    "Decimal": Decimal,
    "float": Decimal,
    # kept as ISO text: a date literal can't be rendered for Postgres
    "date": lambda value: date.fromisoformat(value).isoformat(),
    "bool": _parse_bool,
}


def coerce(values: list[str], col_type: Optional[str]) -> list:
    """Sheet values in the column's type; values that don't convert are dropped, never guessed."""
    convert = CONVERTERS.get(col_type)
    if convert is None:
        return []
    out = []
    for value in values:
        try:
            out.append(convert(value))
        except (ValueError, ArithmeticError):
            continue
    return out


def condition_for(scope: RowScope, db_schema: str, db_table: str) -> Optional[ColumnElement]:
    """The row filter for this table, or None for no filter."""
    if scope.unrestricted:
        return None
    # listing tables and columns, not NGO data; BigQuery names it "<location>.<dataset>.INFORMATION_SCHEMA"
    if db_schema.split(".")[-1].lower() == "information_schema":
        return None
    try:
        live_columns = schema_cache.table_columns(scope.org_id, db_schema, db_table)
    except Exception:  # pylint: disable=broad-exception-caught
        logger.exception("could not read columns of %s.%s", db_schema, db_table)
        # can't tell which columns to filter on: show no rows rather than all of them
        return false()
    return build_condition(scope, live_columns)


def build_condition(scope: RowScope, live_columns: dict[str, str]) -> Optional[ColumnElement]:
    """None means no filter; false() means no rows."""
    if scope.unrestricted:
        return None

    # match names ignoring case, but write the warehouse's real spelling in the SQL
    by_lower: dict[str, list[tuple[str, str]]] = {}
    for name, col_type in live_columns.items():
        by_lower.setdefault(name.lower(), []).append((name, col_type))

    # a scope column the table doesn't have is ignored
    present = [col for col in scope.scope_columns if col in by_lower]
    if not present:
        return None
    # "district" and "District" both on one table: can't tell which is meant
    if any(len(by_lower[col]) > 1 for col in present):
        return false()

    rule_clauses = []
    for rule in scope.rows:
        parts = []
        blank = False
        for col in present:
            # a missing key counts as blank, so broken data shows less, never more
            values = rule.get(col, [])
            if values == EVERY_VALUE:
                continue
            real_name, col_type = by_lower[col][0]
            typed = coerce(values, col_type) if values else []
            # blank, or nothing converts to the column's type: this rule matches nothing
            if not typed:
                blank = True
                break
            parts.append(column(real_name).in_(typed))
        if blank:
            continue
        if not parts:
            # this rule allows every row of this table
            return None
        rule_clauses.append(and_(*parts))

    return or_(*rule_clauses) if rule_clauses else false()
