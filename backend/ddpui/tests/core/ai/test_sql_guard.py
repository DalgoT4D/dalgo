"""Tests for the Chat with Data SQL guard.

The guard is pure library code (sqlglot AST validation) — no Django, no warehouse.
Every test that rejects SQL is a red-team case from the old dashboard-chat review's
bypass catalog; see features/chat-with-data/v1/plan.md §4.3 in dalgo-core.
"""

import pytest
import sqlglot

from ddpui.core.ai.guards.sql_guard import referenced_tables, validate, GuardError


def test_plain_select_passes_and_gets_limit():
    result = validate(
        "SELECT district, COUNT(*) AS n FROM prod.surveys GROUP BY district",
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert "LIMIT 100" in result.sql
    assert result.tables == ["prod.surveys"]


def test_multi_statement_is_rejected():
    with pytest.raises(GuardError, match="one SQL statement"):
        validate(
            "SELECT 1; DROP TABLE prod.surveys",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_comment_split_multi_statement_is_rejected():
    # bypass catalog: comments used to hide the statement separator from regex guards
    with pytest.raises(GuardError):
        validate(
            "SELECT/**/1;DROP/**/TABLE prod.surveys",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_dml_hidden_in_cte_is_rejected():
    # bypass catalog: root is a SELECT, but a CTE performs a DELETE
    with pytest.raises(GuardError, match="read-only|SELECT"):
        validate(
            "WITH d AS (DELETE FROM prod.surveys RETURNING *) SELECT * FROM d",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_legitimate_cte_passes_without_schema_check_on_alias():
    # 'monthly' is a CTE alias, not a physical table — must not trip the allowlist
    result = validate(
        "WITH monthly AS (SELECT district, COUNT(*) AS n FROM prod.surveys GROUP BY district) "
        "SELECT * FROM monthly ORDER BY n DESC",
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert result.tables == ["prod.surveys"]


def test_cte_named_after_keyword_passes():
    # bypass-catalog false positive: regex guards rejected CTEs named 'delete'
    result = validate(
        'WITH delete AS (SELECT id FROM prod.surveys) SELECT COUNT(*) FROM "delete"',
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert result.tables == ["prod.surveys"]


def test_smaller_existing_limit_is_preserved():
    result = validate(
        "SELECT * FROM prod.surveys LIMIT 5",
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert "LIMIT 5" in result.sql


def test_oversized_limit_is_clamped():
    result = validate(
        "SELECT * FROM prod.surveys LIMIT 99999",
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert "LIMIT 100" in result.sql
    assert "99999" not in result.sql


def test_disallowed_schema_is_rejected():
    with pytest.raises(GuardError, match="not allowed"):
        validate(
            "SELECT * FROM information_schema.tables",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_unqualified_physical_table_is_rejected():
    with pytest.raises(GuardError, match="schema-qualified"):
        validate(
            "SELECT * FROM surveys",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


@pytest.mark.parametrize(
    "sql",
    [
        "COPY prod.surveys TO '/tmp/out.csv'",
        "SET search_path TO prod",
        "SHOW server_version",
        "EXPLAIN SELECT * FROM prod.surveys",
        "VACUUM prod.surveys",
    ],
)
def test_verb_first_commands_are_rejected(sql):
    with pytest.raises(GuardError):
        validate(sql, dialect="postgres", allowed_schemas=["prod"], max_rows=100)


def test_select_for_update_is_rejected():
    with pytest.raises(GuardError, match="read-only"):
        validate(
            "SELECT * FROM prod.surveys FOR UPDATE",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_union_of_selects_passes():
    result = validate(
        "SELECT district FROM prod.surveys UNION ALL SELECT district FROM prod.households",
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert result.tables == ["prod.households", "prod.surveys"]
    assert "LIMIT 100" in result.sql


def test_bigquery_backticked_table_passes():
    result = validate(
        "SELECT district, COUNT(*) AS n FROM `prod.surveys` GROUP BY district",
        dialect="bigquery",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert result.tables == ["prod.surveys"]
    assert "LIMIT 100" in result.sql


def test_bigquery_dml_in_cte_is_rejected():
    with pytest.raises(GuardError):
        validate(
            "WITH d AS (SELECT 1) DELETE FROM prod.surveys WHERE TRUE",
            dialect="bigquery",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_unparseable_sql_fails_closed():
    # unicode homoglyph in the keyword (Cyrillic Е) — parser must reject, guard fails closed
    with pytest.raises(GuardError):
        validate(
            "SЕLECT * FROM prod.surveys",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_cte_alias_is_not_schema_checked():
    # 'monthly' is a CTE alias — must not be rejected as an unqualified table
    result = validate(
        "WITH monthly AS (SELECT district FROM prod.surveys) SELECT * FROM monthly",
        dialect="postgres",
        allowed_schemas=["prod"],
        max_rows=100,
    )
    assert result.tables == ["prod.surveys"]


def test_insert_is_rejected():
    with pytest.raises(GuardError, match="SELECT"):
        validate(
            "INSERT INTO prod.surveys (id) VALUES (1)",
            dialect="postgres",
            allowed_schemas=["prod"],
            max_rows=100,
        )


def test_referenced_tables_is_public_and_skips_cte_aliases():
    tree = sqlglot.parse_one(
        "WITH recent AS (SELECT * FROM prod.surveys) SELECT * FROM recent",
        dialect="postgres",
    )
    assert referenced_tables(tree) == {"prod.surveys"}


@pytest.mark.parametrize(
    "dialect,sql",
    [
        ("postgres", "select * from outside.demo.orders"),
        ("postgres", 'select * from "demo.orders"'),
        ("postgres", "select * from demo.private"),
        ("postgres", "select * from demo.orders join other.orders using (id)"),
        ("postgres", "select (select count(*) from other.orders)"),
        ("postgres", "select * from demo.orders union all select * from other.orders"),
        ("postgres", "select * from (with tmp as (select 1) select * from tmp) t, tmp"),
        ("postgres", "select demo.custom_function(id) from demo.orders"),
        ("postgres", "select * from demo.orders for update"),
        ("postgres", "select * into more from demo.orders"),
        ("postgres", "with x as (update demo.orders set id=1 returning *) select * from x"),
        ("bigquery", "select * from `other-project.demo.orders`"),
        ("bigquery", "select * from `local.demo.orders*`"),
        ("bigquery", "select * from `local.demo.private`"),
    ],
)
def test_explore_validates_every_catalog_schema_and_table(dialect, sql):
    with pytest.raises(GuardError):
        validate(sql, dialect, ["demo"], 100, allowed_tables={("demo", "orders")}, catalog="local")


@pytest.mark.parametrize(
    "dialect,sql",
    [
        ("postgres", 'SELECT * FROM local.DEMO."orders" FETCH FIRST 3 ROWS ONLY'),
        (
            "postgres",
            "WITH Recent AS (SELECT * FROM demo.orders) SELECT * FROM recent LIMIT 3; -- done",
        ),
        ("bigquery", "SELECT * FROM `local.demo.orders` LIMIT 3"),
    ],
)
def test_explore_resolves_physical_sources_and_preserves_small_limits(dialect, sql):
    result = validate(
        sql, dialect, ["demo"], 100, allowed_tables={("demo", "orders")}, catalog="local"
    )
    assert result.tables == ["demo.orders"]
    assert "LIMIT 3" in result.sql


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
def test_explore_editor_and_csv_guard_resolve_ctes_without_an_injected_limit(dialect):
    """The editor and export share scope checks even when no page LIMIT is added."""
    source = "`local.demo.orders`" if dialect == "bigquery" else "demo.orders"
    allowed = {("demo", "orders")}
    prefix = f"WITH selected AS (SELECT id FROM {source})"
    valid = validate(
        f"{prefix} SELECT id FROM selected",
        dialect,
        ["demo"],
        None,
        allowed_tables=allowed,
        catalog="local",
    )
    assert valid.tables == ["demo.orders"]
    assert "LIMIT" not in valid.sql

    with pytest.raises(GuardError):
        validate(
            f"{prefix} SELECT * FROM selected JOIN demo.other USING (id)",
            dialect,
            ["demo"],
            None,
            allowed_tables=allowed,
            catalog="local",
        )


def test_explore_editor_and_csv_guard_reject_multiple_statements_without_a_limit():
    with pytest.raises(GuardError):
        validate(
            "SELECT id FROM demo.orders; SELECT id FROM demo.orders",
            "postgres",
            ["demo"],
            None,
            allowed_tables={("demo", "orders")},
            catalog="local",
        )
