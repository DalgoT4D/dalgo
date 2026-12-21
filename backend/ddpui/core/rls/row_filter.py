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
    converter = CONVERTERS.get(col_type)
    if converter is None:
        return []
    converted_values = []
    for value in values:
        try:
            converted_values.append(converter(value))
        except (ValueError, ArithmeticError):
            continue
    return converted_values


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
    columns_by_lowercase_name: dict[str, list[tuple[str, str]]] = {}
    for column_name, column_type in live_columns.items():
        columns_by_lowercase_name.setdefault(column_name.lower(), []).append(
            (column_name, column_type)
        )

    # a scope column the table doesn't have is ignored
    scope_columns_in_table = [
        scope_column
        for scope_column in scope.scope_columns
        if scope_column in columns_by_lowercase_name
    ]
    if not scope_columns_in_table:
        return None
    # "district" and "District" both on one table: can't tell which is meant
    if any(
        len(columns_by_lowercase_name[scope_column]) > 1 for scope_column in scope_columns_in_table
    ):
        return false()

    rule_conditions = []
    for rule in scope.rows:
        column_conditions = []
        rule_matches_nothing = False
        for scope_column in scope_columns_in_table:
            # a missing key counts as blank, so broken data shows less, never more
            allowed_values = rule.get(scope_column, [])
            if allowed_values == EVERY_VALUE:
                continue
            warehouse_column_name, column_type = columns_by_lowercase_name[scope_column][0]
            typed_values = coerce(allowed_values, column_type) if allowed_values else []
            # blank, or nothing converts to the column's type: this rule matches nothing
            if not typed_values:
                rule_matches_nothing = True
                break
            column_conditions.append(column(warehouse_column_name).in_(typed_values))
        if rule_matches_nothing:
            continue
        if not column_conditions:
            # this rule allows every row of this table
            return None
        rule_conditions.append(and_(*column_conditions))

    return or_(*rule_conditions) if rule_conditions else false()
