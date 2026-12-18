"""Row filter: a person's rules turned into a WHERE condition."""

from sqlalchemy import and_, column
from sqlalchemy.dialects import postgresql

from ddpui.core.rls import row_filter
from ddpui.core.rls.row_scope import RowScope

COLUMNS = {"district": "str", "taluka": "str"}


def _scope(*rows):
    return RowScope(org_id=1, unrestricted=False, scope_columns=("district", "taluka"), rows=rows)


def _sql(condition):
    return str(
        condition.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True})
    )


def test_rules_become_or_of_ands():
    scope = _scope(
        {"district": ["Pune"], "taluka": "*"},
        {"district": ["Nashik"], "taluka": ["Sinnar"]},
    )

    condition = row_filter.build_condition(scope, COLUMNS)
    assert _sql(condition) == (
        "district IN ('Pune') OR district IN ('Nashik') AND taluka IN ('Sinnar')"
    )

    # next to a dashboard filter the OR stays bracketed, so the filter still narrows
    assert _sql(and_(column("year") == 2026, condition)) == (
        "year = 2026 AND (district IN ('Pune') OR district IN ('Nashik') AND taluka IN ('Sinnar'))"
    )


def test_every_value_blank_cell_and_no_rules():
    # "*" on every column the table has: no filter, even next to a narrower rule
    everything = _scope(
        {"district": ["Pune"], "taluka": ["Haveli"]}, {"district": "*", "taluka": "*"}
    )
    assert row_filter.build_condition(everything, COLUMNS) is None

    # a blank cell cancels only its own rule
    one_blank = _scope(
        {"district": ["Solapur"], "taluka": []}, {"district": ["Pune"], "taluka": "*"}
    )
    assert _sql(row_filter.build_condition(one_blank, COLUMNS)) == "district IN ('Pune')"

    # not on the sheet, or every rule blank: no rows
    assert _sql(row_filter.build_condition(_scope(), COLUMNS)) == "false"
    all_blank = _scope({"district": ["Solapur"], "taluka": []})
    assert _sql(row_filter.build_condition(all_blank, COLUMNS)) == "false"

    # a table with no scope column is shown in full
    assert row_filter.build_condition(_scope(), {"state": "str"}) is None


def test_column_names_match_ignoring_case():
    scope = _scope({"district": ["Pune"], "taluka": ["Haveli"]})

    # the SQL uses the warehouse's spelling; taluka isn't on this table, so it's ignored
    assert _sql(row_filter.build_condition(scope, {"District": "str"})) == (
        "\"District\" IN ('Pune')"
    )

    # both spellings on one table: fail closed
    both = {"district": "str", "District": "str"}
    assert _sql(row_filter.build_condition(scope, both)) == "false"


def test_coerce_converts_or_drops_values():
    assert row_filter.coerce(["101", "abc", "12.5"], "int") == [101]
    assert row_filter.coerce(["2026-02-01", "1 Feb"], "date") == ["2026-02-01"]
    assert row_filter.coerce(["yes", "0", "maybe"], "bool") == [True, False]
    assert row_filter.coerce(["2026-02-01 10:00"], "datetime") == []

    # nothing converts: that rule matches no rows, like a blank cell
    scope = RowScope(
        org_id=1,
        unrestricted=False,
        scope_columns=("block_id",),
        rows=({"block_id": ["abc"]}, {"block_id": ["101", "abc"]}),
    )
    assert _sql(row_filter.build_condition(scope, {"block_id": "int"})) == "block_id IN (101)"
