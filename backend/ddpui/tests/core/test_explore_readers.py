"""The reader transports enforce limits independently of SQL validation."""

import json
from datetime import date
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import psycopg2
import pytest
from google.api_core import exceptions as google_errors
from google.cloud import bigquery

from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.preview import compile_preview
from ddpui.core.explore.readers import BigQueryReader, Column, PostgresReader, get_reader
from ddpui.core.explore.service import _csv_value, _value
from ddpui.schemas.warehouse_api_schemas import ExplorePreviewRequest


def test_reader_uses_existing_org_warehouse_credentials():
    source = {
        "username": "owner",
        "password": "writer",
        "host": "test",
        "port": 5432,
        "database": "demo",
    }
    wh = SimpleNamespace(wtype="postgres", org_id=1, pk=2, credentials="secret")
    with patch(
        "ddpui.core.explore.readers.retrieve_warehouse_credentials", return_value=source
    ), patch("ddpui.core.explore.readers.PostgresClient") as factory:
        reader = get_reader(wh)
        factory.assert_called_once_with(source)
        assert reader.catalog == "demo"


def test_postgres_timeout_is_transaction_local_and_always_rolled_back(settings):
    settings.EXPLORE_TIMEOUT_SECONDS = 12
    with patch("ddpui.core.explore.readers.PostgresClient") as factory:
        reader = PostgresReader({"database": "demo"})
    conn = factory.return_value.engine.connect.return_value.__enter__.return_value
    cursor = conn.connection.cursor.return_value.__enter__.return_value
    cursor.execute.side_effect = [None, None, None, psycopg2.errors.QueryCanceled()]
    with pytest.raises(ExploreError, match="timed out") as exc:
        reader.execute("SELECT 1")
    assert exc.value.status == 408
    assert cursor.execute.call_args_list[0].args == ("SET TRANSACTION READ ONLY",)
    assert cursor.execute.call_args_list[1].args == ("SET LOCAL statement_timeout = %s", (12000,))
    conn.begin.return_value.rollback.assert_called_once()


def test_postgres_export_timeout_is_shared_across_fetches(settings):
    settings.EXPLORE_TIMEOUT_SECONDS = 10
    with patch("ddpui.core.explore.readers.PostgresClient") as factory:
        reader = PostgresReader({"database": "demo"})
    conn = factory.return_value.engine.connect.return_value.__enter__.return_value
    control = conn.connection.cursor.return_value.__enter__.return_value
    cursor = control.connection.cursor.return_value.__enter__.return_value
    cursor.description = [SimpleNamespace(name="id")]
    cursor.fetchmany.return_value = [(1,)]
    with patch("ddpui.core.explore.readers.monotonic", side_effect=[0, 2, 11]):
        with pytest.raises(ExploreError) as exc:
            list(reader.export_rows("SELECT 1 AS id"))
    assert exc.value.status == 408
    control.execute.assert_called_with("SET LOCAL statement_timeout = %s", (8000,))
    cursor.fetchmany.assert_called_once()
    cursor.fetchall.assert_not_called()
    conn.begin.return_value.rollback.assert_called_once()


@pytest.fixture
def bq(settings):
    settings.EXPLORE_TIMEOUT_SECONDS = 10
    settings.EXPLORE_BIGQUERY_MAX_BYTES = 123456
    with patch("ddpui.core.explore.readers.bigquery.Client.from_service_account_info"):
        return BigQueryReader({"project_id": "local-project"}, "asia-south1")


@pytest.mark.parametrize("error", [TimeoutError(), google_errors.DeadlineExceeded("deadline")])
def test_bq_query_limits_and_cancellation(bq, error):
    job = bq.client.query.return_value
    job.result.side_effect = error
    with pytest.raises(ExploreError, match="timed out") as exc:
        bq.execute("SELECT 1")
    assert exc.value.status == 408
    config = bq.client.query.call_args.kwargs["job_config"]
    assert 0 < int(config.job_timeout_ms) <= 10000
    assert config.maximum_bytes_billed == 123456
    assert not config.use_legacy_sql
    assert job.result.call_args.kwargs["timeout"] <= 10
    assert job.result.call_args.kwargs["job_retry"] is None
    job.cancel.assert_called_once()


def test_bq_requires_a_budget_before_submitting(bq, settings):
    settings.EXPLORE_BIGQUERY_MAX_BYTES = 0
    with pytest.raises(ExploreError, match="budget"):
        bq.execute("SELECT 1")
    bq.client.query.assert_not_called()


def test_bq_discovery_and_columns_require_select_access(bq):
    bq.client.list_datasets.return_value = [SimpleNamespace(dataset_id="demo")]
    bq.client.list_tables.return_value = [
        SimpleNamespace(table_id="orders"),
        SimpleNamespace(table_id="private"),
    ]
    bq.client.test_iam_permissions.side_effect = [
        {"permissions": ["bigquery.tables.getData"]},
        {},
        {},
        {"permissions": ["bigquery.tables.getData", "bigquery.tables.updateData"]},
    ]
    assert bq.tables() == {("demo", "orders")}
    with pytest.raises(ExploreError) as denied:
        bq.columns("demo", "private")
    assert denied.value.status == 403
    assert bq.columns("demo", "orders") == []
    bq.client.get_table.assert_called_once()


@pytest.mark.parametrize(
    "schema,table",
    [
        ("demo`x", "orders"),
        ("demo", "orders`x"),
        ("demo/x", "orders"),
        ("demo", "orders*"),
    ],
)
def test_bq_rejects_identifier_delimiters_before_query(bq, schema, table):
    with pytest.raises(ExploreError) as denied:
        bq.columns(schema, table)
    assert denied.value.status == 403
    bq.client.test_iam_permissions.assert_not_called()
    bq.client.query.assert_not_called()


def test_bq_empty_and_duplicate_fields_use_positions(bq):
    job = bq.client.query.return_value
    job.schema = [bigquery.SchemaField("x", "INTEGER"), bigquery.SchemaField("x", "STRING")]
    job.result.return_value = []
    assert [col.name for col in bq.execute("SELECT 1").columns] == ["x", "x"]
    row = MagicMock()
    row.values.return_value = (4, "value")
    job.result.return_value = [row]
    assert bq.execute("SELECT 1").rows == [(4, "value")]


def test_bq_csv_uses_paginated_single_job_with_scan_budget(bq, settings):
    job = bq.client.query.return_value
    job.schema = [bigquery.SchemaField("x", "STRING"), bigquery.SchemaField("x", "INTEGER")]
    job.result.return_value.pages = [
        [SimpleNamespace(values=lambda: ("one", 1))],
        [SimpleNamespace(values=lambda: ("two", 2))],
    ]
    assert list(bq.export_rows("SELECT 1")) == [("x", "x"), ("one", 1), ("two", 2)]
    bq.client.query.assert_called_once()
    config = bq.client.query.call_args.kwargs["job_config"]
    assert config.maximum_bytes_billed == settings.EXPLORE_BIGQUERY_MAX_BYTES
    assert job.result.call_args.kwargs["page_size"] > 0
    assert "max_results" not in job.result.call_args.kwargs


def test_bq_csv_cancels_on_late_page_timeout(bq):
    def pages():
        yield [SimpleNamespace(values=lambda: (1,))]
        raise google_errors.DeadlineExceeded("deadline")

    job = bq.client.query.return_value
    job.schema = [bigquery.SchemaField("x", "INTEGER")]
    job.result.return_value.pages = pages()
    with pytest.raises(ExploreError) as exc:
        list(bq.export_rows("SELECT 1"))
    assert exc.value.status == 408
    job.cancel.assert_called_once()


def test_csv_preserves_precise_numbers_and_nested_values_and_protects_text():
    for value in ("=1", " -1", "@label", "+abc", "\tfield", "\rfield", "\nfield"):
        assert _csv_value(value) == "'" + value
    number = Decimal("-1000000000000000000000.01")
    assert _csv_value(number) == number
    assert _csv_value({"nested": ["द", None, True]}) == '{"nested":["द",null,true]}'


@pytest.mark.parametrize("dialect", ["postgres", "bigquery"])
def test_filters_are_bound_and_coerced_before_paging(dialect):
    payload = ExplorePreviewRequest(
        schema="demo",
        table="orders",
        filters=[
            {"column": "label", "operator": "contains", "value": "a'b%"},
            {"column": "date", "operator": "gte", "value": "2026-10-01"},
            {"column": "total", "operator": "lt", "value": "2.50"},
            {"column": "active", "operator": "eq", "value": "false"},
            {"column": "label", "operator": "is_not_null"},
        ],
        sort={"column": "date", "direction": "desc"},
    )
    cols = [
        Column("label", "text"),
        Column("date", "DATE"),
        Column("total", "NUMERIC"),
        Column("active", "BOOL"),
    ]
    sql, params = compile_preview(payload, cols, dialect, 301, 300)
    assert "a'b%" not in sql and "2026-10-01" not in sql
    assert sql.index("WHERE") < sql.index("ORDER BY") < sql.index("LIMIT")
    assert "DESC NULLS LAST" in sql and "IS NOT NULL" in sql
    if dialect == "bigquery":
        assert "@filter_0" in sql and "TO_JSON_STRING(d)" in sql
        assert "CAST(" in sql and "AS STRING" in sql
        params = {p.name: p.value for p in params}
    else:
        assert "%(filter_0)s" in sql and "row_to_json" in sql
    assert [params[f"filter_{i}"] for i in range(4)] == [
        "a'b%",
        date(2026, 10, 1),
        Decimal("2.50"),
        False,
    ]
    assert 301 in params.values() and 300 in params.values()


@pytest.mark.parametrize(
    "rule",
    [
        {"column": "private", "operator": "eq", "value": "x"},
        {"column": "id", "operator": "gt", "value": "not an integer"},
    ],
)
def test_missing_column_or_invalid_value_never_reaches_warehouse(rule):
    payload = ExplorePreviewRequest(schema="demo", table="orders", filters=[rule])
    with pytest.raises(ExploreError):
        compile_preview(payload, [Column("id", "integer")], "postgres", 301, 0)


def test_nested_and_high_precision_values_are_json_safe():
    value = [
        Decimal("9007199254740993"),
        2**62,
        {"item": memoryview(b"x")},
        float("inf"),
        date(2026, 1, 1),
    ]
    assert json.loads(json.dumps(_value(value), allow_nan=False)) == [
        "9007199254740993",
        str(2**62),
        {"item": "78"},
        "inf",
        "2026-01-01",
    ]
