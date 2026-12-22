"""Preview rule composition, ordering and signed paging without a warehouse connection."""


import pytest
from pydantic import ValidationError

from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.preview import compile_preview
from ddpui.core.explore.readers import Column
from ddpui.schemas.warehouse_api_schemas import ExplorePreviewRequest

SOUTH = {"column": "region", "operator": "eq", "value": "South"}
COMPLETE = {"column": "status", "operator": "eq", "value": "Complete"}
REVIEW = {"column": "status", "operator": "eq", "value": "Review"}
SORTS = [{"column": "status", "direction": "asc"}, {"column": "id", "direction": "desc"}]
SQL_LIKE_VALUES = [
    "O'Brien; SELECT 1 --",
    "x' OR 'x'='x",
    'x"; SELECT 1 --',
    "x` SELECT 1 --",
    "x/*comment*/y\nSELECT 1",
]


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
def test_warehouse_managed_preview_keeps_only_requested_sorts_and_filters(dialect):
    columns = [Column("region", "text"), Column("status", "text")]
    payload = ExplorePreviewRequest(schema="main", table="events", filters=[SOUTH])
    sql, params = compile_preview(payload, columns, dialect, None, None, fast=True)
    assert "WHERE" in sql and "South" not in sql
    assert all(token not in sql for token in ("ORDER BY", "LIMIT", "OFFSET", "JSON", "json"))
    if dialect == "bigquery":
        params = {param.name: param.value for param in params}
    assert params == {"filter_0": "South"}

    sorted_payload = ExplorePreviewRequest(schema="main", table="events", sorts=SORTS[:1])
    sql, _ = compile_preview(sorted_payload, columns, dialect, 301, None, fast=True)
    order = sql.split("ORDER BY ")[1].split("LIMIT")[0].strip()
    assert order.replace('"', "").replace("`", "") == "status ASC NULLS LAST"
    assert "OFFSET" not in sql


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
@pytest.mark.parametrize("operator", ["eq", "ne", "contains", "gt", "gte", "lt", "lte"])
@pytest.mark.parametrize("marker", SQL_LIKE_VALUES)
def test_string_filter_text_stays_in_bound_parameters(dialect, operator, marker):
    """Changing data with SQL punctuation must not change generated SQL."""
    columns = [Column("label", "STRING" if dialect == "bigquery" else "text")]

    def compiled(value):
        request = ExplorePreviewRequest(
            schema="demo",
            table="records",
            filters=[{"column": "label", "operator": operator, "value": value}],
        )
        sql, params = compile_preview(request, columns, dialect, 20, None, fast=True)
        if dialect == "bigquery":
            params = {param.name: param.value for param in params}
        return sql, params

    ordinary_sql, ordinary_params = compiled("ordinary")
    marked_sql, marked_params = compiled(marker)
    assert marked_sql == ordinary_sql
    assert marker not in marked_sql
    assert ordinary_params.keys() == marked_params.keys()
    assert ordinary_params["filter_0"] == "ordinary"
    assert marked_params["filter_0"] == marker
    assert all(
        ordinary_params[key] == marked_params[key] for key in ordinary_params if key != "filter_0"
    )


def test_fast_preview_follows_index_order_without_changing_legacy_order():
    columns = [Column("visit", "integer", True, 2), Column("site", "integer", True, 1)]
    payload = ExplorePreviewRequest(schema="main", table="events")
    sql, _ = compile_preview(payload, columns, "postgres", None, None, fast=True)
    legacy, _ = compile_preview(payload, columns, "postgres", 301, 0)
    assert 'ORDER BY "site" ASC, "visit" ASC' in sql
    assert 'ORDER BY "visit" ASC, "site" ASC' in legacy


@pytest.mark.parametrize("dialect,quote", [("postgres", '"'), ("bigquery", "`")])
def test_sort_priority_and_unselected_composite_key_fields(dialect, quote):
    payload = ExplorePreviewRequest(schema="main", table="events", sorts=SORTS)
    columns = [
        Column("id", "integer", True),
        Column("team", "integer", True),
        Column("status", "text"),
    ]
    sql, _ = compile_preview(payload, columns, dialect, 301, 300)
    order = sql.split("ORDER BY ")[1].split("LIMIT")[0].strip()
    assert order.replace(quote, "") == "status ASC NULLS LAST, id DESC NULLS LAST, team ASC"


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
def test_secondary_sort_is_checked_against_permitted_columns(dialect):
    payload = ExplorePreviewRequest(schema="main", table="events", sorts=SORTS)
    with pytest.raises(ExploreError, match="Column not available"):
        compile_preview(payload, [Column("status", "text")], dialect, 301, 0)


@pytest.mark.parametrize(
    "params",
    [
        {"filter_mode": "xor"},
        {"sorts": [SORTS[0], {**SORTS[0], "direction": "desc"}]},
        {"sort": SORTS[0], "sorts": [SORTS[1]]},
        {"sorts": [{"column": f"field_{n}", "direction": "asc"} for n in range(31)]},
    ],
)
def test_invalid_or_ambiguous_rules_are_rejected(params):
    with pytest.raises(ValidationError):
        ExplorePreviewRequest(schema="main", table="events", **params)


def test_sort_direction_cannot_be_sql_text():
    with pytest.raises(ValidationError):
        ExplorePreviewRequest(
            schema="main",
            table="events",
            sorts=[{"column": "status", "direction": "desc; SELECT 1 --"}],
        )


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
@pytest.mark.parametrize("mode", ["and", "or"])
@pytest.mark.parametrize("operator", ["eq", "ne", "contains"])
def test_filter_input_changes_parameters_only(dialect, mode, operator):
    """Punctuation, whitespace and Unicode must never change the statement template."""
    columns = [Column("id", "integer", True), Column("title", "text"), Column("region", "text")]

    def compile_value(title):
        payload = ExplorePreviewRequest(
            schema="demo",
            table="events",
            filter_mode=mode,
            filters=[SOUTH, {"column": "title", "operator": operator, "value": title}],
            sorts=[{"column": "region", "direction": "asc"}, {"column": "id", "direction": "desc"}],
        )
        sql, bindings = compile_preview(payload, columns, dialect, 301, 0)
        if dialect == "bigquery":
            bindings = {param.name: param.value for param in bindings}
        return sql, bindings

    statement, baseline = compile_value("Annual review")
    for title in ["O'Connor", "50%_Q4", "East; West", 'Plan "A"', "पुणे\n2026"]:
        sql, bindings = compile_value(title)
        assert sql == statement
        assert title not in sql
        assert bindings.keys() == baseline.keys()
        assert [key for key in baseline if baseline[key] != bindings[key]] == ["filter_1"]
        assert bindings["filter_1"] == title


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
@pytest.mark.parametrize("data_type", ["integer", "boolean", "date", "numeric"])
def test_incorrect_typed_input_is_refused(dialect, data_type):
    payload = ExplorePreviewRequest(
        schema="demo",
        table="events",
        filters=[{"column": "metric", "operator": "eq", "value": "1 OR 1=1"}],
    )
    with pytest.raises(ExploreError) as exc:
        compile_preview(payload, [Column("metric", data_type)], dialect, 301, 0)
    assert exc.value.status == 400
    assert "1 OR 1=1" not in str(exc.value)
