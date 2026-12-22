"""The reader transports enforce limits independently of SQL validation."""

from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import psycopg2
import pytest
from google.api_core import exceptions as google_errors
from google.cloud import bigquery

from ddpui.core.explore.errors import ExploreError
from ddpui.core.explore.readers import BigQueryReader, PostgresReader, get_reader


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
